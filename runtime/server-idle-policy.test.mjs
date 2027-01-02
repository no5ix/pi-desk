import assert from "node:assert/strict";
import test from "node:test";
import { evaluateServerIdlePolicy } from "./server-idle-policy.mjs";

const base = {
  now: 10_000, owned: true, attached: false, activeRequests: 0, lastActivityAt: 8_000,
  idleTimeoutMs: 3_000, activityTimeoutMs: 30_000, runtimeBusy: false, runDeferredSince: null,
};

test("shared policy arms the earlier grace deadline", () => {
  assert.deepEqual(evaluateServerIdlePolicy(base), { action: "none", state: "armed", deadline: 11_000, runDeferredSince: null });
});
test("an in-flight request suppresses grace but not the activity ceiling", () => {
  const result = evaluateServerIdlePolicy({ ...base, activeRequests: 1, activityTimeoutMs: 5_000 });
  assert.equal(result.deadline, 13_000);
});
test("active runtime work defers the stop", () => {
  const result = evaluateServerIdlePolicy({ ...base, now: 12_000, runtimeBusy: true });
  assert.equal(result.state, "waiting-for-run");
  assert.equal(result.runDeferredSince, 12_000);
  assert.equal(result.deadline, 72_000);
});
test("run deferral is bounded", () => {
  const result = evaluateServerIdlePolicy({ ...base, now: 2_000_000, runtimeBusy: true, runDeferredSince: 100_000, runDeferralMaxMs: 1_000 });
  assert.equal(result.action, "stop");
});
test("a server not owned by this supervisor is never stopped", () => {
  const result = evaluateServerIdlePolicy({ ...base, owned: false, attached: true, now: 1_000_000 });
  assert.equal(result.state, "not-owned");
  assert.equal(result.action, "none");
});
test("zero timeouts disable automatic stop", () => {
  const result = evaluateServerIdlePolicy({ ...base, idleTimeoutMs: 0, activityTimeoutMs: 0, now: 1_000_000 });
  assert.equal(result.state, "disabled");
  assert.equal(result.action, "none");
});
