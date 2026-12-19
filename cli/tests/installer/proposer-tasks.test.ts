import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { writeFile, readFile } from "node:fs/promises";
import { computeJsonHash, verifyApproval, KeyManager } from "@oma3/mpas";
import { ProposerStore } from "../../src/proposer/store.js";
import type { Tool } from "../../src/proposer/catalog.js";
import { fixture, verifier, tool } from "./proposer-fixture.js";
import { mode } from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());
const native = { content: [{ type: "text", text: "✓" }], isError: true, "x-test": { a: 1 } };
const response = (request: any, overrides: object = {}) =>
  Response.json({
    version: "1",
    type: "ActionResponse",
    verifier: { did: verifier },
    result: "executed",
    executionResult: native,
    actionEnvelopeHash: computeJsonHash(request.payload.actionPackage.actionEnvelope),
    ...overrides,
  });
const dbPath = (home: string) => join(home, "workflows/proposer/tasks.db");

describe("CLI workflow durability", () => {
  it("D04 passes native arguments unchanged and returns downstream tool errors", async () => {
    const captured: Tool[] = JSON.parse(
      await readFile(new URL("../fixtures/installer/proposer-native-tools.json", import.meta.url), "utf8"),
    );
    const strict = {
      name: "strict",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: { type: "string", format: "uuid" },
          email: { type: "string", format: "email" },
          count: { type: "number", default: 12 },
          remote: { $ref: "https://invalid.example/schema" },
        },
      },
    };
    const { add, app, cli, surface } = await fixture([...captured, strict, tool]);
    expect((await add()).exitCode).toBe(0);
    const requests = vi.fn(async (_url, init) => response(JSON.parse(init.body)));
    vi.stubGlobal("fetch", requests);
    for (const definition of [...captured, strict])
      expect(JSON.parse((await cli("help", app, definition.name)).stdout)).toEqual(definition);
    const calls = [
      { name: "get_file_contents", args: { owner: "example", repo: "demo", path: "README.md" } },
      { name: "list_deployments", args: { limit: 7, environment_id: null } },
      { name: tool.name, args: { data: 42, extra: true } },
      { name: strict.name, args: { count: "02", extra: [false, null, { text: "☀ $(false)" }] } },
      { name: strict.name },
    ];
    for (const { name, args } of calls) {
      const flags = args === undefined ? [] : ["--json", JSON.stringify(args)];
      const call = await cli("call", app, name, ...flags);
      expect(call.exitCode, call.stderr).toBe(0);
      expect(JSON.parse(call.stdout).result).toEqual(native);
      const { payload } = JSON.parse(requests.mock.calls.at(-1)![1].body);
      expect(payload.actionPackage.executionPayload).toEqual({ name, arguments: args ?? {} });
      expect(payload.upstreamBinding.toolSurface).toEqual(surface.toolSurface);
    }
    expect(requests).toHaveBeenCalledTimes(calls.length);
  });

  it("D03–05 T01–03 commits before submission and returns the native result", async () => {
    const { home, cli, app, add } = await fixture();
    expect((await add()).exitCode).toBe(0);
    const key = await KeyManager.fromFile(join(home, "keys/signing-key.json"));
    const messages: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, init) => {
        const db = new DatabaseSync(dbPath(home), { readOnly: true });
        messages.push({
          body: JSON.parse(init.body),
          headers: init.headers,
          redirect: init.redirect,
          record: db
            .prepare(
              "SELECT * FROM workflows JOIN proposer_context ON task_id=action_id ORDER BY created_at DESC LIMIT 1",
            )
            .get(),
        });
        db.close();
        return response(JSON.parse(init.body));
      }),
    );
    const input = { data: "café $(false) こんにちは" };
    for (let i = 0; i < 2; i++) {
      const result = await cli("call", app, tool.name, "--json", JSON.stringify(input));
      expect(result.exitCode, result.stderr).toBe(0);
      const task = JSON.parse(result.stdout);
      const { body, record, redirect } = messages[i];
      expect(record.action_id).toBe(task.taskId);
      expect(record.action_idempotency_key).toBe(body.payload.idempotencyKey);
      expect(record.context).toContain(verifier);
      expect(body).toMatchObject({ audience: "http://127.0.0.1:7544", sender: key.did, recipients: [verifier] });
      expect(redirect).toBe("manual");
      const pkg = body.payload.actionPackage;
      expect(pkg.executionPayload).toEqual({ name: tool.name, arguments: input });
      expect(pkg.actionEnvelope.executionPayloadHash).toEqual(computeJsonHash(pkg.executionPayload));
      expect(await verifyApproval(pkg.approvalBundle.approvals[0], key.publicKey, key.did)).toBe(true);
      expect(task.status).toBe("completed");
      expect(task._meta).toBeUndefined();
      expect(task.result).toEqual(native);
      expect(JSON.parse((await cli("status", task.taskId)).stdout)).toEqual(task);
    }
    expect(messages).toHaveLength(2);
    for (const key of ["action_id", "current_action_id", "action_idempotency_key"])
      expect(messages[0].record[key]).not.toBe(messages[1].record[key]);
    expect(JSON.parse((await cli("tasks")).stdout)).toHaveLength(2);
    expect(await mode(dbPath(home))).toBe(0o600);
  });

  it("D06 T04–06 refuses conflicting responses and redirects without failing over", async () => {
    const { cli, app, add } = await fixture();
    await add();
    const requests = vi.fn(async (_url, init) =>
      response(JSON.parse(init.body), { verifier: { did: "did:web:wrong.example" } }),
    );
    vi.stubGlobal("fetch", requests);
    for (const bad of [
      undefined,
      new Response(null, { status: 307, headers: { location: "https://wrong.example/" } }),
      Response.json({}),
    ]) {
      if (bad) requests.mockResolvedValueOnce(bad);
      const r = await cli("call", app, tool.name);
      expect(r.exitCode, r.stderr).toBe(0);
      const task = JSON.parse(r.stdout);
      expect(task).toMatchObject({ status: "completed", result: { isError: true } });
      expect(task.result).not.toEqual(native);
      await cli("status", task.taskId);
    }
    expect(requests).toHaveBeenCalledTimes(3);
  });

  it("T06–11 respects retry floors, changed routes, key rotation and local-only reads", async () => {
    const { cli, app, home, add } = await fixture();
    await add();
    const fetcher = vi.fn(async () => new Response("", { status: 503, headers: { "retry-after": "120" } }));
    vi.stubGlobal("fetch", fetcher);
    const r = await cli("call", app, tool.name);
    expect(r.exitCode, r.stderr).toBe(0);
    const task = JSON.parse(r.stdout);
    expect(task.pollIntervalMs).toBeGreaterThan(110000);
    expect(task._meta["org.oma3/mpas"]).toMatchObject({ version: "3" });
    await cli("status", task.taskId);
    const path = join(home, "account.json");
    const account = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...account, actionUrl: "https://other.example" }));
    expect((await cli("status", task.taskId)).exitCode).not.toBe(0);
    expect(JSON.parse((await cli("tasks")).stdout)).toHaveLength(1);
    await writeFile(path, JSON.stringify(account));
    const other = await fixture();
    for (const file of ["account.json", "keys/signing-key.json"])
      await writeFile(join(home, file), await readFile(join(other.home, file)));
    expect(JSON.parse((await cli("tasks")).stdout)).toEqual([]);
    const foreign = await cli("status", task.taskId);
    expect(foreign).toEqual(await cli("status", "unknown"));
    expect(foreign.exitCode).not.toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

it("T05–08 applies one poll to two routes, observes each separately, then retires A2 for A3", async () => {
  const { home, cli, app, add } = await fixture();
  const sign = await KeyManager.fromFile(join((await fixture()).home, "keys/signing-key.json"));
  const { ApprovalBuilder } = await import("@oma3/mpas");
  const routes = join(home, "routes.json");
  const second = "did:web:second.example";
  await writeFile(
    routes,
    JSON.stringify([
      { url: "https://first.example", verifierDid: verifier },
      { url: "https://second.example", verifierDid: second },
    ]),
  );
  expect((await add("--routes", routes)).exitCode).toBe(0);
  const requests: any[] = [];
  const registered: any[] = [];
  const updates: any[] = [];
  let polls = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init) => {
        const body = JSON.parse(init.body);
        if (body.type === "CoordinationPollRequest") {
          polls++;
          return Response.json({
            version: "1",
            type: "CoordinationPollResponse",
            approvalRequests: [],
            actionUpdates: updates,
          });
        }
        if (body.type === "CoordinationActionRequest") {
          registered.push(body);
          const pkg = structuredClone(body.actionPackage);
          const envelope = pkg.actionEnvelope;
          const actionRef = {
            version: "1",
            type: "ActionRef",
            actionId: envelope.actionId,
            actionEnvelopeHash: computeJsonHash(envelope),
          };
          const approval = await new ApprovalBuilder({ signer: sign }).buildApproval(envelope, "approve");
          pkg.approvalBundle.approvals.push(approval);
          updates.push({
            version: "1",
            type: "CoordinationActionUpdate",
            actionRef,
            state: "readyForSubmission",
            actionPackage: pkg,
            expiresAt: envelope.expiresAt,
          });
          return Response.json({
            version: "1",
            type: "CoordinationActionResponse",
            actionRef,
            state: "awaitingApprovals",
          });
        }
        requests.push({ url, body });
        const did = body.recipients[0];
        const pkg = body.payload.actionPackage;
        const result = "additionalApprovalsRequired";
        if (pkg.approvalBundle.approvals.length === 1 || (did === verifier && registered.length === 2)) {
          vi.setSystemTime(Date.now() + 1000);
          return response(body, {
            result,
            executionResult: undefined,
            verifier: { did },
            authorizationRequirements: {
              version: "1",
              type: "AuthorizationRequirements",
              verifier: { did },
              result,
              actionEnvelopeHash: computeJsonHash(pkg.actionEnvelope),
              approvalRequirements: {
                anyOf: [{ type: "threshold", threshold: 1, eligibleSigners: [sign.did], decision: "approve" }],
              },
            },
          });
        }
        return response(body, { verifier: { did } });
      }),
    );
    const start = async (did: string) =>
      JSON.parse((await cli("call", app, tool.name, "--verifier-did", did)).stdout);
    const status = async (task: string) => JSON.parse((await cli("status", task)).stdout);
    const a = await start(verifier);
    const b = await start(second);
    expect(polls).toBe(0);
    expect(requests).toHaveLength(2);
    expect(registered).toHaveLength(2);
    const meta = (task: any) => task._meta["org.oma3/mpas"];
    expect(meta(b).coordinationCheckedAt).toBeNull();
    const a3 = await status(a.taskId);
    expect(meta(a3).actionId).not.toBe(meta(a).actionId);
    expect(registered).toHaveLength(3);
    expect(requests).toHaveLength(3);
    expect(requests[2].url).toContain("first.example");
    expect((await status(b.taskId)).result).toEqual(native);
    expect(requests[3].url).toContain("second.example");
    expect((await status(a.taskId)).status).toBe("working");
    expect(polls).toBe(1);
    vi.setSystemTime(Date.now() + 10_001);
    // Even a retired Action's terminal update must not settle the replacement.
    updates[0].state = "rejected";
    expect((await status(a.taskId)).result).toEqual(native);
    expect(polls).toBe(2);
    const submissions = requests.filter((r) => r.body.recipients[0] === verifier).map((r) => r.body.payload);
    for (const get of [
      (r: any) => r.idempotencyKey,
      (r: any) => r.actionPackage.actionEnvelope.actionId.value,
      (r: any) => r.actionPackage.approvalBundle.actionEnvelopeHash.value,
      (r: any) => r.actionPackage.actionEnvelope.expiresAt,
      (r: any) => r.actionPackage.approvalBundle.approvals[0].signature.value,
    ])
      expect(new Set(submissions.map(get)).size).toBe(3);
    for (const r of submissions) {
      expect(r.actionPackage.executionPayload).toEqual({ name: tool.name, arguments: {} });
      expect(r.upstreamBinding).toEqual(submissions[0].upstreamBinding);
    }
    expect(new Set(registered.map((r) => r.idempotencyKey)).size).toBe(3);

    // A service returning an otherwise valid update for another service
    // or account cannot settle that task or stamp it as freshly polled.
    const accountPath = join(home, "account.json");
    const account = JSON.parse(await readFile(accountPath, "utf8"));
    const otherService = { ...account, coordinationUrl: "https://elsewhere.example" };
    const isolated = await start(second);
    const original = updates.at(-1);
    await writeFile(accountPath, JSON.stringify(otherService));
    expect((await cli("status", isolated.taskId)).exitCode).not.toBe(0);
    expect(polls).toBe(2);
    const observed = await start(verifier);
    const unrelated = structuredClone(original);
    unrelated.actionRef.actionId.value = "urn:uuid:71c708d4-478e-4d43-913f-d342d99944c5";
    updates.push(unrelated);
    original.state = "rejected";
    expect((await status(observed.taskId)).result).toEqual(native);
    expect(polls).toBe(3);
    const db = new DatabaseSync(dbPath(home), { readOnly: true });
    try {
      const row = db
        .prepare(
          "SELECT checked_at, resolved_at FROM proposer_context JOIN workflows ON task_id=action_id WHERE task_id=?",
        )
        .get(isolated.taskId);
      expect(row).toMatchObject({ checked_at: null, resolved_at: null });
    } finally {
      db.close();
    }
    original.state = "readyForSubmission";
    await writeFile(accountPath, JSON.stringify({ ...account, actionUrl: "https://new-default.example" }));
    vi.setSystemTime(Date.now() + 10_001);
    expect((await status(isolated.taskId)).result).toEqual(native);
    expect(requests.at(-1).url).toContain("second.example");
    expect(polls).toBe(4);
  } finally {
    vi.useRealTimers();
  }
});

it("T03 T11 expires before I/O, retains terminal records, purges and protects SQLite side files", async () => {
  const { home, cli, app, add } = await fixture();
  await add();
  const requests = vi.fn(async () => new Response("", { status: 503 }));
  vi.stubGlobal("fetch", requests);
  const original = JSON.parse((await cli("call", app, tool.name)).stdout);
  const db = new DatabaseSync(dbPath(home));
  try {
    db.exec("PRAGMA journal_mode=WAL; BEGIN; SELECT * FROM workflows; COMMIT");
    for (const suffix of ["", "-wal", "-shm"]) expect(await mode(dbPath(home) + suffix)).toBe(0o600);
  } finally {
    db.close();
  }
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + 31 * 60000);
    const check = () => cli("status", original.taskId);
    const expired = JSON.parse((await check()).stdout);
    expect(expired).toMatchObject({
      status: "completed",
      result: { isError: true, structuredContent: { code: "ACTION_EXPIRED_BEFORE_RESOLUTION" } },
    });
    expect(expired._meta).toBeUndefined();
    vi.setSystemTime(Date.now() + 86_399_000);
    expect(JSON.parse((await check()).stdout)).toEqual(expired);
    vi.setSystemTime(Date.now() + 2000);
    expect((await check()).exitCode).not.toBe(0);
    expect(JSON.parse((await cli("tasks")).stdout)).toEqual([]);
    expect(requests).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["REPLAY_DETECTED", "ACTION_ID_HASH_MISMATCH"])(
  "T06 treats %s after a lost initial response as an unknown outcome",
  async (code) => {
    const { cli, app, add } = await fixture();
    await add();
    const fetcher = vi.fn(async (_url, init) =>
      response(JSON.parse(init.body), {
        result: "rejected",
        executionResult: undefined,
        error: { code, message: "already dispatched" },
      }),
    );
    fetcher.mockRejectedValueOnce(new TypeError("response lost"));
    vi.stubGlobal("fetch", fetcher);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const first = JSON.parse((await cli("call", app, tool.name)).stdout);
      expect(first.status).toBe("working");
      vi.setSystemTime(Date.now() + first.pollIntervalMs + 1);
      const result = JSON.parse((await cli("status", first.taskId)).stdout);
      expect(result.status).toBe("completed");
      expect(result.result.content[0].text).toMatch(/uncertain/i);
      expect(result.result.structuredContent.code).toBe("RESULT_UNAVAILABLE");
      expect(result.result.isError).toBe(true);
      expect(JSON.parse((await cli("status", result.taskId)).stdout)).toEqual(result);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(fetcher.mock.calls[1][1].body).toBe(fetcher.mock.calls[0][1].body);
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each(["normal", "restart"])("T05 preserves approval feedback after pending (%s)", async (mode) => {
  const { cli, app, add } = await fixture();
  await add();
  const approvalRequirements = {
    anyOf: [{
      type: "allOf",
      requirements: [
        { type: "threshold", threshold: 1, eligibleSigners: ["did:web:human.example"] },
        { type: "threshold", threshold: 1, eligibleSigners: ["did:web:second.example"] },
      ],
    }],
    overrideSigners: [{ signer: "did:web:override.example", permissions: ["approve"] }],
  };
  const expectedReviewArtifact = "did:artifact:hint";
  let registration: unknown;
  const requests: string[] = [];
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, init) => {
        const body = JSON.parse(init.body);
        requests.push(body.type);
        if (requests.length === 1) return response(body, { result: "pending", executionResult: undefined });
        if (requests.length === 2) {
          const result = "additionalApprovalsRequired";
          return response(body, {
            result,
            expectedReviewArtifact,
            executionResult: undefined,
            authorizationRequirements: {
              version: "1",
              type: "AuthorizationRequirements",
              result,
              verifier: { did: verifier },
              actionEnvelopeHash: computeJsonHash(body.payload.actionPackage.actionEnvelope),
              approvalRequirements,
            },
          });
        }
        // A changed Verifier policy could now authorize a forbidden resend of A1.
        if (body.type === "DeliveryEnvelope") return response(body);
        registration = body;
        const envelope = body.actionPackage.actionEnvelope;
        return Response.json({
          version: "1",
          type: "CoordinationActionResponse",
          state: "awaitingApprovals",
          actionRef: {
            version: "1",
            type: "ActionRef",
            actionId: envelope.actionId,
            actionEnvelopeHash: computeJsonHash(envelope),
          },
        });
      }),
    );
    const first = JSON.parse((await cli("call", app, tool.name)).stdout);
    expect(first._meta["org.oma3/mpas"].authorizationState).toBe("pending");
    vi.setSystemTime(Date.now() + first.pollIntervalMs + 5);
    if (mode === "restart") {
      const save = ProposerStore.prototype.saveLastActionResponse;
      const interrupt = vi.spyOn(ProposerStore.prototype, "saveLastActionResponse").mockImplementationOnce(
        function (this: ProposerStore, taskId, feedback) {
          save.call(this, taskId, feedback);
          throw new Error("Interrupted after saving approval feedback");
        },
      );
      try {
        expect((await cli("status", first.taskId)).exitCode).toBe(1);
        expect(interrupt).toHaveBeenCalledWith(
          first.taskId,
          expect.objectContaining({
            result: "additionalApprovalsRequired",
            actionEnvelopeHash: first._meta["org.oma3/mpas"].actionEnvelopeHash,
          }),
        );
        expect(requests).toEqual(["DeliveryEnvelope", "DeliveryEnvelope"]);
      } finally {
        interrupt.mockRestore();
      }
    }
    const second = JSON.parse((await cli("status", first.taskId)).stdout);
    expect(requests).toEqual(["DeliveryEnvelope", "DeliveryEnvelope", "CoordinationActionRequest"]);
    expect(second.statusMessage).toBe("Awaiting MPAS authorization.");
    expect(second.taskId).toBe(first.taskId);
    expect(second._meta["org.oma3/mpas"].actionId).not.toEqual(first._meta["org.oma3/mpas"].actionId);
    expect(second._meta["org.oma3/mpas"].requirements).toEqual(approvalRequirements);
    expect(registration).toMatchObject({
      type: "CoordinationActionRequest",
      expectedReviewArtifact,
      authorizationRequirements: {
        approvalRequirements,
        actionEnvelopeHash: second._meta["org.oma3/mpas"].actionEnvelopeHash,
      },
    });
  } finally {
    vi.useRealTimers();
  }
});

it("T05 rejects an unachievable nested threshold before contacting Coordination", async () => {
  const { cli, app, add } = await fixture();
  await add();
  const requests = vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body);
    const result = "additionalApprovalsRequired";
    return response(body, {
      result,
      executionResult: undefined,
      authorizationRequirements: {
        version: "1",
        type: "AuthorizationRequirements",
        result,
        verifier: { did: verifier },
        actionEnvelopeHash: computeJsonHash(body.payload.actionPackage.actionEnvelope),
        approvalRequirements: {
          allOf: [{
            type: "anyOf",
            requirements: [{ type: "threshold", threshold: 2, eligibleSigners: ["did:web:one.example"] }],
          }],
        },
      },
    });
  });
  vi.stubGlobal("fetch", requests);
  const task = JSON.parse((await cli("call", app, tool.name)).stdout);
  expect(task).toMatchObject({ status: "completed", result: { isError: true } });
  expect(requests).toHaveBeenCalledTimes(1);
});

it("T02 T03 T11 reads cancellation locally and retains it through a later signed Action expiry", async () => {
  const { cli, add, home, app } = await fixture();
  await add();
  const { ActionPackageBuilder } = await import("@oma3/mpas");
  const { homePaths } = await import("../../src/cli/installer/account.js");
  const { catalog } = await import("../../src/proposer/catalog.js");
  const paths = homePaths(home);
  const account = JSON.parse(await readFile(paths.account, "utf8"));
  const [installed] = await catalog(paths, account);
  const signer = await KeyManager.fromFile(paths.key);
  const builder = new ActionPackageBuilder({
    signer,
    applicationDid: installed.applicationDid,
    executionProfile: installed.executionProfile,
  });
  // Retention must cover even a stored expiry beyond the builder's normal window.
  const payload = builder.buildPayload(tool.name, {});
  const envelope = builder.buildEnvelope(payload);
  envelope.expiresAt = new Date(Date.now() + 48 * 3_600_000).toISOString();
  const approval = await builder.signProposerApproval(envelope);
  const pkg = builder.assemblePackage(payload, envelope, approval);
  const store = await ProposerStore.open(paths, signer.did, {
    applicationDid: installed.applicationDid,
    artifactDid: installed.artifactDid,
    upstreamBinding: installed.upstreamBinding,
    destination: installed.destinations[0],
    coordinationUrl: account.coordinationUrl,
  });
  try {
    store.createWorkflow({
      taskId: "cancelled",
      actionId: pkg.actionEnvelope.actionId.value,
      actionPackage: pkg,
      actionEnvelopeHash: computeJsonHash(pkg.actionEnvelope).value,
      expiresAt: pkg.actionEnvelope.expiresAt,
      actionIdempotencyKey: "cancelled-test",
      toolName: tool.name,
    });
    store.cancelWorkflow("cancelled");
  } finally {
    store.close();
  }
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + 25 * 3_600_000);
    const terminal = JSON.parse((await cli("status", "cancelled")).stdout);
    expect(terminal.status).toBe("cancelled");
    expect(terminal._meta).toBeUndefined();
    expect(terminal.result).toBeUndefined();
    vi.setSystemTime(Date.now() + 24 * 3_600_000);
    expect((await cli("status", "cancelled")).exitCode).not.toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("T02 compares every stored workflow state's complete CLI output with the bridge task builder", async () => {
  const { cli, add, home } = await fixture();
  await add();
  const { ActionPackageBuilder, buildGetTaskResult } = await import("@oma3/mpas");
  const { homePaths } = await import("../../src/cli/installer/account.js");
  const { catalog } = await import("../../src/proposer/catalog.js");
  const paths = homePaths(home);
  const account = JSON.parse(await readFile(paths.account, "utf8"));
  const [app] = await catalog(paths, account);
  const signer = await KeyManager.fromFile(paths.key);
  const builder = new ActionPackageBuilder({
    signer,
    applicationDid: app.applicationDid,
    executionProfile: app.executionProfile,
  });
  const store = await ProposerStore.open(paths, signer.did, {
    applicationDid: app.applicationDid,
    artifactDid: app.artifactDid,
    upstreamBinding: app.upstreamBinding,
    destination: app.destinations[0],
    coordinationUrl: account.coordinationUrl,
  });
  const send = vi.fn();
  vi.stubGlobal("fetch", send);
  try {
    // Isolate rendering from advancement. A live claim and poll throttle
    // prevent observing these signed fixtures from triggering remote work.
    store.beginPoll(account.coordinationUrl);
    for (const state of [
      "created",
      "submittingToCoordination",
      "awaitingApprovals",
      "readyForSubmission",
      "submittingToVerifier",
      "awaitingVerifierResult",
      "resolved",
      "unresolvable",
      "cancelled",
    ] as const) {
      const pkg = await builder.buildFromToolCall(tool.name, {});
      const actionEnvelopeHash = computeJsonHash(pkg.actionEnvelope);
      store.createWorkflow({
        taskId: state,
        actionId: pkg.actionEnvelope.actionId.value,
        actionPackage: pkg,
        actionEnvelopeHash: actionEnvelopeHash.value,
        expiresAt: pkg.actionEnvelope.expiresAt,
        actionIdempotencyKey: "key-" + state,
        toolName: tool.name,
      });
      const approvalRequirements = {
        anyOf: [{ type: "threshold", threshold: 1, eligibleSigners: ["did:web:independent.example"] }],
      };
      if (state !== "created") store.saveAuthorizationRequirements(state, { approvalRequirements });
      if (state === "resolved") {
        store.resolveWorkflow(state, {
          kind: "resolved",
          actionResponse: { result: "executed", executionResult: native },
        });
      } else if (state === "unresolvable") {
        store.resolveWorkflow(state, {
          kind: "unresolvable",
          errorCode: "RESULT_UNAVAILABLE",
          errorMessage: "Uncertain",
        });
      } else if (state === "cancelled") {
        store.cancelWorkflow(state);
      } else {
        if (state !== "created") expect(store.compareAndSetState(state, "created", state)).toBe(true);
        if (state === "awaitingApprovals") store.markChecked([store.getWorkflow(state)!]);
        expect(store.claimWorkflow(state, store.workerId, 60_000)).toBe(true);
      }
      const record = store.getWorkflow(state)!;
      const checkedAt = store.context(state).checkedAt;
      const expected = buildGetTaskResult(record, {
        resultRetentionSeconds: 86_400,
        coordinationCheckedAt: checkedAt,
      });
      const result = await cli("status", state);
      expect(result.exitCode, result.stderr).toBe(0);
      const actual = JSON.parse(result.stdout);
      expect(actual).toEqual(expected);
      if (actual.status === "working") {
        const meta = actual._meta["org.oma3/mpas"];
        expect(meta.actionEnvelopeHash).toEqual(actionEnvelopeHash);
        expect(meta.requirements).toEqual(
          meta.authorizationState === "authorization_required" ? approvalRequirements : undefined,
        );
        expect(meta.coordinationCheckedAt).toBe(state === "awaitingApprovals" ? checkedAt : undefined);
        expect(actual.pollIntervalMs).toBe(state === "awaitingApprovals" ? 60_000 : 2000);
      } else expect(actual._meta).toBeUndefined();
    }
    expect(send).not.toHaveBeenCalled();
  } finally {
    store.close();
  }
});

it("T09 refuses a due retry after a plugin or binding change and resumes only after restoration", async () => {
  const { cli, add, app, record, metadata, plugin, home } = await fixture();
  expect((await add()).exitCode).toBe(0);
  const initial = JSON.parse(await readFile(record, "utf8"));
  const originalVersion = plugin.pluginVersion;
  const originalCommand = metadata.upstreamCommand;
  const send = vi.fn(async (_url, init) => response(JSON.parse(init.body)));
  send.mockResolvedValueOnce(new Response("", { status: 503 }));
  vi.stubGlobal("fetch", send);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const task = JSON.parse((await cli("call", app, tool.name)).stdout);
    vi.setSystemTime(Date.now() + task.pollIntervalMs + 50);
    const check = (...args: string[]) => cli("status", task.taskId, ...args);
    expect((await check("--verifier-did", verifier)).exitCode).not.toBe(0);
    for (const change of ["plugin", "binding"]) {
      plugin.pluginVersion = change === "plugin" ? "2.0.0" : originalVersion;
      metadata.upstreamCommand =
        change === "binding" ? ["docker", "tool@sha256:" + "a".repeat(64)] : originalCommand;
      expect((await add("--replace-config")).exitCode).toBe(0);
      expect((await check()).stderr).toContain("no longer authorized");
      expect(await readFile(initial.plugin.path, "utf8")).toBeTruthy();
      expect(JSON.parse((await cli("tasks")).stdout)).toHaveLength(1);
      expect(send).toHaveBeenCalledTimes(1);
    }
    metadata.upstreamCommand = originalCommand;
    expect((await add("--replace-config")).exitCode).toBe(0);
    expect(JSON.parse((await check()).stdout).result).toEqual(native);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1].body).toEqual(send.mock.calls[0][1].body);
    const db = new DatabaseSync(dbPath(home), { readOnly: true });
    try {
      expect(db.prepare("SELECT claimed_by FROM workflows").get()?.claimed_by).toBeNull();
    } finally {
      db.close();
    }
  } finally {
    vi.useRealTimers();
  }
});

it("T10 shares the account while a call is held, excludes writers, and distinguishes a refused call", async () => {
  const { cli, app, add, home, deps } = await fixture();
  await add();
  const { run } = await import("./helpers.js");
  let notify!: () => void;
  let unblock!: () => void;
  const entered = new Promise<void>((resolve) => {
    notify = resolve;
  });
  const released = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const send = vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.payload.actionPackage.executionPayload.arguments.data === "held") {
      notify();
      await released;
    }
    return response(body);
  });
  vi.stubGlobal("fetch", send);
  const held = cli("call", app, tool.name, "--json", '{"data":"held"}');
  try {
    await entered;
    for (const args of [["apps"], ["help"], ["help", app], ["tasks"]]) {
      const read = await cli(...args);
      expect(read.exitCode, read.stderr).toBe(0);
    }
    const [task] = JSON.parse((await cli("tasks")).stdout);
    expect(JSON.parse((await cli("status", task.taskId)).stdout).status).toBe("working");
    expect(JSON.parse((await cli("call", app, tool.name)).stdout).status).toBe("completed");
    expect(send).toHaveBeenCalledTimes(2);
    for (const args of [
      ["key", "rotate"],
      ["config", "--action", "https://new.example"],
    ]) {
      const result = await run([...args, "--home", home], deps);
      expect(result.stderr).toContain("MPAS_HOME_BUSY");
    }
    expect((await add("--replace-config")).stderr).toContain("MPAS_HOME_BUSY");
  } finally {
    unblock();
    await held;
  }
  expect((await add("--replace-config")).exitCode).toBe(0);
  const { acquireHomeLock } = await import("../../src/cli/installer/lock.js");
  const { homePaths } = await import("../../src/cli/installer/account.js");
  const unlock = await acquireHomeLock(homePaths(home), deps);
  try {
    const blocked = await cli("call", app, tool.name);
    expect(blocked.exitCode).not.toBe(0);
    expect(blocked.stderr).toContain("MPAS_HOME_BUSY");
    expect(blocked.stderr).toContain("No task was created");
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    await unlock();
  }
  expect(JSON.parse((await cli("tasks")).stdout)).toHaveLength(2);
});

it("T07 holds poll ownership beyond the start limit and releases it on close", async () => {
  const { home } = await fixture();
  const { homePaths } = await import("../../src/cli/installer/account.js");
  const paths = homePaths(home);
  const signer = await KeyManager.fromFile(paths.key);
  const first = await ProposerStore.open(paths, signer.did);
  const second = await ProposerStore.open(paths, signer.did);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    expect(first.beginPoll("https://service.example")).toBe(true);
    vi.setSystemTime(Date.now() + 11_000);
    expect(second.beginPoll("https://service.example")).toBe(false);
    expect(second.beginPoll("https://different.example")).toBe(true);
  } finally {
    first.close();
    try {
      expect(second.beginPoll("https://service.example")).toBe(true);
    } finally {
      second.close();
      vi.useRealTimers();
    }
  }
});
