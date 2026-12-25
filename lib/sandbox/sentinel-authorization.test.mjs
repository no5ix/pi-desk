import assert from "node:assert/strict";
import test from "node:test";
import {
  sentinelAuthorizationPayload,
  signSentinelAuthorization,
  verifySentinelAuthorization,
} from "./sentinel-authorization.mjs";

const key = "a".repeat(64);
const request = {
  requestId: "request-1",
  sessionId: "worker-1",
  command: "printf hello",
  cwd: "/workspace",
  shellPath: "/bin/bash",
  env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
  timeout: 30_000,
  expiresAt: 1_900_000_000_000,
  nonce: "b".repeat(64),
};

test("Sentinel authorization signatures bind every execution field", () => {
  const signature = signSentinelAuthorization(key, request);
  assert.equal(verifySentinelAuthorization(key, request, signature), true);
  for (const [field, value] of [
    ["requestId", "request-2"],
    ["sessionId", "worker-2"],
    ["command", "printf changed"],
    ["cwd", "/other"],
    ["shellPath", "/bin/zsh"],
    ["env", { PATH: "/tmp" }],
    ["timeout", 1],
    ["expiresAt", request.expiresAt + 1],
    ["nonce", "c".repeat(64)],
  ]) {
    assert.equal(verifySentinelAuthorization(key, { ...request, [field]: value }, signature), false, field);
  }
});

test("authorization canonicalization is independent of environment key order", () => {
  const signature = signSentinelAuthorization(key, request);
  const reordered = { ...request, env: { LANG: "en_US.UTF-8", PATH: "/usr/bin:/bin" } };
  assert.equal(verifySentinelAuthorization(key, reordered, signature), true);
  assert.deepEqual(sentinelAuthorizationPayload(request).env, request.env);
});

test("invalid keys and malformed signatures fail closed", () => {
  assert.throws(() => signSentinelAuthorization("short", request));
  assert.equal(verifySentinelAuthorization(key, request, "not-a-signature"), false);
  assert.equal(verifySentinelAuthorization("wrong-key-" + "x".repeat(64), request, signSentinelAuthorization(key, request)), false);
});
