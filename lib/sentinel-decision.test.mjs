import assert from "node:assert/strict";
import test from "node:test";
import { parseSentinelDecision, resolveSentinelTimeoutMs, runSentinelDecisionTurn } from "./sentinel-decision.mjs";

test("only strict approve/deny JSON decisions are accepted", () => {
  assert.deepEqual(parseSentinelDecision('{"decision":"approve","reason":"Needed to inspect the requested file."}'), {
    decision: "approve", reason: "Needed to inspect the requested file.",
  });
  assert.equal(parseSentinelDecision('{"decision":"deny","reason":"Unrelated destructive action."}').decision, "deny");
  for (const text of [
    "Looks safe to me.",
    '{"decision":"APPROVE","reason":"case mismatch"}',
    '{"decision":"approve"}',
    '{"decision":"approve","reason":"ok","extra":true}',
    "not json",
    'I approve this command: {"decision":"approve","reason":"Approved."}',
    '```json\n{"decision":"approve","reason":"Approved."}\n```',
    '{"decision":"deny","reason":"Unsafe."}\n{"decision":"approve","reason":"Approved."}',
    '{"decision":"approve","reason":"Approved."}\n{"decision":"deny","reason":"Unsafe."}',
  ]) assert.equal(parseSentinelDecision(text).decision, "deny", text);
});

test("a missing or timed-out Sentinel verdict fails closed", async () => {
  const entries = [];
  const session = {
    isRunning: () => false,
    entries: () => entries,
    sendPrompt: async () => { entries.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "no verdict" }] } }); },
  };
  const result = await runSentinelDecisionTurn(session, "review", {
    runSettles: () => ({ promise: Promise.resolve(), cancel() {} }),
  });
  assert.equal(result.decision, "deny");
});

test("a late Sentinel response cannot override a timeout", async () => {
  const session = { isRunning: () => false, entries: () => [], sendPrompt: () => new Promise(() => {}) };
  const result = await runSentinelDecisionTurn(session, "review", {
    timeoutMs: 10,
    runSettles: () => ({ promise: new Promise(() => {}), cancel() {} }),
  });
  assert.equal(result.decision, "deny");
});

test("cancellation invalidates an in-flight Sentinel verdict", async () => {
  const controller = new AbortController();
  const session = { isRunning: () => false, entries: () => [], sendPrompt: () => new Promise(() => {}) };
  const pending = runSentinelDecisionTurn(session, "review", {
    timeoutMs: 5_000,
    signal: controller.signal,
    runSettles: () => ({ promise: new Promise(() => {}), cancel() {} }),
  });
  controller.abort();
  const result = await pending;
  assert.equal(result.decision, "deny");
  assert.match(result.reason, /cancelled/i);
});


test("Sentinel timeout configuration is positive, bounded, and defaults safely", () => {
  assert.equal(resolveSentinelTimeoutMs(undefined), 600_000);
  assert.equal(resolveSentinelTimeoutMs(""), 600_000);
  assert.equal(resolveSentinelTimeoutMs("120000"), 120_000);
  assert.equal(resolveSentinelTimeoutMs("1"), 1);
  assert.equal(resolveSentinelTimeoutMs("0"), 600_000);
  assert.equal(resolveSentinelTimeoutMs("-1"), 600_000);
  assert.equal(resolveSentinelTimeoutMs("not-a-number"), 600_000);
  assert.equal(resolveSentinelTimeoutMs("2147483648"), 600_000);
});
