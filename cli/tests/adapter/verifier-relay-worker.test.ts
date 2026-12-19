import { EventEmitter } from "node:events";
import { guardNotificationSocket } from "../../src/adapter/notification-socket.js";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  ActionRelayUnavailableError,
  MpasAuthError,
  buildDeliveryEnvelope,
  type ActionPackage,
  type ActionRequest,
  type ActionResponse,
  type RelayDeliveryResponse,
  type RelayNotificationConnection,
  type RelayPollResponse,
  type ActionRelayWebSocket,
  type DeliveryEnvelope,
  type Did,
} from "@oma3/mpas";
import {
  FileVerifierRelayStateStore,
  VerifierRelayWorker,
  type VerifierRelayClient,
  type VerifierRelayState,
  type VerifierRelayStateStore,
} from "../../src/adapter/verifier-relay-worker.js";
import { computeJsonHash } from "../../src/core/verification.js";

const fixtures = fileURLToPath(new URL("../fixtures/core/", import.meta.url));
const relayUrl = "https://relay.example";
const verifier = "did:jwk:verifier" as Did;
const maintainer = "did:jwk:maintainer" as Did;

describe("VerifierRelayWorker", () => {
  it.each([500, 502, 503, 504, undefined])("reconnects after early failure/close %s while fallback polling stays alive", async (status) => {
    const client = new FakeCoordinationClient();
    const events: Array<{ event: string; retryAfterMs?: number; message?: string }> = [];
    let recovered = false;
    vi.spyOn(client, "connectWorkNotifications").mockImplementation(async () => {
      const emitter = new EventEmitter();
      const socket = guardNotificationSocket({
        readyState: recovered ? 1 : 3,
        close: () => {},
        addEventListener: (type, listener) => { emitter.on(type, listener); },
        removeEventListener: (type, listener) => { emitter.off(type, listener); },
      });
      if (status && !recovered) emitter.emit("error", new Error(`Unexpected server response: ${status} secret`));
      if (!recovered) emitter.emit("close");
      return { socket, relayUrl, audience: relayUrl, did: verifier };
    });
    const worker = await VerifierRelayWorker.create({
      relayUrl, verifierDid: verifier, client, stateStore: new MemoryStateStore(),
      processAction: vi.fn(), fallbackPollIntervalMs: 5,
      reconnectInitialMs: 20, reconnectMaxMs: 40,
      onEvent: event => events.push(event),
    });
    worker.start();
    try {
      await vi.waitFor(() => expect(events.filter(e => e.event === "retry_scheduled").length).toBeGreaterThanOrEqual(2));
      expect(events.filter(e => e.event === "retry_scheduled").slice(0, 2).map(e => e.retryAfterMs)).toEqual([20, 40]);
      expect(client.pollCount).toBeGreaterThan(vi.mocked(client.connectWorkNotifications).mock.calls.length);
      expect(events.some(e => e.event === "fatal_error")).toBe(false);
      if (status) expect(events.find(e => e.event === "retry_scheduled")?.message).toBe(`WebSocket upgrade failed: Unexpected server response: ${status}`);
      recovered = true;
      await vi.waitFor(() => expect(worker.getStatus()).toBe("connected"));
    } finally { await worker.stop(); }
  });

  it("persists its cursor and response cache in a private state file", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "mpas-verifier-state-")), "state.json");
    const store = new FileVerifierRelayStateStore(path);
    const state = await store.load({ relayUrl, verifierDid: verifier });
    state.cursor = "cursor-7";

    await store.save(state);

    await expect(store.load({ relayUrl, verifierDid: verifier })).resolves.toMatchObject({
      relayUrl,
      verifierDid: verifier,
      cursor: "cursor-7",
    });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("loads the legacy coordination-named state shape as relay state", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "mpas-verifier-state-")), "state.json");
    await writeFile(path, JSON.stringify({
      version: "1",
      type: "MpasVerifierCoordinationState",
      coordinationUrl: relayUrl,
      verifierDid: verifier,
      cursor: "legacy-cursor",
      responses: {},
    }));

    const state = await new FileVerifierRelayStateStore(path).load({ relayUrl, verifierDid: verifier });

    expect(state).toMatchObject({
      type: "MpasVerifierRelayState",
      relayUrl,
      verifierDid: verifier,
      cursor: "legacy-cursor",
    });
  });

  it.each([[maintainer], [verifier, maintainer], [verifier, verifier]])("refuses an invalid delivery before advancing the cursor (%s)", async (...recipients) => {
    const envelope = await actionRequestEnvelope();
    const processAction = vi.fn(async () => actionResponse(envelope));
    const worker = await createWorker(new FakeCoordinationClient({ ...envelope, recipients }), new MemoryStateStore(), processAction);
    await expect(worker.pollNow()).rejects.toThrow();
    expect(processAction).not.toHaveBeenCalled();
    expect(worker.getCursor()).toBeUndefined();
  });

  it("polls an addressed Action, returns its response to the Proposer, and advances the cursor", async () => {
    const requestEnvelope = await actionRequestEnvelope();
    const store = new MemoryStateStore();
    const client = new FakeCoordinationClient(requestEnvelope);
    const processAction = vi.fn(async () => actionResponse(requestEnvelope));
    const worker = await createWorker(client, store, processAction);

    await worker.pollNow();

    expect(processAction).toHaveBeenCalledOnce();
    expect(client.submissions).toHaveLength(1);
    expect(client.submissions[0]).toMatchObject({
      sender: verifier,
      recipients: [requestEnvelope.sender],
      payload: {
        type: "ActionResponse",
        verifier: { did: verifier },
      },
    });
    expect(worker.getCursor()).toBe("cursor-1");
    expect(store.state?.responses).toEqual({});
  });

  it("persists and reuses the exact response when delivery submission must be retried", async () => {
    const requestEnvelope = await actionRequestEnvelope();
    const store = new MemoryStateStore();
    const client = new FakeCoordinationClient(requestEnvelope);
    client.submitFailures.push(new ActionRelayUnavailableError("temporary outage"));
    const processAction = vi.fn(async () => actionResponse(requestEnvelope));
    const worker = await createWorker(client, store, processAction);

    await expect(worker.pollNow()).rejects.toBeInstanceOf(ActionRelayUnavailableError);
    const cachedEnvelope = Object.values(store.state?.responses ?? {})[0]?.envelope;
    expect(cachedEnvelope).toBeDefined();
    expect(worker.getCursor()).toBeUndefined();

    await worker.pollNow();

    expect(processAction).toHaveBeenCalledOnce();
    expect(client.submissions).toEqual([cachedEnvelope]);
    expect(worker.getCursor()).toBe("cursor-1");
  });

  it("does not cache or deliver a pending response and retries the same delivery", async () => {
    const requestEnvelope = await actionRequestEnvelope();
    const store = new MemoryStateStore();
    const client = new FakeCoordinationClient(requestEnvelope);
    const terminal = actionResponse(requestEnvelope);
    const { error: _error, ...pendingBase } = terminal;
    const processAction = vi.fn()
      .mockResolvedValueOnce({ ...pendingBase, result: "pending" as const })
      .mockResolvedValueOnce(terminal);
    const worker = await createWorker(client, store, processAction);

    await expect(worker.pollNow()).rejects.toBeInstanceOf(ActionRelayUnavailableError);
    expect(store.state?.responses ?? {}).toEqual({});
    expect(client.submissions).toEqual([]);
    expect(worker.getCursor()).toBeUndefined();

    await worker.pollNow();

    expect(processAction).toHaveBeenCalledTimes(2);
    expect(client.submissions).toHaveLength(1);
    expect(worker.getCursor()).toBe("cursor-1");
  });

  it("addresses a requirements response only to the Proposer", async () => {
    const requestEnvelope = await actionRequestEnvelope();
    const client = new FakeCoordinationClient(requestEnvelope);
    const response = actionResponse(requestEnvelope);
    response.result = "additionalApprovalsRequired";
    response.authorizationRequirements = {
      version: "1",
      type: "AuthorizationRequirements",
      verifier: { did: verifier },
      actionEnvelopeHash: response.actionEnvelopeHash!,
      result: "additionalApprovalsRequired",
      approvalRequirements: {
        anyOf: [{ type: "threshold", threshold: 1, eligibleSigners: [maintainer] }],
      },
    };
    const worker = await createWorker(client, new MemoryStateStore(), async () => response);

    await worker.pollNow();

    expect(client.submissions[0]?.recipients).toEqual([requestEnvelope.sender]);
  });

  it("fails closed without advancing the cursor for an unsupported delivery payload", async () => {
    const requestEnvelope = await actionRequestEnvelope();
    const unsupported = {
      ...requestEnvelope,
      payload: { version: "1", type: "FutureDeliveryType" },
    } as unknown as DeliveryEnvelope<ActionRequest>;
    const client = new FakeCoordinationClient(unsupported);
    const events: string[] = [];
    const worker = await VerifierRelayWorker.create({
      relayUrl,
      verifierDid: verifier,
      client,
      stateStore: new MemoryStateStore(),
      processAction: vi.fn(),
      fallbackPollIntervalMs: 10,
      reconnectInitialMs: 1,
      reconnectMaxMs: 2,
      onEvent: (event) => events.push(event.event),
    });

    worker.start();
    await vi.waitFor(() => expect(worker.getStatus()).toBe("fatal"));
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(worker.getCursor()).toBeUndefined();
    expect(client.submissions).toEqual([]);
    expect(client.pollCount).toBe(1);
    expect(events).toContain("fatal_error");
    await worker.stop();
  });

  it("polls on connection and again after a payload-free work notification", async () => {
    const store = new MemoryStateStore();
    const client = new FakeCoordinationClient();
    const processAction = vi.fn();
    const worker = await createWorker(client, store, processAction);

    worker.start();
    await vi.waitFor(() => expect(client.pollCount).toBe(1));
    await client.notify();
    await vi.waitFor(() => expect(client.pollCount).toBe(2));
    await worker.stop();

    expect(client.connectCount).toBe(1);
    expect(client.socket.close).toHaveBeenCalled();
    expect(processAction).not.toHaveBeenCalled();
  });

  it.each([{ pageSizes: [3] }, { pageSizes: [2, 1] }])(
    "drains multiple actions across pages $pageSizes after one work notification",
    async ({ pageSizes }) => {
      const requests = await Promise.all([1, 2, 3].map(index =>
        actionRequestEnvelope(`urn:uuid:00000000-0000-4000-8000-00000000000${index}`)));
      const client = new FakeCoordinationClient();
      let available = false;
      const polls = vi.spyOn(client, "pollDeliveries").mockImplementation(async (options = {}) => {
        client.pollCount += 1;
        const offset = options.cursor ? Number(options.cursor.slice("cursor-".length)) : 0;
        const pageIndex = pageSizes.findIndex((_, index) =>
          pageSizes.slice(0, index).reduce((total, size) => total + size, 0) === offset);
        const deliveries = available && pageIndex >= 0
          ? requests.slice(offset, offset + pageSizes[pageIndex]!) : [];
        return {
          version: "1", type: "RelayPollResponse", deliveries: deliveries as unknown as RelayPollResponse["deliveries"],
          ...(deliveries.length ? { nextCursor: `cursor-${offset + deliveries.length}` }
            : options.cursor ? { nextCursor: options.cursor } : {}),
        };
      });
      const store = new MemoryStateStore();
      const processAction = vi.fn(async (envelope: DeliveryEnvelope<ActionRequest>) => actionResponse(envelope));
      const worker = await createWorker(client, store, processAction);

      worker.start();
      try {
        await vi.waitFor(() => expect(client.pollCount).toBe(1));
        available = true;
        await client.notify();

        expect(processAction.mock.calls.map(([envelope]) => envelope)).toEqual(requests);
        expect(client.submissions.map(envelope => envelope.payload.actionEnvelopeHash)).toEqual(
          requests.map(envelope => computeJsonHash(envelope.payload.actionPackage.actionEnvelope)));
        expect(polls.mock.calls.slice(1).map(([options]) => options?.cursor)).toEqual(
          pageSizes.length === 1 ? [undefined, "cursor-3"] : [undefined, "cursor-2", "cursor-3"]);
        expect(worker.getCursor()).toBe("cursor-3");
        expect(store.state?.responses).toEqual({});
        expect(client.connectCount).toBe(1);
      } finally { await worker.stop(); }
    },
  );

  it("resumes a partially delivered batch after restart without processing completed actions again", async () => {
    const requests = await Promise.all([1, 2, 3].map(index =>
      actionRequestEnvelope(`urn:uuid:00000000-0000-4000-8000-00000000000${index}`)));
    const client = new FakeCoordinationClient();
    vi.spyOn(client, "pollDeliveries").mockImplementation(async (options = {}) => ({
      version: "1", type: "RelayPollResponse",
      deliveries: options.cursor ? [] : requests as unknown as RelayPollResponse["deliveries"],
      nextCursor: "cursor-3",
    }));
    const submit = client.submitActionResponse.bind(client);
    const attempts: DeliveryEnvelope<ActionResponse>[] = [];
    vi.spyOn(client, "submitActionResponse").mockImplementation(async envelope => {
      attempts.push(structuredClone(envelope));
      if (attempts.length === 2) throw new ActionRelayUnavailableError("temporary outage mid-batch");
      return submit(envelope);
    });
    const store = new MemoryStateStore();
    const processAction = vi.fn(async (envelope: DeliveryEnvelope<ActionRequest>) => actionResponse(envelope));
    const worker = await createWorker(client, store, processAction);

    await expect(worker.pollNow()).rejects.toBeInstanceOf(ActionRelayUnavailableError);
    expect(processAction).toHaveBeenCalledTimes(2);
    expect(worker.getCursor()).toBeUndefined();
    expect(Object.values(store.state!.responses).map(response => response.delivered)).toEqual([true, false]);

    const restarted = await createWorker(client, store, processAction);
    await restarted.pollNow();

    expect(processAction.mock.calls.map(([envelope]) => envelope)).toEqual(requests);
    expect(attempts).toHaveLength(4);
    expect(attempts[2]).toEqual(attempts[1]);
    expect(client.submissions).toHaveLength(3);
    expect(restarted.getCursor()).toBe("cursor-3");
    expect(store.state?.responses).toEqual({});
  });

  it("reconnects and retries the same delivery after a transient processing failure", async () => {
    const requestEnvelope = await actionRequestEnvelope();
    const client = new FakeCoordinationClient(requestEnvelope);
    const processAction = vi.fn()
      .mockRejectedValueOnce(new ActionRelayUnavailableError("temporary adapter failure"))
      .mockResolvedValueOnce(actionResponse(requestEnvelope));
    const worker = await createWorker(client, new MemoryStateStore(), processAction);

    worker.start();
    await vi.waitFor(() => expect(worker.getCursor()).toBe("cursor-1"));

    expect(worker.getStatus()).toBe("connected");
    expect(client.connectCount).toBe(2);
    expect(client.sockets[0]?.close).toHaveBeenCalled();
    expect(processAction).toHaveBeenCalledTimes(2);
    expect(client.submissions).toHaveLength(1);
    await worker.stop();
  });

  it("stops rather than reconnecting after an authentication rejection", async () => {
    const store = new MemoryStateStore();
    const client = new FakeCoordinationClient();
    client.connectError = new MpasAuthError(403, "permission_denied", "not authorized");
    const worker = await createWorker(client, store, vi.fn(), 10);

    worker.start();
    await vi.waitFor(() => expect(worker.getStatus()).toBe("fatal"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(client.pollCount).toBe(0);
    await worker.stop();

    expect(client.connectCount).toBe(1);
  });
});

class MemoryStateStore implements VerifierRelayStateStore {
  state?: VerifierRelayState;

  async load(identity: { relayUrl: string; verifierDid: Did }): Promise<VerifierRelayState> {
    return this.state ?? {
      version: "1",
      type: "MpasVerifierRelayState",
      relayUrl: identity.relayUrl,
      verifierDid: identity.verifierDid,
      responses: {},
    };
  }

  async save(state: VerifierRelayState): Promise<void> {
    this.state = structuredClone(state);
  }
}

class FakeSocket implements ActionRelayWebSocket {
  readonly close = vi.fn(() => this.emit("close"));
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  addEventListener(type: "message" | "close" | "error", listener: (event: unknown) => void): void {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: "message" | "close" | "error", listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  private emit(type: "message" | "close" | "error"): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ type });
  }
}

class FakeCoordinationClient implements VerifierRelayClient {
  readonly sockets: FakeSocket[] = [];
  readonly submissions: DeliveryEnvelope<ActionResponse>[] = [];
  readonly submitFailures: Error[] = [];
  pollCount = 0;
  connectCount = 0;
  connectError?: Error;
  private onWorkAvailable?: () => void | Promise<void>;

  constructor(private readonly delivery?: DeliveryEnvelope<ActionRequest>) {}

  get socket(): FakeSocket {
    const socket = this.sockets.at(-1);
    if (!socket) throw new Error("No notification socket has been opened.");
    return socket;
  }

  async pollDeliveries(options: { cursor?: string } = {}): Promise<RelayPollResponse> {
    this.pollCount += 1;
    if (this.delivery && options.cursor === undefined) {
      return {
        version: "1",
        type: "RelayPollResponse",
        deliveries: [this.delivery as unknown as DeliveryEnvelope],
        nextCursor: "cursor-1",
      };
    }
    return {
      version: "1",
      type: "RelayPollResponse",
      deliveries: [],
      ...(options.cursor ? { nextCursor: options.cursor } : {}),
    };
  }

  async submitActionResponse(
    envelope: DeliveryEnvelope<ActionResponse>,
  ): Promise<RelayDeliveryResponse> {
    const failure = this.submitFailures.shift();
    if (failure) throw failure;
    this.submissions.push(structuredClone(envelope));
    return {
      version: "1",
      type: "RelayDeliveryResponse",
      accepted: true,
      createdAt: "2026-08-28T12:00:00.000Z",
    };
  }

  async connectWorkNotifications(input: {
    onWorkAvailable: () => void | Promise<void>;
  }): Promise<RelayNotificationConnection> {
    this.connectCount += 1;
    if (this.connectError) throw this.connectError;
    this.onWorkAvailable = input.onWorkAvailable;
    const socket = new FakeSocket();
    this.sockets.push(socket);
    return {
      socket,
      relayUrl,
      audience: relayUrl,
      did: verifier,
    };
  }

  async notify(): Promise<void> {
    await this.onWorkAvailable?.();
  }
}

async function createWorker(
  client: VerifierRelayClient,
  stateStore: VerifierRelayStateStore,
  processAction: (envelope: DeliveryEnvelope<ActionRequest>) => Promise<ActionResponse>,
  fallbackPollIntervalMs = 60_000,
): Promise<VerifierRelayWorker> {
  return VerifierRelayWorker.create({
    relayUrl,
    verifierDid: verifier,
    client,
    stateStore,
    processAction,
    fallbackPollIntervalMs,
    reconnectInitialMs: 1,
    reconnectMaxMs: 2,
  });
}

async function actionRequestEnvelope(actionId?: string): Promise<DeliveryEnvelope<ActionRequest>> {
  const actionPackage = JSON.parse(
    await readFile(`${fixtures}/insufficient-approvals.json`, "utf8"),
  ) as ActionPackage;
  // These worker tests stub the Verifier; signatures are exercised by core tests.
  if (actionId) actionPackage.actionEnvelope.actionId = { value: actionId };
  return buildDeliveryEnvelope({
    sender: actionPackage.actionEnvelope.proposer.did,
    recipients: [verifier],
    payload: {
      version: "1",
      type: "ActionRequest",
      actionPackage,
    },
  });
}

function actionResponse(envelope: DeliveryEnvelope<ActionRequest>): ActionResponse {
  return {
    version: "1",
    type: "ActionResponse",
    verifier: { did: verifier },
    actionEnvelopeHash: computeJsonHash(envelope.payload.actionPackage.actionEnvelope),
    result: "rejected",
    createdAt: "2026-08-28T12:00:00.000Z",
    error: { code: "TEST_REJECTION", message: "Rejected by test Verifier." },
  };
}
