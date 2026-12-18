import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/index.js";
import * as daemon from "../../src/adapter/daemon.js";
import { DispatchLedger, FileDispatchJournal } from "../../src/adapter/dispatch-ledger.js";
import { FileVerifierRelayStateStore } from "../../src/adapter/verifier-relay-worker.js";
import { computeJsonHash } from "../../src/core/verification.js";
import type { ActionPackage } from "../../src/core/types.js";

const fixtures = fileURLToPath(new URL("../fixtures/", import.meta.url));
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it.each(["flag", "environment"])("retains replay protection across a home change with %s path overrides", async (selection) => {
  const root = await mkdtemp(join(tmpdir(), "mpas-upgrade-"));
  let running: Awaited<ReturnType<typeof daemon.startDaemon>> | undefined;
  try {
    const home = join(root, "new account");
    const journal = join(root, "old account", "dispatch-ledger.jsonl");
    const relayState = join(root, "old account", "verifier-relay.json");
    const configDir = join(root, "config");
    await mkdir(configDir);
    const config = JSON.parse(await readFile(join(fixtures, "configs/policy-fixtures/github-auto-approve.json"), "utf8"));
    config.plugin.path = join(fixtures, "plugins/github-mirror-plugin.json");
    await writeFile(join(configDir, "github.json"), JSON.stringify(config));
    const pkg = JSON.parse(await readFile(join(fixtures, "core/valid-no-approval-required.json"), "utf8")) as ActionPackage;
    const hash = computeJsonHash(pkg.actionEnvelope).value;
    const original = new DispatchLedger(new FileDispatchJournal(journal));
    original.authorizeDispatch(pkg.actionEnvelope.actionId, hash, pkg.actionEnvelope.expiresAt);
    original.resolve(pkg.actionEnvelope.actionId, "executed");
    const journalBefore = await readFile(journal, "utf8");
    const key = JSON.parse(await readFile(join(fixtures, "test-keys/adapter.json"), "utf8"));
    const identity = { relayUrl: "https://relay.example", verifierDid: key.did };
    await new FileVerifierRelayStateStore(relayState).save({
      version: "1", type: "MpasVerifierRelayState", ...identity, cursor: "existing-cursor", responses: {},
    });
    vi.stubEnv("MPAS_HOME", home);
    vi.stubEnv("MPAS_JOURNAL_PATH", undefined);
    vi.stubEnv("MPAS_VERIFIER_RELAY_STATE", undefined);
    vi.stubEnv("MPAS_VERIFIER_COORDINATION_STATE", undefined);
    // A new account's empty ledger has lost knowledge of the old dispatch.
    expect(new DispatchLedger(new FileDispatchJournal(daemon.defaultJournalPath()))
      .check(pkg.actionEnvelope.actionId, hash)).toEqual({ kind: "absent" });
    if (selection === "environment") {
      vi.stubEnv("MPAS_JOURNAL_PATH", journal);
      vi.stubEnv("MPAS_VERIFIER_RELAY_STATE", relayState);
    } else {
      // Explicit flags must win even over conflicting environment overrides.
      vi.stubEnv("MPAS_JOURNAL_PATH", join(home, "wrong.jsonl"));
      vi.stubEnv("MPAS_VERIFIER_RELAY_STATE", join(home, "wrong-relay.json"));
    }
    const realStart = daemon.startDaemon;
    const start = vi.spyOn(daemon, "startDaemon").mockImplementation(async (options) => {
      expect(options?.journalPath).toBe(journal);
      expect(options?.verifierRelayStatePath).toBe(relayState);
      expect((await new FileVerifierRelayStateStore(options!.verifierRelayStatePath!).load(identity)).cursor).toBe("existing-cursor");
      running = await realStart({ ...options, trustContext: null, confirmPluginUse: async () => true });
      return running;
    });
    const flags = selection === "flag" ? ["--journal-path", journal, "--verifier-relay-state", relayState] : [];
    const stderr = vi.fn(() => true);
    expect(await runCli(["adapter", "start", "--home", home, "--config-dir", configDir,
      "--credential-dir", join(root, "credentials"), "--adapter-key", join(fixtures, "test-keys/adapter.json"),
      "--port", "0", ...flags], { stdout: { write: vi.fn(() => true) }, stderr: { write: stderr } }))
      .toEqual({ exitCode: 0 });
    expect(start).toHaveBeenCalledOnce();
    const response = await running!.app.inject({ method: "POST", url: "/mpas/v1/action",
      headers: { "content-type": "application/mpas+json" },
      payload: JSON.stringify({ version: "1", type: "ActionRequest", actionPackage: pkg }),
    });
    expect(response.json()).toMatchObject({ result: "rejected", error: { code: "REPLAY_DETECTED" } });
    expect(await readFile(journal, "utf8")).toBe(journalBefore);
  } finally {
    await running?.app.close();
    await rm(root, { recursive: true, force: true });
  }
});
