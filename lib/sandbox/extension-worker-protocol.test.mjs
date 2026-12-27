import assert from "node:assert/strict";
import test from "node:test";
import { ExtensionWorkerErrorCode, encodeWorkerFrame, sanitizeForWire, validateWorkerEnvelope } from "./extension-worker-protocol.mjs";

test("envelope requires version, safe session id and generation", () => {
  assert.equal(validateWorkerEnvelope({ v: 1, type: "auth", token: "x", sessionId: "sess-1", generation: "0123456789abcdef" }), null);
  assert.match(validateWorkerEnvelope({ v: 2, type: "auth", token: "x", sessionId: "sess-1", generation: "0123456789abcdef" }), /version/);
  assert.match(validateWorkerEnvelope({ v: 1, type: "request", id: "1", sessionId: "../evil", generation: "0123456789abcdef", op: "ping" }), /session/);
  assert.match(validateWorkerEnvelope({ v: 1, type: "request", id: "1", sessionId: "sess-1", generation: "short", op: "ping" }), /generation/);
});

test("sanitizeForWire drops functions and breaks cycles", () => {
  const value = { fn: () => {}, keep: 1, nested: { list: [1, undefined, 2] } };
  value.self = value;
  assert.deepEqual(sanitizeForWire(value), { keep: 1, nested: { list: [1, 2] }, self: "[Circular]" });
});

test("frame encoding rejects oversized frames", () => {
  assert.throws(() => encodeWorkerFrame({ v: 1, type: "request", payload: "x".repeat(9 * 1024 * 1024) }), /size limit/);
  assert.equal(ExtensionWorkerErrorCode.STALE_GENERATION, "stale_generation");
});
