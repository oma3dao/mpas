import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KeyManager,
  generateEd25519Key,
  signMpasRfc9421,
  type MpasRfc9421Signer,
} from "@oma3/mpas";
import { CompactSign, importJWK, type JWK } from "jose";
import { canonicalize } from "json-canonicalize";
import { afterEach, describe, expect, it } from "vitest";
import {
  createCoordinationApiServer,
  type CoordinationAuthOptions,
} from "../../src/coordination/coordination-api-server.js";
import { CoordinationStore } from "../../src/coordination/store.js";
import type {
  CoordinationActionCancelRequest,
  CoordinationActionRequest,
  CoordinationApprovalSubmission,
  CoordinationPollRequest,
} from "../../src/coordination/types.js";
import { TraceLogger, TraceWriter } from "../../src/core/trace.js";
import type { ActionPackage, Approval, Decision, Did, Hash } from "../../src/core/types.js";
import { computeJsonHash } from "../../src/core/verification.js";

interface FixtureKey {
  did: Did;
  kid: string;
  privateJwk: JWK;
}

interface FixtureSigner {
  fixture: FixtureKey;
  signer: KeyManager;
}

const AUDIENCE = "https://coordination.example.com";
const NOW = new Date("2026-06-05T18:03:30.000Z");
/** Deterministic clock pinned inside the fixture validity window. */
const FIXTURE_NOW = NOW.getTime();
const CREATED = new Date("2026-06-05T18:03:00.000Z");
const EXPIRES = new Date("2026-06-05T18:04:00.000Z");
const apps = new Set<ReturnType<typeof createCoordinationApiServer>>();
const temporaryDirectories = new Set<string>();

afterEach(async () => {
  await Promise.all([...apps].map((app) => app.close()));
  await Promise.all([...temporaryDirectories].map((path) => rm(path, { recursive: true, force: true })));
  apps.clear();
  temporaryDirectories.clear();
});

describe("coordination RFC 9421 authentication", () => {
  it("fails closed for missing or invalid enforcing configuration", () => {
    expect(() => createCoordinationApiServer({ auth: { enforcement: true } })).toThrow(/non-empty/);
    expect(() =>
      createCoordinationApiServer({ auth: { enforcement: true, audiences: [`${AUDIENCE}/`] } }),
    ).toThrow(/canonical audience origins/);
    expect(() =>
      createCoordinationApiServer({ auth: { enforcement: true, audiences: [AUDIENCE], signatureLifetimeSeconds: 61 } }),
    ).toThrow(/1 to 60/);
  });

  it("leaves health open but requires authentication on every protocol endpoint", async () => {
    const app = createApp();
    const health = await app.inject({ method: "GET", url: "/mpas/v1/coordination/health" });
    expect(health.statusCode).toBe(200);

    for (const path of [
      "/mpas/v1/action",
      "/mpas/v1/coordination/workflow",
      "/mpas/v1/coordination/action",
      "/mpas/v1/coordination/poll",
      "/mpas/v1/coordination/approval",
      "/mpas/v1/coordination/action-cancel",
      "/mpas/v1/coordination/delivery",
      "/mpas/v1/coordination/session",
    ]) {
      const response = await app.inject({
        method: "POST",
        url: path,
        payload: {},
      });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual(mpasError("authentication_required", "Authentication is required."));
    }

    const bodyless = await app.inject({ method: "POST", url: "/mpas/v1/coordination/poll" });
    expect(bodyless.statusCode).toBe(401);
    expect(bodyless.json()).toEqual(mpasError("authentication_required", "Authentication is required."));
  });

  it("authenticates a complete workflow and never counts transport authentication as an Approval", async () => {
    const app = createApp();
    const request = await coordinationActionRequest();
    const proposer = await fixtureSigner("proposer");
    const maintainerA = await fixtureSigner("maintainer-a");
    const maintainerB = await fixtureSigner("maintainer-b");

    const submit = await signedInject(app, "/mpas/v1/coordination/workflow", request, proposer.signer);
    expect(submit.statusCode).toBe(201);

    const pollA = await signedInject(
      app,
      "/mpas/v1/coordination/poll",
      pollRequest(maintainerA.fixture.did),
      maintainerA.signer,
    );
    expect(pollA.statusCode).toBe(200);
    expect(pollA.json().approvalRequests).toHaveLength(1);
    expect(pollA.json().actionUpdates).toHaveLength(0);

    for (const maintainer of [maintainerA, maintainerB]) {
      const approvalRequest: CoordinationApprovalSubmission = {
        version: "1",
        type: "CoordinationApprovalSubmission",
        actionEnvelopeHash: request.authorizationRequirements.actionEnvelopeHash,
        approval: await signApproval(
          request.authorizationRequirements.actionEnvelopeHash,
          maintainer.fixture,
          "approve",
        ),
      };
      const response = await signedInject(
        app,
        "/mpas/v1/coordination/approval",
        approvalRequest,
        maintainer.signer,
      );
      expect(response.statusCode).toBe(200);
    }

    const proposerPoll = await signedInject(
      app,
      "/mpas/v1/coordination/poll",
      pollRequest(proposer.fixture.did),
      proposer.signer,
    );
    expect(proposerPoll.json().actionUpdates[0]).toMatchObject({ state: "readyForSubmission" });
    expect(proposerPoll.json().actionUpdates[0].actionPackage.approvalBundle.approvals).toHaveLength(3);
  });

  it("accepts a correctly authenticated cancellation", async () => {
    const app = createApp();
    const request = await coordinationActionRequest();
    const proposer = await fixtureSigner("proposer");
    await signedInject(app, "/mpas/v1/coordination/workflow", request, proposer.signer);

    const cancel: CoordinationActionCancelRequest = {
      version: "1",
      type: "CoordinationActionCancelRequest",
      actionId: request.actionPackage.actionEnvelope.actionId,
      proposerDid: proposer.fixture.did,
    };
    const response = await signedInject(app, "/mpas/v1/coordination/workflow-cancel", cancel, proposer.signer);

    expect(response.statusCode).toBe(200);
    expect(response.json().state).toBe("cancelled");
  });

  it("rejects every endpoint identity mismatch and ineligible Approval signer with 403", async () => {
    const actionApp = createApp();
    const request = await coordinationActionRequest();
    const proposer = await fixtureSigner("proposer");
    const maintainerA = await fixtureSigner("maintainer-a");
    const adapter = await fixtureSigner("adapter");

    const mismatchedAction = await signedInject(
      actionApp,
      "/mpas/v1/coordination/workflow",
      request,
      maintainerA.signer,
    );
    expectPermissionDenied(mismatchedAction);

    const app = createApp();
    await signedInject(app, "/mpas/v1/coordination/workflow", request, proposer.signer);

    const mismatchedPoll = await signedInject(
      app,
      "/mpas/v1/coordination/poll",
      pollRequest(maintainerA.fixture.did),
      proposer.signer,
    );
    expectPermissionDenied(mismatchedPoll);

    const maintainerApproval: CoordinationApprovalSubmission = {
      version: "1",
      type: "CoordinationApprovalSubmission",
      actionEnvelopeHash: request.authorizationRequirements.actionEnvelopeHash,
      approval: await signApproval(request.authorizationRequirements.actionEnvelopeHash, maintainerA.fixture, "approve"),
    };
    const mismatchedApproval = await signedInject(
      app,
      "/mpas/v1/coordination/approval",
      maintainerApproval,
      proposer.signer,
    );
    expectPermissionDenied(mismatchedApproval);

    const adapterApproval: CoordinationApprovalSubmission = {
      ...maintainerApproval,
      approval: await signApproval(request.authorizationRequirements.actionEnvelopeHash, adapter.fixture, "approve"),
    };
    const ineligibleApproval = await signedInject(
      app,
      "/mpas/v1/coordination/approval",
      adapterApproval,
      adapter.signer,
    );
    expectPermissionDenied(ineligibleApproval);

    const cancel: CoordinationActionCancelRequest = {
      version: "1",
      type: "CoordinationActionCancelRequest",
      actionId: request.actionPackage.actionEnvelope.actionId,
      proposerDid: proposer.fixture.did,
    };
    const mismatchedCancel = await signedInject(
      app,
      "/mpas/v1/coordination/workflow-cancel",
      cancel,
      maintainerA.signer,
    );
    expectPermissionDenied(mismatchedCancel);

    const missingCancel = await signedInject(
      app,
      "/mpas/v1/coordination/workflow-cancel",
      { ...cancel, actionId: { value: "urn:uuid:missing" } },
      proposer.signer,
    );
    expectPermissionDenied(missingCancel);

    const missingHash = { alg: "sha-256", value: "missing-action" } as Hash;
    const missingApproval = await signedInject(
      app,
      "/mpas/v1/coordination/approval",
      {
        version: "1",
        type: "CoordinationApprovalSubmission",
        actionEnvelopeHash: missingHash,
        approval: await signApproval(missingHash, maintainerA.fixture, "approve"),
      },
      maintainerA.signer,
    );
    expectPermissionDenied(missingApproval);
  });

  it("allows exactly one concurrent mutation for a repeated nonce", async () => {
    const app = createApp();
    const request = await coordinationActionRequest();
    const proposer = await fixtureSigner("proposer");
    const signed = await buildSignedRequest(
      "/mpas/v1/coordination/workflow",
      request,
      proposer.signer,
      "concurrent-nonce",
    );

    const responses = await Promise.all([app.inject(signed), app.inject(signed)]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([201, 401]);
    expect(responses.find((response) => response.statusCode === 401)?.json()).toEqual(
      mpasError("signature_invalid", "Signature verification failed."),
    );
  });

  it("does not consume a nonce for identity or business-preflight failures", async () => {
    const request = await coordinationActionRequest();
    const proposer = await fixtureSigner("proposer");
    const maintainerA = await fixtureSigner("maintainer-a");

    const identityApp = createApp();
    const wrongIdentity = structuredClone(request);
    wrongIdentity.actionPackage.actionEnvelope.proposer.did = maintainerA.fixture.did;
    const identityFailure = await signedInject(
      identityApp,
      "/mpas/v1/coordination/workflow",
      wrongIdentity,
      proposer.signer,
      "reusable-identity-nonce",
    );
    expectPermissionDenied(identityFailure);
    const correctedIdentity = await signedInject(
      identityApp,
      "/mpas/v1/coordination/workflow",
      request,
      proposer.signer,
      "reusable-identity-nonce",
    );
    expect(correctedIdentity.statusCode).toBe(201);

    const preflightApp = createApp();
    await signedInject(preflightApp, "/mpas/v1/coordination/workflow", request, proposer.signer);
    const missingHash = { alg: "sha-256", value: "missing-action" } as Hash;
    const invalidApproval: CoordinationApprovalSubmission = {
      version: "1",
      type: "CoordinationApprovalSubmission",
      actionEnvelopeHash: request.authorizationRequirements.actionEnvelopeHash,
      approval: await signApproval(missingHash, maintainerA.fixture, "approve"),
    };
    const preflightFailure = await signedInject(
      preflightApp,
      "/mpas/v1/coordination/approval",
      invalidApproval,
      maintainerA.signer,
      "reusable-preflight-nonce",
    );
    expect(preflightFailure.statusCode).toBe(400);
    const correctedApproval: CoordinationApprovalSubmission = {
      ...invalidApproval,
      approval: await signApproval(
        request.authorizationRequirements.actionEnvelopeHash,
        maintainerA.fixture,
        "approve",
      ),
    };
    const correctedPreflight = await signedInject(
      preflightApp,
      "/mpas/v1/coordination/approval",
      correctedApproval,
      maintainerA.signer,
      "reusable-preflight-nonce",
    );
    expect(correctedPreflight.statusCode).toBe(200);
  });

  it("maps body digest mismatches to 400 and all other presented-signature failures to one generic response", async () => {
    const app = createApp();
    const maintainerA = await fixtureSigner("maintainer-a");
    const signed = await buildSignedRequest(
      "/mpas/v1/coordination/poll",
      pollRequest(maintainerA.fixture.did),
      maintainerA.signer,
    );
    const changedBody = signed.payload.replace("CoordinationPollRequest", "CoordinationPollRequesu");

    const digestMismatch = await app.inject({ ...signed, payload: changedBody });
    expect(digestMismatch.statusCode).toBe(400);
    expect(digestMismatch.json()).toEqual(mpasError("artifact_hash_mismatch", "Request body digest does not match."));

    const wrongAudience = await signedInject(
      app,
      "/mpas/v1/coordination/poll",
      pollRequest(maintainerA.fixture.did),
      maintainerA.signer,
      undefined,
      "https://other.example.com",
    );
    expect(wrongAudience.statusCode).toBe(401);
    expect(wrongAudience.json()).toEqual(mpasError("signature_invalid", "Signature verification failed."));
  });

  it("does not reveal whether a DID is known or has pending work on authentication failure", async () => {
    const app = createApp();
    const request = await coordinationActionRequest();
    const proposer = await fixtureSigner("proposer");
    const maintainerA = await fixtureSigner("maintainer-a");
    const adapter = await fixtureSigner("adapter");
    const unknownKey = await generateEd25519Key();
    const unknown: FixtureSigner = {
      fixture: unknownKey as FixtureKey,
      signer: KeyManager.fromJwk(unknownKey.privateJwk),
    };
    await signedInject(app, "/mpas/v1/coordination/workflow", request, proposer.signer);

    const identities = [maintainerA, adapter, unknown];
    const successful = await Promise.all(
      identities.map((identity) =>
        signedInject(
          app,
          "/mpas/v1/coordination/poll",
          pollRequest(identity.fixture.did),
          identity.signer,
        ),
      ),
    );
    expect(successful.map((response) => response.statusCode)).toEqual([200, 200, 200]);
    expect(successful[0].json().approvalRequests).toHaveLength(1);
    expect(successful[1].json().approvalRequests).toHaveLength(0);
    expect(successful[2].json().approvalRequests).toHaveLength(0);

    const responses = await Promise.all(
      identities.map((identity) =>
        signedInject(
          app,
          "/mpas/v1/coordination/poll",
          pollRequest(identity.fixture.did),
          identity.signer,
          undefined,
          "https://other.example.com",
        ),
      ),
    );

    expect(new Set(responses.map((response) => response.body))).toEqual(
      new Set([JSON.stringify(mpasError("signature_invalid", "Signature verification failed."))]),
    );
    expect(responses.map((response) => response.statusCode)).toEqual([401, 401, 401]);
  });

  it("does not write signature metadata, identities, nonces, or request bodies to traces", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mpas-auth-trace-"));
    temporaryDirectories.add(directory);
    const tracePath = join(directory, "trace.jsonl");
    const traceLogger = new TraceLogger("coordination", new TraceWriter(tracePath));
    const app = createApp({}, traceLogger);
    const request = await coordinationActionRequest();
    const proposer = await fixtureSigner("proposer");
    const signed = await buildSignedRequest(
      "/mpas/v1/coordination/workflow",
      request,
      proposer.signer,
      "secret-nonce-value",
    );

    const response = await app.inject(signed);
    expect(response.statusCode).toBe(201);
    const trace = await readFile(tracePath, "utf8");
    expect(trace).toContain("coordination_workflow_create");
    expect(trace).not.toContain("Signature-Input");
    expect(trace).not.toContain("secret-nonce-value");
    expect(trace).not.toContain(proposer.fixture.did);
    expect(trace).not.toContain(request.actionPackage.actionEnvelope.actionId.value);
    expect(trace).not.toContain(signed.payload);
    expect(trace).not.toContain(signed.headers["Signature"]);
  });
});

const authorizedReviewerDids = [(await fixtureKey("maintainer-a")).did, (await fixtureKey("maintainer-b")).did];

function createApp(auth: Partial<CoordinationAuthOptions> = {}, traceLogger?: TraceLogger) {
  const app = createCoordinationApiServer({
    store: new CoordinationStore({ now: FIXTURE_NOW }),
    traceLogger,
    authorizedReviewerDids,
    relayEnabled: true,
    auth: {
      enforcement: true,
      audiences: [AUDIENCE],
      now: () => NOW,
      ...auth,
    },
  });
  apps.add(app);
  return app;
}

function pollRequest(did: Did): CoordinationPollRequest {
  return { version: "1", type: "CoordinationPollRequest", did };
}

async function signedInject(
  app: ReturnType<typeof createCoordinationApiServer>,
  path: string,
  payload: object,
  signer: MpasRfc9421Signer,
  nonce?: string,
  audience = AUDIENCE,
  created = CREATED,
  expires = EXPIRES,
) {
  return app.inject(await buildSignedRequest(path, payload, signer, nonce, audience, created, expires));
}

async function buildSignedRequest(
  path: string,
  payload: object,
  signer: MpasRfc9421Signer,
  nonce?: string,
  audience = AUDIENCE,
  created = CREATED,
  expires = EXPIRES,
) {
  const body = JSON.stringify({ ...payload, audience });
  const headers = await signMpasRfc9421({
    method: "POST",
    path,
    body: Buffer.from(body),
    signer,
    nonce,
    created,
    expires,
  });
  return {
    method: "POST" as const,
    url: path,
    headers: { ...headers, "content-type": "application/mpas+json" } as Record<string, string>,
    payload: body,
  };
}

function expectPermissionDenied(response: { statusCode: number; json(): unknown }): void {
  expect(response.statusCode).toBe(403);
  expect(response.json()).toEqual(
    mpasError("permission_denied", "The authenticated identity is not permitted for this request."),
  );
}

function mpasError(code: string, message: string) {
  return { version: "1", type: "MpasHttpError", error: { code, message } };
}

async function coordinationActionRequest(): Promise<CoordinationActionRequest> {
  const actionPackage = await readJson<ActionPackage>("core/insufficient-approvals.json");
  const actionEnvelopeHash = computeJsonHash(actionPackage.actionEnvelope);
  const maintainerA = await fixtureKey("maintainer-a");
  const maintainerB = await fixtureKey("maintainer-b");
  return {
    version: "1",
    type: "CoordinationActionRequest",
    actionPackage,
    authorizationRequirements: {
      version: "1",
      type: "AuthorizationRequirements",
      actionEnvelopeHash,
      result: "additionalApprovalsRequired",
      verifier: { did: "did:web:adapter.local" },
      approvalRequirements: {
        anyOf: [
          {
            type: "threshold",
            threshold: 2,
            eligibleSigners: [maintainerA.did, maintainerB.did],
            decision: "approve",
          },
        ],
      },
    },
  };
}

async function signApproval(actionEnvelopeHash: Hash, signer: FixtureKey, decision: Decision): Promise<Approval> {
  const createdAt = "2026-06-05T18:03:00.000Z";
  const payload = {
    type: "ApprovalPayload",
    actionEnvelopeHash,
    decision,
    signerDid: signer.did,
    createdAt,
  };
  const key = await importJWK(signer.privateJwk, "EdDSA");
  const value = await new CompactSign(Buffer.from(canonicalize(payload)))
    .setProtectedHeader({ alg: "EdDSA", kid: signer.kid })
    .sign(key);
  return {
    version: "1",
    type: "Approval",
    actionEnvelopeHash,
    decision,
    signature: { format: "jws", value },
    createdAt,
  };
}

async function fixtureSigner(label: "proposer" | "maintainer-a" | "maintainer-b" | "adapter"): Promise<FixtureSigner> {
  const fixture = await fixtureKey(label);
  return { fixture, signer: KeyManager.fromJwk(fixture.privateJwk) };
}

async function fixtureKey(label: "proposer" | "maintainer-a" | "maintainer-b" | "adapter"): Promise<FixtureKey> {
  return readJson<FixtureKey>(`test-keys/${label}.json`);
}

async function readJson<T>(fixture: string): Promise<T> {
  return JSON.parse(await readFile(join(process.cwd(), "tests", "fixtures", fixture), "utf8")) as T;
}

it("R02/R04 checks recipient, sender, audience, hashes, expiry and response authority before consuming nonces", async () => {
  const store = new CoordinationStore({ now: FIXTURE_NOW });
  const { signer: p } = await fixtureSigner("proposer");
  const { signer: v } = await fixtureSigner("adapter");
  const { signer: other } = await fixtureSigner("maintainer-a");
  const app = createCoordinationApiServer({
    store,
    relayEnabled: true,
    relayResponseWaitMs: 12,
    authorizedRecipientDids: [other.did],
    auth: { enforcement: true, audiences: [AUDIENCE], now: () => NOW },
  });
  apps.add(app);
  const { actionPackage } = await coordinationActionRequest();
  const path = "/mpas/v1/verifier/action";
  const body = {
    version: "1",
    type: "DeliveryEnvelope",
    createdAt: CREATED.toISOString(),
    sender: p.did,
    recipients: [v.did],
    payload: { version: "1", type: "ActionRequest", actionPackage, idempotencyKey: "signed-retry" },
  };
  const nonce = "one-nonce-used-only-once";
  const submit = (payload: object) => signedInject(app, path, payload, p, nonce);
  for (const recipients of [[], [v.did, v.did], [other.did, v.did]])
    expect((await submit({ ...body, recipients })).statusCode).toBe(400);
  const changed = await buildSignedRequest(path, body, p, nonce);
  expect((await app.inject({ ...changed, payload: changed.payload + " " })).statusCode).toBe(400);
  expect((await signedInject(app, path, body, other, nonce)).statusCode).toBe(403);
  expect((await signedInject(app, path, body, p, nonce, "https://other.example")).statusCode).toBe(401);
  expect((await submit({ ...body, expiresAt: EXPIRES.toISOString() })).statusCode).toBe(400);
  const bad = structuredClone(body);
  bad.payload.actionPackage.executionPayload = {};
  expect((await submit(bad)).statusCode).toBe(400);
  expect(store.routingAudit()).toHaveLength(0);
  expect((await submit(body)).statusCode).toBe(503);
  expect((await submit(body)).statusCode).toBe(401);
  expect((await signedInject(app, path, { ...body, recipients: [other.did] }, p)).statusCode).toBe(409);
  expect(store.pollDeliveries(v.did).deliveries).toHaveLength(1);
  expect(store.pollDeliveries(other.did).deliveries).toHaveLength(0);
  const response = {
    version: "1",
    type: "ActionResponse",
    verifier: { did: v.did },
    result: "executed",
    actionEnvelopeHash: computeJsonHash(actionPackage.actionEnvelope),
  };
  const delivery = { ...body, sender: v.did, recipients: [p.did, other.did], payload: response };
  const deliver = (payload: object, signer = v, n?: string) =>
    signedInject(app, "/mpas/v1/relay/delivery", payload, signer, n);
  expect((await deliver(delivery, other)).statusCode).toBe(403);
  expect(
    (
      await deliver(
        { ...delivery, sender: other.did, payload: { ...response, verifier: { did: other.did } } },
        other
      )
    ).statusCode
  ).toBe(403);
  expect(
    (await deliver({ ...delivery, payload: { ...response, actionEnvelopeHash: computeJsonHash({}) } }, v, nonce))
      .statusCode
  ).toBe(404);
  expect((await deliver(delivery, v, nonce)).statusCode).toBe(200);
  expect((await signedInject(app, path, body, p)).json()).toEqual(response);
  expect((await deliver(delivery)).statusCode).toBe(200);
  for (const did of [p.did, other.did]) {
    const page = store.pollDeliveries(did);
    expect(page.deliveries).toHaveLength(2);
    expect(store.pollDeliveries(did, page.nextCursor).deliveries).toEqual([]);
    expect(store.pollDeliveries(did)).toEqual(page);
  }
  expect(store.routingAudit().filter((entry) => entry.purpose === "initialAction")).toHaveLength(1);
});

it("R06 discloses only to authorized named threshold and override reviewers", async () => {
  const { signer: p } = await fixtureSigner("proposer");
  const { signer: a } = await fixtureSigner("maintainer-a");
  const { signer: b } = await fixtureSigner("maintainer-b");
  const { signer: other } = await fixtureSigner("adapter");
  const store = new CoordinationStore({ now: FIXTURE_NOW });
  const app = createCoordinationApiServer({
    store,
    relayEnabled: true,
    authorizedReviewerDids: [a.did, b.did],
    auth: { enforcement: true, audiences: [AUDIENCE], now: () => NOW },
  });
  apps.add(app);
  const workflow = await coordinationActionRequest();
  const requirements = workflow.authorizationRequirements.approvalRequirements;
  requirements.anyOf = [{ type: "threshold", threshold: 1, eligibleSigners: [a.did] }];
  requirements.overrideSigners = [{ signer: other.did, permissions: ["approve"] }];
  const create = () =>
    signedInject(app, "/mpas/v1/coordination/workflow", workflow, p, "review-authorization-nonce");
  const reviews = async (s: KeyManager) =>
    (await signedInject(app, "/mpas/v1/coordination/poll", pollRequest(s.did), s)).json().approvalRequests;
  expect((await create()).statusCode).toBe(403);
  for (const signer of [a, b, other]) expect(await reviews(signer)).toEqual([]);
  requirements.overrideSigners = [{ signer: b.did, permissions: ["approve"] }];
  const threshold = { type: "threshold" as const, threshold: 1, eligibleSigners: [other.did] };
  requirements.anyOf = [{ type: "allOf", requirements: [threshold] }];
  expect((await create()).statusCode).toBe(403);
  for (const signer of [a, b, other]) expect(await reviews(signer)).toEqual([]);
  threshold.eligibleSigners = [a.did];
  expect((await create()).statusCode).toBe(201);
  for (const signer of [a, b]) {
    const [review] = await reviews(signer);
    expect(review.signerReviewSet.authorizationRequirements).toEqual(workflow.authorizationRequirements);
  }
  expect(await reviews(other)).toEqual([]);
  expect(store.routingAudit()).toEqual([]);
});

it("R06 denies review by default on an enforcing service, even for an authorized relay copy", async () => {
  const { signer: p } = await fixtureSigner("proposer");
  const { signer: a } = await fixtureSigner("maintainer-a");
  const app = createCoordinationApiServer({
    store: new CoordinationStore({ now: FIXTURE_NOW }),
    relayEnabled: true,
    authorizedRecipientDids: [a.did],
    auth: { enforcement: true, audiences: [AUDIENCE], now: () => NOW },
  });
  apps.add(app);
  const request = await coordinationActionRequest();
  expect((await signedInject(app, "/mpas/v1/coordination/workflow", request, p)).statusCode).toBe(403);
  expect(
    (await signedInject(app, "/mpas/v1/coordination/poll", pollRequest(a.did), a)).json().approvalRequests
  ).toEqual([]);
});
