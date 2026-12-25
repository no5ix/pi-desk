import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { runSentinelDecisionTurn } = await jiti.import("./sentinel-run.ts");
function fakeSession(answer, { hang = false } = {}) {
  const entries = [];
  return {
    sessionId: "sentinel-1",
    isRunning: () => hang || entries.length === 0,
    entries: () => entries,
    sendPrompt: async () => { setTimeout(() => entries.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: answer }] } }), 10); },
  };
}
test("decision is read after the run settles", async () => {
  const out = await runSentinelDecisionTurn(fakeSession('{"decision":"approve","reason":"needed"}'), "brief", { pollMs: 5, timeoutMs: 2000 });
  assert.deepEqual(out, { kind: "decision", decision: { decision: "approve", reason: "needed" } });
});
test("prose answer is invalid, never approval", async () => {
  assert.equal((await runSentinelDecisionTurn(fakeSession("sure, go ahead"), "brief", { pollMs: 5, timeoutMs: 2000 })).kind, "invalid");
});
test("timeout fails closed", async () => {
  assert.equal((await runSentinelDecisionTurn(fakeSession("", { hang: true }), "brief", { pollMs: 5, timeoutMs: 50 })).kind, "timeout");
});
test("cancellation fails closed", async () => {
  const ac = new AbortController(); setTimeout(() => ac.abort(), 20);
  assert.equal((await runSentinelDecisionTurn(fakeSession("", { hang: true }), "brief", { pollMs: 5, timeoutMs: 5000, signal: ac.signal })).kind, "cancelled");
});
