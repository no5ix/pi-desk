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
    '{"decision":"approve","reason":"The command writes a file named "test.md"."}',
    'I approve this command: {"decision":"approve","reason":"Approved."}',
    '```json\n{"decision":"approve","reason":"Approved."}\n```',
    '{"decision":"deny","reason":"Unsafe."}\n{"decision":"approve","reason":"Approved."}',
    '{"decision":"approve","reason":"Approved."}\n{"decision":"deny","reason":"Unsafe."}',
    '{"decision":"deny","decision":"approve","reason":"conflicting verdicts"}',
    '{"decision":"approve","reason":"first","reason":"second"}',
    '{"decision":"deny","decisio\\u006e":"approve","reason":"escaped duplicate key"}',
  ]) assert.equal(parseSentinelDecision(text).decision, "deny", text);
});

test("Sentinel waits until the previous run is observably idle before dispatching a new review", async () => {
  const entries = [];
  let running = true;
  let arms = 0;
  let sends = 0;
  const session = {
    isRunning: () => running,
    entries: () => entries,
    sendPrompt: async () => {
      sends += 1;
      assert.equal(running, false, "a new review must never be sent as a steer into the previous run");
      running = true;
      entries.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: '{"decision":"approve","reason":"The operation is justified."}' }] } });
    },
  };
  const result = await runSentinelDecisionTurn(session, "review", {
    timeoutMs: 100,
    runSettles: () => {
      arms += 1;
      return {
        promise: Promise.resolve().then(() => {
          // The previous run's notification races its idle transition; the
          // current review's notification follows its own completion.
          if (arms === 1) setTimeout(() => { running = false; }, 15);
          if (arms === 2) running = false;
        }),
        cancel() {},
      };
    },
  });
  assert.equal(result.decision, "approve");
  assert.equal(sends, 1);
  assert.equal(arms, 2, "one previous-run settle and one new-turn settle are required");
});

test("a settle notification racing Sentinel's idle transition cannot expose an intermediate verdict", async () => {
  let running = false;
  let resolveSettle;
  const entries = [];
  const session = {
    isRunning: () => running,
    entries: () => entries,
    sendPrompt: async () => {
      running = true;
      entries.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: '{"decision":"deny","reason":"Intermediate response."}' }] } });
    },
  };
  let completed = false;
  const run = runSentinelDecisionTurn(session, "review", {
    timeoutMs: 500,
    runSettles: () => ({
      promise: new Promise((resolve) => { resolveSettle = resolve; }),
      cancel() {},
    }),
  }).then((result) => { completed = true; return result; });

  await new Promise((resolve) => setImmediate(resolve));
  resolveSettle();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(completed, false, "the settle notification arrived before Sentinel became idle");

  setTimeout(() => {
    entries.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: '{"decision":"approve","reason":"Final response after idle."}' }] } });
    running = false;
  }, 25);
  assert.deepEqual(await run, { decision: "approve", reason: "Final response after idle." });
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

test("a late Sentinel response cannot override a timeout and the stuck run is aborted", async () => {
  let aborts = 0;
  const session = { isRunning: () => false, entries: () => [], sendPrompt: () => new Promise(() => {}) };
  const result = await runSentinelDecisionTurn(session, "review", {
    timeoutMs: 10,
    abort: () => { aborts += 1; },
    runSettles: () => ({ promise: new Promise(() => {}), cancel() {} }),
  });
  assert.equal(result.decision, "deny");
  assert.equal(aborts, 1);
});

test("cancellation invalidates and aborts an in-flight Sentinel verdict", async () => {
  const controller = new AbortController();
  let aborts = 0;
  const session = { isRunning: () => false, entries: () => [], sendPrompt: () => new Promise(() => {}) };
  const pending = runSentinelDecisionTurn(session, "review", {
    timeoutMs: 5_000,
    signal: controller.signal,
    abort: () => { aborts += 1; },
    runSettles: () => ({ promise: new Promise(() => {}), cancel() {} }),
  });
  controller.abort();
  const result = await pending;
  assert.equal(result.decision, "deny");
  assert.match(result.reason, /cancelled/i);
  assert.equal(aborts, 1);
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
  assert.equal(resolveSentinelTimeoutMs("invalid", 30_000), 30_000);
  assert.equal(resolveSentinelTimeoutMs("invalid", -1), 600_000);
});


test("a valid approve verdict is rejected when required history validation fails", async () => {
  const entries = [];
  const session = {
    isRunning: () => false,
    entries: () => entries,
    sendPrompt: async () => {
      entries.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: '{"decision":"approve","reason":"Looks safe."}' }] } });
    },
  };
  const result = await runSentinelDecisionTurn(session, "review", {
    runSettles: () => ({ promise: Promise.resolve(), cancel() {} }),
    validateTurn: () => false,
  });
  assert.equal(result.decision, "deny");
  assert.match(result.reason, /did not successfully retrieve/);
});

test("intermediate Sentinel tool-use commentary does not contaminate the final JSON verdict", async () => {
  const entries = [];
  const session = {
    isRunning: () => false,
    entries: () => entries,
    sendPrompt: async () => {
      entries.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "I will inspect the requested files first." }] } });
      entries.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: '{"decision":"approve","reason":"The requested operation is necessary and scoped."}' }] } });
    },
  };
  const result = await runSentinelDecisionTurn(session, "review", {
    timeoutMs: 100,
    runSettles: () => ({ promise: Promise.resolve(), cancel() {} }),
  });
  assert.deepEqual(result, {
    decision: "approve",
    reason: "The requested operation is necessary and scoped.",
  });
});


test("the configured Sentinel timeout bounds the entire review turn", async () => {
  const entries = [];
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let settle;
  const settlePromise = new Promise((resolve) => { settle = resolve; });
  const session = {
    isRunning: () => false,
    entries: () => entries,
    sendPrompt: async () => {
      await delay(15);
      entries.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: '{"decision":"approve","reason":"Approved."}' }] } });
      setTimeout(settle, 15);
    },
  };
  const result = await runSentinelDecisionTurn(session, "review", {
    timeoutMs: 20,
    runSettles: () => ({ promise: settlePromise, cancel() {} }),
  });
  assert.equal(result.decision, "deny");
  assert.match(result.reason, /timed out/i);
});


test("an already-cancelled Sentinel request never dispatches a reviewer prompt", async () => {
  const controller = new AbortController();
  controller.abort();
  let sends = 0;
  let arms = 0;
  const session = {
    isRunning: () => false,
    entries: () => [],
    sendPrompt: async () => { sends += 1; },
  };
  const result = await runSentinelDecisionTurn(session, "review", {
    timeoutMs: 100,
    signal: controller.signal,
    runSettles: () => { arms += 1; return { promise: Promise.resolve(), cancel() {} }; },
  });
  assert.equal(result.decision, "deny");
  assert.match(result.reason, /cancelled/i);
  assert.equal(sends, 0);
  assert.equal(arms, 0);
});
