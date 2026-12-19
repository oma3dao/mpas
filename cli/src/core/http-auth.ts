import type { FastifyReply, FastifyRequest } from "fastify";
import {
  InMemoryNonceStore,
  isValidMpasAudienceOrigin,
  MPAS_MAX_SIGNATURE_LIFETIME_SECONDS,
  verifyMpasRfc9421,
  type MpasAuthSuccess,
  type NonceStore,
} from "@oma3/mpas";

export interface HttpAuthOptions {
  enforcement?: boolean;
  audiences?: readonly string[];
  clockSkewSeconds?: number;
  signatureLifetimeSeconds?: number;
  nonceStore?: NonceStore;
  now?: () => Date;
}

export const AUTH_DISABLED = Symbol("auth-disabled");
export const AUTH_FAILED = Symbol("auth-failed");

interface ResolvedAuthOptions {
  enforcement: boolean;
  audiences: readonly string[];
  clockSkewSeconds: number;
  signatureLifetimeSeconds: number;
  nonceStore: NonceStore;
  now: () => Date;
}

export function resolveAuthOptions(options: HttpAuthOptions = {}): ResolvedAuthOptions {
  const enforcement = options.enforcement ?? false;
  const audiences = options.audiences ?? [];
  const clockSkewSeconds = options.clockSkewSeconds ?? 30;
  const signatureLifetimeSeconds = options.signatureLifetimeSeconds ?? MPAS_MAX_SIGNATURE_LIFETIME_SECONDS;
  const now = options.now ?? (() => new Date());

  if (!Number.isInteger(clockSkewSeconds) || clockSkewSeconds < 0) {
    throw new Error("HTTP authentication clockSkewSeconds must be a non-negative integer.");
  }
  if (
    !Number.isInteger(signatureLifetimeSeconds) ||
    signatureLifetimeSeconds <= 0 ||
    signatureLifetimeSeconds > MPAS_MAX_SIGNATURE_LIFETIME_SECONDS
  ) {
    throw new Error(
      `HTTP authentication signatureLifetimeSeconds must be from 1 to ${MPAS_MAX_SIGNATURE_LIFETIME_SECONDS}.`,
    );
  }
  if (enforcement && (audiences.length === 0 || audiences.some((value) => !isValidMpasAudienceOrigin(value)))) {
    throw new Error("HTTP authentication enforcement requires a non-empty set of valid canonical audience origins.");
  }

  return {
    enforcement,
    audiences: [...new Set(audiences)],
    clockSkewSeconds,
    signatureLifetimeSeconds,
    nonceStore: options.nonceStore ?? new InMemoryNonceStore(() => now().getTime()),
    now,
  };
}

export async function authenticateRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  rawBodies: WeakMap<object, Buffer>,
  auth: ResolvedAuthOptions,
): Promise<MpasAuthSuccess | typeof AUTH_DISABLED | typeof AUTH_FAILED> {
  if (!auth.enforcement) return AUTH_DISABLED;
  const body = rawBodies.get(request) ?? Buffer.alloc(0);

  const result = await verifyMpasRfc9421({
    method: request.method,
    path: request.url,
    headers: request.headers,
    body,
    audiences: auth.audiences,
    now: auth.now(),
    clockSkewSeconds: auth.clockSkewSeconds,
    maxLifetimeSeconds: auth.signatureLifetimeSeconds,
  });

  if (!result.ok) {
    reply.code(result.status).send({
      version: "1",
      type: "MpasHttpError",
      error: {
        code: result.code,
        message:
          result.code === "authentication_required"
            ? "Authentication is required."
            : result.code === "artifact_hash_mismatch"
            ? "Request body digest does not match."
            : "Signature verification failed.",
      },
    });
    return AUTH_FAILED;
  }

  return result;
}

export async function claimNonce(store: NonceStore, authenticated: MpasAuthSuccess): Promise<boolean> {
  return store.claim(authenticated.did, authenticated.nonce, authenticated.expiresAt);
}

export function replySignatureInvalid(reply: FastifyReply): FastifyReply {
  return reply.code(401).send({
    version: "1",
    type: "MpasHttpError",
    error: { code: "signature_invalid", message: "Signature verification failed." },
  });
}

export function replyPermissionDenied(reply: FastifyReply): FastifyReply {
  return reply.code(403).send({
    version: "1",
    type: "MpasHttpError",
    error: { code: "permission_denied", message: "The authenticated identity is not permitted for this request." },
  });
}
