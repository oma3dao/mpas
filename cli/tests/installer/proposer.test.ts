import { computeJsonHash, loadPlugin } from "@oma3/mpas";
import { PLUGIN_RESOURCE_LIMITS } from "@oma3/mpas/plugin-loader";
import { symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mode, readJson, run, snapshot, tempDir } from "./helpers.js";

import { fixture, source, verifier, tool } from "./proposer-fixture.js";
describe("Proposer installation and discovery", () => {
  it("I01 requires the URL and skills directory before any change", async () => {
    const { cli, home, downloads, folder } = await fixture();
    const before = await snapshot(home);
    for (const flags of [[], ["--skills-dir"], ["--skills-dir", ""]]) {
      expect(await cli("add", source, ...flags)).toMatchObject({
        exitCode: 2,
        stderr: "mpas proposer add requires --skills-dir <dir>.\n",
      });
    }
    expect((await cli("add", "--skills-dir", folder)).exitCode).toBe(2);
    expect((await cli("add", source, "--skills-dir", folder, "--harness", "none")).exitCode).toBe(2);
    expect(downloads).not.toHaveBeenCalled();
    expect(await snapshot(home)).toEqual(before);
  });

  it("I02–04 pins one revision and verifies ungoverned definitions and explicit digests", async () => {
    const { cli, folder, record, metadata, downloads } = await fixture();
    const digest = "sha256:" + "B".repeat(64);
    metadata.upstreamCommand = [
      "image@sha256:" + "a".repeat(64),
      "foo@" + digest,
      "other@" + digest.toLowerCase(),
    ];
    const r = await cli("add", "https://github.com/org/repo/tree/main/app", "--skills-dir", folder);
    expect(r.stderr).toBe("");
    expect(downloads.mock.calls.slice(1).every(([url]) => url.includes("a".repeat(40)))).toBe(true);
    expect(await readJson(record)).toMatchObject({ upstreamBinding: { upstreamDigest: digest.toLowerCase() } });
    expect(await mode(record)).toBe(0o600);
    expect(r.stdout).toContain("## Prime Directive");
    expect(r.stdout).toContain("README.md");
  });

  it.each(["1", "2"])("I03 installs the original version %s plugin with no operation descriptors", async (version) => {
    const { add, plugin, record } = await fixture();
    plugin.version = version;
    expect((await add()).exitCode).toBe(0);
    const installed = await readJson<{ plugin: { path: string } }>(record);
    expect(await readFile(installed.plugin.path, "utf8")).toBe(JSON.stringify(plugin));
    const loaded = await loadPlugin(installed.plugin.path);
    expect(loaded.ok && loaded.plugin).toEqual(plugin);
  });

  it("I03 applies the SDK byte limit to the original plugin even with no operations", async () => {
    const { add, downloads, folder, home } = await fixture();
    const before = await snapshot(home);
    const fetchBytes = downloads.getMockImplementation()!;
    downloads.mockImplementation(async (url) => {
      const bytes = await fetchBytes(url);
      if (!url.endsWith("/plugin.json")) return bytes;
      // Parsing and reserializing this valid JSON would hide the oversized download.
      return Buffer.from(bytes.toString().padEnd(PLUGIN_RESOURCE_LIMITS.maxPluginDocumentBytes + 1));
    });
    expect((await add()).stderr).toContain("Invalid application plugin.");
    expect(await snapshot(home)).toEqual(before);
    expect(await snapshot(folder)).toEqual({});
  });

  it("I03–04 rejects changed definitions, duplicates, protocol drift and ambiguous pins", async () => {
    for (const change of ["definition", "duplicate", "protocol", "digest", "profile", "names"]) {
      const { surface, plugin, metadata, add, folder } = await fixture();
      if (change === "definition") surface.tools[0].description = "changed";
      if (change === "duplicate") surface.tools.push(tool);
      if (change === "protocol") metadata.protocolVersion = "different";
      if (change === "profile") plugin.executionProfile.format = "raw";
      if (change === "names") plugin.toolSurface.toolNames = [];
      if (change === "digest") metadata.upstreamCommand.push(...["a", "b"].map((c) => "i@sha256:" + c.repeat(64)));
      expect((await add()).exitCode).not.toBe(0);
      expect(await snapshot(folder)).toEqual({});
    }
  });

  it("I05–07 stores overrides by value, detects drift and keeps one installation per DID", async () => {
    const { add, cli, home, record, deps } = await fixture();
    const routes = join(home, "routes");
    const pair = { url: "https://test.example", verifierDid: verifier };
    for (const invalid of [
      [],
      [pair, pair],
      [{ ...pair, extra: 1 }],
      [{ ...pair, verifierDid: "did:x:bad value" }],
      ...["http://external.test", "https://u:p@host", "https://host?x", "https://host#y"].map((url) => [
        { ...pair, url },
      ]),
    ]) {
      await writeFile(routes, JSON.stringify(invalid));
      expect((await add("--routes", routes)).exitCode).not.toBe(0);
    }
    const both = [pair, { ...pair, verifierDid: "did:web:two.example" }];
    await writeFile(routes, JSON.stringify(both));
    expect((await add("--routes", routes)).stderr).toBe("");
    await writeFile(routes, "[]");
    expect(JSON.parse((await cli("apps")).stdout)[0].destinations).toEqual(both);
    expect((await add("--name", "alias")).exitCode).not.toBe(0);
    expect((await add("--replace-config")).exitCode).toBe(0);
    expect(JSON.parse((await cli("apps")).stdout)[0].destinations).toHaveLength(1);
    const validate = (...args: string[]) => run(["config", "validate", ...args, "--home", home], deps);
    expect((await validate("app")).exitCode).toBe(0);
    const data = await readJson<Record<string, any>>(record);
    data.routes = both;
    await writeFile(record, JSON.stringify(data));
    for (const result of [await validate("app"), await validate(), await cli("apps")])
      expect(result.exitCode).not.toBe(0);
  });

  it("I08–11 refreshes offline, preserves siblings and records only changed files", async () => {
    const { add, cli, downloads, skill, dir, log, record, deps } = await fixture();
    expect((await add()).stdout).toContain(`Installed mpas-proposer-cli at ${skill}`);
    const original = await readFile(skill);
    const mtime = (await stat(skill)).mtimeMs;
    expect(await readdir(dir)).toEqual(["SKILL.md"]);
    expect((await add()).stdout).toContain(`Reused mpas-proposer-cli at ${skill}`);
    expect((await stat(skill)).mtimeMs).toBe(mtime);
    const before = await readFile(record);
    deps.packageVersion = "2.0.0";
    await writeFile(join(dir, "SKILL-old-3.md"), "reserved");
    for (const name of ["SKILL-old.md", "SKILL-old-2.md", "SKILL-old-4.md"]) {
      await writeFile(skill, "edited " + name);
      expect((await add()).stdout).toContain(
        `Previous SKILL.md saved as ${name}.\nUpdated mpas-proposer-cli at ${skill}\nPrevious instructions are no longer active.`,
      );
      expect(await readFile(join(dir, name), "utf8")).toBe("edited " + name);
      expect(await readFile(skill)).toEqual(original);
    }
    await rm(skill);
    expect((await add()).stdout).toContain("Installed mpas-proposer-cli");
    const other = await realpath(await tempDir());
    expect((await cli("add", source, "--skills-dir", other)).exitCode).toBe(0);
    expect(await readFile(record)).toEqual(before);
    expect(downloads).toHaveBeenCalledTimes(3);
    const entries = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(entries.map((e) => e.action)).toEqual([
      "installed",
      "updated",
      "updated",
      "updated",
      "installed",
      "installed",
    ]);
    expect(entries[1]).toEqual({
      timestamp: deps.now().toISOString(),
      action: "updated",
      version: "2.0.0",
      path: skill,
      backup: "SKILL-old.md",
    });
    expect(entries[5].path).toBe(join(other, "mpas-proposer-cli/SKILL.md"));
  });

  it("I12 rejects links and raced backups, rolls back failures, warns on unsafe logs", async () => {
    const { add, skill, dir, log, home, downloads, deps } = await fixture();
    await mkdir(dir, { recursive: true });
    const backup = join(dir, "SKILL-old.md");
    const dangling = join(home, "absent");
    for (const path of [skill, backup]) {
      await symlink(dangling, path);
      const r = await add();
      expect(r.stderr).toContain(path);
      expect(r.stderr).toContain("without symlinks");
      await rm(path);
      await writeFile(skill, "prior");
    }
    expect(downloads).not.toHaveBeenCalled();
    deps.failpoint = (step, path) => {
      if (step === "commit" && path === skill) writeFileSync(backup, "competitor");
    };
    expect((await add()).exitCode).not.toBe(0);
    expect(await readFile(backup, "utf8")).toBe("competitor");
    expect(await readFile(skill, "utf8")).toBe("prior");
    await mkdir(join(home, "proposer"), { recursive: true });
    await symlink(dangling, log);
    deps.failpoint = undefined;
    expect(await add()).toMatchObject({ exitCode: 0, stderr: expect.stringContaining(log) });
    await expect(stat(dangling)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("D01–04 discovers exact definitions without a key and refuses invalid calls before I/O", async () => {
    for (const tools of [[], [tool]]) {
      const { cli, add, app, home, downloads } = await fixture(tools);
      expect((await add()).stderr).toBe("");
      await rm(join(home, "keys/signing-key.json"));
      expect(JSON.parse((await cli("apps")).stdout)[0].applicationDid).toBe(app);
      expect(JSON.parse((await cli("help", app)).stdout)).toEqual(
        tools.map(({ name, description }) => ({ name, description })),
      );
      if (tools.length) expect(JSON.parse((await cli("help", app, "native")).stdout)).toEqual(tool);
      expect((await cli("help", "app")).exitCode).not.toBe(0);
      for (const flags of [
        ["--json", '{"data":1}'],
        ["--json", '{"data":"x","data":"y"}'],
        ["--json", "[]"],
        ["--task-id", "x"],
        ["--url", "https://example.org"],
        ["--verifier-did", "did:web:other.example"],
      ]) {
        expect((await cli("call", app, "native", ...flags)).exitCode).not.toBe(0);
      }
      expect(downloads).toHaveBeenCalledTimes(3);
      expect(await readdir(join(home, "workflows"))).toEqual([]);
    }
  });
});

it("I01 I05 validates the account, role and inherited pair before downloads", async () => {
  const { cli, home, downloads, add, deps, folder } = await fixture();
  const account = join(home, "account.json");
  const data = await readJson<Record<string, any>>(account);
  for (const overrides of [
    { roles: ["verifier"] },
    { actionUrl: undefined },
    { verifierDid: undefined },
    { coordinationUrl: undefined },
  ]) {
    await writeFile(account, JSON.stringify({ ...data, ...overrides }));
    expect((await add()).exitCode).not.toBe(0);
  }
  expect(
    (await run(["proposer", "add", source, "--skills-dir", folder, "--home", join(home, "absent")], deps))
      .exitCode,
  ).not.toBe(0);
  expect(downloads).not.toHaveBeenCalled();
  await writeFile(account, JSON.stringify({ ...data, roles: ["verifier", "proposer"] }));
  expect((await add()).exitCode).toBe(0);
  expect((await cli("add", source)).exitCode).toBe(2);
  expect(downloads).toHaveBeenCalledTimes(3);
});

it("I02 I06 I07 permits a same-name MCP bridge in both installation orders", async () => {
  for (const cliFirst of [true, false]) {
    const { add, cli, home, deps, downloads, record, plugin } = await fixture();
    deps.homedir = await tempDir();
    deps.fetchBytes = async (url) =>
      url.endsWith("/bridge/package.json")
        ? Buffer.from(JSON.stringify({ name: "@fixture/mpas-bridge", version: "1.0.0" }))
        : downloads(url);
    if (cliFirst) expect((await add()).exitCode).toBe(0);
    const bridge = await run(["mcp", "add", source, "--home", home, "--harness", "cursor"], deps);
    expect(bridge.exitCode, bridge.stderr).toBe(0);
    const config = join(home, "mcp-server-configs/app-mcp-bridge-config.json");
    const saved = await readFile(config);
    if (!cliFirst) expect((await add()).exitCode).toBe(0);
    const before = await readJson<Record<string, any>>(record);
    plugin.pluginVersion = "1.0.1";
    expect((await add("--replace-config")).exitCode).toBe(0);
    expect(await readFile(config)).toEqual(saved);
    expect((await readJson<Record<string, any>>(record)).artifactDid).not.toBe(before.artifactDid);
    expect(await readFile(before.plugin.path)).toBeDefined();
    expect((await run(["config", "validate", "app", "--home", home], deps)).exitCode).toBe(0);
    await writeFile(before.snapshot.path, "{}");
    expect((await cli("apps")).exitCode).not.toBe(0);
  }
});

it("I08–12 installs an actual skill upgrade with two apps, without inspecting old log paths", async () => {
  const { cli, add, home, dir, skill, log, record, deps, plugin, downloads } = await fixture();
  expect((await add()).exitCode).toBe(0);
  const first = await readFile(skill);
  const appState = await readFile(record);
  plugin.applicationDid = "did:web:second.example";
  const second = await cli("add", "https://example.org/two", "--skills-dir", join(dir, ".."));
  expect(second.exitCode, second.stderr).toBe(0);
  const prior = await readFile(log, "utf8");
  expect(prior.trim().split("\n")).toHaveLength(1);
  const sourceDir = join(home, "bundles");
  const bundle = join(sourceDir, "mpas-proposer-cli");
  await mkdir(bundle, { recursive: true });
  const updated = Buffer.concat([first, Buffer.from("\nNew instructions.\n")]);
  await writeFile(join(bundle, "SKILL.md"), updated);
  deps.skillsDir = sourceDir;
  deps.packageVersion = "2.0.0";
  const seed = prior + '{"path":"/deleted/agent","action":"installed"}\n';
  await writeFile(log, seed);
  expect((await add()).exitCode).toBe(0);
  expect(await readFile(skill)).toEqual(updated);
  expect(await readFile(join(dir, "SKILL-old.md"))).toEqual(first);
  expect((await readFile(log, "utf8")).startsWith(seed)).toBe(true);
  expect(await readFile(record)).toEqual(appState);
  expect(downloads).toHaveBeenCalledTimes(6);
  await rm(log);
  expect((await add()).stdout).toContain("Reused");
  await expect(stat(log)).rejects.toMatchObject({ code: "ENOENT" });
  const other = join(home, "another harness");
  expect((await cli("add", source, "--skills-dir", other)).exitCode).toBe(0);
  expect(await mode(other)).toBe(0o700);
  expect(await mode(join(other, "mpas-proposer-cli"))).toBe(0o700);
  expect(await readdir(join(home, "skills"))).toEqual([]);
});

it("I12 preserves active bytes and history on backup, application and final-marker failures", async () => {
  const { home, add, skill, record, log, deps, plugin, cli, folder } = await fixture();
  await add();
  await writeFile(skill, "edited");
  const prior = await readFile(record);
  const history = await readFile(log);
  const link = join(home, "linked");
  await mkdir(link);
  await symlink(folder, join(link, "mpas-proposer-cli"));
  const refused = await cli("add", source, "--skills-dir", link, "--replace-config");
  expect(refused.stderr).toContain(link);
  expect(refused.exitCode).not.toBe(0);
  plugin.pluginVersion = "1.0.2";
  for (const stage of ["backup", "commit", "marker"]) {
    let markers = 0;
    deps.failpoint = (step, path) => {
      if (step === stage && (step === "marker" ? ++markers === 2 : path === skill)) throw new Error("injected");
    };
    expect((await add("--replace-config")).exitCode).not.toBe(0);
    expect(await readFile(record)).toEqual(prior);
    expect(await readFile(log)).toEqual(history);
    expect(await readFile(skill, "utf8")).toBe("edited");
    expect(await readdir(join(folder, "mpas-proposer-cli"))).toEqual(["SKILL.md"]);
  }
  deps.failpoint = undefined;
  expect((await add("--replace-config")).exitCode).toBe(0);
});

it("D04 accepts local references across dialects and rejects unsupported or lossy input", async () => {
  const { toolArguments } = await import("../../src/cli/installer/proposer.js");
  for (const dialect of [
    undefined,
    "http://json-schema.org/draft-07/schema#",
    "https://json-schema.org/draft/2020-12/schema",
  ]) {
    const schema = {
      type: "object",
      ...(dialect ? { $schema: dialect } : {}),
      definitions: { word: { type: "string" } },
      properties: { n: { type: "number", default: 12 }, text: { $ref: "#/definitions/word" } },
    };
    const definition = { ...tool, inputSchema: schema };
    expect(await toolArguments(definition, undefined)).toEqual({});
    expect(await toolArguments(definition, '{"text":"☀"}')).toEqual({ text: "☀" });
    for (const value of ['{"n":"2"}', "{} {}", '{"outer":{"a":1,"\\u0061":2}}', "true", "null", '{"n":1e400}']) {
      await expect(toolArguments(definition, value)).rejects.toThrow();
    }
  }
  await expect(
    toolArguments({ ...tool, inputSchema: { type: "object", $ref: "https://invalid.example/schema" } }, "{}"),
  ).rejects.toThrow();
});

it("I02 I03 I04 excludes the executable from pins, rejects insecure and incomplete sources", async () => {
  const { add, cli, home, record, folder, metadata, downloads, deps } = await fixture();
  for (const url of [
    "http://public.example/app",
    "https://user:password@public.example/app",
    "https://host/app?credentials=secret",
  ]) {
    const result = await cli("add", url, "--skills-dir", folder);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).not.toMatch(/password|secret/);
  }
  expect(downloads).not.toHaveBeenCalled();
  for (const suffix of ["plugin.json", "metadata.json", "tools-list.snapshot.json"]) {
    for (const malformed of [true, false]) {
      deps.fetchBytes = async (url) => {
        if (!url.endsWith(suffix)) return downloads(url);
        if (malformed) return Buffer.from('{"broken":');
        throw new Error("fixture unavailable");
      };
      expect((await add()).exitCode).not.toBe(0);
      await expect(stat(record)).rejects.toMatchObject({ code: "ENOENT" });
    }
  }
  deps.fetchBytes = downloads;
  metadata.upstreamCommand = ["executable@sha256:" + "b".repeat(64), "unversioned:latest"];
  const fixed = "https://github.com/org/repo/tree/" + "b".repeat(40) + "/app";
  downloads.mockClear();
  expect((await cli("add", fixed, "--skills-dir", folder)).exitCode).toBe(0);
  expect(downloads).toHaveBeenCalledTimes(3);
  const local = await readJson<Record<string, any>>(record);
  expect(local.upstreamBinding.upstreamDigest).toBeUndefined();
  for (const item of [local.plugin, local.snapshot, local.metadata]) {
    expect(item.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(item.from).toContain("b".repeat(40));
  }
  local.upstreamBinding.upstreamDigest = "sha256:" + "a".repeat(64);
  await writeFile(record, JSON.stringify(local));
  expect((await run(["config", "validate", "app", "--home", home], deps)).exitCode).not.toBe(0);
});

it("I08–11 isolates the selected skills directory for every install mode and target state", async () => {
  for (const operation of ["refresh", "upgrade", "replacement", "second app"]) {
    for (const target of ["absent", "identical", "different"]) {
      const { cli, add, dir, home, deps, downloads, plugin, log, skill } = await fixture();
      const routes = join(home, "routes");
      await writeFile(routes, JSON.stringify([{ url: "https://relay.example", verifierDid: verifier }]));
      expect((await add("--routes", routes)).exitCode).toBe(0);
      const first = await snapshot(dir);
      const priorLog = await readFile(log, "utf8");
      const beforeApp = await snapshot(join(home, "proposer/app"));
      const folder = join(home, "other agent");
      const next = join(folder, "mpas-proposer-cli");
      await mkdir(next, { recursive: true, mode: 0o700 });
      const active = join(next, "SKILL.md");
      const sibling = join(next, "sibling");
      await writeFile(sibling, "keep");
      let bundle = await readFile(skill);
      if (operation === "upgrade") {
        deps.packageVersion = "2.0.0";
        deps.skillsDir = join(home, "new bundle");
        await mkdir(join(deps.skillsDir, "mpas-proposer-cli"), { recursive: true });
        bundle = Buffer.concat([bundle, Buffer.from("\nVersion two\n")]);
        await writeFile(join(deps.skillsDir, "mpas-proposer-cli/SKILL.md"), bundle);
      }
      if (target !== "absent") await writeFile(active, target === "identical" ? bundle : "prior", { mode: 0o640 });
      const second = operation === "second app";
      if (second) plugin.applicationDid = "did:web:second.example";
      const replace = operation === "replacement";
      const args = ["add", second ? "https://example.org/second" : source, "--skills-dir", folder];
      if (replace) args.push("--replace-config");
      const result = await cli(...args);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain(
        target === "different"
          ? `Previous SKILL.md saved as SKILL-old.md.\nUpdated mpas-proposer-cli at ${active}\nPrevious instructions are no longer active.`
          : `${target === "identical" ? "Reused" : "Installed"} mpas-proposer-cli at ${active}`,
      );
      expect(await snapshot(dir)).toEqual(first);
      expect(await readFile(active)).toEqual(bundle);
      expect(await mode(active)).toBe(target === "absent" ? 0o600 : 0o640);
      expect(await readFile(sibling, "utf8")).toBe("keep");
      expect(downloads).toHaveBeenCalledTimes(second || replace ? 6 : 3);
      if (!replace) expect(await snapshot(join(home, "proposer/app"))).toEqual(beforeApp);
      const history = await readFile(log, "utf8");
      expect(history.startsWith(priorLog)).toBe(true);
      if (target === "identical") expect(history).toBe(priorLog);
      else
        expect(JSON.parse(history.slice(priorLog.length))).toEqual({
          action: target === "absent" ? "installed" : "updated",
          path: active,
          timestamp: deps.now().toISOString(),
          version: deps.packageVersion,
          ...(target === "different" ? { backup: "SKILL-old.md" } : {}),
        });
      const backup = join(next, "SKILL-old.md");
      if (target === "different") expect(await readFile(backup, "utf8")).toBe("prior");
      else await expect(stat(backup)).rejects.toMatchObject({ code: "ENOENT" });
    }
  }
});

it("I11 I12 preserves successive numbered backups and warns if the log cannot be opened", async () => {
  const { add, skill, dir, log } = await fixture();
  await add();
  for (const backup of ["SKILL-old.md", "SKILL-old-2.md", "SKILL-old-3.md"]) {
    await writeFile(skill, "before " + backup);
    expect((await add()).stdout).toContain(`Previous SKILL.md saved as ${backup}.`);
    expect(await readFile(join(dir, backup), "utf8")).toBe("before " + backup);
  }
  await rm(log);
  await mkdir(log);
  await writeFile(skill, "edited");
  const result = await add();
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toContain(log);
  expect(result.stdout).toContain("Updated mpas-proposer-cli");
  expect(await readFile(join(dir, "SKILL-old-4.md"), "utf8")).toBe("edited");
});

it("I12 resolves only the operator's directory, including missing children, and pins it through commit", async () => {
  const { cli, folder, home, deps, downloads } = await fixture();
  const link = join(home, "agent");
  const elsewhere = join(home, "elsewhere");
  await mkdir(elsewhere);
  await mkdir(folder);
  await symlink(folder, link);
  const skills = join(link, "missing", "skills");
  const active = join(folder, "missing/skills/mpas-proposer-cli/SKILL.md");
  deps.failpoint = (stage, path) => {
    if (stage === "commit" && path === active) {
      unlinkSync(link);
      symlinkSync(elsewhere, link);
    }
  };
  const installed = await cli("add", source, "--skills-dir", skills);
  expect(installed.exitCode, installed.stderr).toBe(0);
  expect(installed.stdout).toContain(active);
  expect(await readFile(active, "utf8")).toContain("Prime Directive");
  expect(await snapshot(elsewhere)).toEqual({});
  await symlink(folder, join(elsewhere, "mpas-proposer-cli"));
  const refused = await cli("add", source, "--skills-dir", link, "--replace-config");
  expect(refused.exitCode).not.toBe(0);
  expect(refused.stderr).toContain("mpas-proposer-cli");
  expect(downloads).toHaveBeenCalledTimes(3);
});

it("I06 I07 isolates damaged files and repairs only an established application identity", async () => {
  const { add, record, plugin, cli, deps, home, folder, app } = await fixture();
  await add();
  const original = JSON.parse(await readFile(record, "utf8"));
  const other = "did:web:other.example";
  plugin.applicationDid = other;
  expect((await cli("add", "https://example.org/two", "--skills-dir", folder)).exitCode).toBe(0);
  const validate = (...args: string[]) => run(["config", "validate", ...args, "--home", home], deps);
  for (const part of ["snapshot", "plugin"]) {
    const path = original[part].path;
    const prior = await readFile(path);
    if (part === "snapshot") await rm(path);
    else await writeFile(path, "corrupt");
    const list = await cli("apps");
    expect(list.exitCode, list.stderr).toBe(0);
    expect(JSON.parse(list.stdout).map((a: any) => a.applicationDid)).toEqual([other]);
    expect(list.stderr).toContain(path);
    expect(list.stderr).toContain("--replace-config");
    expect((await cli("help", app)).stderr).toContain(path);
    expect((await cli("help", other)).exitCode).toBe(0);
    expect((await validate("two")).exitCode).toBe(0);
    expect((await validate("app")).exitCode).not.toBe(0);
    const all = await validate();
    expect(all.exitCode).not.toBe(0);
    expect(all.stdout).toContain("Proposer CLI two");
    expect(all.stdout).toContain(path);
    plugin.applicationDid = "did:web:wrong.example";
    expect((await add("--replace-config")).exitCode).not.toBe(0);
    plugin.applicationDid = app;
    const repaired = await add("--replace-config");
    expect(repaired.exitCode, repaired.stderr).toBe(0);
    expect(await readFile(path)).toEqual(prior);
    expect((await validate()).exitCode).toBe(0);
  }
  await writeFile(record, "{broken");
  expect((await cli("help", other)).exitCode).toBe(0);
  const refusal = await add("--replace-config");
  expect(refusal.exitCode).not.toBe(0);
  expect(refusal.stderr).toContain("restore");
  expect(await readFile(record, "utf8")).toBe("{broken");
});

it("I07 refuses both sides of a duplicate identity even if the conflicting files are damaged", async () => {
  const { app, add, plugin, cli, home, folder } = await fixture();
  expect((await add()).exitCode).toBe(0);
  plugin.applicationDid = "did:web:second.example";
  expect((await cli("add", "https://example.org/second", "--skills-dir", folder)).exitCode).toBe(0);
  const path = join(home, "proposer/second/install.json");
  const { integrity: _integrity, ...record } = JSON.parse(await readFile(path, "utf8"));
  record.applicationDid = app;
  await writeFile(path, JSON.stringify({ ...record, integrity: computeJsonHash(record).value }));
  await rm(record.snapshot.path);
  for (const result of [
    await cli("apps"),
    await cli("help", app),
    await cli("call", app, tool.name),
    await add("--replace-config"),
  ]) {
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Conflicting installations");
  }
});

it.runIf(process.platform === "darwin")(
  "I12 accepts /tmp without pre-resolving the selected directory",
  async () => {
    const { cli, log } = await fixture();
    const parent = await mkdtemp("/tmp/mpas-skill-test-");
    try {
      const dir = join(parent, "agent-skills");
      const result = await cli("add", source, "--skills-dir", dir);
      expect(result.exitCode, result.stderr).toBe(0);
      const path = await realpath(join(dir, "mpas-proposer-cli/SKILL.md"));
      expect(result.stdout).toContain(path);
      expect(JSON.parse(await readFile(log, "utf8")).path).toBe(path);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  },
);
