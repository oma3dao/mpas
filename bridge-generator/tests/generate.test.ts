import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GenerateError, runGenerate, type GenerateOptions } from "../src/generate.js";

const mockServer = fileURLToPath(new URL("./fixtures/mock-mcp-server.mjs", import.meta.url));

async function generate(overrides: Partial<GenerateOptions> = {}): Promise<string> {
  const outDir = overrides.outDir ?? (await mkdtemp(join(tmpdir(), "bridge-gen-")));
  await runGenerate({
    appName: "mockapp",
    outDir,
    upstreamCommand: "node",
    upstreamArgs: [mockServer],
    capturedAt: "2026-07-18T00:00:00.000Z",
    log: () => {},
    ...overrides,
  });
  return join(outDir, overrides.appName ?? "mockapp");
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

describe("runGenerate", () => {
  it("writes the full applications/<name>/ layout (spec §3.1)", async () => {
    const appDir = await generate();

    expect((await readdir(appDir)).sort()).toEqual([
      "CHANGELOG.md",
      "bridge",
      "build-artifacts",
      "harness-config.json",
      "plugin.json",
      "registry-entry.json",
    ]);
    expect((await readdir(join(appDir, "build-artifacts"))).sort()).toEqual([
      "classification.json",
      "metadata.json",
      "plugin-review.txt",
      "tools-list.snapshot.json",
    ]);
    expect((await readdir(join(appDir, "bridge"))).sort()).toEqual(["README.md", "package.json", "src", "tsconfig.json"]);
    expect((await readdir(join(appDir, "bridge", "src"))).sort()).toEqual([
      "index.ts",
      "sqlite-workflow-store.ts",
      "tools.json",
    ]);
  });

  it("keeps the bridge runtime small and writes the verbatim tool surface separately", async () => {
    const appDir = await generate();
    const bridgeSource = await readFile(join(appDir, "bridge", "src", "index.ts"), "utf8");
    const tools = await readJson<Array<Record<string, unknown>>>(join(appDir, "bridge", "src", "tools.json"));
    const bridgePackage = await readJson<{
      license: string;
      scripts: { build: string };
      dependencies: Record<string, string>;
    }>(join(appDir, "bridge", "package.json"));

    expect(bridgeSource).toContain('new URL("./tools.json", import.meta.url)');
    expect(bridgeSource).not.toContain('"name": "create_issue"');
    expect(tools.map((tool) => tool.name)).toEqual(["create_issue", "delete_branch", "merge_pull_request"]);
    expect(tools[0]).toMatchObject({
      title: "Create Issue",
      outputSchema: { type: "object" },
      annotations: { destructiveHint: false },
      _meta: { "example.test/category": "issues" },
    });
    expect(bridgePackage.license).toBe("Apache-2.0");
    expect(bridgePackage.scripts.build).toContain("copyFileSync('src/tools.json', 'dist/tools.json')");
    const sdkVersion = bridgePackage.dependencies["@oma3/mpas"];
    expect(sdkVersion).toBe("0.1.0-alpha.17");
    expect(await readFile(join(appDir, "bridge", "README.md"), "utf8")).toContain(sdkVersion);
    expect(bridgePackage.dependencies["@modelcontextprotocol/server"]).toBe("2.0.0");
    expect(bridgePackage.dependencies["@modelcontextprotocol/sdk"]).toBeUndefined();
  });

  it("snapshot, classification, and plugin agree on the tool surface", async () => {
    const appDir = await generate();

    const snapshot = await readJson<{ tools: Array<{ name: string }>; toolSurface: { value: string } }>(
      join(appDir, "build-artifacts", "tools-list.snapshot.json"),
    );
    const classification = await readJson<{ operations: Record<string, { impact: string }> }>(
      join(appDir, "build-artifacts", "classification.json"),
    );
    const plugin = await readJson<{ version: string; operations: Record<string, { impact: string }> }>(join(appDir, "plugin.json"));

    const names = ["create_issue", "delete_branch", "merge_pull_request"];
    expect(plugin.version).toBe("2");
    expect(snapshot.tools.map((tool) => tool.name)).toEqual(names);
    expect(Object.keys(classification.operations)).toEqual(names);
    expect(Object.keys(plugin.operations)).toEqual(names);
    expect(plugin.operations.delete_branch.impact).toBe("critical");
  });

  it("registry entry pins the plugin artifactDid and upstream toolSurface (spec §3.6)", async () => {
    const appDir = await generate();

    const entry = await readJson<{
      native: boolean;
      protocol: string;
      status: string;
      upstream: { name: string; protocolVersion: string; toolSurface: { alg: string; value: string } };
      plugin: { artifactDid: string };
    }>(join(appDir, "registry-entry.json"));
    const snapshot = await readJson<{ toolSurface: { value: string } }>(
      join(appDir, "build-artifacts", "tools-list.snapshot.json"),
    );

    expect(entry.native).toBe(false);
    expect(entry.protocol).toBe("mcp");
    expect(entry.status).toBe("beta");
    expect(entry.upstream.protocolVersion).toBe("2024-11-05");
    expect(entry.upstream.toolSurface.value).toBe(snapshot.toolSurface.value);
    expect(entry.plugin.artifactDid).toMatch(/^did:artifact:baf/);
  });

  it("is deterministic except for metadata.json (spec §4)", async () => {
    const appDir = await generate();
    const before = await readAllFiles(appDir);

    await generate({ outDir: join(appDir, ".."), capturedAt: "2027-01-01T00:00:00.000Z" });
    const after = await readAllFiles(appDir);

    for (const [file, contents] of Object.entries(before)) {
      if (file.endsWith("plugin-review.txt")) continue; // Reports compare against the previous generation.
      if (file.endsWith("metadata.json")) {
        expect(after[file]).not.toBe(contents);
      } else {
        expect(after[file], `expected ${file} to be byte-stable`).toBe(contents);
      }
    }
  });

  it("never overwrites CHANGELOG.md and respects .generator-keep (spec §5)", async () => {
    const appDir = await generate();
    await writeFile(join(appDir, "CHANGELOG.md"), "# my notes\n");
    await writeFile(join(appDir, ".generator-keep"), "bridge/README.md\n");
    await writeFile(join(appDir, "bridge", "README.md"), "hand-edited\n");

    await generate({ outDir: join(appDir, "..") });

    expect(await readFile(join(appDir, "CHANGELOG.md"), "utf8")).toBe("# my notes\n");
    expect(await readFile(join(appDir, "bridge", "README.md"), "utf8")).toBe("hand-edited\n");
  });

  it("preserves reviewed classification entries and harness deviations across regeneration (spec §5)", async () => {
    const appDir = await generate();

    // Manual review: change an impact, mark reviewed, flip draft off.
    const classificationPath = join(appDir, "build-artifacts", "classification.json");
    const classification = await readJson<{
      draft: boolean;
      operations: Record<string, { impact: string; rationale: string }>;
    }>(classificationPath);
    classification.operations.create_issue = { impact: "high", rationale: "reviewed: externally visible" };
    classification.draft = false;
    await writeFile(classificationPath, `${JSON.stringify(classification, null, 2)}\n`);

    // Manual harness edit.
    const harnessPath = join(appDir, "harness-config.json");
    const harness = await readJson<{ intentionalDeviations: { wrappedSchemas: string[] } }>(harnessPath);
    harness.intentionalDeviations.wrappedSchemas = ["create_issue"];
    await writeFile(harnessPath, `${JSON.stringify(harness, null, 2)}\n`);

    await generate({ outDir: join(appDir, "..") });

    const mergedClassification = await readJson<typeof classification>(classificationPath);
    expect(mergedClassification.operations.create_issue).toEqual({
      impact: "high",
      rationale: "reviewed: externally visible",
    });
    expect(mergedClassification.draft).toBe(false);

    // Classification is advisory: it does not overwrite the plugin's own impact.
    const plugin = await readJson<{ operations: Record<string, { impact: string }> }>(join(appDir, "plugin.json"));
    expect(plugin.operations.create_issue.impact).toBe("medium");

    const mergedHarness = await readJson<typeof harness>(harnessPath);
    expect(mergedHarness.intentionalDeviations.wrappedSchemas).toEqual(["create_issue"]);
  });

  it("preserves manual plugin edits (impact, DIDs, credentialRequirements) across regeneration (spec §5)", async () => {
    const appDir = await generate();

    const pluginPath = join(appDir, "plugin.json");
    const plugin = await readJson<{
      pluginDid: string;
      publisherDid: string;
      applicationDid: string;
      credentialRequirements: unknown[];
      operations: Record<string, { impact: string; governedByDefault?: boolean }>;
    }>(pluginPath);
    plugin.pluginDid = "did:web:plugins.wivity.example:github";
    plugin.publisherDid = "did:web:wivity.example";
    plugin.applicationDid = "did:web:github.example";
    plugin.credentialRequirements = [{
      type: "MembershipCredential",
      expectedAuthority: ["membership.review"],
      refreshScope: "offline_access",
    }];
    plugin.operations.create_issue.impact = "high";
    plugin.operations.merge_pull_request.governedByDefault = false;
    await writeFile(pluginPath, `${JSON.stringify(plugin, null, 2)}\n`);

    await generate({ outDir: join(appDir, "..") });

    const regenerated = await readJson<typeof plugin>(pluginPath);
    expect(regenerated.pluginDid).toBe("did:web:plugins.wivity.example:github");
    expect(regenerated.publisherDid).toBe("did:web:wivity.example");
    expect(regenerated.applicationDid).toBe("did:web:github.example");
    expect(regenerated.credentialRequirements).toEqual([{
      type: "MembershipCredential",
      expectedAuthority: ["membership.review"],
      refreshScope: "offline_access",
    }]);
    expect(regenerated.operations.create_issue.impact).toBe("high");
    expect(regenerated.operations.merge_pull_request.governedByDefault).toBe(false);
    expect(regenerated.operations.create_issue.governedByDefault).toBeUndefined();
    // --application-did still wins over the preserved value when given.
    await generate({ outDir: join(appDir, ".."), applicationDid: "did:web:override.example" });
    expect((await readJson<typeof plugin>(pluginPath)).applicationDid).toBe("did:web:override.example");
  });

  it.each([
    ["legacy authority", [{ type: "oauthToken", requiredCapabilities: ["repo.write"] }]],
    ["mixed authority", [{ type: "oauthToken", expectedAuthority: ["repo.write"], requiredCapabilities: ["repo.write"] }]],
    ["unknown key", [{ type: "oauthToken", expectedAuthority: ["repo.write"], authorityHint: "write" }]],
    ["provider scopes", [{ type: "oauthToken", scopes: ["repo"] }]],
  ])("rejects preserved plugin credential requirements with %s", async (_label, credentialRequirements) => {
    const appDir = await generate();
    const pluginPath = join(appDir, "plugin.json");
    const plugin = await readJson<{ credentialRequirements: unknown[] }>(pluginPath);
    plugin.credentialRequirements = credentialRequirements;
    await writeFile(pluginPath, `${JSON.stringify(plugin, null, 2)}\n`);

    await expect(generate({ outDir: join(appDir, "..") })).rejects.toThrow(/credentialRequirements/);
  });

  it("applies --application-did and org config to plugin and registry entry", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "bridge-gen-org-"));
    const orgConfigPath = join(outDir, "org.json");
    await writeFile(
      orgConfigPath,
      JSON.stringify({
        publisher: { name: "Wivity", githubOrg: "wivity", publisherDid: "did:web:wivity.example" },
        application: {
          name: "Mock App",
          description: "MPAS-protected mock application.",
          applicationDid: "did:web:mock.example",
          website: "https://mock.example",
        },
      }),
    );

    const appDir = await generate({ outDir, orgConfigPath });

    const plugin = await readJson<{ applicationDid: string }>(join(appDir, "plugin.json"));
    expect(plugin.applicationDid).toBe("did:web:mock.example");

    const entry = await readJson<{ application: { name: string }; publisher: { githubOrg: string } }>(
      join(appDir, "registry-entry.json"),
    );
    expect(entry.application.name).toBe("Mock App");
    expect(entry.publisher.githubOrg).toBe("wivity");
  });

  it("rejects invalid app names", async () => {
    await expect(generate({ appName: "Bad Name!" })).rejects.toBeInstanceOf(GenerateError);
  });

  it("rejects a missing org config and corrupt previous plugin.json", async () => {
    await expect(generate({ orgConfigPath: join(tmpdir(), "missing-org.json") })).rejects.toBeInstanceOf(GenerateError);

    const appDir = await generate();
    await writeFile(join(appDir, "plugin.json"), "{ not-json");
    await expect(generate({ outDir: join(appDir, "..") })).rejects.toThrow(/Unable to parse existing/);
  });
});

describe("regeneration plugin membership (spec §5: old snapshot − old plugin = intentional pass-through)", () => {
  const discoverTools = (names: string[]) => async (command: string, args: string[]) => ({
    command,
    args,
    serverName: "fake-upstream",
    serverVersion: "1.0.0",
    protocolVersion: "2024-11-05",
    tools: names.map((name) => ({ name, description: `${name} tool`, inputSchema: { type: "object" as const } })),
  });

  async function pluginOperations(appDir: string): Promise<string[]> {
    const plugin = await readJson<{ operations: Record<string, unknown> }>(join(appDir, "plugin.json"));
    return Object.keys(plugin.operations);
  }

  async function removeFromPlugin(appDir: string, name: string): Promise<void> {
    const pluginPath = join(appDir, "plugin.json");
    const plugin = await readJson<{ operations: Record<string, unknown> }>(pluginPath);
    delete plugin.operations[name];
    await writeFile(pluginPath, `${JSON.stringify(plugin, null, 2)}\n`);
  }

  it("first generate includes every discovered tool; regen honors removals and surfaces new tools", async () => {
    const appDir = await generate({ discover: discoverTools(["a", "b", "c"]) });
    expect(await pluginOperations(appDir)).toEqual(["a", "b", "c"]);

    // Reviewer removes c from the plugin (intentional pass-through).
    await removeFromPlugin(appDir, "c");

    // Regen against an unchanged upstream: c stays out.
    await generate({ outDir: join(appDir, ".."), discover: discoverTools(["a", "b", "c"]) });
    expect(await pluginOperations(appDir)).toEqual(["a", "b"]);

    // Upstream adds d: it appears as a governed candidate; c still stays out.
    await generate({ outDir: join(appDir, ".."), discover: discoverTools(["a", "b", "c", "d"]) });
    expect(await pluginOperations(appDir)).toEqual(["a", "b", "d"]);

    // Upstream removes b: it drops from the plugin; prior decisions hold.
    await generate({ outDir: join(appDir, ".."), discover: discoverTools(["a", "c", "d"]) });
    expect(await pluginOperations(appDir)).toEqual(["a", "d"]);
  });

  it("membership does not depend on classification.json", async () => {
    const appDir = await generate({ discover: discoverTools(["a", "b"]) });
    await removeFromPlugin(appDir, "b");
    // classification.json still lists b (it describes the upstream surface, not the governed set).
    const classification = await readJson<{ operations: Record<string, unknown> }>(
      join(appDir, "build-artifacts", "classification.json"),
    );
    expect(Object.keys(classification.operations)).toEqual(["a", "b"]);

    await generate({ outDir: join(appDir, ".."), discover: discoverTools(["a", "b"]) });
    expect(await pluginOperations(appDir)).toEqual(["a"]);
  });

  it("reports governance edits against the previous generation", async () => {
    const appDir = await generate({ discover: discoverTools(["a", "b", "c"]) });
    const pluginPath = join(appDir, "plugin.json");
    const plugin = await readJson<{ operations: Record<string, { governedByDefault?: boolean }> }>(pluginPath);
    plugin.operations.a.governedByDefault = false;
    delete plugin.operations.b;
    await writeFile(pluginPath, JSON.stringify(plugin));
    await generate({ outDir: join(appDir, ".."), discover: discoverTools(["a", "b", "c"]) });
    const report = await readFile(join(appDir, "build-artifacts", "plugin-review.txt"), "utf8");
    expect(report).toContain("No longer governed by default: a");
    expect(report).toContain("No longer governed by default: b");
  });

  it("does not report reordered JSON object keys as a changed tool", async () => {
    const base = await discoverTools(["a"])("node", []);
    const first = { name: "a", inputSchema: { type: "object" as const, properties: { value: { type: "string", title: "Value" } } } };
    const reordered = { inputSchema: { properties: { value: { title: "Value", type: "string" } }, type: "object" as const }, name: "a" };
    const appDir = await generate({ discover: async () => ({ ...base, tools: [first] }) });
    await generate({ outDir: join(appDir, ".."), discover: async () => ({ ...base, tools: [reordered] }) });
    const report = await readFile(join(appDir, "build-artifacts", "plugin-review.txt"), "utf8");
    expect(report).not.toContain("Changed tool definition:");
  });

  it("reports invalid preserved references and retains the comparison baseline until corrected", async () => {
    const discover = (parameter: string) => async (command: string, args: string[]) => ({
      ...await discoverTools(["a"])(command, args),
      tools: [{ name: "a", inputSchema: { type: "object" as const, additionalProperties: false, properties: { [parameter]: { type: "string" } } } }],
    });
    const appDir = await generate({ discover: discover("old") });
    const snapshotPath = join(appDir, "build-artifacts", "tools-list.snapshot.json");
    const originalSnapshot = await readFile(snapshotPath, "utf8");
    const pluginPath = join(appDir, "plugin.json");
    const plugin = await readJson<{ operations: Record<string, { display: { interpolatedTitle?: string } }> }>(pluginPath);
    plugin.operations.a.display.interpolatedTitle = "Act on {/arguments/old}";
    await writeFile(pluginPath, JSON.stringify(plugin));
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(generate({ outDir: join(appDir, ".."), discover: discover("new") })).rejects.toThrow(/Generated plugin needs correction/);
      const report = await readFile(join(appDir, "build-artifacts", "plugin-review.txt"), "utf8");
      expect(report).toContain("Changed tool definition: a");
      expect(report).toContain("/arguments/old");
      expect(await readFile(snapshotPath, "utf8")).toBe(originalSnapshot);
      const written = await readJson<typeof plugin>(pluginPath);
      expect(written.operations.a.display.interpolatedTitle).toBe("Act on {/arguments/old}");
    }
  });

  it("without a previous snapshot, treats the existing plugin as authoritative and warns", async () => {
    const appDir = await generate({ discover: discoverTools(["a", "b", "c"]) });
    await removeFromPlugin(appDir, "c");
    await rm(join(appDir, "build-artifacts", "tools-list.snapshot.json"));

    const logs: string[] = [];
    await generate({
      outDir: join(appDir, ".."),
      discover: discoverTools(["a", "b", "c", "d"]),
      log: (message) => logs.push(message),
    });

    // c and d are indistinguishable (new vs. reviewed-out) — neither is added.
    expect(await pluginOperations(appDir)).toEqual(["a", "b"]);
    expect(logs.join("\n")).toContain("c, d");

    // The regen rewrote the snapshot, so the next run classifies e as new.
    await generate({ outDir: join(appDir, ".."), discover: discoverTools(["a", "b", "c", "e"]) });
    expect(await pluginOperations(appDir)).toEqual(["a", "b", "e"]);
  });
});

async function readAllFiles(dir: string, prefix = ""): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const relative = join(prefix, entry.name);
    if (entry.isDirectory()) {
      Object.assign(result, await readAllFiles(join(dir, entry.name), relative));
    } else {
      result[relative] = await readFile(join(dir, entry.name), "utf8");
    }
  }
  return result;
}
