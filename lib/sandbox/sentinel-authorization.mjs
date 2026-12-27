import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Canonical payload shared by the trusted runtime and child launcher.
 * Object keys are sorted recursively so an equivalent environment object cannot
 * produce a different signature because of insertion order.
 */
function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

/**
 * The Bash environment the Sentinel authorization payload may carry, and the
 * launcher enforces. npm exports variables named after the package's bin
 * ("npm_package_bin_pi-web" on every process started through `npm run
 * dev|web|start`), so a runtime's `process.env` legitimately contains keys
 * that are not POSIX identifiers, and host shells carry huge machine-only
 * values (a serialized Next config). The launcher spawns an approved command
 * only from its own SAFE_ENV allowlist, so dropping entries the transport
 * cannot carry never changes the command's environment - it keeps the payload
 * inside the exact grammar the signature is verified over.
 */
export const SENTINEL_ENV_KEY_GRAMMAR = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const SENTINEL_ENV_MAX_VALUE_LENGTH = 32_768;

/**
 * The signed payload's environment: the entries the launcher's transport
 * accepts. The sender normalizes before signing so the signature, the frame
 * the launcher re-verifies, and the spawned child's environment agree.
 */
export function normalizeSentinelEnvironment(env) {
  const output = {};
  if (!env || typeof env !== "object" || Array.isArray(env)) return output;
  for (const [key, value] of Object.entries(env)) {
    if (!SENTINEL_ENV_KEY_GRAMMAR.test(key)) continue;
    if (typeof value !== "string" || value.length > SENTINEL_ENV_MAX_VALUE_LENGTH) continue;
    output[key] = value;
  }
  return output;
}

export function sentinelAuthorizationPayload(input) {
  return {
    decision: input.decision,
    requestId: input.requestId,
    sessionId: input.sessionId,
    command: input.command,
    cwd: input.cwd,
    shellPath: input.shellPath,
    env: input.env ?? {},
    timeout: input.timeout ?? null,
    expiresAt: input.expiresAt,
    nonce: input.nonce,
  };
}

export function signSentinelAuthorization(token, input) {
  if (typeof token !== "string" || token.length < 32) throw new Error("invalid launcher authorization key");
  if (input.decision !== "approve") throw new Error("only an explicit Sentinel approval can be signed");
  return createHmac("sha256", token).update(canonical(sentinelAuthorizationPayload(input))).digest("hex");
}

export function verifySentinelAuthorization(token, input, signature) {
  if (typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature)) return false;
  let expected;
  try { expected = signSentinelAuthorization(token, input); } catch { return false; }
  const left = Buffer.from(expected, "hex");
  const right = Buffer.from(signature, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Consume a short-lived authorization nonce once, pruning expired entries first. */
export function consumeSentinelAuthorizationNonce(nonces, nonce, expiresAt, now = Date.now()) {
  if (!(nonces instanceof Map) || typeof nonce !== "string" || !/^[a-f0-9]{64}$/.test(nonce)
    || !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + 60_000) return false;
  for (const [key, expiry] of nonces) if (expiry <= now) nonces.delete(key);
  if (nonces.has(nonce) || nonces.size >= 4096) return false;
  nonces.set(nonce, expiresAt);
  return true;
}


/** Convert Pi BashOperations seconds to a safe Node/launcher timer delay. */
export function sentinelTimeoutMilliseconds(timeoutSeconds) {
  if (typeof timeoutSeconds !== "number" || !Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) return null;
  return Math.max(1, Math.min(Math.round(timeoutSeconds * 1000), 2_147_483_647));
}
