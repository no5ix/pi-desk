// A model-unavailable reply ("404 model not found") must not leave the composer
// at Stop with "Waiting for model…" behind it. The browser settles a run from
// the stream's `agent_end` / `agent_settled` / `prompt_done` frames; on a phone
// whose event stream dies mid-run those frames are lost, and the only witness
// the page has is the red error row it just appended. The fix schedules one
// bounded state verification shortly after an assistant row ending on
// `stopReason === "error"`: an idle server settles the composer, a retried
// error reports `isPromptRunning` and keeps the run visibly alive.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Script } from "node:vm";
import ts from "typescript";

const source = ts.createSourceFile(
  "useAgentSession.ts",
  readFileSync(new URL("./useAgentSession.ts", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX,
);

function findHandler(node, name) {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) {
    return node.initializer.arguments[0];
  }
  return ts.forEachChild(node, (child) => findHandler(child, name));
}

const compiled = new Script(ts.transpileModule(
  findHandler(source, "handleAgentEvent").getText(source),
  { compilerOptions: { target: ts.ScriptTarget.ES2020 } },
).outputText);

const MODEL_ERROR_RECONCILE_MS = Number(
  readFileSync(new URL("./useAgentSession.ts", import.meta.url), "utf8")
    .match(/const MODEL_ERROR_RECONCILE_MS = ([0-9_]+);/)[1]
    .replace(/_/g, ""),
);

/** Drive handleAgentEvent's message_end path with a fake timer. */
function harness({ running = true } = {}) {
  const timers = [];
  const reconciles = [];
  const appended = [];
  const agentRunningRef = { current: running };
  const handler = compiled.runInNewContext({
    isAgentProgressEvent: () => false,
    runStallRef: { current: null },
    setRunStall() {},
    handleForkAgentEvent: () => false,
    dispatch() {},
    toolUpdateStatesRef: { current: new Map() },
    isSystemMessageEvent: () => false,
    normalizeToolCalls: (m) => m,
    userMessageKey: (m) => JSON.stringify(m ?? null),
    isSupervisorNotice: () => false,
    supervisorNoticeKey: () => "",
    messagesRef: { current: [] },
    setMessages: (updater) => { const next = updater([]); appended.push(...next); return next; },
    optimisticUserMessageKeyRef: { current: null },
    replaceTrailingEntryId() {},
    assignEntryIdAtIndex() {},
    queueLiveEntryId() {},
    setAgentPhase() {},
    // A live row's entry id advances the branch leaf (the handler's live-entry block). The
    // miniature has no loaded history, so the leaf starts as the hook's own initial null and
    // the advance's setters are inert; the miniature asserts the settle scheduling, not the leaf.
    historyBranchTokenRef: { current: null },
    activeLeafIdRef: { current: null },
    setActiveLeafId() {},
    dispatchHistoryRows() {},
    setData() {},
    agentRunningRef,
    sessionIdRef: { current: "s1" },
    reconcileAgentState: async (sid) => { reconciles.push(sid); },
    MODEL_ERROR_RECONCILE_MS,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    Date,
  });
  return { handler, timers, reconciles, appended, agentRunningRef };
}

function errorRow(stopReason) {
  return {
    type: "message_end",
    message: { role: "assistant", content: [], stopReason, timestamp: 1 },
    entryId: "e1",
  };
}

test("an assistant row ending on a model error schedules one bounded settle check", async () => {
  const { handler, timers, reconciles } = harness();
  handler(errorRow("error"));
  assert.equal(timers.length, 1, "the error row schedules exactly one verification");
  assert.ok(timers[0].ms > 0 && timers[0].ms <= 2_000,
    `the check is bounded and quick, not the 15s reconcile (got ${timers[0].ms}ms)`);
  assert.equal(reconciles.length, 0, "the check is deferred, not taken inside the frame");
  await timers[0].fn();
  assert.deepEqual(reconciles, ["s1"], "the fired check verifies this session against the server");
});

test("a completed assistant reply schedules no settle check", () => {
  const { handler, timers } = harness();
  handler(errorRow("stop"));
  assert.equal(timers.length, 0);
});

test("an aborted reply (the user's Stop) schedules no settle check", () => {
  const { handler, timers } = harness();
  handler(errorRow("aborted"));
  assert.equal(timers.length, 0);
});

test("an idle page ignores the error row entirely — nothing to settle", () => {
  const { handler, timers, appended } = harness({ running: false });
  handler(errorRow("error"));
  assert.equal(timers.length, 0, "no verification is scheduled for a run this page is not tracking");
  assert.equal(appended.length, 0, "the late-event guard keeps an idle page's stream as its own");
});
