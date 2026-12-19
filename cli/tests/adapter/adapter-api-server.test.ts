import { canonicalize } from "json-canonicalize";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { CompactSign, compactVerify, importJWK, type JWK } from "jose";
import { KeyManager, signMpasRfc9421, buildDeliveryEnvelope, computeToolSurfaceHash, type ActionPackage } from "@oma3/mpas";
import { computeArtifactDid, loadDeploymentConfigs, type LoadedDeploymentConfig } from "../../src/adapter/config-loader.js";
import { FileCredentialProvider } from "../../src/adapter/credential-provider.js";
import {
  buildIndeterminateRecoveryResponse,
  createAdapterApiServer,
  STILL_EXECUTING_RETRY_AFTER_SECONDS,
  type HttpEndpointOptions,
  inspectTargetSurface,
} from "../../src/adapter/adapter-api-server.js";
import { DispatchLedger, MemoryDispatchJournal } from "../../src/adapter/dispatch-ledger.js";
import type { Did, ExecutionReceipt, ReceiptPayload } from "../../src/core/types.js";
import { computeJsonHash } from "../../src/core/verification.js";

/** Hooks around stdio target sessions, for ordering races; unset, sessions behave normally. */
const stdioHooks = vi.hoisted(() => ({
  beforePrepare: undefined as (() => Promise<void>) | undefined,
  beforeClose: undefined as (() => Promise<void>) | undefined,
}));

vi.mock("../../src/adapter/dispatch/mcp-stdio.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/adapter/dispatch/mcp-stdio.js")>();
  return {
    ...original,
    async prepareMcpStdio(...args: Parameters<typeof original.prepareMcpStdio>) {
      await stdioHooks.beforePrepare?.();
      const prepared = await original.prepareMcpStdio(...args);
      if (prepared.ok) {
        const close = prepared.session.close.bind(prepared.session);
        prepared.session.close = async () => {
          await stdioHooks.beforeClose?.();
          await close();
        };
      }
      return prepared;
    },
  };
});

/** Deterministic clock pinned inside the fixture validity window. */
const FIXTURE_NOW = Date.parse("2026-06-05T19:00:00.000Z");

const fixturesDir = fileURLToPath(new URL("../fixtures/", import.meta.url));
const slowFixtureServer = fileURLToPath(new URL("../fixtures/adapter/slow-mcp-server.mjs", import.meta.url));
const cancelRecordingServer = fileURLToPath(new URL("../fixtures/adapter/cancel-recording-mcp-server.mjs", import.meta.url));
const errorFixtureServer = fileURLToPath(new URL("../fixtures/adapter/error-mcp-server.mjs", import.meta.url));
const protocolVersionFixtureServer = fileURLToPath(
  new URL("../fixtures/adapter/protocol-version-mcp-server.mjs", import.meta.url),
);
const missingFixtureServer = join(fixturesDir, "adapter", "missing-mcp-server.mjs");
const apps: FastifyInstance[] = [];

interface KeyFixture {
  did: Did;
  privateJwk: JWK;
  publicJwk: JWK;
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function credentialDir() {
  const dir = await mkdtemp(join(tmpdir(), "mpas-http-credentials-"));
  await mkdir(dir, { recursive: true });
  const path = join(dir, "github-mirror-token.json");
  await writeFile(path, `${JSON.stringify({ value: "ghp_test" })}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
  return dir;
}

async function makeApp(
  configDir?: string,
  ledger?: DispatchLedger,
  configure?: (entry: LoadedDeploymentConfig) => void,
  extra: Partial<Pick<HttpEndpointOptions, "auth" | "joinWaitMs" | "maxEnvelopeValidityMs">> = {},
) {
  // The shared configs dir holds the mirror and live-demo applications. They
  // have distinct applicationDids, so both route cleanly — no shadowing.
  const effectiveConfigDir = configDir ?? join(fixturesDir, "configs");
  const configs = await loadDeploymentConfigs(effectiveConfigDir, {
    confirmPluginUse: async () => true,
  });
  if (!configs.ok) {
    throw new Error(configs.error.message);
  }
  if (configure) for (const entry of configs.configsByApplicationDid.values()) configure(entry);
  const adapter = await readJson<KeyFixture>(join(fixturesDir, "test-keys", "adapter.json"));
  const app = createAdapterApiServer({
    configsByApplicationDid: configs.configsByApplicationDid,
    credentialProvider: new FileCredentialProvider(await credentialDir()),
    adapterDid: adapter.did,
    adapterSigningKey: adapter.privateJwk,
    // Pin the clock inside the fixture validity window so the
    // max-envelope-validity guard and approval-time checks are deterministic.
    now: FIXTURE_NOW,
    ledger,
    ...extra,
  });
  apps.push(app);
  return app;
}

/** Create a config dir with only the auto-approve config (for basic execution tests). */
async function makeAutoApproveConfigDir() {
  const dir = await mkdtemp(join(tmpdir(), "mpas-http-configs-auto-"));
  const config = await readJson<Record<string, unknown>>(join(fixturesDir, "configs", "policy-fixtures", "github-auto-approve.json"));
  config.plugin = {
    ...(config.plugin as Record<string, unknown>),
    path: join(fixturesDir, "plugins", "github-mirror-plugin.json"),
  };
  await writeFile(join(dir, "github-auto-approve.json"), `${JSON.stringify(config, null, 2)}\n`);
  return dir;
}

/** POST a fixture Action Package wrapped in an ActionRequest to /mpas/v1/action. */
async function submitFixture(app: FastifyInstance, fixtureFile: string) {
  const actionPackage = JSON.parse(await readFile(join(fixturesDir, "core", fixtureFile), "utf8")) as unknown;
  return app.inject({
    method: "POST",
    url: "/mpas/v1/action",
    headers: { "content-type": "application/mpas+json" },
    payload: JSON.stringify({ version: "1", type: "ActionRequest", actionPackage }),
  });
}

async function makeTargetConfigDir(server: string, timeoutMs: number, command = "node") {
  const dir = await mkdtemp(join(tmpdir(), "mpas-http-configs-"));
  const config = await readJson<Record<string, unknown>>(join(fixturesDir, "configs", "policy-fixtures", "github-auto-approve.json"));
  config.plugin = {
    ...(config.plugin as Record<string, unknown>),
    path: join(fixturesDir, "plugins", "github-mirror-plugin.json"),
  };
  config.executionTarget = {
    type: "mcp.stdio",
    command,
    args: [server],
    env: {
      GITHUB_PERSONAL_ACCESS_TOKEN: "{{credential:github-mirror-token}}",
    },
    timeoutMs,
  };
  await writeFile(join(dir, "github-target.json"), `${JSON.stringify(config, null, 2)}\n`);
  return dir;
}

async function verifyReceiptPayload(receipt: ExecutionReceipt): Promise<ReceiptPayload> {
  const adapter = await readJson<KeyFixture>(join(fixturesDir, "test-keys", "adapter.json"));
  const publicKey = await importJWK(adapter.publicJwk, "EdDSA");
  const { payload } = await compactVerify(receipt.signature, publicKey);
  return JSON.parse(Buffer.from(payload).toString("utf8")) as ReceiptPayload;
}

afterEach(async () => {
  stdioHooks.beforePrepare = undefined;
  stdioHooks.beforeClose = undefined;
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe("HTTP endpoint", () => {
  it("responds to health checks", async () => {
    const app = await makeApp();
    const response = await app.inject({ method: "GET", url: "/mpas/v1/health" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: "ok",
      loadedConfigs: expect.arrayContaining([
        expect.objectContaining({ applicationDid: "did:web:github-mirror.example" }),
        expect.objectContaining({ applicationDid: "did:web:github-live-demo.example" }),
      ]),
    });
  });

  it("executes valid-no-approval-required.json and returns an ActionResponse with a receipt", async () => {
    const app = await makeApp(await makeAutoApproveConfigDir());
    const response = await submitFixture(app, "valid-no-approval-required.json");

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      version: "1",
      type: "ActionResponse",
      verifier: { did: expect.any(String) },
      result: "executed",
      executionReceipt: { version: "1", type: "ExecutionReceipt", format: "jws" },
      executionResult: { content: [{ type: "text" }] },
    });
  });


  it.each([false, true])("reports a mismatched extra review; threshold shortfall=%s", async (shortfall) => {
    const app = await makeApp();
    const actionPackage = await readJson<ActionPackage>(join(fixturesDir, "core", "valid-two-approvals.json"));
    const original = actionPackage.approvalBundle.approvals[1]!;
    const payload = JSON.parse(Buffer.from(original.signature.value.split('.')[1]!, 'base64url').toString());
    const key = await readJson<KeyFixture>(join(fixturesDir, "test-keys", "maintainer-a.json"));
    expect(payload.signerDid).toBe(key.did);
    payload.reviewArtifact = 'did:artifact:old';
    const header = JSON.parse(Buffer.from(original.signature.value.split('.')[0]!, 'base64url').toString());
    const changed = { ...original, signature: { format: 'jws' as const, value: await new CompactSign(Buffer.from(canonicalize(payload))).setProtectedHeader(header).sign(await importJWK(key.privateJwk, header.alg)) } };
    if (shortfall) actionPackage.approvalBundle.approvals[1] = changed;
    else actionPackage.approvalBundle.approvals.push(changed);
    const response = await app.inject({method:'POST',url:'/mpas/v1/action',headers:{'content-type':'application/mpas+json'},payload:JSON.stringify({version:'1',type:'ActionRequest',actionPackage})});
    expect(response.json()).toMatchObject({ result: shortfall ? 'additionalApprovalsRequired' : 'executed', ignoredApprovals:[{index:shortfall?1:3,code:'REVIEW_ARTIFACT_MISMATCH',reviewArtifact:expect.stringMatching(/^did:artifact:/)}] });
    if(shortfall) {
      expect(response.json().expectedReviewArtifact).toBe(response.json().ignoredApprovals[0].reviewArtifact);
      expect(response.json().authorizationRequirements.approvalRequirements.anyOf[0].threshold).toBe(2);
    }
  });

  it("loads an actual version 2 plugin through deployment configuration", async () => {
    const dir = await makeAutoApproveConfigDir();
    const configPath = join(dir,'github-auto-approve.json');
    const config = await readJson<any>(configPath);
    const plugin = await readJson<any>(config.plugin.path);
    plugin.version = '2';
    for (const operation of Object.values(plugin.operations) as any[]) operation.display = { title:'Review',fields:[{path:''}] };
    config.plugin.path = join(dir,'plugin-v2.data');
    config.plugin.artifactDid = await computeArtifactDid(plugin);
    await writeFile(config.plugin.path,JSON.stringify(plugin));
    await writeFile(configPath,JSON.stringify(config));
    const app = await makeApp(dir);
    expect((await submitFixture(app,'valid-no-approval-required.json')).json().result).toBe('executed');
  });
  it("rejects an envelope whose remaining validity exceeds the configured maximum", async () => {
    const app = await makeApp(undefined, undefined, undefined, {
      maxEnvelopeValidityMs: 60 * 60 * 1000,
    });
    const response = await submitFixture(app, "valid-no-approval-required.json");

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      result: "rejected",
      error: { code: "ENVELOPE_VALIDITY_TOO_LONG" },
    });
  });

  it("initializes the upstream with the protocol revision from the installed plugin", async () => {
    const app = await makeApp(await makeTargetConfigDir(protocolVersionFixtureServer, 1000));
    const response = await submitFixture(app, "valid-no-approval-required.json");

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      result: "executed",
      executionResult: {
        content: [{ type: "text", text: expect.stringContaining('"protocolVersion":"2024-11-05"') }],
      },
    });
  });

  it("rejects a second submission of a resolved actionId as replay", async () => {
    const ledger = new DispatchLedger();
    const app = await makeApp(await makeAutoApproveConfigDir(), ledger);
    const first = await submitFixture(app, "valid-no-approval-required.json");
    expect(first.json()).toMatchObject({ result: "executed" });

    const actionPackage = await readJson<ActionPackage>(
      join(fixturesDir, "core", "valid-no-approval-required.json"),
    );
    expect(ledger.recoveryFor(
      actionPackage.actionEnvelope.actionId,
      computeJsonHash(actionPackage.actionEnvelope).value,
    )?.response).toEqual(first.json());

    const second = await submitFixture(app, "valid-no-approval-required.json");
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ result: "rejected", error: { code: "REPLAY_DETECTED" } });
  });

  it("reports a sanitized initialization diagnostic without issuing a receipt", async () => {
    const app = await makeApp(await makeTargetConfigDir(missingFixtureServer, 1000, "definitely-not-an-mcp-command"));
    const response = await submitFixture(app, "valid-no-approval-required.json");

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      result: "rejected",
      error: { code: "TARGET_UNAVAILABLE" },
      context: {
        diagnostic: {
          code: "TARGET_UNAVAILABLE",
          phase: "initialize",
          transport: "stdio",
          message: "The upstream MCP target could not be launched or initialized.",
        },
      },
    });
    expect(response.json()).not.toHaveProperty("executionReceipt");
  });

  it("resolves a dispatch timeout as indeterminate, not failed", async () => {
    // timeoutMs must allow initialize on slow CI, but stay below the slow
    // fixture's tools/call delay so the timeout happens after ledger write.
    const app = await makeApp(await makeTargetConfigDir(slowFixtureServer, 1_000));
    const response = await submitFixture(app, "valid-no-approval-required.json");

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      result: string;
      executionReceipt: ExecutionReceipt;
      executionResult?: unknown;
      context?: { diagnostic?: Record<string, unknown> };
    };
    expect(body.result).toBe("indeterminate");
    expect(body.executionResult).toBeUndefined();
    expect(body.context?.diagnostic).toEqual({
      code: "DISPATCH_TIMEOUT",
      phase: "tools/call",
      transport: "stdio",
      message: "The upstream MCP server did not respond before the dispatch timeout.",
    });
    expect((await verifyReceiptPayload(body.executionReceipt)).result).toBe("indeterminate");
  });

  it("builds a signed indeterminate response for a dispatch interrupted by restart", async () => {
    const actionPackage = await readJson<ActionPackage>(
      join(fixturesDir, "core", "valid-no-approval-required.json"),
    );
    const adapter = await readJson<KeyFixture>(join(fixturesDir, "test-keys", "adapter.json"));

    const response = await buildIndeterminateRecoveryResponse(actionPackage, {
      adapterDid: adapter.did,
      adapterSigningKey: adapter.privateJwk,
    });

    expect(response).toMatchObject({
      result: "indeterminate",
      verifier: { did: adapter.did },
      error: { code: "DISPATCH_RECOVERY_INDETERMINATE" },
      executionReceipt: { type: "ExecutionReceipt" },
    });
    expect(await verifyReceiptPayload(response.executionReceipt!)).toMatchObject({
      result: "indeterminate",
      actionEnvelopeHash: computeJsonHash(actionPackage.actionEnvelope),
    });
  });

  it("resolves a definitive target error as failed", async () => {
    const app = await makeApp(await makeTargetConfigDir(errorFixtureServer, 1000));
    const response = await submitFixture(app, "valid-no-approval-required.json");

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      result: string;
      executionReceipt: ExecutionReceipt;
      context?: { diagnostic?: Record<string, unknown> };
    };
    expect(body.result).toBe("failed");
    expect(body.context?.diagnostic).toEqual({
      code: "INVALID_RESPONSE",
      phase: "tools/call",
      transport: "stdio",
      message: "The upstream MCP server returned a protocol error.",
    });
    expect((await verifyReceiptPayload(body.executionReceipt)).result).toBe("failed");
  });

  it("returns Authorization Requirements for insufficient approvals, repeatably and without consuming the actionId", async () => {
    const app = await makeApp();
    const first = await submitFixture(app, "insufficient-approvals.json");
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      result: "additionalApprovalsRequired",
      authorizationRequirements: { version: "1", type: "AuthorizationRequirements", result: "additionalApprovalsRequired" },
    });

    // Repeating the same package yields the same verdict — the actionId was not consumed.
    const second = await submitFixture(app, "insufficient-approvals.json");
    expect(second.json()).toMatchObject({ result: "additionalApprovalsRequired" });
  });

  it("requires the configured Verifier as the sole recipient", async () => {
    const app = await makeApp();
    const actionPackage = await readJson<ActionPackage>(join(fixturesDir, "core", "insufficient-approvals.json"));
    const adapter = await readJson<KeyFixture>(join(fixturesDir, "test-keys", "adapter.json"));
    const envelope = buildDeliveryEnvelope({
      sender: actionPackage.actionEnvelope.proposer.did,
      recipients: [adapter.did, "did:jwk:observer" as Did],
      payload: { version: "1", type: "ActionRequest", idempotencyKey: "direct-1", actionPackage },
    });

    for (const recipients of [[], [adapter.did, adapter.did], envelope.recipients]) {
      const rejected = await app.inject({ method: "POST", url: "/mpas/v1/action", payload: { ...envelope, recipients } });
      expect(rejected.statusCode).toBe(400);
    }
    envelope.recipients = [adapter.did];
    const response = await app.inject({ method: "POST", url: "/mpas/v1/action", payload: envelope });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ type: "ActionResponse", result: "additionalApprovalsRequired" });

    const missingVerifier = await app.inject({
      method: "POST",
      url: "/mpas/v1/action",
      payload: { ...envelope, recipients: ["did:jwk:observer"] },
    });
    expect(missingVerifier.statusCode).toBe(400);
  });

  it("returns a 400 MpasHttpError for an unparseable package (missing Action Envelope)", async () => {
    const app = await makeApp();
    const response = await submitFixture(app, "malformed-missing-envelope.json");

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      version: "1",
      type: "MpasHttpError",
      error: { code: "artifact_malformed" },
    });
  });

  it("rejects a body with duplicate JSON member names as a 400 MpasHttpError (Core §5.1.2)", async () => {
    const app = await makeApp();
    const response = await app.inject({
      method: "POST",
      url: "/mpas/v1/action",
      headers: { "content-type": "application/mpas+json" },
      payload: '{"version":"1","type":"ActionRequest","actionPackage":{"a":1,"a":2}}',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      type: "MpasHttpError",
      error: { code: "artifact_malformed" },
    });
  });

  it("resolves an unsupported execution profile as notSupported (MCP profile §2)", async () => {
    const app = await makeApp(await makeAutoApproveConfigDir());
    const actionPackage = JSON.parse(
      await readFile(join(fixturesDir, "core", "valid-no-approval-required.json"), "utf8"),
    ) as { actionEnvelope: { executionProfile: { id: string } } };
    actionPackage.actionEnvelope.executionProfile.id = "did:web:profiles.example:other";

    const response = await app.inject({
      method: "POST",
      url: "/mpas/v1/action",
      headers: { "content-type": "application/mpas+json" },
      payload: JSON.stringify({ version: "1", type: "ActionRequest", actionPackage }),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      result: "notSupported",
      error: { code: "UNSUPPORTED_EXECUTION_PROFILE" },
    });
  });

  it("returns an immediate policy rejection for a blocked action without requesting approvals or dispatching", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mpas-http-configs-policy-deny-"));
    const config = await readJson<Record<string, unknown>>(join(fixturesDir, "configs", "policy-fixtures", "github-auto-approve.json"));
    config.plugin = {
      ...(config.plugin as Record<string, unknown>),
      path: join(fixturesDir, "plugins", "github-mirror-plugin.json"),
    };
    const policy = config.policy as { policies: Record<string, unknown[]> };
    policy.policies.create_issue_mirror = [
      {
        reject: true,
        description: "This operator-only rationale must not be returned.",
      },
    ];
    await writeFile(join(dir, "github-policy-deny.json"), `${JSON.stringify(config, null, 2)}\n`);

    const app = await makeApp(dir);
    const first = await submitFixture(app, "valid-no-approval-required.json");
    const firstBody = first.json() as Record<string, unknown>;

    expect(first.statusCode).toBe(200);
    expect(firstBody).toMatchObject({
      result: "rejected",
      error: {
        code: "ACTION_BLOCKED_BY_POLICY",
        message: "Action create_issue_mirror is blocked by policy.",
      },
    });
    expect(firstBody.authorizationRequirements).toBeUndefined();

    // A policy denial is stateless: the actionId was not dispatched or consumed.
    const second = await submitFixture(app, "valid-no-approval-required.json");
    expect(second.json()).toMatchObject({
      result: "rejected",
      error: { code: "ACTION_BLOCKED_BY_POLICY" },
    });
  });

  it.each([true, false])("routes an ungoverned tool only if publisher attested it (%s)", async (attested) => {
    const tools = attested ? [{ name: "create_issue_mirror", inputSchema: { type: "object" } }] : [];
    const hash = computeToolSurfaceHash(tools);
    const app = await makeApp(await makeAutoApproveConfigDir(), undefined, entry => {
      entry.plugin.toolSurface = { hash, toolNames: tools.map(tool => tool.name) };
      // Inherited names are not operator policy entries.
      Object.setPrototypeOf(entry.config.policy.policies!, { create_issue_mirror: [] });
    });
    const actionPackage = await readJson<ActionPackage>(join(fixturesDir, "core/valid-no-approval-required.json"));
    const response = await app.inject({ method: "POST", url: "/mpas/v1/action", payload: {
      version: "1", type: "ActionRequest", actionPackage, upstreamBinding: { toolSurface: hash },
    } });
    expect(response.json()).toMatchObject(attested ? { result: "executed" } : {
      result: "rejected", error: { code: "OPERATION_NOT_ATTESTED" },
    });
  });

  it.each(["missing", "surface", "digest"])("rejects %s binding before preparing an unreachable target", async (mismatch) => {
    const hash = computeToolSurfaceHash([]);
    const app = await makeApp(await makeAutoApproveConfigDir(), undefined, entry => {
      entry.plugin.toolSurface = { hash, toolNames: [] };
      entry.config.executionTarget = { type: "mcp.stdio", command: missingFixtureServer };
    });
    const actionPackage = await readJson<ActionPackage>(join(fixturesDir, "core/valid-no-approval-required.json"));
    const upstreamBinding = mismatch === "missing" ? undefined : {
      toolSurface: mismatch === "surface" ? computeToolSurfaceHash([{ name: "different" }]) : hash,
      ...(mismatch === "digest" ? { upstreamDigest: `sha256:${"a".repeat(64)}` } : {}),
    };
    const response = await app.inject({ method: "POST", url: "/mpas/v1/action", payload: {
      version: "1", type: "ActionRequest", actionPackage, upstreamBinding,
    } });
    expect(response.json()).toMatchObject({ result: "rejected", error: { code: "UPSTREAM_BINDING_MISMATCH" } });
  });

  it("reports startup tool drift without dispatching an operation", async () => {
    const configs = await loadDeploymentConfigs(await makeAutoApproveConfigDir(), { confirmPluginUse: async () => true });
    if (!configs.ok) throw new Error(configs.error.message);
    const entry = [...configs.configsByApplicationDid.values()][0]!;
    entry.plugin.toolSurface = { hash: computeToolSurfaceHash([]), toolNames: [] };
    const report = await inspectTargetSurface(entry, new FileCredentialProvider(await credentialDir()));
    expect(report).toMatchObject({ status: "drift", schemaDrift: false });
    expect(report.unknownTools?.length).toBeGreaterThan(0);
  });

  it.each([
    { live: ["a", "b"], changed: false, status: "matched", missing: ["c"], unknown: [], schemaDrift: false },
    { live: [], changed: false, status: "matched", missing: ["a", "b", "c"], unknown: [], schemaDrift: false },
    { live: ["a", "b", "c"], changed: false, status: "matched", missing: [], unknown: [], schemaDrift: false },
    { live: ["a", "b", "c"], changed: true, status: "drift", missing: [], unknown: [], schemaDrift: true },
    { live: ["a", "b", "x"], changed: false, status: "drift", missing: ["c"], unknown: ["x"], schemaDrift: false },
  ])("diagnoses live $live (changed schema: $changed) without dispatch", async ({ live, changed, status, missing, unknown, schemaDrift }) => {
    const configs = await loadDeploymentConfigs(await makeAutoApproveConfigDir(), { confirmPluginUse: async () => true });
    if (!configs.ok) throw new Error(configs.error.message);
    const entry = [...configs.configsByApplicationDid.values()][0]!;
    const tool = (name: string) => ({ name, inputSchema: { type: "object" } });
    entry.plugin.toolSurface = { hash: computeToolSurfaceHash(["a", "b", "c"].map(tool)), toolNames: ["a", "b", "c"] };
    const workspace = await mkdtemp(join(tmpdir(), "mpas-surface-probe-"));
    const marker = join(workspace, "dispatched");
    entry.config.executionTarget = {
      type: "mcp.stdio", command: process.execPath,
      args: [join(fixturesDir, "adapter", "tool-surface-mcp-server.mjs"), JSON.stringify(live.map(name => ({
        ...tool(name), ...(changed ? { description: "changed" } : {}),
      }))), marker],
    };
    const credentials = new FileCredentialProvider(await credentialDir());
    const report = await inspectTargetSurface(entry, credentials);
    expect(report).toMatchObject({ status, missingTools: missing, unknownTools: unknown, schemaDrift });
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    const adapter = await readJson<KeyFixture>(join(fixturesDir, "test-keys", "adapter.json"));
    const app = createAdapterApiServer({
      configsByApplicationDid: configs.configsByApplicationDid, credentialProvider: credentials,
      adapterDid: adapter.did, adapterSigningKey: adapter.privateJwk,
      toolSurfaceDrift: new Map([[entry.config.target.applicationDid, report]]),
    });
    apps.push(app);
    const health = await app.inject({ method: "GET", url: "/mpas/v1/health" });
    expect(health.json().loadedConfigs[0].toolSurfaceDrift).toEqual(report);
  });

  it("rejects an ungoverned operation when passThrough is deny", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mpas-http-configs-deny-"));
    const config = await readJson<Record<string, unknown>>(join(fixturesDir, "configs", "policy-fixtures", "github-auto-approve.json"));
    config.plugin = {
      ...(config.plugin as Record<string, unknown>),
      path: join(fixturesDir, "plugins", "github-mirror-plugin.json"),
    };
    config.passThrough = "deny";
    await writeFile(join(dir, "github-deny.json"), `${JSON.stringify(config, null, 2)}\n`);

    const app = await makeApp(dir);
    // create_issue_mirror is deliberately absent from the demo plugin and policy —
    // the canonical pass-through operation.
    const response = await submitFixture(app, "valid-no-approval-required.json");

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      result: "rejected",
      error: { code: "OPERATION_NOT_GOVERNED" },
    });
  });

  describe("operations the plugin describes but does not govern by default", () => {
    const issueSchema = {
      type: "object",
      properties: {
        name: { const: "create_issue_mirror" },
        arguments: {
          type: "object",
          properties: {
            owner: { type: "string" },
            repo: { type: "string" },
            title: { type: "string" },
            body: { type: "string" },
          },
        },
      },
      required: ["name", "arguments"],
    };

    // passThrough: "deny" makes the routing class observable: a pass-through
    // operation is rejected with OPERATION_NOT_GOVERNED, a governed one is not.
    async function appWith(governedByDefault: boolean | undefined, schema: Record<string, unknown> = issueSchema) {
      const dir = await makeAutoApproveConfigDir();
      const path = join(dir, "github-auto-approve.json");
      const config = await readJson<Record<string, unknown>>(path);
      config.passThrough = "deny";
      await writeFile(path, `${JSON.stringify(config, null, 2)}\n`);
      const hash = computeToolSurfaceHash([{ name: "create_issue_mirror", inputSchema: { type: "object" } }]);
      const app = await makeApp(dir, undefined, (entry) => {
        entry.plugin.toolSurface = { hash, toolNames: ["create_issue_mirror"] };
        (entry.plugin.operations as Record<string, unknown>).create_issue_mirror = {
          executionPayloadSchema: schema,
          ...(governedByDefault === undefined ? {} : { governedByDefault }),
        };
      });
      const actionPackage = await readJson<ActionPackage>(join(fixturesDir, "core", "valid-no-approval-required.json"));
      return app.inject({
        method: "POST",
        url: "/mpas/v1/action",
        headers: { "content-type": "application/mpas+json" },
        payload: JSON.stringify({
          version: "1", type: "ActionRequest", actionPackage, upstreamBinding: { toolSurface: hash },
        }),
      });
    }

    it("routes it as pass-through", async () => {
      const response = await appWith(false);
      expect(response.json()).toMatchObject({ result: "rejected", error: { code: "OPERATION_NOT_GOVERNED" } });
    });

    it("governs it when governedByDefault is absent", async () => {
      const response = await appWith(undefined);
      expect(response.json().error?.code).not.toBe("OPERATION_NOT_GOVERNED");
    });

    it("still rejects a payload that fails its schema", async () => {
      // The fixture payload carries a body; a schema without one fails closed.
      const { body: _body, ...withoutBody } = issueSchema.properties.arguments.properties;
      const strict = {
        ...issueSchema,
        properties: { ...issueSchema.properties, arguments: { type: "object", properties: withoutBody } },
      };
      const response = await appWith(false, strict);
      expect(response.json()).toMatchObject({ result: "rejected", error: { code: "PAYLOAD_SCHEMA_INVALID" } });
    });
  });

  it("rejects a proposer outside the allowed proposer set (proposer gating)", async () => {
    // Config identical to auto-approve, but the proposers group excludes the
    // fixture proposer (maintainers only). The package still verifies
    // cryptographically; gating must reject it before policy evaluation.
    const dir = await mkdtemp(join(tmpdir(), "mpas-http-configs-gating-"));
    const config = await readJson<Record<string, unknown>>(join(fixturesDir, "configs", "policy-fixtures", "github-auto-approve.json"));
    config.plugin = {
      ...(config.plugin as Record<string, unknown>),
      path: join(fixturesDir, "plugins", "github-mirror-plugin.json"),
    };
    const policy = config.policy as { signerGroups: Record<string, string[]> };
    policy.signerGroups.proposers = policy.signerGroups.maintainers;
    await writeFile(join(dir, "github-gating.json"), `${JSON.stringify(config, null, 2)}\n`);

    const app = await makeApp(dir);
    const response = await submitFixture(app, "valid-no-approval-required.json");

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      result: "rejected",
      error: { code: "PROPOSER_NOT_AUTHORIZED" },
    });
  });
});

describe("duplicate submissions of an executing Action (Core §6.9.2 rule 3)", () => {
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function fixtureRequest(context?: Record<string, unknown>) {
    const actionPackage = await readJson<ActionPackage>(join(fixturesDir, "core", "valid-no-approval-required.json"));
    return { version: "1", type: "ActionRequest", actionPackage, ...(context ? { context } : {}) };
  }

  function post(app: FastifyInstance, body: unknown) {
    return app.inject({
      method: "POST",
      url: "/mpas/v1/verifier/action",
      headers: { "content-type": "application/mpas+json" },
      payload: JSON.stringify(body),
    });
  }

  function executingEvents(journal: MemoryDispatchJournal) {
    return journal.readAll().filter((event) => event.event === "executing");
  }

  it("joins the dispatch in progress and returns the same outcome without sending twice", async () => {
    const journal = new MemoryDispatchJournal();
    const app = await makeApp(await makeTargetConfigDir(slowFixtureServer, 10_000), new DispatchLedger(journal));
    const request = await fixtureRequest();

    const first = post(app, request);
    await delay(500);
    const second = await post(app, request);
    const original = await first;

    expect(original.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(original.json());
    expect(second.json()).not.toMatchObject({ result: "pending" });
    expect(executingEvents(journal)).toHaveLength(1);
  });

  it("joins a duplicate that arrives as a relay DeliveryEnvelope around the same request", async () => {
    const journal = new MemoryDispatchJournal();
    const app = await makeApp(await makeTargetConfigDir(slowFixtureServer, 10_000), new DispatchLedger(journal));
    const adapter = await readJson<KeyFixture>(join(fixturesDir, "test-keys", "adapter.json"));
    const request = await fixtureRequest();

    const first = post(app, request);
    await delay(500);
    const relayed = await post(app, buildDeliveryEnvelope({
      sender: request.actionPackage.actionEnvelope.proposer.did,
      recipients: [adapter.did],
      payload: request as never,
    }));
    const original = await first;

    expect(relayed.statusCode).toBe(200);
    expect(relayed.json()).toEqual(original.json());
    expect(executingEvents(journal)).toHaveLength(1);
  });

  it("joins when the dispatch resolves while the losing submission releases its own session", async () => {
    const journal = new MemoryDispatchJournal();
    const app = await makeApp(await makeTargetConfigDir(slowFixtureServer, 10_000), new DispatchLedger(journal));
    const request = await fixtureRequest();

    // Both submissions pass the early ledger check before either prepares a
    // session, so one wins the dispatch gate and the other finds it executing.
    let prepared = 0;
    let bothArrived!: () => void;
    const barrier = new Promise<void>((resolve) => { bothArrived = resolve; });
    stdioHooks.beforePrepare = async () => {
      prepared += 1;
      if (prepared === 2) bothArrived();
      await barrier;
    };
    // The loser closes its unused session first; hold that close until the
    // winner has answered and left the in-flight table.
    let closes = 0;
    let winnerAnswered!: Promise<unknown>;
    stdioHooks.beforeClose = async () => {
      closes += 1;
      if (closes === 1) await winnerAnswered;
    };

    const submissions = [post(app, request), post(app, request)];
    winnerAnswered = Promise.race(submissions);
    const [first, second] = await Promise.all(submissions);

    expect(closes).toBe(2);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(executingEvents(journal)).toHaveLength(1);
  });

  it("rejects with 409 a duplicate whose request differs from the dispatched one", async () => {
    const journal = new MemoryDispatchJournal();
    const app = await makeApp(await makeTargetConfigDir(slowFixtureServer, 10_000), new DispatchLedger(journal));

    const first = post(app, await fixtureRequest());
    await delay(500);
    const different = await post(app, await fixtureRequest({ note: "not the dispatched request" }));
    await first;

    expect(different.statusCode).toBe(409);
    expect(different.json()).toMatchObject({ type: "MpasHttpError", error: { code: "conflict", retryable: false } });
    expect(executingEvents(journal)).toHaveLength(1);
  });

  it("answers 503 timeout with Retry-After when the joined dispatch outlasts the wait; a retry after it resolves is a replay", async () => {
    const journal = new MemoryDispatchJournal();
    const app = await makeApp(
      await makeTargetConfigDir(slowFixtureServer, 10_000),
      new DispatchLedger(journal),
      undefined,
      { joinWaitMs: 300 },
    );
    const request = await fixtureRequest();

    const first = post(app, request);
    await delay(300);
    const waiting = await post(app, request);
    expect(waiting.statusCode).toBe(503);
    expect(waiting.headers["retry-after"]).toBe(String(STILL_EXECUTING_RETRY_AFTER_SECONDS));
    expect(waiting.json()).toMatchObject({
      version: "1",
      type: "MpasHttpError",
      error: { code: "timeout", retryable: true },
    });
    expect(waiting.json()).not.toHaveProperty("result");

    await first;
    const late = await post(app, request);
    expect(late.json()).toMatchObject({ result: "rejected", error: { code: "REPLAY_DETECTED" } });
    expect(executingEvents(journal)).toHaveLength(1);
  });

  it("sends MCP's cancellation notification upstream when the dispatch timeout expires", async () => {
    const dir = await makeTargetConfigDir(cancelRecordingServer, 800);
    const cancelLog = join(dir, "cancelled.jsonl");
    const configPath = join(dir, "github-target.json");
    const config = await readJson<{ executionTarget: { env: Record<string, string> } }>(configPath);
    config.executionTarget.env.CANCEL_LOG = cancelLog;
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
    const app = await makeApp(dir);

    const response = await submitFixture(app, "valid-no-approval-required.json");
    expect(response.json()).toMatchObject({ result: "indeterminate", error: { code: "DISPATCH_TIMEOUT" } });

    let logged = "";
    for (let attempt = 0; attempt < 40 && !logged; attempt += 1) {
      logged = await readFile(cancelLog, "utf8").catch(() => "");
      if (!logged) await delay(50);
    }
    expect(JSON.parse(logged.trim().split("\n")[0]!)).toMatchObject({
      method: "notifications/cancelled",
      params: { requestId: expect.anything() },
    });
  });
});

it("R02 authenticates direct Actions and checks addressing and hashes before claiming a nonce", async () => {
  const audience = "https://adapter.example";
  const signer = await KeyManager.fromFile(join(fixturesDir, "test-keys/proposer.json"));
  const recipient = (await readJson<KeyFixture>(join(fixturesDir, "test-keys/adapter.json"))).did;
  const path = "/mpas/v1/verifier/action";
  const app = await makeApp(undefined, undefined, undefined, {
    auth: { enforcement: true, audiences: [audience] },
  });
  const pkg = await readJson<ActionPackage>(join(fixturesDir, "core/valid-no-approval-required.json"));
  const body = buildDeliveryEnvelope({
    sender: signer.did,
    recipients: [recipient],
    audience,
    payload: { version: "1", type: "ActionRequest", actionPackage: pkg },
  });
  const send = async (input: unknown, change = false) => {
    const payload = JSON.stringify(input);
    const headers = await signMpasRfc9421({
      method: "POST",
      path,
      signer,
      body: Buffer.from(payload),
      nonce: "fixed-test-nonce-12345",
    });
    return app.inject({
      method: "POST",
      url: path,
      headers: { ...headers, "content-type": "application/mpas+json" },
      payload: payload + (change ? " " : ""),
    });
  };
  expect((await send(body, true)).statusCode).toBe(400);
  expect((await send({ ...body, audience: "https://other.example" })).statusCode).toBe(401);
  for (const recipients of [[], [recipient, recipient], [recipient, signer.did], [signer.did]]) {
    expect((await send({ ...body, recipients })).statusCode).toBe(400);
  }
  const bad = structuredClone(body);
  bad.payload.actionPackage.executionPayload = {};
  expect((await send(bad)).statusCode).toBe(400);
  expect((await send(body)).statusCode).toBe(200);
  expect((await send(body)).statusCode).toBe(401);
});
