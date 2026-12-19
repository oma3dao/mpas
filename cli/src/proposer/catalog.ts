import { createHash } from "node:crypto";
import { lstat, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeJsonHash,
  computeToolSurfaceHash,
  loadPlugin,
  strictJsonParse,
  upstreamDigestFromArgs,
  type Did,
  type UpstreamBinding,
} from "@oma3/mpas";
import { computeArtifactDid } from "../adapter/config-loader.js";
import { exists, type Account, type HomePaths } from "../cli/installer/account.js";
import type { InstallerContext } from "../cli/installer/context.js";
import { InstallerError } from "../cli/installer/errors.js";
import {
  checkApplicationName,
  parseSourceUrl,
  sourceFile,
  type ApplicationSource,
} from "../cli/installer/source.js";
import type { FileChange } from "../cli/installer/txn.js";
import { parseDid } from "../cli/installer/values.js";

export interface Destination {
  url: string;
  verifierDid: Did;
}
export interface Tool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}
interface Artifact {
  from: string;
  sha256: string;
}
interface Installation {
  version: "1";
  name: string;
  source: string;
  installedAt: string;
  applicationDid: Did;
  artifactDid: string;
  plugin: Artifact & { path: string };
  snapshot: Artifact & { path: string };
  metadata: Artifact;
  upstreamBinding: UpstreamBinding;
  routes?: Destination[];
}
export interface Application extends Installation {
  destinations: Destination[];
  executionProfile: { id: Did; format: string; protocolVersion: string };
  tools: Tool[];
}

function requireValid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new InstallerError(message);
}

export function parseBytes(bytes: Uint8Array, label: string) {
  try {
    return strictJsonParse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new InstallerError(`Expected valid JSON without duplicate keys in ${label}.`);
  }
}

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const equal = (a: unknown, b: unknown) => computeJsonHash(a).value === computeJsonHash(b).value;
const appsDir = (paths: HomePaths) => join(paths.home, "proposer");
const installPath = (paths: HomePaths, name: string) => join(appsDir(paths), name, "install.json");
const snapshotPath = (paths: HomePaths, name: string) => join(appsDir(paths), name, "tools-list.snapshot.json");

export function baseUrl(value: unknown, label: string): string {
  const message = `Invalid ${label}. Use a base HTTPS URL without credentials, query or fragment (HTTP only on loopback).`;
  requireValid(
    typeof value === "string" &&
      /^https?:\/\/[^/]/.test(value) &&
      !/[\s\\?#]/.test(value) &&
      !value.split("/")[2].includes("@"),
    message,
  );
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new InstallerError(message);
  }
  requireValid(
    !url.username &&
      !url.password &&
      (url.protocol === "https:" || ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)),
    message,
  );
  return value.replace(/\/+$/, "");
}

function did(input: unknown): asserts input is Did {
  requireValid(
    typeof input === "string" &&
      /^did:[a-z0-9]+:(?:[a-zA-Z0-9._:-]|%[\da-fA-F]{2})+$/.test(input) &&
      !input.endsWith(":"),
    "Invalid DID in the application or destination.",
  );
  parseDid(input, "DID");
}

export function destinations(account: Account, routes: unknown): Destination[] {
  baseUrl(account.coordinationUrl, "Coordination URL");
  const entries = routes === undefined ? [{ url: account.actionUrl, verifierDid: account.verifierDid }] : routes;
  requireValid(Array.isArray(entries) && entries.length, "Supply a nonempty array of destinations.");
  const seen = new Set<string>();
  return entries.map((entry) => {
    requireValid(
      entry && Object.keys(entry).sort().join(",") === "url,verifierDid",
      "Each destination requires exactly url and verifierDid.",
    );
    const url = baseUrl(entry.url, "Action URL");
    did(entry.verifierDid);
    requireValid(!seen.has(entry.verifierDid), "Duplicate Verifier DID.");
    seen.add(entry.verifierDid);
    return { url, verifierDid: entry.verifierDid };
  });
}

async function resolveRevision(ctx: InstallerContext, source: ApplicationSource) {
  const tree = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/tree\/([^/]+)(.*)$/.exec(source.url);
  if (!tree || /^[a-f0-9]{40}$/i.test(tree[3])) return source;
  const [, owner, repo, ref, tail] = tree;
  const result = parseBytes(
    await ctx.deps.fetchBytes(`https://api.github.com/repos/${owner}/${repo}/commits/${ref}`, "error"),
    "GitHub revision",
  ) as { sha: string };
  requireValid(
    typeof result?.sha === "string" && /^[a-f0-9]{40}$/i.test(result.sha),
    "Could not pin the source revision.",
  );
  return parseSourceUrl(`https://github.com/${owner}/${repo}/tree/${result.sha}${tail}`);
}

async function verifyPlugin(bytes: Uint8Array) {
  const plugin = parseBytes(bytes, "plugin.json");
  // The SDK loads from a path. Validate the exact bytes before installing them.
  const temp = await mkdtemp(join(tmpdir(), "mpas-plugin-"));
  try {
    const path = join(temp, "plugin.json");
    await writeFile(path, bytes, { mode: 0o600 });
    const loaded = await loadPlugin(path);
    requireValid(loaded.ok, "Invalid application plugin.");
    const { applicationDid, executionProfile, toolSurface, publisherDid, pluginDid } = loaded.plugin;
    did(applicationDid);
    did(pluginDid);
    did(publisherDid);
    requireValid(
      executionProfile.id === "did:web:profiles.oma3.org:mcp" &&
        executionProfile.format === "mcp.toolsCall" &&
        toolSurface,
      "Expected an MCP tools/call plugin with an attested tool surface.",
    );
    return {
      applicationDid,
      executionProfile: { ...executionProfile, id: executionProfile.id as Did, format: executionProfile.format },
      toolSurface,
      artifactDid: await computeArtifactDid(plugin),
    };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function verifyFiles(pluginBytes: Uint8Array, snapshotBytes: Uint8Array) {
  const plugin = await verifyPlugin(pluginBytes);
  const snapshot = parseBytes(snapshotBytes, "tools-list.snapshot.json") as {
    tools: Tool[];
    type: string;
    version: string;
    toolSurface: unknown;
  };
  requireValid(
    snapshot?.version === "1" &&
      snapshot.type === "McpToolsListSnapshot" &&
      Array.isArray(snapshot.tools) &&
      snapshot.tools.every(
        (t) =>
          typeof t?.name === "string" &&
          t.name.length &&
          (t.description === undefined || typeof t.description === "string") &&
          t.inputSchema?.type === "object",
      ),
    "Invalid MCP tools/list snapshot.",
  );
  const names = snapshot.tools.map((t) => t.name);
  requireValid(
    new Set(names).size === names.length && equal(names.sort(), [...plugin.toolSurface.toolNames].sort()),
    "Duplicate or mismatched MCP tool names.",
  );
  const toolSurface = computeToolSurfaceHash(snapshot.tools);
  requireValid(
    snapshot.toolSurface &&
      equal(toolSurface, snapshot.toolSurface) &&
      equal(toolSurface, plugin.toolSurface.hash),
    "The snapshot does not match the attested tool surface.",
  );
  return { ...plugin, tools: snapshot.tools, toolSurface };
}

function binding(
  bytes: Uint8Array,
  protocol: string,
  toolSurface: UpstreamBinding["toolSurface"],
): UpstreamBinding {
  const metadata = parseBytes(bytes, "metadata.json") as {
    version: string;
    type: string;
    upstreamCommand: string[];
    serverInfo: { name: string; version: string };
    protocolVersion: string;
    capturedAt: string;
    generatorVersion: string;
  };
  const present = (v: unknown) => typeof v === "string" && v.trim().length > 0;
  requireValid(
    metadata?.version === "1" &&
      metadata.type === "McpDiscoveryMetadata" &&
      metadata.protocolVersion === protocol &&
      present(metadata.serverInfo?.name) &&
      present(metadata.serverInfo?.version) &&
      present(metadata.generatorVersion) &&
      present(metadata.capturedAt) &&
      Number.isFinite(Date.parse(metadata.capturedAt)) &&
      Array.isArray(metadata.upstreamCommand) &&
      present(metadata.upstreamCommand[0]) &&
      metadata.upstreamCommand.every((v) => typeof v === "string"),
    "Invalid or incompatible MCP discovery metadata.",
  );
  let upstreamDigest;
  try {
    upstreamDigest = upstreamDigestFromArgs(metadata.upstreamCommand.slice(1));
  } catch {
    throw new InstallerError("Ambiguous image digest pins in discovery metadata.");
  }
  return upstreamDigest ? { toolSurface, upstreamDigest } : { toolSurface };
}

interface CatalogEntry {
  name: string;
  path: string;
  // Even an invalid record's readable claims can signal ambiguity. They
  // never authorize loading a file, selecting a route, or replacing an app.
  applicationDid?: string;
  source?: string;
  record?: Installation;
  app?: Application;
  problem?: string;
  conflict?: boolean;
}

async function regularFile(path: string) {
  try {
    const info = await lstat(path);
    requireValid(info.isFile(), `Expected a regular file at ${path}.`);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    if (error instanceof InstallerError) throw error;
    throw new InstallerError(`Cannot inspect ${path}. Check file permissions.`);
  }
}

async function localBytes(path: string, expected?: string) {
  requireValid(await regularFile(path), `Missing file ${path}.`);
  const bytes = await readFile(path).catch(() => {
    throw new InstallerError(`Cannot read ${path}. Check file permissions.`);
  });
  if (expected !== undefined) requireValid(digest(bytes) === expected, `File digest mismatch at ${path}.`);
  return bytes;
}

async function inspectInstallation(paths: HomePaths, account: Account, entry: CatalogEntry) {
  const { name, path } = entry;
  const { integrity, ...record } = parseBytes(await localBytes(path), path) as Installation & {
    integrity: string;
  };
  if (typeof record.applicationDid === "string") entry.applicationDid = record.applicationDid;
  if (typeof record.source === "string") entry.source = record.source;
  checkApplicationName(name);
  requireValid(integrity === computeJsonHash(record).value, "Install record integrity check failed.");
  did(record.applicationDid);
  requireValid(
    record.name === name &&
      record.version === "1" &&
      /^did:artifact:b[a-z2-7]+$/.test(record.artifactDid) &&
      record.plugin?.path === paths.plugin(name, record.artifactDid) &&
      record.snapshot?.path === snapshotPath(paths, name) &&
      [record.plugin, record.snapshot, record.metadata].every((file) => /^[a-f0-9]{64}$/.test(file?.sha256)) &&
      baseUrl(record.source, "recorded source") === record.source,
    "Invalid installation identity or file paths.",
  );
  entry.record = record;
  const plugin = await localBytes(record.plugin.path, record.plugin.sha256);
  const snapshot = await localBytes(record.snapshot.path, record.snapshot.sha256);
  const verified = await verifyFiles(plugin, snapshot);
  requireValid(
    verified.artifactDid === record.artifactDid &&
      verified.applicationDid === record.applicationDid &&
      equal(verified.toolSurface, record.upstreamBinding.toolSurface),
    "Plugin identity or upstream binding does not match the install record.",
  );
  entry.app = {
    ...record,
    executionProfile: verified.executionProfile,
    tools: verified.tools,
    destinations: destinations(account, record.routes),
  };
}

export async function inspectCatalog(paths: HomePaths, account: Account) {
  const dir = appsDir(paths);
  if (!(await exists(dir))) return [];
  const entries: CatalogEntry[] = [];
  for (const item of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!item.isDirectory()) continue;
    const name = item.name;
    const path = installPath(paths, name);
    const entry: CatalogEntry = { name, path };
    try {
      // The skill directory and history can share this parent. A snapshot
      // without a record is a damaged installation, not an available name.
      if (!(await regularFile(path)) && !(await regularFile(snapshotPath(paths, name)))) continue;
      await inspectInstallation(paths, account, entry);
    } catch (error) {
      const reason = error instanceof InstallerError ? error.message : "Invalid installation data.";
      const remedy = entry.record
        ? "Use mpas proposer add with the same source, name, intended routes and --replace-config."
        : "Cannot establish the original identity. Please restore the install record from a trusted backup.";
      entry.problem = `${path}: ${reason} ${remedy}`;
    }
    entries.push(entry);
  }
  // Reject both sides of conflicts, independently of directory order.
  for (const entry of entries) {
    const other = entries.find(
      (item) =>
        item !== entry &&
        ((entry.applicationDid && entry.applicationDid === item.applicationDid) ||
          (entry.source && entry.source === item.source)),
    );
    if (!other) continue;
    entry.conflict = true;
    entry.app = undefined;
    entry.problem = `Conflicting installations at ${entry.path} and ${other.path}. Restore distinct records before use.`;
  }
  return entries;
}

export async function catalog(
  paths: HomePaths,
  account: Account,
  requestedDid?: string,
  report?: (message: string) => void,
): Promise<Application[]> {
  const entries = await inspectCatalog(paths, account);
  const apps = entries.flatMap((entry) => (entry.app ? [entry.app] : []));
  for (const entry of entries) {
    if (!entry.problem) continue;
    if (entry.applicationDid === requestedDid && requestedDid !== undefined)
      throw new InstallerError(entry.problem);
    if (!apps.length) throw new InstallerError(entry.problem);
    report?.(entry.problem);
  }
  return apps;
}

export async function prepareApplication(
  ctx: InstallerContext,
  paths: HomePaths,
  account: Account,
  source: ApplicationSource,
  name: string,
  routesFile: string | undefined,
  replace: boolean,
) {
  const apps = await inspectCatalog(paths, account);
  const selected = apps.find((a) => a.name === name);
  if (selected?.problem && (!replace || !selected.record || selected.conflict)) {
    throw new InstallerError(selected.problem);
  }
  const previous = selected?.record;
  requireValid(
    !previous || previous.source === source.url,
    "This installation name already belongs to another source.",
  );
  requireValid(
    !apps.some((a) => a.source === source.url && a.name !== name),
    "This source already has another name.",
  );
  requireValid(!replace || previous, "Replacement requires an existing CLI installation.");
  const changes: FileChange[] = [];
  if (previous && !replace) {
    requireValid(routesFile === undefined, "Use --replace-config to change routes.");
    return { app: selected!.app!, changes };
  }
  const effective = destinations(
    account,
    routesFile === undefined ? undefined : parseBytes(await readFile(routesFile), "routes"),
  );
  const pinned = await resolveRevision(ctx, source);
  const download = async (file: string) => {
    const safe = { ...ctx, deps: { ...ctx.deps, fetchBytes: (url: string) => ctx.deps.fetchBytes(url, "error") } };
    const { bytes, from } = await sourceFile(safe, pinned, file);
    return { bytes, artifact: { from, sha256: digest(bytes) } };
  };
  const [plugin, snapshot, metadata] = await Promise.all(
    ["plugin.json", "build-artifacts/tools-list.snapshot.json", "build-artifacts/metadata.json"].map(download),
  );
  const verified = await verifyFiles(plugin.bytes, snapshot.bytes);
  const { applicationDid, artifactDid } = verified;
  requireValid(!previous || previous.applicationDid === applicationDid, "Cannot replace a different application.");
  requireValid(
    !apps.some((a) => a.applicationDid === applicationDid && a.name !== name),
    "Application DID already installed.",
  );
  const record: Installation = {
    name,
    version: "1",
    applicationDid,
    artifactDid,
    installedAt: ctx.deps.now().toISOString(),
    source: source.url,
    plugin: { ...plugin.artifact, path: paths.plugin(name, artifactDid) },
    snapshot: { ...snapshot.artifact, path: snapshotPath(paths, name) },
    metadata: metadata.artifact,
    upstreamBinding: binding(metadata.bytes, verified.executionProfile.protocolVersion, verified.toolSurface),
    ...(routesFile === undefined ? {} : { routes: effective }),
  };
  // An artifact can also be referenced by a bridge. Only restore the
  // original recorded bytes at its existing path. Never follow a link.
  const pluginExists = await regularFile(record.plugin.path);
  if (!pluginExists || digest(await localBytes(record.plugin.path)) !== record.plugin.sha256) {
    if (pluginExists || previous?.plugin.path === record.plugin.path) {
      requireValid(
        replace && previous?.plugin.path === record.plugin.path && previous.plugin.sha256 === record.plugin.sha256,
        "Existing plugin copy differs. Restore the exact recorded plugin from a trusted backup.",
      );
    }
    changes.push({ path: record.plugin.path, contents: plugin.bytes, mode: 0o600 });
  }
  await regularFile(record.snapshot.path);
  changes.push(
    { path: record.snapshot.path, contents: snapshot.bytes, mode: 0o600 },
    {
      path: installPath(paths, name),
      mode: 0o600,
      contents: JSON.stringify({ ...record, integrity: computeJsonHash(record).value }, null, 2) + "\n",
    },
  );
  return { app: { ...record, destinations: effective }, changes };
}
