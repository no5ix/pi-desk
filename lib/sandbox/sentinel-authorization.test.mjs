import assert from "node:assert/strict";
import test from "node:test";
import {
  consumeSentinelAuthorizationNonce,
  normalizeSentinelEnvironment,
  sentinelAuthorizationPayload,
  sentinelTimeoutMilliseconds,
  signSentinelAuthorization,
  verifySentinelAuthorization,
  SENTINEL_ENV_KEY_GRAMMAR,
  SENTINEL_ENV_MAX_VALUE_LENGTH,
} from "./sentinel-authorization.mjs";

const key = "a".repeat(64);
const request = {
  decision: "approve",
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
    ["decision", "deny"],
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

test("Sentinel authorization nonces are short-lived and single-use", () => {
  const nonces = new Map();
  const now = 1_900_000_000_000;
  const nonce = "c".repeat(64);
  assert.equal(consumeSentinelAuthorizationNonce(nonces, nonce, now + 30_000, now), true);
  assert.equal(consumeSentinelAuthorizationNonce(nonces, nonce, now + 30_000, now), false);
  assert.equal(consumeSentinelAuthorizationNonce(nonces, "d".repeat(64), now, now), false);
  assert.equal(consumeSentinelAuthorizationNonce(nonces, "e".repeat(64), now + 60_001, now), false);
  assert.equal(consumeSentinelAuthorizationNonce(nonces, "f".repeat(64), now + 30_000, now + 30_001), false);
});


test("Sentinel timeout conversion matches Pi seconds and Node milliseconds", () => {
  assert.equal(sentinelTimeoutMilliseconds(undefined), null);
  assert.equal(sentinelTimeoutMilliseconds(0), null);
  assert.equal(sentinelTimeoutMilliseconds(-1), null);
  assert.equal(sentinelTimeoutMilliseconds(0.001), 1);
  assert.equal(sentinelTimeoutMilliseconds(30 * 60), 30 * 60 * 1000);
  assert.equal(sentinelTimeoutMilliseconds(9_999_999), 2_147_483_647);
});


test("normalizeSentinelEnvironment keeps every entry the launcher's transport accepts", () => {
  // The keys that broke Sentinel-approved Bash in production: npm names its
  // package variables after the bin ("pi-web" contains a hyphen) and after a
  // scoped package name, so every runtime started through npm run carries them.
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: "/home/dev",
    LANG: "en_US.UTF-8",
    npm_package_name: "@scope/pi-web",
  };
  assert.deepEqual(normalizeSentinelEnvironment(env), env, "grammar-valid entries survive untouched");
});

test("normalizeSentinelEnvironment drops entries the launcher would reject", () => {
  const normalized = normalizeSentinelEnvironment({
    PATH: "/usr/bin:/bin",
    "npm_package_bin_pi-web": "bin/pi-web.js",
    "npm_package_name@scope": "@scope/pi-web",
    "0bad": "x",
    "with.dot": "x",
    huge: "x".repeat(SENTINEL_ENV_MAX_VALUE_LENGTH + 1),
    num: 5,
    nul: null,
  });
  assert.deepEqual(normalized, { PATH: "/usr/bin:/bin" });
  for (const key of Object.keys(normalized)) {
    assert.equal(SENTINEL_ENV_KEY_GRAMMAR.test(key), true, key);
    assert.ok(normalized[key].length <= SENTINEL_ENV_MAX_VALUE_LENGTH, key);
  }
  assert.deepEqual(normalizeSentinelEnvironment(undefined), {});
  assert.deepEqual(normalizeSentinelEnvironment(null), {});
  assert.deepEqual(normalizeSentinelEnvironment(["PATH", "/bin"]), {});
});

test("the signed payload keeps verifying over the normalized environment", () => {
  const raw = { PATH: "/usr/bin:/bin", "npm_package_bin_pi-web": "bin/pi-web.js" };
  const env = normalizeSentinelEnvironment(raw);
  const signature = signSentinelAuthorization(key, { ...request, env });
  assert.equal(verifySentinelAuthorization(key, { ...request, env }, signature), true);
  assert.equal(verifySentinelAuthorization(key, { ...request, env: raw }, signature), false,
    "the launcher verifies the frame's env, not the sender's unnormalized object");
});

test("Sentinel nonce cache has a hard bound", () => {
  const nonces = new Map();
  const now = 1_900_000_000_000;
  for (let index = 0; index < 4096; index += 1) {
    const nonce = index.toString(16).padStart(64, "0");
    nonces.set(nonce, now + 30_000);
  }
  assert.equal(consumeSentinelAuthorizationNonce(nonces, "f".repeat(64), now + 30_000, now), false);
  assert.equal(nonces.size, 4096);
});
