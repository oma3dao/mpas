import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  loadPlugin, presentOperation, validateOperationDisplay, validatePayloadAgainstPlugin,
  type PluginOperationDescriptor,
} from "../../src/index.js";

const schema = {
  type: "object",
  required: ["name", "arguments"],
  additionalProperties: false,
  properties: {
    name: { const: "merge_pull_request" },
    arguments: {
      type: "object",
      additionalProperties: false,
      properties: {
        owner: { type: "string", title: "Repository owner" },
        repo: { type: "string" },
        pullNumber: { type: "integer", title: "Pull request" },
        baseRef: { type: "string", description: "Branch that receives the changes." },
        flag: { type: "boolean" },
        mergeMethod: { type: "string", enum: ["merge", "squash"] },
        when: { type: "string", format: "date-time" },
      },
    },
  },
};

function operation(display: PluginOperationDescriptor["display"]): PluginOperationDescriptor {
  return { description: "Merge a pull request.", executionPayloadSchema: schema, ...(display ? { display } : {}) };
}

const payload = {
  name: "merge_pull_request",
  arguments: { owner: "acme", repo: "demo", pullNumber: 12, baseRef: "main", flag: false, mergeMethod: "squash", extra: true, when: "2026-11-03T02:00:00Z" },
};

describe("presentation path analysis", () => {
  function descriptor(executionPayloadSchema: Record<string, unknown>, ...paths: string[]): PluginOperationDescriptor {
    return { executionPayloadSchema, display: { title: "Review", fields: paths.map(path => ({ path })) } };
  }

  async function load(descriptor: PluginOperationDescriptor) {
    const directory = await mkdtemp(join(tmpdir(), "mpas-presentation-"));
    try {
      const path = join(directory, "plugin.json");
      await writeFile(path, JSON.stringify(pluginDocument("2", descriptor)));
      return await loadPlugin(path);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  function impossible(descriptor: PluginOperationDescriptor) {
    return validateOperationDisplay("merge_pull_request", descriptor)
      .filter(diagnostic => diagnostic.code === "impossible-path").map(diagnostic => diagnostic.pointer);
  }

  const ref = (name: string | number) => ({ $ref: `#/$defs/${name}` });

  it("visits a doubled 24-level reference DAG linearly and still detects impossible paths", async () => {
    const defs: Record<string, unknown> = {
      24: { type: "object", properties: { value: { type: "string" } }, additionalProperties: false },
    };
    for (let i = 0; i < 24; i++) defs[i] = { allOf: [ref(i + 1), ref(i + 1)] };
    let reads = 0;
    const schema = {
      ...ref(0),
      get $defs() {
        // Stop a regression before it can expand millions of branches.
        if (++reads > 120) throw new Error("Repeated expansion of shared $ref targets");
        return defs;
      },
    };
    expect(impossible(descriptor(schema, "/value", "/typo"))).toEqual(["/typo"]);
    expect(reads).toBeGreaterThan(0);
    expect((await load(descriptor(schema, "/value"))).ok).toBe(true);
  });

  it("distinguishes the same target at different positions within one pointer", () => {
    const schema = {
      $defs: { scalar: { type: "string" } },
      anyOf: [ref("scalar"), { type: "object", properties: { name: ref("scalar") } }],
    };
    expect(impossible(descriptor(schema, "/name", "/name/extra"))).toEqual(["/name/extra"]);
  });

  it("does not reuse a cycle-dependent result in an independent branch", () => {
    const schema = {
      $defs: { a: { allOf: [ref("b"), { type: "string" }] }, b: ref("a") },
      anyOf: [ref("a"), ref("b")],
    };
    // Inside a, b encounters a cycle. Starting at b, a's type rules the path out.
    expect(impossible(descriptor(schema, "/child"))).toEqual(["/child"]);
    expect(impossible(descriptor({ $ref: "#" }, "/child"))).toEqual([]);
    const recursive = { type: "object", properties: { next: { $ref: "#" }, value: true }, additionalProperties: false };
    expect(impossible(descriptor(recursive, "/next/next/value", "/next/next/typo"))).toEqual(["/next/next/typo"]);
  });

  it("stops at the work budget without rejecting the plugin or skipping the next pointer", async () => {
    let reads = 0;
    const defs: Record<string, unknown> = {
      get leaf() { reads++; return true; },
      wide: { allOf: Array.from({ length: 256 }, () => ref("leaf")) },
      32: { type: "string" },
    };
    for (let i = 0; i < 32; i++) {
      defs[i] = { allOf: [ref("wide"), { type: "object", properties: { next: ref(i + 1) } }] };
    }
    const schema = { $defs: defs, type: "object", properties: { deep: ref(0) }, additionalProperties: false };
    const path = "/deep" + "/next".repeat(32) + "/extra";
    // Without a budget this traverses 8,192 leaf references and reaches the scalar.
    expect(impossible(descriptor(schema, path, "/typo"))).toEqual(["/typo"]);
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThanOrEqual(4096);
    expect((await load(descriptor(schema, path))).ok).toBe(true);
  });

  it("bounds deep acyclic proofs even when the document itself is shallow", async () => {
    const defs: Record<string, unknown> = {
      1000: { type: "object", properties: { name: { description: "Operation" } }, additionalProperties: false },
    };
    for (let i = 0; i < 1000; i++) defs[i] = ref(i + 1);
    const loaded = await load(descriptor({ $defs: defs, ...ref(0) }, "/name", "/extra"));
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      // Linear annotation lookup can still find the field description.
      expect(loaded.displayDiagnostics.map(d => d.pointer)).not.toContain("/name");
    }
  });

  it("keeps pattern matches inconclusive and leaves payload validation to the schema", async () => {
    const schema = {
      type: "object",
      patternProperties: { "^foo$": {
        type: "object", properties: { bar: { type: "string" } }, required: ["bar"],
      } },
      additionalProperties: { type: "string" },
    };
    const op = descriptor(schema, "/foo/bar");
    op.display!.links = [{ title: "View", urlTemplate: "https://example.com/{bar}", variables: { bar: "/foo/bar" } }];
    const loaded = await load(op);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const valid = { name: "merge_pull_request", foo: { bar: "hello" } };
    expect(validatePayloadAgainstPlugin(valid, loaded.plugin).ok).toBe(true);
    for (const payload of [{ ...valid, foo: { bar: 1 } }, { ...valid, other: { bar: "hello" } }]) {
      expect(validatePayloadAgainstPlugin(payload, loaded.plugin)).toMatchObject({
        ok: false, error: { code: "PAYLOAD_SCHEMA_INVALID" },
      });
    }
    expect(impossible(descriptor({ ...schema, patternProperties: {} }, "/foo/bar"))).toEqual(["/foo/bar"]);
    expect(impossible(descriptor({ ...schema, properties: { foo: false } }, "/foo/bar"))).toEqual(["/foo/bar"]);
  });
});

describe("plugin display", () => {
  it("distinguishes invalid descriptors from resource overruns with exact limits", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mpas-plugin-"));
    const path = join(directory, "limits.json");
    await writeFile(path, JSON.stringify(pluginDocument("2", operation({ title: "é".repeat(1025), fields: [] }))));
    expect(await loadPlugin(path)).toMatchObject({ ok: false, error: {
      code: "PLUGIN_RESOURCE_EXCEEDED", details: { resource: "text-length", actual: 2050, limit: 2048 },
    } });
    await writeFile(path, JSON.stringify(pluginDocument("2", operation({ title: "Test", fields: [{ path: "/arguments/flag", format: "enum" }] }))));
    expect(await loadPlugin(path)).toMatchObject({ ok: false, error: { code: "PLUGIN_SCHEMA_INVALID" } });
  });
  it("loads a version 1 plugin and rejects display on version 1", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mpas-plugin-"));
    const legacy = pluginDocument("1", { description: "Merge a pull request.", executionPayloadSchema: schema });
    const legacyPath = join(directory, "v1.json");
    await writeFile(legacyPath, JSON.stringify(legacy));
    const loaded = await loadPlugin(legacyPath);
    expect(loaded.ok).toBe(true);

    const withDisplay = pluginDocument("1", operation({ title: "Merge pull request", fields: [] }));
    const displayPath = join(directory, "v1-display.json");
    await writeFile(displayPath, JSON.stringify(withDisplay));
    const rejected = await loadPlugin(displayPath);
    expect(rejected.ok).toBe(false);
  });

  it("accepts governedByDefault only as a boolean on version 2", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mpas-plugin-"));
    const cases: Array<[string, "1" | "2", unknown, boolean]> = [
      ["v2-false", "2", false, true],
      ["v2-true", "2", true, true],
      ["v2-string", "2", "no", false],
      ["v1-false", "1", false, false],
    ];
    for (const [name, version, governedByDefault, ok] of cases) {
      const path = join(directory, `${name}.json`);
      await writeFile(path, JSON.stringify(pluginDocument(version, {
        description: "Merge a pull request.",
        executionPayloadSchema: schema,
        governedByDefault,
      } as unknown as PluginOperationDescriptor)));
      const loaded = await loadPlugin(path);
      expect(loaded.ok, name).toBe(ok);
      if (ok && loaded.ok) {
        expect(loaded.plugin.operations.merge_pull_request?.governedByDefault).toBe(governedByDefault);
      }
    }
  });

  it("accepts a version 2 plugin and reports missing explanations without failing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mpas-plugin-"));
    const path = join(directory, "v2.json");
    await writeFile(path, JSON.stringify(pluginDocument("2", operation({
      title: "Merge pull request",
      fields: [{ path: "/arguments/repo" }, { path: "/arguments/mergeMethod", format: "enum", params: { values: [{ value: "squash", title: "squash" }] } }],
    }))));
    const loaded = await loadPlugin(path);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.displayDiagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "enum-mismatch",
      "missing-explanation",
      "missing-explanation",
      "missing-explanation",
    ]);
  });

  it("rejects a path the schema cannot contain", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mpas-plugin-"));
    const path = join(directory, "typo.json");
    await writeFile(path, JSON.stringify(pluginDocument("2", operation({
      title: "Merge pull request",
      fields: [{ path: "/arguments/pullNubmer", title: "Pull request" }],
    }))));
    const loaded = await loadPlugin(path);
    expect(loaded.ok).toBe(false);
    if (loaded.ok) return;
    expect(loaded.error.message).toContain("/arguments/pullNubmer");
  });

  it("presents exact values, enum titles, and the uncovered remainder", () => {
    const presented = presentOperation("merge_pull_request", operation({
      title: "Merge pull request",
      description: "Check the proposed changes.",
      interpolatedTitle: "Merge PR {/arguments/pullNumber} into {/arguments/baseRef}",
      fields: [
        { path: "/arguments/pullNumber", title: "Pull request" },
        { path: "/arguments/baseRef", title: "Target branch" },
        { path: "/arguments/flag", title: "Flag" },
        { path: "/arguments/missing", title: "Optional" },
        { path: "/arguments/mergeMethod", title: "Merge method", format: "enum", params: { values: [
          { value: "squash", title: "Squash" },
          { value: 1, title: "One" },
        ] } },
        { path: "/arguments/when", title: "When", format: "date", params: { type: "date-time" } },
      ],
      links: [{
        title: "View pull request",
        urlTemplate: "https://github.com/{owner}/{repo}/pull/{pullNumber}",
        variables: { owner: "/arguments/owner", repo: "/arguments/repo", pullNumber: "/arguments/pullNumber" },
      }],
    }), payload);

    expect(presented.interpolatedTitle).toBe("Merge PR 12 into main");
    expect(presented.fields.find((field) => field.path === "/arguments/flag")).toMatchObject({ value: false, text: "false", state: "value" });
    expect(presented.fields.find((field) => field.path === "/arguments/missing")).toMatchObject({ state: "missing", text: "Not provided" });
    expect(presented.fields.find((field) => field.path === "/arguments/mergeMethod")).toMatchObject({ text: "Squash", value: "squash" });
    expect(presented.fields.find((field) => field.path === "/arguments/when")?.text).toBe("2026-11-03T02:00:00Z");
    expect(presented.links[0]).toMatchObject({ enabled: true, url: "https://github.com/acme/demo/pull/12" });
    expect(presented.additionalParameters.map((entry) => entry.pointer)).toEqual([
      "/arguments/extra",
      "/arguments/owner",
      "/arguments/repo",
      "/name",
    ]);
  });

  it("drops an interpolated sentence when a referenced value is missing and blocks link injection", () => {
    const presented = presentOperation("merge_pull_request", operation({
      title: "Merge pull request",
      interpolatedTitle: "Merge PR {/arguments/pullNumber} by {/arguments/owner}",
      fields: [
        { path: "/arguments/pullNumber", title: "Pull request" },
        { path: "/arguments/owner", title: "Owner" },
      ],
      links: [{
        title: "View pull request",
        urlTemplate: "https://github.com/{owner}/{repo}/pull/{pullNumber}",
        variables: { owner: "/arguments/owner", repo: "/arguments/repo", pullNumber: "/arguments/pullNumber" },
      }],
    }), { name: "merge_pull_request", arguments: { owner: "..", repo: "demo" } });

    expect(presented.interpolatedTitle).toBeUndefined();
    expect(presented.links[0]).toMatchObject({ enabled: false });
  });

  it("distinguishes numeric and string enum values", () => {
    const presented = presentOperation("merge_pull_request", operation({
      title: "Merge pull request",
      fields: [{ path: "/arguments/pullNumber", format: "enum", params: { values: [{ value: "12", title: "Twelve" }, { value: 12, title: "Twelve number" }] } }],
    }), payload);
    expect(presented.fields[0]).toMatchObject({ value: 12, text: "Twelve number" });
  });
});

function pluginDocument(version: "1" | "2", descriptor: PluginOperationDescriptor) {
  return {
    version,
    type: "MpasApplicationPlugin",
    pluginDid: "did:web:plugins.example.com:github-pr",
    pluginVersion: "1.0.0",
    publisherDid: "did:web:plugins.example.com",
    applicationDid: "did:web:github-adapter.example.com",
    executionProfile: { id: "did:web:profiles.oma3.org:mcp", format: "mcp.toolsCall", protocolVersion: "2024-11-05" },
    operations: { merge_pull_request: descriptor },
  };
}
