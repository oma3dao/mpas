import {
  ActionEndpointClientError,
  buildDeliveryEnvelope,
  computeJsonHash,
  CoordinationResponseError,
  CoordinationUnavailableError,
  DEFAULT_ACTION_REQUEST_TIMEOUT_MS,
  deriveMpasAudience,
  parseActionRequestEnvelope,
  parseActionResponse,
  parseCoordinationPollResponse,
  readApprovalRequirements,
  signMpasRfc9421,
  strictJsonParse,
  verifyExecutionReceipt,
  type ActionPackage,
  type ActionRequest,
  type ActionResponse,
  type CoordinationActionResponse,
  type KeyManager,
  type WorkflowCoordinationService,
  type WorkflowRecord,
} from "@oma3/mpas";
import type { ProposerStore, TaskContext } from "./store.js";

const invalid = () =>
  new ActionEndpointClientError("Invalid or mismatched Verifier response. Execution is uncertain.", {
    retryable: false,
  });
const badCoordination = () => new CoordinationResponseError("Invalid Coordination response for this Action.");
const same = (a: unknown, b: unknown) => computeJsonHash(a).value === computeJsonHash(b).value;

// The SDK HTTP clients still follow redirects. Keep signed POSTs on the
// configured endpoint and share one deadline across the CLI invocation.
export class WorkflowTransport implements WorkflowCoordinationService {
  private readonly signal = AbortSignal.timeout(DEFAULT_ACTION_REQUEST_TIMEOUT_MS);
  private readonly deadline = performance.now() + DEFAULT_ACTION_REQUEST_TIMEOUT_MS;
  polled = false;

  constructor(private store: ProposerStore, private route: TaskContext, private signer: KeyManager) {}

  private async post(base: string, path: string, payload: object, action = false) {
    const url = base + "/mpas/v1/" + path;
    const body = JSON.stringify({ ...payload, audience: deriveMpasAudience(base) });
    const headers = await signMpasRfc9421({
      method: "POST",
      path: new URL(url).pathname,
      body: Buffer.from(body),
      signer: this.signer,
    });
    let response: Response;
    let text: string;
    try {
      if (performance.now() >= this.deadline || this.signal.aborted) throw new Error();
      response = await fetch(url, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/mpas+json", Accept: "application/mpas+json" },
        body,
        redirect: "manual",
        signal: this.signal,
      });
      text = await response.text();
    } catch {
      if (action)
        throw new ActionEndpointClientError("Verifier response unavailable. Execution is uncertain.", {
          retryable: true,
        });
      throw new CoordinationUnavailableError("Coordination response unavailable.");
    }
    let value: unknown;
    try {
      value = strictJsonParse(text);
    } catch {
      /* classify HTTP failures even without JSON */
    }
    if (!response.ok) {
      const { status } = response;
      const retry = response.headers.get("retry-after")?.trim();
      const delay = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry ?? "") - Date.now();
      const retryAfterMs = Number.isFinite(delay) ? Math.max(0, Math.min(delay, 8e15)) : undefined;
      const error = value as { type?: string; error?: { retryable?: boolean } } | undefined;
      const declared = error?.type === "MpasHttpError" ? error.error?.retryable : undefined;
      const retryable =
        status >= 400 && (typeof declared === "boolean" ? declared : status >= 500 || [408, 425, 429].includes(status));
      if (action)
        throw new ActionEndpointClientError(
          `Verifier HTTP ${status}. ${retryable ? "Execution is uncertain." : "Request refused."}`,
          { status, retryable, retryAfterMs },
        );
      if (retryable) throw new CoordinationUnavailableError("Coordination unavailable.", { status, retryAfterMs });
      throw new CoordinationResponseError(`Coordination request rejected (HTTP ${status}).`);
    }
    return value;
  }

  async submitActionRequest(request: ActionRequest) {
    const { actionEnvelope, executionPayload } = request.actionPackage;
    const record = this.store.getWorkflowByActionId(actionEnvelope.actionId.value);
    if (
      !record ||
      actionEnvelope.proposer.did !== this.signer.did ||
      !same(actionEnvelope, (record.actionPackage as ActionPackage).actionEnvelope) ||
      computeJsonHash(executionPayload).value !== actionEnvelope.executionPayloadHash.value
    )
      throw invalid();
    // Recover the window between saving approval feedback and atomically retiring A1.
    const last = record.lastActionResponse as ActionResponse | undefined;
    if (last?.result === "additionalApprovalsRequired" && last.actionEnvelopeHash?.value === record.actionEnvelopeHash)
      return last;
    const { url, verifierDid } = this.route.destination;
    const envelope = parseActionRequestEnvelope(
      buildDeliveryEnvelope({
        sender: this.signer.did,
        recipients: [verifierDid],
        payload: request,
        createdAt: actionEnvelope.createdAt,
        expiresAt: actionEnvelope.expiresAt,
      }),
    );
    const value = await this.post(url, "verifier/action", envelope, true);
    try {
      const response = parseActionResponse(value);
      const req = response.authorizationRequirements;
      if (
        response.verifier?.did !== verifierDid ||
        !same(response.actionEnvelopeHash, computeJsonHash(actionEnvelope)) ||
        (req &&
          (req.verifier.did !== verifierDid ||
            req.result !== response.result ||
            !same(req.actionEnvelopeHash, response.actionEnvelopeHash))) ||
        (response.result === "additionalApprovalsRequired" && req?.result !== "additionalApprovalsRequired")
      )
        throw invalid();
      if (
        req &&
        (req.version !== "1" ||
          req.type !== "AuthorizationRequirements" ||
          (req.expiresAt !== undefined && !(Date.parse(req.expiresAt) > Date.now())))
      )
        throw invalid();
      if (req?.result === "additionalApprovalsRequired") readApprovalRequirements(req.approvalRequirements);
      if (response.result !== "executed" && response.result !== "failed" && response.executionResult !== undefined)
        throw invalid();
      if (
        response.executionReceipt &&
        !(await verifyExecutionReceipt(response.executionReceipt, {
          verifier: { did: verifierDid },
          actionEnvelope,
          executionPayload,
        }))
      )
        throw invalid();
      return response;
    } catch {
      throw invalid();
    }
  }

  async createApprovalWorkflow(input: Parameters<WorkflowCoordinationService["createApprovalWorkflow"]>[0]) {
    const envelope = input.actionPackage.actionEnvelope;
    const record = this.store.getWorkflowByActionId(envelope.actionId.value);
    if (
      !record ||
      input.authorizationRequirements?.verifier.did !== this.route.destination.verifierDid ||
      input.authorizationRequirements.actionEnvelopeHash.value !== record.actionEnvelopeHash
    )
      throw badCoordination();
    const value = (await this.post(this.route.coordinationUrl, "coordination/workflow", {
      version: "1",
      type: "CoordinationActionRequest",
      ...input,
      idempotencyKey: this.store.context(record.taskId).registrationKey,
    })) as CoordinationActionResponse;
    if (
      value?.version !== "1" ||
      value.type !== "CoordinationActionResponse" ||
      value.actionRef?.version !== "1" ||
      value.actionRef.type !== "ActionRef" ||
      value.actionRef?.actionId?.value !== record.actionId ||
      value.actionRef.actionEnvelopeHash?.value !== record.actionEnvelopeHash ||
      value.actionRef.actionEnvelopeHash.alg !== "sha-256" ||
      !["awaitingApprovals", "readyForSubmission"].includes(value.state)
    )
      throw badCoordination();
    return value;
  }

  async pollWork() {
    // A corrupt poll page says nothing about the execution outcome of every
    // pending task. Keep those records intact for local reconciliation.
    try {
      return await this.readUpdates();
    } catch (error) {
      if (error instanceof CoordinationUnavailableError) throw error;
      throw new Error("Unable to validate Coordination updates.");
    }
  }

  private async readUpdates() {
    const value = await this.post(this.route.coordinationUrl, "coordination/poll", {
      version: "1",
      type: "CoordinationPollRequest",
      did: this.signer.did,
    });
    const page = parseCoordinationPollResponse(value);
    page.actionUpdates = page.actionUpdates.filter((update) => {
      const record = this.store.getWorkflowByActionId(update.actionRef.actionId.value);
      if (
        record?.state !== "awaitingApprovals" ||
        this.store.context(record.taskId).coordinationUrl !== this.route.coordinationUrl ||
        Date.parse(record.expiresAt) <= Date.now()
      )
        return false;
      if (
        update.type !== "CoordinationActionUpdate" ||
        update.version !== "1" ||
        !["awaitingApprovals", "readyForSubmission", "executed", "expired", "rejected", "cancelled"].includes(
          update.state,
        ) ||
        !same(update.actionRef, record.coordinationRef) ||
        update.expiresAt !== record.expiresAt
      )
        throw badCoordination();
      if (update.state === "readyForSubmission") verifyCompletedPackage(record, update.actionPackage);
      return true;
    });
    this.polled = true;
    return page;
  }

  async cancelAction(): Promise<never> {
    throw new CoordinationResponseError("CLI cancellation is unavailable.");
  }
}

function verifyCompletedPackage(record: WorkflowRecord, pkg?: ActionPackage) {
  const original = record.actionPackage as ActionPackage;
  if (
    !pkg ||
    !same(pkg.actionEnvelope, original.actionEnvelope) ||
    !same(pkg.executionPayload, original.executionPayload) ||
    !same(pkg.approvalBundle.actionEnvelopeHash, original.approvalBundle.actionEnvelopeHash) ||
    !pkg.approvalBundle.approvals.every((a) => same(a.actionEnvelopeHash, pkg.approvalBundle.actionEnvelopeHash)) ||
    !original.approvalBundle.approvals.every((a) => pkg.approvalBundle.approvals.some((b) => same(a, b)))
  )
    throw badCoordination();
}
