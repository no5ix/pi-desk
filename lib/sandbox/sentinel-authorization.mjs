/**
 * Sentinel authorization: the trusted runtime -> trusted child launcher
 * authorization for ONE unsandboxed Bash invocation.
 *
 * The runtime creates an authorization only after a valid Sentinel
 * `approve` decision. The worker never sees one: the signature key is the
 * child-launcher token, which only the runtime and the launcher hold.
 * The launcher verifies the signature and the binding (request, session,
 * command digest, cwd, env digest, expiry) and consumes the nonce
 * atomically, synchronously, before spawning anything.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SENTINEL_AUTHORIZATION_VERSION = 1;
export const SENTINEL_AUTHORIZATION_MAX_AGE_MS = 60_000;

export function canonicalSentinelEnv(env) {
  const entries = [];
  if (env && typeof env === "object" && !Array.isArray(env)) {
    for (const [key, value] of Object.entries(env)) {
      if (typeof value === "string") entries.push([key, value]);
    }
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return entries;
}

export function sentinelExecutionDigest({ command, cwd, env }) {
  const canonical = JSON.stringify({ command, cwd, env: canonicalSentinelEnv(env) });
  return createHash("sha256").update(canonical).digest("hex");
}

function signaturePayload(record) {
  return JSON.stringify({
    version: record.version,
    requestId: record.requestId,
    sessionId: record.sessionId,
    decision: record.decision,
    digest: record.digest,
    nonce: record.nonce,
    issuedAt: record.issuedAt,
    expiresAt: record.expiresAt,
  });
}

function sign(key, record) {
  return createHmac("sha256", key).update(signaturePayload(record)).digest("hex");
}

export function createSentinelAuthorization({
  key, requestId, sessionId, command, cwd, env, now = Date.now(), ttlMs = SENTINEL_AUTHORIZATION_MAX_AGE_MS,
}) {
  if (typeof key !== "string" || !key) throw new Error("sentinel authorization requires a signing key");
  if (!requestId || !sessionId || typeof command !== "string" || !command || typeof cwd !== "string" || !cwd) {
    throw new Error("sentinel authorization requires requestId, sessionId, command and cwd");
  }
  if (!(ttlMs > 0) || ttlMs > SENTINEL_AUTHORIZATION_MAX_AGE_MS) throw new Error("sentinel authorization ttl is out of range");
  const record = {
    version: SENTINEL_AUTHORIZATION_VERSION,
    requestId,
    sessionId,
    decision: "approved",
    digest: sentinelExecutionDigest({ command, cwd, env }),
    nonce: randomBytes(32).toString("hex"),
    issuedAt: now,
    expiresAt: now + ttlMs,
  };
  record.signature = sign(key, record);
  return record;
}

function isRecord(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }

export class SentinelAuthorizationConsumer {
  constructor() { this.consumed = new Map(); }
  prune(now) {
    for (const [nonce, expiresAt] of this.consumed) if (expiresAt <= now) this.consumed.delete(nonce);
  }
  /** Synchronous verify + consume. The check-and-add is one synchronous block, so two concurrent requests cannot both win. */
  verifyAndConsume(key, authorization, expected, now = Date.now()) {
    const fail = (reason) => ({ ok: false, reason });
    if (typeof key !== "string" || !key) return fail("no-signing-key");
    if (!isRecord(authorization)) return fail("missing-authorization");
    const a = authorization;
    if (a.version !== SENTINEL_AUTHORIZATION_VERSION) return fail("bad-version");
    if (a.decision !== "approved") return fail("not-approved");
    if (typeof a.requestId !== "string" || !a.requestId || typeof a.sessionId !== "string" || !a.sessionId) return fail("missing-binding");
    if (typeof a.nonce !== "string" || !/^[0-9a-f]{64}$/.test(a.nonce)) return fail("missing-nonce");
    if (typeof a.signature !== "string" || !/^[0-9a-f]{64}$/.test(a.signature)) return fail("missing-signature");
    if (!Number.isFinite(a.issuedAt) || !Number.isFinite(a.expiresAt) || a.expiresAt <= a.issuedAt) return fail("bad-window");
    if (a.expiresAt <= now) return fail("expired");
    if (a.issuedAt > now + 30_000) return fail("issued-in-future");
    if (a.expiresAt - a.issuedAt > SENTINEL_AUTHORIZATION_MAX_AGE_MS) return fail("window-too-long");
    const expectedSignature = sign(key, a);
    if (!timingSafeEqual(Buffer.from(a.signature, "hex"), Buffer.from(expectedSignature, "hex"))) return fail("bad-signature");
    if (!expected || expected.requestId !== a.requestId || expected.sessionId !== a.sessionId) return fail("binding-mismatch");
    if (typeof expected.command !== "string" || typeof expected.cwd !== "string") return fail("binding-mismatch");
    if (sentinelExecutionDigest({ command: expected.command, cwd: expected.cwd, env: expected.env }) !== a.digest) return fail("digest-mismatch");
    this.prune(now);
    if (this.consumed.has(a.nonce)) return fail("reused");
    this.consumed.set(a.nonce, a.expiresAt);
    return { ok: true, requestId: a.requestId, sessionId: a.sessionId };
  }
}
