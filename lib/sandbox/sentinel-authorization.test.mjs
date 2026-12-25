import assert from "node:assert/strict";
import test from "node:test";
import { createSentinelAuthorization, SentinelAuthorizationConsumer } from "./sentinel-authorization.mjs";

const KEY = "launcher-token-test";
const base = { key: KEY, requestId: "req-1", sessionId: "worker-1", command: "cat /etc/hostname", cwd: "/Users/u/proj", env: { FOO: "1" }, now: 1_000_000 };
function make(overrides = {}) { return createSentinelAuthorization({ ...base, ...overrides }); }
function expected(overrides = {}) { return { requestId: "req-1", sessionId: "worker-1", command: "cat /etc/hostname", cwd: "/Users/u/proj", env: { FOO: "1" }, ...overrides }; }

test("valid authorization is accepted once", () => {
  const c = new SentinelAuthorizationConsumer();
  assert.equal(c.verifyAndConsume(KEY, make(), expected(), 1_001_000).ok, true);
});
test("reused authorization is refused", () => {
  const c = new SentinelAuthorizationConsumer(); const a = make();
  assert.equal(c.verifyAndConsume(KEY, a, expected(), 1_001_000).ok, true);
  assert.equal(c.verifyAndConsume(KEY, a, expected(), 1_001_000).ok, false);
});
test("concurrent consumption: only one wins", () => {
  const c = new SentinelAuthorizationConsumer(); const a = make();
  const results = [c.verifyAndConsume(KEY, a, expected(), 1_001_000), c.verifyAndConsume(KEY, a, expected(), 1_001_000)];
  assert.equal(results.filter((r) => r.ok).length, 1);
});
for (const [name, over, exp] of [
  ["modified command", {}, expected({ command: "cat /etc/passwd" })],
  ["modified cwd", {}, expected({ cwd: "/Users/u/other" })],
  ["modified env", {}, expected({ env: { FOO: "2" } })],
  ["wrong session", {}, expected({ sessionId: "worker-2" })],
  ["wrong request", {}, expected({ requestId: "req-2" })],
]) test("refuses " + name, () => {
  const c = new SentinelAuthorizationConsumer();
  assert.equal(c.verifyAndConsume(KEY, make(over), exp, 1_001_000).ok, false);
});
test("expired authorization is refused", () => {
  const c = new SentinelAuthorizationConsumer();
  assert.equal(c.verifyAndConsume(KEY, make({ ttlMs: 1000 }), expected(), 1_002_000).ok, false);
});
test("forged signature is refused", () => {
  const c = new SentinelAuthorizationConsumer(); const a = make(); a.signature = "0".repeat(64);
  assert.equal(c.verifyAndConsume(KEY, a, expected(), 1_001_000).ok, false);
});
test("authorization signed with another key is refused", () => {
  const c = new SentinelAuthorizationConsumer();
  assert.equal(c.verifyAndConsume("other-key", make(), expected(), 1_001_000).ok, false);
});
test("missing authorization is refused", () => {
  assert.equal(new SentinelAuthorizationConsumer().verifyAndConsume(KEY, null, expected(), 1_001_000).ok, false);
});
test("denied decision is refused", () => {
  const c = new SentinelAuthorizationConsumer(); const a = make(); a.decision = "deny";
  assert.equal(c.verifyAndConsume(KEY, a, expected(), 1_001_000).ok, false);
});
