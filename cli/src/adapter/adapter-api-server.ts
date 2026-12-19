import { AUTH_DISABLED, AUTH_FAILED, resolveAuthOptions, authenticateRequest, claimNonce,
  replySignatureInvalid, replyPermissionDenied, type HttpAuthOptions } from "../core/http-auth.js";
import Fastify, { type FastifyInstance, type FastifyReply, type RouteHandlerMethod } from "fastify";
import type { JWK } from "jose";
import { KeyManager, validateSignerIdentity, type MpasJwsSigner, parseActionRequest, parseActionRequestEnvelope, upstreamBindingMatches, upstreamDigestFromArgs, computeToolSurfaceHash, strictJsonParse, validateMcpPayloadStructure, computeIdempotencyFingerprint } from "@oma3/mpas";
import { buildAuthorizationRequirements } from "../core/auth-requirements-builder.js";
import { checkProposerAuthorization, evaluatePolicy, type PolicyConfig } from "../core/policy-engine.js";
import { validatePayloadAgainstPlugin } from "../core/plugin-loader.js";
import { buildAndSignExecutionReceipt } from "../core/receipt-builder.js";
import type {
  ActionPackage,
  ActionResponse,
  ActionResponseContext,
  Did,
  ExecutionReceipt,
  Hash,
  ReceiptResult,
} from "../core/types.js";
import { TraceLogger } from "../core/trace.js";
import {
  DEFAULT_MAX_ENVELOPE_VALIDITY_MS,
  computeJsonHash,
  exceedsMaxEnvelopeValidity,
  isActionEnvelopeExpired,
  parseActionPackage,
  validateActionEnvelope,
  verifyActionPackage,
} from "../core/verification.js";
import { DispatchLedger } from "./dispatch-ledger.js";
import type { LoadedDeploymentConfig, ManagedOAuthConfiguration } from "./config-loader.js";
import type { FileCredentialProvider } from "./credential-provider.js";
import { oauthLoginCommand, prepareOAuthForDispatch } from "./oauth-operator.js";
import type { LoadClientSigningKey } from "./oauth-client-auth.js";
import { prepareMcpHttp } from "./dispatch/mcp-http.js";
import { prepareMcpStdio, type DispatchPrepareResult, type McpDispatchResult } from "./dispatch/mcp-stdio.js";

export interface HttpEndpointOptions {
  auth?: HttpAuthOptions;
  /** Only the in-process worker can supply a verified relay delivery. */
  isRelayDelivery?: () => boolean;
  configsByApplicationDid: Map<Did, LoadedDeploymentConfig>;
  credentialProvider: FileCredentialProvider;
  adapterDid: Did;
  /** Compatibility input; use adapterSigner for non-exporting providers. */
  adapterSigningKey?: JWK;
  adapterSigner?: MpasJwsSigner;
  /**
   * The adapter's DID-key signer for RFC 7523 client assertions (OAUTH-15E): any SDK
   * signer with `signBytes`, including one whose key never leaves its provider. Used
   * only by OAuth preparation inside this process; never exposed to a submitted Action.
   */
  oauthClientSigningKey?: LoadClientSigningKey;
  ledger?: DispatchLedger;
  maxEnvelopeValidityMs?: number;
  /** Deterministic clock for testing. Defaults to Date.now(). */
  now?: number;
  traceLogger?: TraceLogger;
  toolSurfaceDrift?: Map<Did, ToolSurfaceDrift>;
  /**
   * Longest a duplicate submission waits for the dispatch it joined before
   * the adapter answers `503 timeout`. Default: the execution target's
   * dispatch timeout plus {@link JOIN_WAIT_MARGIN_MS}, so a duplicate normally
   * receives the outcome in one response.
   */
  joinWaitMs?: number;
}

/** Dispatch timeout of an execution target that sets none (see dispatch/mcp-stdio.ts, dispatch/mcp-http.ts). */
const DEFAULT_DISPATCH_TIMEOUT_MS = 30_000;
/** Extra time a joined duplicate waits beyond the dispatch timeout, for receipt signing and persistence. */
export const JOIN_WAIT_MARGIN_MS = 5_000;
/** `Retry-After` sent with `503 timeout` when a joined dispatch is still executing. */
export const STILL_EXECUTING_RETRY_AFTER_SECONDS = 2;

/** A dispatch in progress in this process, which duplicate submissions join. */
interface InFlightDispatch {
  /** Idempotency fingerprint of the dispatched request; a joiner must match it. */
  fingerprint: string;
  outcome: Promise<ActionResponse>;
  waitMs: number;
}

export function createAdapterApiServer(options: HttpEndpointOptions): FastifyInstance {
  if (Boolean(options.adapterSigner) === Boolean(options.adapterSigningKey)) throw new Error("Supply exactly one adapterSigner or adapterSigningKey.");
  const adapterSigner = options.adapterSigner ?? KeyManager.fromJwk(options.adapterSigningKey!, { did: options.adapterDid });
  validateSignerIdentity(adapterSigner);
  if (adapterSigner.did !== options.adapterDid) throw new Error("Adapter signer does not match adapter DID.");
  options = { ...options, adapterSigner, adapterSigningKey: undefined };
  const app = Fastify({ logger: false });
  const auth = resolveAuthOptions(options.auth);
  const rawBodies = new WeakMap<object,Buffer>();
  const ledger = options.ledger ?? new DispatchLedger();
  const maxEnvelopeValidityMs = options.maxEnvelopeValidityMs ?? DEFAULT_MAX_ENVELOPE_VALIDITY_MS;
  const fixedNow = options.now;
  const trace = options.traceLogger ?? new TraceLogger("adapter");
  const inFlight = new Map<string, InFlightDispatch>();

  /**
   * Join the dispatch in progress for this exact Action (Core §6.9.2 rule 3):
   * never transmit again, and answer with that dispatch's outcome. The joiner
   * must present the same request that was verified and dispatched, so it can
   * only learn an outcome it was itself authorized to cause. If the outcome
   * isn't ready within the bounded wait, answer `503 timeout` with
   * `Retry-After`; a retry joins again or, once the dispatch has resolved,
   * is rejected as a replay (rule 4).
   *
   * The dispatch is captured before anything is awaited, including `release`
   * of the joiner's own unused resources: a dispatch that resolves meanwhile
   * leaves `inFlight`, but the captured outcome still answers this joiner.
   */
  const joinDispatch = async (
    reply: FastifyReply,
    actionRequest: import("@oma3/mpas").ActionRequest,
    pkg: ActionPackage,
    envelopeHash: Hash,
    release?: () => Promise<void>,
  ) => {
    const actionId = pkg.actionEnvelope.actionId.value;
    const entry = inFlight.get(dispatchKey(pkg, envelopeHash));
    const sameRequest = entry !== undefined && computeIdempotencyFingerprint(actionRequest) === entry.fingerprint;
    await release?.();
    if (!entry) {
      trace.emit("dispatch", { actionId, result: "still_executing", reason: "not_in_this_process" });
      return stillExecuting(reply, actionId);
    }
    if (!sameRequest) {
      trace.emit("dispatch", { actionId, result: "conflict", reason: "join_request_differs" });
      return mpasHttpError(reply, 409, "conflict", "A different request for this Action is already executing.");
    }
    trace.emit("dispatch", { actionId, result: "joined" });
    const outcome = await settleWithin(entry.outcome, entry.waitMs);
    if (outcome === undefined) {
      trace.emit("dispatch", { actionId, result: "still_executing", reason: "join_wait_expired" });
      return stillExecuting(reply, actionId);
    }
    return outcome;
  };

  // Accept the canonical MPAS media type as well as application/json (profile MAY).
  // Both use strict parsing: duplicate JSON member names are malformed per MPAS
  // Core §5.1.2 and must be rejected before hashing (JSON.parse is last-write-wins).
  const strictBodyParser = (_request: object, body: string | Buffer, done: (error: Error | null, value?: unknown) => void) => {
    try {
      const text = typeof body === "string" ? body : body.toString("utf8");
      rawBodies.set(_request,Buffer.from(text));
      done(null, text === "" ? undefined : strictJsonParse(text));
    } catch (error) {
      const wrapped = error instanceof Error ? error : new Error(String(error));
      (wrapped as Error & { statusCode?: number }).statusCode = 400;
      done(wrapped, undefined);
    }
  };
  app.addContentTypeParser("application/mpas+json", { parseAs: "string" }, strictBodyParser);
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, strictBodyParser);

  app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    const statusCode = typeof error.statusCode === "number" && error.statusCode >= 400 ? error.statusCode : 500;
    reply.code(statusCode).send({
      version: "1",
      type: "MpasHttpError",
      error: {
        code: statusCode === 400 ? "artifact_malformed" : "internal_error",
        message: error.message,
        retryable: statusCode >= 500,
      },
    });
  });

  app.get("/mpas/v1/health", async () => ({
    status: "ok",
    loadedConfigs: Array.from(options.configsByApplicationDid.values()).map((entry) => ({
      name: entry.config.name,
      applicationDid: entry.config.target.applicationDid,
      toolSurfaceDrift: options.toolSurfaceDrift?.get(entry.config.target.applicationDid) ?? { status: "not_checked" },
    })),
  }));

  const actionHandler: RouteHandlerMethod = async (request, reply) => {
    const endpoint = request.routeOptions.url;
    // The submission body is an ActionRequest wrapping the Action Package.
    const authenticated = options.isRelayDelivery?.() ? AUTH_DISABLED : await authenticateRequest(request,reply,rawBodies,auth);
    if (authenticated === AUTH_FAILED) return reply;
    const actionRequest = unwrapActionRequest(request.body, options.adapterDid);
    const actionPackage = actionRequest.actionPackage;

    // Cannot parse far enough to compute actionEnvelopeHash -> 400 MpasHttpError.
    const parseResult = parseActionPackage(actionPackage);
    if (!parseResult.ok) {
      trace.emit("incoming_action", { endpoint, result: "parse_error", error: parseResult.error.message });
      return mpasHttpError(reply, 400, "artifact_malformed", parseResult.error.message);
    }

    const pkg = parseResult.actionPackage;
    const envelopeHash = computeJsonHash(pkg.actionEnvelope);
    if (authenticated !== AUTH_DISABLED) {
      if (authenticated.did !== pkg.actionEnvelope.proposer.did) return replyPermissionDenied(reply);
      const payloadHash = computeJsonHash(pkg.executionPayload);
      const bound = pkg.approvalBundle.actionEnvelopeHash;
      if (payloadHash.alg !== pkg.actionEnvelope.executionPayloadHash.alg || payloadHash.value !== pkg.actionEnvelope.executionPayloadHash.value ||
          envelopeHash.alg !== bound.alg || envelopeHash.value !== bound.value) {
        return mpasHttpError(reply,400,"artifact_hash_mismatch","Action Package hash mismatch.");
      }
      if (Date.parse(pkg.actionEnvelope.expiresAt) <= (fixedNow ?? Date.now())) {
        return mpasHttpError(reply,400,"artifact_malformed","Action has expired.");
      }
      if (!await claimNonce(auth.nonceStore,authenticated)) return replySignatureInvalid(reply);
    }
    const actionId = pkg.actionEnvelope.actionId.value;

    trace.emit("incoming_action", {
      actionId,
      endpoint,
      did: pkg.actionEnvelope.proposer.did,
      applicationDid: pkg.actionEnvelope.target.applicationDid,
      actionEnvelopeHash: envelopeHash.value,
    });

    // Structural validation (no expiry — the ledger check must run before any
    // stateless expiry rejection). A hashable-but-malformed package is a 200 result.
    const structural = validateActionEnvelope(pkg.actionEnvelope, { checkExpiry: false });
    if (!structural.ok) {
      trace.emit("verification_step", { actionId, step: "structural_validation", passed: false, code: structural.error.code });
      return actionResponse(options, { result: "malformed", actionEnvelopeHash: envelopeHash, error: { code: structural.error.code, message: structural.error.message } });
    }
    trace.emit("verification_step", { actionId, step: "structural_validation", passed: true });

    const loadedConfig = options.configsByApplicationDid.get(pkg.actionEnvelope.target.applicationDid);
    if (!loadedConfig) {
      trace.emit("dispatch", { actionId, result: "rejected", code: "UNKNOWN_APPLICATION" });
      return rejection(pkg, options, envelopeHash, "rejected", "UNKNOWN_APPLICATION", "Unknown application.");
    }

    const target = loadedConfig.config.executionTarget;
    const digest = target.type === "mcp.stdio" ? upstreamDigestFromArgs(target.args ?? []) : undefined;
    if (!upstreamBindingMatches(actionRequest.upstreamBinding, loadedConfig.plugin.toolSurface?.hash, digest)) {
      trace.emit("verification_step", { actionId, step: "upstream_binding", passed: false });
      return actionResponse(options, { result: "rejected", actionEnvelopeHash: envelopeHash,
        error: { code: "UPSTREAM_BINDING_MISMATCH", message: "Bridge binding does not match the loaded plugin surface or execution-target digest pin." } });
    }

    // Action Lifecycle: dispatch-ledger check. An actionId already in the ledger is
    // never dispatched again; a duplicate of an executing Action joins it.
    const ledgerCheck = ledger.check(pkg.actionEnvelope.actionId, envelopeHash.value);
    if (ledgerCheck.kind === "executing") {
      return joinDispatch(reply, actionRequest, pkg, envelopeHash);
    }
    if (ledgerCheck.kind === "reject") {
      trace.emit("dispatch", { actionId, result: "rejected", reason: "ledger_reject", code: ledgerCheck.code });
      return rejection(pkg, options, envelopeHash, "rejected", ledgerCheck.code, ledgerCheck.message);
    }

    // Stateless deterministic rejections (record nothing, repeatable verdict).
    if (isActionEnvelopeExpired(pkg.actionEnvelope, fixedNow)) {
      trace.emit("verification_step", { actionId, step: "expiry_check", passed: false });
      return rejection(pkg, options, envelopeHash, "expired", "EXPIRED_ACTION_ENVELOPE", "Action Envelope is expired.");
    }
    trace.emit("verification_step", { actionId, step: "expiry_check", passed: true });

    // MCP Execution Profile §2: a Verifier that does not implement the declared
    // execution profile MUST NOT attempt to validate or execute the payload and
    // resolves the action as notSupported. This deployment implements exactly
    // the profile declared by the installed plugin.
    const supportedProfileId = loadedConfig.plugin.executionProfile.id;
    const supportedFormat = loadedConfig.plugin.executionProfile.format ?? "mcp.toolsCall";
    const declaredProfileId = pkg.actionEnvelope.executionProfile.id;
    const declaredFormat = pkg.actionEnvelope.executionProfile.format ?? "mcp.toolsCall";
    if (declaredProfileId !== supportedProfileId || declaredFormat !== supportedFormat) {
      trace.emit("verification_step", { actionId, step: "execution_profile_check", passed: false, declaredProfileId, declaredFormat });
      return actionResponse(options, {
        result: "notSupported",
        actionEnvelopeHash: envelopeHash,
        error: {
          code: "UNSUPPORTED_EXECUTION_PROFILE",
          message: `This Verifier supports ${supportedProfileId} (${supportedFormat}); the Action Envelope declares ${declaredProfileId} (${declaredFormat}).`,
        },
      });
    }
    trace.emit("verification_step", { actionId, step: "execution_profile_check", passed: true });

    if (exceedsMaxEnvelopeValidity(pkg.actionEnvelope, maxEnvelopeValidityMs, fixedNow)) {
      trace.emit("verification_step", { actionId, step: "max_validity_check", passed: false });
      return actionResponse(options, {
        result: "rejected",
        actionEnvelopeHash: envelopeHash,
        error: { code: "ENVELOPE_VALIDITY_TOO_LONG", message: "Action Envelope validity window exceeds the maximum permitted by this Verifier." },
      });
    }
    trace.emit("verification_step", { actionId, step: "max_validity_check", passed: true });

    const verification = await verifyActionPackage(pkg, {
      trustedSigners: loadedConfig.config.signerKeys,
      reviewArtifact: loadedConfig.config.plugin.artifactDid as Did,
      trustedApplicationDids: [loadedConfig.config.target.applicationDid],
      now: fixedNow,
      maxEnvelopeValidityMs,
      onStep: (step, passed, details) => {
        trace.emit("verification_step", { actionId, step, passed, ...details });
      },
    });
    const respond = (init: ActionResponseInit) => actionResponse(options, {
      ...init,
      ignoredApprovals: verification.ignoredApprovals,
    });
    const reject = (result: ActionResponse["result"] & ReceiptResult, code: string, message: string) =>
      rejection(pkg, options, envelopeHash, result, code, message, verification.ignoredApprovals);
    if (verification.status !== "verified") {
      // A structurally malformed bundle is a `malformed` result (no receipt),
      // matching the structural-envelope path above.
      if (verification.code === "MALFORMED_APPROVAL_BUNDLE") {
        trace.emit("dispatch", { actionId, result: "malformed", code: verification.code });
        return respond({
          result: "malformed",
          actionEnvelopeHash: envelopeHash,
          error: { code: verification.code, message: verification.message },
        });
      }
      trace.emit("dispatch", { actionId, result: "rejected", code: verification.code });
      const result: ReceiptResult = verification.code === "EXPIRED_ACTION_ENVELOPE" ? "expired" : "rejected";
      return reject(result, verification.code, verification.message);
    }

    // MCP Execution Profile §5 step 1: the payload must be exactly
    // { name: string, arguments: object }. This is profile-structural and applies
    // to every payload, including pass-through operations.
    const payloadStructure = validateMcpPayloadStructure(pkg.executionPayload);
    if (!payloadStructure.ok) {
      trace.emit("verification_step", { actionId, step: "payload_structure", passed: false, code: payloadStructure.error.code });
      return respond({
        result: "malformed",
        actionEnvelopeHash: envelopeHash,
        error: { code: payloadStructure.error.code, message: payloadStructure.error.message },
      });
    }
    trace.emit("verification_step", { actionId, step: "payload_structure", passed: true });

    // Proposer gating (JSON Verifier Policy Profile): occurs before policy
    // evaluation and applies to every operation, including pass-through.
    const proposerGate = checkProposerAuthorization(
      pkg.actionEnvelope.proposer.did,
      policyFromLoadedConfig(loadedConfig),
    );
    if (!proposerGate.allowed) {
      trace.emit("verification_step", { actionId, step: "proposer_gating", passed: false, code: proposerGate.code });
      return reject("rejected", proposerGate.code, proposerGate.message);
    }
    trace.emit("verification_step", { actionId, step: "proposer_gating", passed: true });

    const payloadValidation = validatePayloadAgainstPlugin(pkg.executionPayload, loadedConfig.plugin);
    const opName = operationName(pkg);
    const inPolicy = opName !== undefined && Object.hasOwn(loadedConfig.config.policy.policies ?? {}, opName);
    const inPlugin = payloadValidation.ok;
    // A payload that fails a described operation's schema is rejected below
    // whether or not the operation is governed by default (fail closed).
    const failsPluginSchema = !payloadValidation.ok && payloadValidation.error.code !== "UNKNOWN_OPERATION";
    const isGovernedOperation = (inPlugin && isGovernedByDefault(loadedConfig.plugin, opName)) || failsPluginSchema || inPolicy;

    // --- Routing decision: governed vs. pass-through ---
    // Governed when the plugin governs the operation by default (listed in
    // operations without governedByDefault: false) OR it has a policy entry.
    // Otherwise pass-through: no policy evaluation, just proxy the credential.
    // An operation the plugin describes but does not govern by default has
    // already passed its schema check above.
    if (isGovernedOperation) {
      // Governed path: validate schema (only if in plugin) and evaluate policy.
      if (inPlugin) {
        trace.emit("verification_step", { actionId, step: "plugin_validation", passed: true });
      } else if (payloadValidation.error.code === "UNKNOWN_OPERATION" && inPolicy) {
        // Operation is not in the plugin but has an operator-defined policy entry.
        // Skip schema validation — the operator explicitly governs this action.
        trace.emit("verification_step", { actionId, step: "plugin_validation", passed: true, note: "operator-governed" });
      } else if (!payloadValidation.ok) {
        trace.emit("verification_step", { actionId, step: "plugin_validation", passed: false, code: payloadValidation.error.code });
        return reject("rejected", payloadValidation.error.code, payloadValidation.error.message);
      }

      const policyResult = evaluatePolicy(pkg, verification.verifiedApprovals, policyFromLoadedConfig(loadedConfig));
      if (policyResult.status === "malformed") {
        trace.emit("verification_step", { actionId, step: "policy_evaluation", passed: false, code: policyResult.code });
        return respond({
          result: "malformed",
          actionEnvelopeHash: envelopeHash,
          error: { code: policyResult.code, message: policyResult.message },
        });
      }
      if (policyResult.status === "rejected") {
        trace.emit("verification_step", { actionId, step: "policy_evaluation", passed: false, code: policyResult.code });
        return reject("rejected", policyResult.code, policyResult.message);
      }
      if (policyResult.status === "additionalApprovalsRequired") {
        trace.emit("dispatch", { actionId, result: "additionalApprovalsRequired" });
        return respond({
          result: "additionalApprovalsRequired",
          expectedReviewArtifact: loadedConfig.config.plugin.artifactDid as Did,
          actionEnvelopeHash: envelopeHash,
          authorizationRequirements: buildAuthorizationRequirements({
            actionEnvelope: pkg.actionEnvelope,
            approvalRequirements: policyResult.approvalRequirements,
            verifierDid: options.adapterDid,
          }),
        });
      }
      trace.emit("verification_step", { actionId, step: "policy_evaluation", passed: true, policyStatus: policyResult.status });
    } else {
      // Pass-through path: operation is not in the plugin and has no policy
      // entry. Under the plugin-anchored trust model the plugin publisher
      // defines the governed surface; ungoverned operations execute with the
      // adapter's credential on the proposer's signature alone, and
      // defaultRequirement does NOT apply. Power users who want a closed
      // world instead set passThrough: "deny" in the deployment config.
      if (loadedConfig.plugin.toolSurface && (!opName || !loadedConfig.plugin.toolSurface.toolNames.includes(opName))) {
        return reject("rejected", "OPERATION_NOT_ATTESTED",
          "Operation is absent from the publisher-attested tool surface.");
      }
      if (loadedConfig.config.passThrough === "deny") {
        trace.emit("verification_step", { actionId, step: "routing_decision", passed: false, path: "pass-through", operation: operationName(pkg) });
        return reject(
          "rejected",
          "OPERATION_NOT_GOVERNED",
          `Operation ${operationName(pkg)} is not governed by the plugin or policy, and this deployment denies pass-through operations.`,
        );
      }
      trace.emit("verification_step", { actionId, step: "routing_decision", passed: true, path: "pass-through", operation: operationName(pkg) });
    }

    // Authorized. Fallible, side-effect-free preparation happens BEFORE the ledger
    // write (Action Lifecycle addition A): credential resolution then target launch.
    // Failures here are stateless rejections — nothing recorded, no receipt.
    const usesManagedOAuth = loadedConfig.config.executionTarget.type === "mcp.http" &&
      loadedConfig.config.executionTarget.auth?.type === "oauth2";
    const credentialHandle = loadedConfig.config.credentialBindings[0]?.credentialHandle;
    const credential = usesManagedOAuth
      ? undefined
      : credentialHandle ? await options.credentialProvider.getCredential(credentialHandle) : undefined;
    if (!usesManagedOAuth && !credential?.ok) {
      trace.emit("dispatch", { actionId, result: "rejected", code: credential?.error.code ?? "CREDENTIAL_NOT_FOUND" });
      return respond({
        result: "rejected",
        actionEnvelopeHash: envelopeHash,
        error: {
          code: credential?.error.code ?? "CREDENTIAL_NOT_FOUND",
          message: credential?.error.message ?? "No credential binding configured.",
        },
      });
    }

    const prepared = await prepareTarget(
      loadedConfig,
      credential?.ok ? credential.value : undefined,
      options.credentialProvider.directory,
      (challenge) => trace.emit("dispatch", { actionId, result: "oauth_scope_challenge", ...challenge }),
      options.oauthClientSigningKey,
    );
    if (!prepared.ok) {
      trace.emit("dispatch", {
        actionId,
        result: "rejected",
        code: prepared.error.code,
        reason: "target_prepare_failed",
        ...(prepared.error.reason ? { oauthReason: prepared.error.reason } : {}),
      });
      return respond({
        result: "rejected",
        actionEnvelopeHash: envelopeHash,
        error: { code: prepared.error.code, message: prepared.error.message },
        context: {
          ...diagnosticContext(
            prepared.error.code,
            "initialize",
            loadedConfig.config.executionTarget.type,
          ),
          // §11: the stable lowercase reason and, only where it helps, the operator
          // command to report. Nothing here runs it (OAUTH-33A).
          ...(prepared.error.reason ? {
            oauth: {
              reason: prepared.error.reason,
              ...(prepared.error.operatorCommand ? { operatorCommand: prepared.error.operatorCommand } : {}),
              ...(prepared.error.retryAfterSeconds !== undefined ? { retryAfterSeconds: prepared.error.retryAfterSeconds } : {}),
            },
          } : {}),
        },
      });
    }

    // Atomic check-and-write gate (Action Lifecycle check-and-write property): write
    // `executing` immediately before transmission. Two submissions of the same
    // actionId can never both reach transmission.
    const authorize = ledger.authorizeDispatch(pkg.actionEnvelope.actionId, envelopeHash.value, pkg.actionEnvelope.expiresAt);
    if (authorize.kind === "executing") {
      return joinDispatch(reply, actionRequest, pkg, envelopeHash, () => prepared.session.close());
    }
    if (authorize.kind !== "absent") {
      await prepared.session.close();
      trace.emit("dispatch", { actionId, result: "rejected", reason: "ledger_race", code: authorize.code });
      return reject("rejected", authorize.code, authorize.message);
    }

    const dispatchAndRecord = async (): Promise<ActionResponse> => {
      // Structure was validated above; dispatch exactly what was signed.
      const mcpOperation = payloadStructure.name;
      const mcpArguments = payloadStructure.arguments;
      trace.emit("mcp_call", {
        actionId,
        operation: mcpOperation,
        targetType: loadedConfig.config.executionTarget.type,
      });

      let dispatchResult: McpDispatchResult;
      try {
        dispatchResult = await prepared.session.transmit(mcpOperation, mcpArguments);
      } finally {
        await prepared.session.close();
      }

      const classified = classifyDispatch(dispatchResult);
      trace.emit("mcp_response", { actionId, result: classified.result, error: classified.error });

      const receipt = await receiptFor(pkg, options, classified.result);

      trace.emit("receipt_generated", { actionId, result: classified.result });
      trace.emit("dispatch", { actionId, result: classified.result });

      const response = respond({
        result: classified.result,
        actionEnvelopeHash: envelopeHash,
        executionReceipt: receipt,
        executionResult: classified.executionResult,
        error: classified.error,
        context: classified.error
          ? diagnosticContext(
              classified.error.code,
              "tools/call",
              loadedConfig.config.executionTarget.type,
            )
          : undefined,
      });
      // Persist the exact terminal response before returning it. The outbound
      // Verifier worker can then recover the same bytes after a crash without
      // changing the public rule that a resolved HTTP replay is rejected.
      ledger.resolve(pkg.actionEnvelope.actionId, classified.result, response);
      return response;
    };

    // Register the dispatch so duplicates join it rather than waiting blind.
    let settleDispatch: { resolve(response: ActionResponse): void; reject(error: unknown): void } | undefined;
    const outcome = new Promise<ActionResponse>((resolve, reject) => {
      settleDispatch = { resolve, reject };
    });
    outcome.catch(() => {});
    const key = dispatchKey(pkg, envelopeHash);
    inFlight.set(key, {
      fingerprint: computeIdempotencyFingerprint(actionRequest),
      outcome,
      waitMs: options.joinWaitMs ??
        (loadedConfig.config.executionTarget.timeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS) + JOIN_WAIT_MARGIN_MS,
    });
    try {
      const response = await dispatchAndRecord();
      settleDispatch!.resolve(response);
      return response;
    } catch (error) {
      settleDispatch!.reject(error);
      throw error;
    } finally {
      inFlight.delete(key);
    }

  };
  app.post("/mpas/v1/verifier/action", actionHandler);
  app.post("/mpas/v1/action", actionHandler);

  return app;
}

/**
 * Classify an MCP dispatch result into a receipt result and the verbatim execution
 * output to relay (Action Lifecycle / MCP Execution Profile §6.1):
 *   - JSON-RPC success, result.isError !== true -> executed (executionResult present)
 *   - JSON-RPC success, result.isError === true -> failed   (executionResult present, verbatim)
 *   - INVALID_RESPONSE (JSON-RPC/protocol error)  -> failed   (executionResult absent)
 *   - DISPATCH_TIMEOUT / PROCESS_EXITED / TRANSPORT_ERROR
 *                                                  -> indeterminate (executionResult absent)
 */
export function classifyDispatch(dispatchResult: McpDispatchResult): {
  result: "executed" | "failed" | "indeterminate";
  executionResult?: unknown;
  error?: { code: string; message: string };
} {
  if (dispatchResult.ok) {
    const toolResult = dispatchResult.result;
    if (isRecord(toolResult) && toolResult.isError === true) {
      return { result: "failed", executionResult: toolResult };
    }
    return { result: "executed", executionResult: toolResult };
  }

  switch (dispatchResult.error.code) {
    case "DISPATCH_TIMEOUT":
    case "PROCESS_EXITED":
    case "TRANSPORT_ERROR":
    case "OAUTH_SCOPE_CHANGE_REQUIRED":
      return { result: "indeterminate", error: { code: dispatchResult.error.code, message: dispatchResult.error.message } };
    default:
      // §11.1: an authorization error after tool transmission is recorded, never replayed.
      if (dispatchResult.error.code.startsWith("OAUTH_")) {
        return { result: "indeterminate", error: { code: dispatchResult.error.code, message: dispatchResult.error.message } };
      }
      return { result: "failed", error: { code: dispatchResult.error.code, message: dispatchResult.error.message } };
  }
}

export interface ToolSurfaceDrift {
  status: "matched" | "drift" | "legacy" | "unavailable" | "not_checked";
  unknownTools?: string[];
  /** Absent attested names; may reflect credential filtering, not image drift. */
  missingTools?: string[];
  ungovernedTools?: string[];
  schemaDrift?: boolean;
}

/** Diagnostic-only startup probe: never dispatch tools or alter authorization. */
export async function inspectTargetSurface(loaded: LoadedDeploymentConfig, credentials: FileCredentialProvider): Promise<ToolSurfaceDrift> {
  const handle = loaded.config.credentialBindings[0]?.credentialHandle;
  const managed = loaded.config.executionTarget.type === "mcp.http" && loaded.config.executionTarget.auth?.type === "oauth2";
  const credential = !managed && handle ? await credentials.getCredential(handle) : undefined;
  if (!managed && !credential?.ok) return { status: "unavailable" };
  const prepared = await prepareTarget(loaded, credential?.ok ? credential.value : undefined, credentials.directory);
  if (!prepared.ok || !prepared.session.listTools) return { status: "unavailable" };
  try {
    const tools = await prepared.session.listTools();
    const actual = new Set(tools.map(tool => tool.name));
    const surface = loaded.plugin.toolSurface;
    const expected = new Set(surface?.toolNames ?? Object.keys(loaded.plugin.operations));
    const unknownTools = [...actual].filter(name => !expected.has(name)).sort();
    const missingTools = [...expected].filter(name => !actual.has(name)).sort();
    const ungovernedTools = [...actual].filter(name => !isGovernedByDefault(loaded.plugin, name) &&
      !Object.hasOwn(loaded.config.policy.policies ?? {}, name)).sort();
    // A full-surface hash is comparable only when the name sets are equal.
    // A strict subset may be credential-filtered; it cannot prove schema equality
    // (or a schema mismatch) against the publisher's full attestation.
    const schemaDrift = surface !== undefined && unknownTools.length === 0 && missingTools.length === 0 &&
      surface.hash.value !== computeToolSurfaceHash(tools).value;
    return { status: surface ? (unknownTools.length || schemaDrift ? "drift" : "matched") : "legacy",
      unknownTools, missingTools, ungovernedTools, schemaDrift };
  } catch { return { status: "unavailable" }; }
  finally { await prepared.session.close(); }
}

async function prepareTarget(
  loadedConfig: LoadedDeploymentConfig,
  credential: string | undefined,
  credentialDir?: string,
  onScopeChallenge?: (challenge: import("./oauth-scope-guard.js").OAuthScopeChallenge) => void,
  signingKey?: LoadClientSigningKey,
): Promise<DispatchPrepareResult> {
  const protocolVersion = loadedConfig.plugin.executionProfile.protocolVersion;
  if (loadedConfig.config.executionTarget.type === "mcp.http") {
    if (loadedConfig.config.executionTarget.auth?.type === "oauth2") {
      const oauthAuth = loadedConfig.config.executionTarget.auth as ManagedOAuthConfiguration;
      const operatorCommand = oauthLoginCommand({
        applicationDid: loadedConfig.config.target.applicationDid,
        resourceUrl: loadedConfig.config.executionTarget.url,
        session: oauthAuth.session,
        credentialHandle: loadedConfig.config.credentialBindings[0].credentialHandle,
      });
      const preparedOAuth = await prepareOAuthForDispatch(
        oauthAuth.session,
        loadedConfig.config.credentialBindings[0].credentialHandle,
        loadedConfig.config.target.applicationDid,
        loadedConfig.config.executionTarget.url,
        credentialDir,
        {
          scopes: oauthAuth.scopes,
          refreshScope: loadedConfig.plugin.credentialRequirements
            ?.map((requirement: { refreshScope?: string }) => requirement.refreshScope)
            .find((scope: string | undefined) => typeof scope === "string" && scope.trim().length > 0)
            ?.trim() ?? "offline_access",
          issuer: oauthAuth.issuer,
          client: oauthAuth.client,
          owner: oauthAuth.owner,
          sharing: oauthAuth.sharing,
          refresh: oauthAuth.refresh,
          ...(credentialDir ? { auditPath: `${credentialDir}/oauth-audit.jsonl` } : {}),
          ...(signingKey ? { signingKey } : {}),
        },
      );
      if (!preparedOAuth.ok) {
        return { ok: false, error: preparedOAuth.error };
      }
      return prepareMcpHttp(
        loadedConfig.config.executionTarget,
        credential,
        protocolVersion,
        preparedOAuth.provider,
        operatorCommand,
        onScopeChallenge,
      );
    }
    return prepareMcpHttp(loadedConfig.config.executionTarget, credential, protocolVersion);
  }
  if (credential === undefined) {
    return { ok: false, error: { code: "TARGET_UNAVAILABLE", message: "No credential binding configured." } };
  }
  return prepareMcpStdio(loadedConfig.config.executionTarget, credential, protocolVersion);
}

export function policyFromLoadedConfig(loadedConfig: LoadedDeploymentConfig): PolicyConfig {
  return {
    defaultRequirement: loadedConfig.config.policy.defaultRequirement,
    policies: loadedConfig.config.policy.policies as PolicyConfig["policies"],
    signerGroups: loadedConfig.config.policy.signerGroups,
  };
}

interface ActionResponseInit {
  ignoredApprovals?: ActionResponse["ignoredApprovals"];
  expectedReviewArtifact?: Did;
  result: ActionResponse["result"];
  actionEnvelopeHash?: Hash;
  executionReceipt?: ExecutionReceipt;
  authorizationRequirements?: ActionResponse["authorizationRequirements"];
  executionResult?: unknown;
  error?: { code: string; message: string };
  context?: ActionResponseContext;
}

function actionResponse(
  options: Pick<HttpEndpointOptions, "adapterDid">,
  init: ActionResponseInit,
): ActionResponse {
  return {
    version: "1",
    type: "ActionResponse",
    verifier: { did: options.adapterDid },
    ...(init.actionEnvelopeHash ? { actionEnvelopeHash: init.actionEnvelopeHash } : {}),
    result: init.result,
    ...(init.ignoredApprovals?.length ? { ignoredApprovals: init.ignoredApprovals } : {}),
    ...(init.expectedReviewArtifact ? { expectedReviewArtifact: init.expectedReviewArtifact } : {}),
    ...(init.authorizationRequirements ? { authorizationRequirements: init.authorizationRequirements } : {}),
    ...(init.executionReceipt ? { executionReceipt: init.executionReceipt } : {}),
    ...(init.executionResult !== undefined ? { executionResult: init.executionResult } : {}),
    ...(init.error ? { error: init.error } : {}),
    ...(init.context ? { context: init.context } : {}),
    createdAt: new Date().toISOString(),
  };
}

/** Builds the terminal response for an execution left unresolved by a process crash. */
export async function buildIndeterminateRecoveryResponse(
  actionPackage: ActionPackage,
  options: Pick<HttpEndpointOptions, "adapterDid" | "adapterSigningKey" | "adapterSigner">,
): Promise<ActionResponse> {
  return actionResponse(options, {
    result: "indeterminate",
    actionEnvelopeHash: computeJsonHash(actionPackage.actionEnvelope),
    executionReceipt: await receiptFor(actionPackage, options, "indeterminate"),
    error: {
      code: "DISPATCH_RECOVERY_INDETERMINATE",
      message: "The Verifier restarted before it durably recorded the dispatch outcome.",
    },
  });
}

function diagnosticContext(
  code: string,
  phase: "initialize" | "tools/call",
  targetType: LoadedDeploymentConfig["config"]["executionTarget"]["type"],
): ActionResponseContext {
  return {
    diagnostic: {
      code,
      phase,
      transport: targetType === "mcp.stdio" ? "stdio" : "streamable-http",
      message: diagnosticMessage(code),
    },
  };
}

function diagnosticMessage(code: string): string {
  switch (code) {
    case "TARGET_UNAVAILABLE":
      return "The upstream MCP target could not be launched or initialized.";
    case "OAUTH_REAUTHORIZATION_REQUIRED":
      return "The OAuth grant is missing, expired without a refresh token, or requires operator login.";
    case "OAUTH_AUTHENTICATION_FAILED":
      return "The upstream MCP server rejected OAuth authentication. This is not a target outage.";
    case "OAUTH_INVALID_GRANT":
      return "The stored OAuth refresh grant is invalid or revoked. Operator reauthorization is required.";
    case "OAUTH_SCOPE_CHANGE_REQUIRED":
      return "The target requested OAuth authority requiring explicit operator review and reauthorization.";
    case "OAUTH_SCOPE_NOT_SUPPORTED":
      return "A configured OAuth scope is not advertised by the authorization server.";
    case "OAUTH_LOGIN_REQUIRED":
      return "No usable OAuth session exists. The operator must run the reported login command.";
    case "OAUTH_TOKEN_REFRESH_FAILED":
      return "OAuth token refresh did not complete safely. The previous refresh token was not resent.";
    case "OAUTH_ACCESS_DENIED":
      return "The upstream service denied access for this account, organization or adapter.";
    case "OAUTH_RESOURCE_FORBIDDEN":
      return "The upstream MCP server refused the request without an OAuth challenge.";
    case "OAUTH_CLIENT_AUTHENTICATION_FAILED":
      return "The authorization server rejected the adapter's client authentication.";
    case "OAUTH_CLIENT_REGISTRATION_FAILED":
      return "The OAuth client configuration or client document is not usable.";
    case "OAUTH_DISCOVERY_FAILED":
      return "OAuth metadata is missing, invalid or incompatible.";
    case "OAUTH_TEMPORARILY_UNAVAILABLE":
      return "An OAuth service is temporarily unavailable. The stored session was kept.";
    case "OAUTH_RATE_LIMITED":
      return "An OAuth endpoint is rate limiting requests. The stored session was kept.";
    case "OAUTH_UNKNOWN_ERROR":
      return "An OAuth endpoint returned an unrecognized error. No recovery was attempted.";
    case "OAUTH_REFRESH_TOKEN_NOT_ISSUED":
      return "Login succeeded but no refresh token was issued. Unattended refresh is unavailable.";
    case "CREDENTIAL_PROVIDER_UNSUPPORTED":
      return "The configured credential provider is not implemented.";
    case "PROCESS_EXITED":
      return "The upstream MCP process exited before responding.";
    case "DISPATCH_TIMEOUT":
      return "The upstream MCP server did not respond before the dispatch timeout.";
    case "TRANSPORT_ERROR":
      return "The upstream MCP transport failed after dispatch.";
    case "INVALID_RESPONSE":
      return "The upstream MCP server returned a protocol error.";
    default:
      return "The upstream MCP operation did not complete normally.";
  }
}

/** Deterministic rejection that issues a repeatable (stateless) Execution Receipt. */
async function rejection(
  pkg: ActionPackage,
  options: Pick<HttpEndpointOptions, "adapterDid" | "adapterSigner" | "adapterSigningKey">,
  envelopeHash: Hash,
  result: ActionResponse["result"] & ReceiptResult,
  code: string,
  message: string,
  ignoredApprovals?: ActionResponse["ignoredApprovals"],
) {
  return actionResponse(options, {
    result,
    ignoredApprovals,
    actionEnvelopeHash: envelopeHash,
    executionReceipt: await receiptFor(pkg, options, result),
    error: { code, message },
  });
}

/** Key of one Action Envelope's dispatch: the Action ID pair plus the envelope hash. */
function dispatchKey(pkg: ActionPackage, envelopeHash: Hash): string {
  const actionId = pkg.actionEnvelope.actionId;
  return JSON.stringify([actionId.scope ?? null, actionId.value, envelopeHash.value]);
}

/** The promise's value if it fulfils within `ms`; undefined on timeout or rejection. */
async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([promise.catch(() => undefined), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * HTTP profile `503 timeout`: the joined dispatch hasn't resolved within the
 * bounded wait. Not an ActionResponse; a retry with the same request joins
 * again or, once resolved, is rejected as a replay.
 */
function stillExecuting(reply: FastifyReply, actionId: string) {
  return reply
    .code(503)
    .header("retry-after", String(STILL_EXECUTING_RETRY_AFTER_SECONDS))
    .send({
      version: "1",
      type: "MpasHttpError",
      error: {
        code: "timeout",
        message: `Action ${actionId} is still executing at this Verifier. Retry the same request to keep waiting for its outcome.`,
        retryable: true,
      },
    });
}

function mpasHttpError(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({
    version: "1",
    type: "MpasHttpError",
    error: { code, message, retryable: false },
  });
}

function unwrapActionRequest(body: unknown, adapterDid: Did): import("@oma3/mpas").ActionRequest {
  try {
    if (isRecord(body) && body.type === "DeliveryEnvelope") {
      const envelope = parseActionRequestEnvelope(body);
      if (envelope.recipients.length !== 1 || envelope.recipients[0] !== adapterDid) {
        throw new Error("This Verifier must be the only Action recipient.");
      }
      if (envelope.expiresAt && Date.parse(envelope.expiresAt) <= Date.now()) throw new Error("Delivery envelope has expired.");
      if (envelope.sender !== envelope.payload.actionPackage.actionEnvelope.proposer.did) {
        throw new Error("DeliveryEnvelope.sender does not match ActionEnvelope.proposer.did.");
      }
      return envelope.payload;
    }
    return parseActionRequest(body);
  } catch (error) {
    const wrapped = error instanceof Error ? error : new Error(String(error));
    (wrapped as Error & { statusCode?: number }).statusCode = 400;
    throw wrapped;
  }
}

async function receiptFor(
  actionPackage: ActionPackage,
  options: Pick<HttpEndpointOptions, "adapterDid" | "adapterSigningKey" | "adapterSigner">,
  result: ReceiptResult,
) {
  return buildAndSignExecutionReceipt({
    actionEnvelope: actionPackage.actionEnvelope,
    executionPayload: actionPackage.executionPayload,
    result: { result },
    verifierDid: options.adapterDid,
    signer: options.adapterSigner,
    signingKey: options.adapterSigningKey,
  });
}

/**
 * Whether the plugin governs an operation by default. Plugin schema version 2
 * lets a publisher describe an operation (schema and display) with
 * `governedByDefault: false`, so operators who choose to govern it get
 * validation and reviewer explanations. Absent means governed.
 */
function isGovernedByDefault(plugin: LoadedDeploymentConfig["plugin"], name: string | undefined): boolean {
  if (name === undefined || !Object.hasOwn(plugin.operations, name)) return false;
  return (plugin.operations[name] as { governedByDefault?: unknown }).governedByDefault !== false;
}

function operationName(actionPackage: ActionPackage): string {
  const payload = actionPackage.executionPayload;
  if (isRecord(payload) && typeof payload.name === "string") {
    return payload.name;
  }

  return "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
