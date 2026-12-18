import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/index.js";
import { resolveMpasHome } from "../../src/core/account-paths.js";
import { defaultAdapterKeyPath } from "../../src/adapter/adapter-key.js";
import { FileCredentialProvider } from "../../src/adapter/credential-provider.js";
import { defaultConfigDir, defaultJournalPath } from "../../src/adapter/daemon.js";
import { defaultSignerConfigPath } from "../../src/cli/signer-tools.js";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it("falls back to .mpas under the OS home when no account is selected", () => {
  expect(resolveMpasHome(undefined, {}, tmpdir())).toBe(resolve(tmpdir(), ".mpas"));
});

it("uses the same account for credential writes and reads, preserving directory overrides", async () => {
  const root = await mkdtemp(join(tmpdir(), "mpas-account-home-"));
  try {
    const envHome = join(root, "env");
    const flagHome = join(root, "flag");
    const envDir = join(root, "env-credentials");
    const flagDir = join(root, "flag-credentials");
    vi.stubEnv("MPAS_HOME", envHome);
    vi.stubEnv("MPAS_CREDENTIAL_DIR", undefined);
    vi.stubEnv("MPAS_ADAPTER_KEY", undefined);
    vi.stubEnv("MPAS_CONFIG_DIR", undefined);
    vi.stubEnv("MPAS_JOURNAL_PATH", undefined);
    expect(defaultAdapterKeyPath()).toBe(join(envHome, "keys", "signing-key.json"));
    expect(new FileCredentialProvider().directory).toBe(join(envHome, "credentials"));
    expect(defaultConfigDir()).toBe(join(envHome, "config"));
    expect(defaultJournalPath()).toBe(join(envHome, "journal", "dispatch-ledger.jsonl"));
    expect(defaultSignerConfigPath()).toBe(join(envHome, "mcp-server-configs", "maintainer-signer-config.json"));

    const stdout = vi.fn(() => true);
    const stderr = vi.fn(() => true);
    const io = { stdout: { write: stdout }, stderr: { write: stderr } };
    const write = async (handle: string, dir: string, flags: string[]) => {
      expect(await runCli(["credential", "set", handle, "--value", "fixture", ...flags], io)).toEqual({ exitCode: 0 });
      expect(JSON.parse(await readFile(join(dir, `${handle}.json`), "utf8"))).toEqual({ value: "fixture" });
    };
    await write("from-env", join(envHome, "credentials"), []);
    await write("from-flag", join(flagHome, "credentials"), ["--home", flagHome]);
    stdout.mockClear();
    expect(await runCli(["credential", "list", "--home", flagHome], io)).toEqual({ exitCode: 0 });
    expect(stdout).toHaveBeenCalledWith(expect.stringContaining("from-flag"));

    vi.stubEnv("MPAS_CREDENTIAL_DIR", envDir);
    await write("env-override", envDir, ["--home", flagHome]);
    await write("flag-override", flagDir, ["--home", flagHome, "--credential-dir", flagDir]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


it.each(["", "   "])("rejects an explicitly empty home %j and preserves selection precedence", (empty) => {
  expect(() => resolveMpasHome(empty, { MPAS_HOME: "/valid" })).toThrow("--home must not be empty");
  expect(() => resolveMpasHome(undefined, { MPAS_HOME: empty })).toThrow("MPAS_HOME must not be empty");
  expect(resolveMpasHome("/valid", { MPAS_HOME: empty })).toBe(resolve("/valid"));
});

it.each(["environment", "flag", "duplicate", "duplicate-same"])("rejects %s home errors before credential writes", async (selection) => {
  const root = await mkdtemp(join(tmpdir(), "mpas-invalid-home-"));
  try {
    vi.spyOn(process, "cwd").mockReturnValue(root);
    vi.stubEnv("MPAS_CREDENTIAL_DIR", undefined);
    vi.stubEnv("MPAS_HOME", selection === "environment" ? "" : join(root, "env"));
    const flags = selection === "environment" ? [] : selection === "flag" ? ["--home", ""]
      : ["--home", join(root, "first"), "--home", join(root, selection === "duplicate-same" ? "first" : "second")];
    const stderr = vi.fn(() => true);
    expect(await runCli(["credential", "set", "secret", "--value", "fixture", ...flags],
      { stdout: { write: vi.fn(() => true) }, stderr: { write: stderr } })).toEqual({ exitCode: 2 });
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(selection.startsWith("duplicate") ? "only once" : selection === "environment" ? "must not be empty" : "requires a value"));
    expect(await readdir(root)).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
});
