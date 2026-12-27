/** Versioned, session-scoped IPC protocol for the per-session extension worker. */
export const EXTENSION_WORKER_PROTOCOL_VERSION = 1;
export const MAX_EXTENSION_WORKER_FRAME_BYTES = 8 * 1024 * 1024;
export const MAX_EXTENSION_WORKER_TOOL_RESULT_BYTES = 4 * 1024 * 1024;
export const EXTENSION_WORKER_DEFAULT_TIMEOUT_MS = 120_000;

export const ExtensionWorkerErrorCode = Object.freeze({
  UNAUTHENTICATED: "unauthenticated",
  STALE_GENERATION: "stale_generation",
  SESSION_MISMATCH: "session_mismatch",
  UNKNOWN_REQUEST: "unknown_request",
  DUPLICATE_REQUEST: "duplicate_request",
  UNKNOWN_TOOL: "unknown_tool",
  TOOL_ERROR: "tool_error",
  HOOK_ERROR: "hook_error",
  UNSUPPORTED: "unsupported",
  TIMEOUT: "timeout",
  FRAME_TOO_LARGE: "frame_too_large",
  INVALID_PAYLOAD: "invalid_payload",
  WORKER_EXITED: "worker_exited",
});

export function isSafeWorkerSessionId(sessionId) {
  return typeof sessionId === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionId) && !sessionId.includes("..");
}

export function isValidGeneration(generation) {
  return typeof generation === "string" && /^[0-9a-f]{16}$/.test(generation);
}

export function validateWorkerEnvelope(message) {
  if (!message || typeof message !== "object" || Array.isArray(message)) return "message must be an object";
  if (message.v !== EXTENSION_WORKER_PROTOCOL_VERSION) return "unsupported protocol version";
  if (typeof message.type !== "string") return "message type required";
  if (message.type === "auth") {
    if (typeof message.token !== "string" || !message.token) return "auth token required";
    if (!isSafeWorkerSessionId(message.sessionId)) return "invalid session id";
    if (!isValidGeneration(message.generation)) return "invalid generation";
    return null;
  }
  if (message.type === "request" || message.type === "cancel") {
    if (typeof message.id !== "string" || !message.id) return "request id required";
    if (!isSafeWorkerSessionId(message.sessionId)) return "invalid session id";
    if (!isValidGeneration(message.generation)) return "invalid generation";
    if (message.type === "request" && typeof message.op !== "string") return "operation required";
    return null;
  }
  return null;
}

export function serializeWorkerError(code, message) {
  return { code: ExtensionWorkerErrorCode[code] ?? code, message: String(message ?? "extension worker error") };
}

/** JSON-safe deep copy: drops functions/symbols, converts circular refs to a marker. */
export function sanitizeForWire(value, seen = new WeakSet()) {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return String(value);
  if (typeof value === "undefined" || typeof value === "function" || typeof value === "symbol") return undefined;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    const out = value.map((item) => sanitizeForWire(item, seen)).filter((item) => item !== undefined);
    seen.delete(value);
    return out;
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      const sanitized = sanitizeForWire(item, seen);
      if (sanitized !== undefined) out[key] = sanitized;
    }
    seen.delete(value);
    return out;
  }
  return undefined;
}

export function encodeWorkerFrame(message) {
  const text = JSON.stringify(message);
  if (Buffer.byteLength(text, "utf8") > MAX_EXTENSION_WORKER_FRAME_BYTES) {
    const error = new Error("extension worker frame exceeds the size limit");
    error.code = ExtensionWorkerErrorCode.FRAME_TOO_LARGE;
    throw error;
  }
  return text + "\n";
}
