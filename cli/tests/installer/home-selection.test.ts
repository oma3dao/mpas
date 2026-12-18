import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { run, testDeps } from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

it.each(["environment", "flag", "duplicate", "duplicate-same"])("rejects %s home selection before installer writes", async (selection) => {
  const root = await mkdtemp(join(tmpdir(), "mpas-invalid-installer-home-"));
  try {
    vi.spyOn(process, "cwd").mockReturnValue(root);
    const first = join(root, "first");
    const flags = selection === "environment" ? [] : selection === "flag" ? ["--home", ""]
      : ["--home", first, "--home", selection === "duplicate-same" ? first : join(root, "second")];
    const deps = testDeps({ homedir: root, env: { MPAS_HOME: selection === "environment" ? "" : join(root, "env") } });
    for (const command of [["init", "proposer", "--coordination", "local", "--action", "local"], ["config", "validate"], ["key", "rotate"]]) {
      const result = await run([...command, ...flags], deps);
      expect(result.exitCode, result.stderr).toBe(2);
      expect(result.stderr).toMatch(/home.*(empty|value|only once)/i);
      expect(await readdir(root)).toEqual([]);
    }
  } finally {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
});
