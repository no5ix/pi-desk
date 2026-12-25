import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
process.env.PI_DESK_CHILD_LAUNCH_TOKEN = "test-launcher-token";
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const sentinel = await jiti.import("./sentinel.ts");

function fakeSession(answer, delayMs = 5) {
  const entries = [];
  return { sessionId: "sentinel-1", isRunning: () => entries.length === 0,
    entries: () => entries,
    sendPrompt: async () => { await new Promise((r) => setTimeout(r, delayMs)); entries.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: answer }] } }); } };
}
const input = { workerSessionId: "worker-1", command: "curl https://example.com", cwd: "/Users/u/proj", analysisReason: "network-access", analysisComplete: true, features: ["network"] };

test("approval yields an authorization; denial and malformed responses deny", async () => {
  sentinel.__setSentinelProviderForTests(async () => fakeSession('{"decision":"approve","reason":"needed"}'));
  const approved = await sentinel.requestSentinelApproval({ ...input, timeoutMs: 5000 });
  assert.equal(approved.kind, "approved");
  assert.equal(approved.authorization.decision, "approved");
  assert.equal(sentinel.isWorkerWaitingForSentinel("worker-1"), false);
  sentinel.__setSentinelProviderForTests(async () => fakeSession('{"decision":"deny","reason":"unrelated"}'));
  assert.equal((await sentinel.requestSentinelApproval({ ...input, timeoutMs: 5000 })).kind, "denied");
  sentinel.__setSentinelProviderForTests(async () => fakeSession("looks fine"));
  assert.equal((await sentinel.requestSentinelApproval({ ...input, timeoutMs: 5000 })).kind, "denied");
});
test("no provider fails closed and leaves no waiting state", async () => {
  sentinel.__setSentinelProviderForTests(null);
  assert.equal((await sentinel.requestSentinelApproval(input)).kind, "unavailable");
  assert.equal(sentinel.isWorkerWaitingForSentinel("worker-1"), false);
});
test("waiting state is visible during evaluation", async () => {
  sentinel.__setSentinelProviderForTests(async () => fakeSession('{"decision":"deny","reason":"x"}', 80));
  const pending = sentinel.requestSentinelApproval({ ...input, timeoutMs: 5000 });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sentinel.isWorkerWaitingForSentinel("worker-1"), true);
  await pending;
  assert.equal(sentinel.isWorkerWaitingForSentinel("worker-1"), false);
});
test("cancellation denies and clears waiting", async () => {
  sentinel.__setSentinelProviderForTests(async () => fakeSession('{"decision":"approve","reason":"needed"}', 100));
  const ac = new AbortController();
  const pending = sentinel.requestSentinelApproval({ ...input, timeoutMs: 5000, signal: ac.signal });
  setTimeout(() => ac.abort(), 20);
  assert.equal((await pending).kind, "denied");
  assert.equal(sentinel.isWorkerWaitingForSentinel("worker-1"), false);
});
test("evaluations serialize per worker and stay independent across workers", async () => {
  const order = [];
  sentinel.__setSentinelProviderForTests(async (workerId) => {
    order.push("start:" + workerId);
    return fakeSession('{"decision":"deny","reason":"x"}', 30);
  });
  const [a, b] = await Promise.all([
    sentinel.requestSentinelApproval({ ...input, timeoutMs: 5000 }),
    sentinel.requestSentinelApproval({ ...input, workerSessionId: "worker-2", timeoutMs: 5000 }),
  ]);
  assert.equal(a.kind, "denied"); assert.equal(b.kind, "denied");
  assert.equal(order.length, 2);
});
