// Exercise the package users install. The signature-suite test links the local SDK.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runGenerate } from "../dist/generate.js";

const tarball = process.argv[2] && resolve(process.argv[2]);
const outDir = await mkdtemp(join(tmpdir(), "mpas-generated-"));
const app = join(outDir, "probe");
const cwd = join(app, "bridge");
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const npm = (...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd, stdio: "inherit" });

try {
  await runGenerate({
    appName: "probe", outDir, applicationDid: "did:web:probe.example",
    upstreamCommand: process.execPath,
    upstreamArgs: [fileURLToPath(new URL("./fixtures/mock-mcp-server.mjs", import.meta.url))],
    log: () => {},
  });
  const plugin = await readJson(join(app, "plugin.json"));
  assert.equal(plugin.version, "2");
  const manifest = await readJson(join(cwd, "package.json"));
  const pin = manifest.dependencies["@oma3/mpas"];
  // Only the SDK release check overrides the emitted pin, with the exact archive under review.
  npm("install", "--ignore-scripts", "--no-audit", "--no-fund", ...(tarball ? [tarball] : []));
  const sdk = join(cwd, "node_modules/@oma3/mpas");
  assert((await lstat(sdk)).isDirectory(), "The bridge must install its own SDK");
  const installed = await readJson(join(sdk, "package.json"));
  assert.equal(installed.name, "@oma3/mpas");
  if (tarball) {
    const lock = await readJson(join(cwd, "package-lock.json"));
    const digest = createHash("sha512").update(await readFile(tarball)).digest("base64");
    assert.equal(lock.packages["node_modules/@oma3/mpas"].integrity, `sha512-${digest}`);
  } else {
    assert.equal(installed.version, pin);
  }
  npm("run", "build");

  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  await writeFile(join(app, "key.json"), JSON.stringify(key), { mode: 0o600 });
  const config = join(app, "config.json");
  await writeFile(config, JSON.stringify({
    plugin: "plugin.json", agent: { keyFile: "key.json" }, adapter: { url: "https://adapter.invalid" },
  }));
  const { createBridgeFromConfig } = await import(pathToFileURL(join(cwd, "dist/index.js")));
  const bridge = await createBridgeFromConfig(config);
  try {
    await bridge.start();
    const server = await bridge.buildMcpServer();
    const listed = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    assert.deepEqual(listed.result.tools.map(tool => tool.name), ["create_issue", "delete_branch", "merge_pull_request"]);
    console.log(`Plugin v${plugin.version} loaded with SDK ${installed.version} (${tarball ?? "published pin"}), tools/list passed.`);
  } finally {
    await bridge.shutdown();
  }
} finally {
  await rm(outDir, { recursive: true, force: true });
}
