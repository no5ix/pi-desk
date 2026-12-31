import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// The completion announcement of a subagent-driven job, at the wrapper boundary the
// announcer hangs on (lib/rpc-manager.ts, notifyAgentRunComplete) — with the production
// report mark set the way lib/subagent-runtime.ts sets it when a finished subagent's
// report wakes the parent (lib/subagent-report-runs.ts).
//
// The bug these tests pin: a job that launches subagents ends with the turn that answers
// the last report. The #1434 rule silences every run that ends while a subagent is at
// work ("announce only the run after their last report"), and the report mark silenced
// exactly that last run — so subagent-driven tasks finished with no notification on any
// channel, while plain tasks announced as usual. That is the report "session completion
// notifications are unreliable: sometimes a notification appears … sometimes no
// notification appears at all".
//
// A real SDK AgentSession is not needed: the SDK's own event feed is the wrapper's input
// (inner.subscribe), which is what the shutdown suite drives the same way. No sleep
// decides an assertion — the span assertions read the wrapper's own stamps, and the one
// delay only separates two runs' wall clocks.
const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  moduleCache: false,
});
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { markSubagentReportRun, peekSubagentReportRuns } = await jiti.import("./subagent-report-runs.ts");

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makePromptInner(prompt, sessionId = "session-1") {
  return {
    sessionId,
    isBashRunning: false,
    isStreaming: false,
    extensionRunner: {},
    sessionManager: { getCwd: () => "/tmp", getSessionName: () => undefined, getEntries: () => [] },
    systemPrompt: "",
    agent: { state: {} },
    getContextUsage: () => null,
    getSteeringMessages: () => [],
    getFollowUpMessages: () => [],
    prompt,
    dispose() {},
  };
}

/**
 * A wrapper fed by a scripted SDK event feed, capturing every onAgentRunComplete call in
 * full (session id, outcome, request stamp) — the announcer's input, one step before the
 * channels. The prompt promise stays open while its run goes on, as the SDK's does (it
 * resolves only once the run is fully idle), so the wrapper's run span exists at settle.
 */
function startCompletionWrapper(t, sessionId = "session-1") {
  let sdkListener;
  let finishPrompt = () => {};
  const completed = [];
  const inner = makePromptInner((_message, options) => {
    options.preflightResult("started");
    return new Promise((resolve) => { finishPrompt = resolve; });
  }, sessionId);
  // Only the first subscription is the wrapper's event handler: send() subscribes
  // a compaction watch of its own, and capturing that one would fire the watch,
  // not the run bookkeeping.
  inner.subscribe = (listener) => {
    if (!sdkListener) sdkListener = listener;
    return () => {};
  };
  const wrapper = new AgentSessionWrapper(inner, {
    onAgentRunComplete: (id, outcome, requestedAt, backgroundWorkStarted) => {
      completed.push({ id, outcome, requestedAt, backgroundWorkStarted });
    },
  });
  t.after(() => wrapper.destroy());
  wrapper.start();
  return {
    inner,
    wrapper,
    completed,
    emit: (event) => sdkListener(event),
    finishPrompt: () => finishPrompt(),
  };
}

/**
 * One run, start to settle, over the SDK's own event order: agent_start, agent_end with
 * the final assistant message, agent_settled — and the prompt promise settling after
 * them, which is when the SDK resolves it. `onStart` runs between agent_start and
 * agent_end (where a run launches a subagent, a background task, …).
 */
async function runSettled(sdk, { onStart, aborted = false, withPrompt = false } = {}) {
  const startedAt = Date.now();
  sdk.inner.isStreaming = true;
  sdk.emit({ type: "agent_start" });
  onStart?.();
  sdk.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: aborted ? "aborted" : "done" }] });
  sdk.inner.isStreaming = false;
  sdk.emit({ type: "agent_settled", aborted });
  if (withPrompt) {
    sdk.finishPrompt();
    await nextTurn();
  }
  return startedAt;
}

/** One unsettled subagent run of `parentSessionId`, shaped as lib/subagent-runtime.ts stores them. */
function unsettledChild(id, parentSessionId) {
  return [id, { run: { sessionId: id, parentSessionId, ordinal: 0 } }];
}

function withSubagentRuns(t, runs) {
  const previous = globalThis.__piSubagentRuns;
  globalThis.__piSubagentRuns = runs;
  t.after(() => { globalThis.__piSubagentRuns = previous; });
}

test("a job that launched subagents is announced once, by the run that answers the last report", async (t) => {
  withSubagentRuns(t, new Map());
  const sdk = startCompletionWrapper(t);

  // The user's prompt: launches a subagent and ends with "started, I'll report back".
  withSubagentRuns(t, new Map([unsettledChild("child", "session-1")]));
  await sdk.wrapper.send({ type: "prompt", message: "explore in the background" });
  await nextTurn();
  let jobStart = null;
  await runSettled(sdk, { withPrompt: true, onStart: () => { jobStart = sdk.wrapper.runStartedAt; } });
  // The span the wrapper recorded for the launch run - the instant the announced sentence
  // must open at, read between `agent_start` and `agent_end` because the run's settle takes the
  // stamp back. A second `Date.now()` beside the emitted `agent_start` raced the wrapper's own
  // clock read: two reads on one tick are not one number (measured: off by 1ms).
  assert.notEqual(jobStart, null, "the wrapper recorded the launch run's span");
  // Mid-job: the run that ends with a subagent at work is not the job's end (#1434).
  assert.deepEqual(sdk.completed, [], "the run that launches the subagent announces nothing");

  // The subagent settles; its report is delivered into the idle parent, marking the run
  // it starts exactly as lib/subagent-runtime.ts's deliverParentNotification does.
  await delay(30);
  withSubagentRuns(t, new Map());
  markSubagentReportRun("session-1");
  const reportStart = await runSettled(sdk);

  // The job's end is news on every channel: this is the run that answers the last
  // report, with every subagent settled.
  assert.equal(sdk.completed.length, 1, "the report-woken run announces the job once");
  assert.equal(sdk.completed[0].id, "session-1");
  assert.equal(sdk.completed[0].outcome.status, "done");
  const { startedAt, endedAt } = sdk.completed[0].outcome;
  assert.equal(startedAt, jobStart, "the sentence speaks the whole job: it opens at the launch run's start");
  assert.ok(typeof endedAt === "number" && endedAt >= reportStart, "and closes at this turn's end");
  // One mark is consumed by one run; nothing is left to silence the next completion.
  assert.deepEqual(peekSubagentReportRuns(), [], "the report mark is consumed with the announcement");
});

test("a report-turn that ends with a sibling subagent at work announces nothing; the last report's run announces once", async (t) => {
  withSubagentRuns(t, new Map());
  const sdk = startCompletionWrapper(t);

  // Two children at work.
  withSubagentRuns(t, new Map([unsettledChild("child-a", "session-1"), unsettledChild("child-b", "session-1")]));
  await sdk.wrapper.send({ type: "prompt", message: "spawn two explorers" });
  await nextTurn();
  let jobStart = null;
  await runSettled(sdk, { withPrompt: true, onStart: () => { jobStart = sdk.wrapper.runStartedAt; } });
  assert.notEqual(jobStart, null, "the wrapper recorded the launch run's span");
  assert.deepEqual(sdk.completed, []);
  // Child A reports; the parent wakes, answers, and ends — with child B still running.
  withSubagentRuns(t, new Map([unsettledChild("child-b", "session-1")]));
  markSubagentReportRun("session-1");
  await runSettled(sdk);
  assert.deepEqual(sdk.completed, [], "the job is not over while a sibling subagent works");

  // Child B reports last: the job's end, announced once, with the job's span.
  await delay(30);
  const lastReport = Date.now();
  withSubagentRuns(t, new Map());
  markSubagentReportRun("session-1");
  await runSettled(sdk);
  assert.equal(sdk.completed.length, 1);
  assert.equal(sdk.completed[0].outcome.startedAt, jobStart);
  assert.ok(sdk.completed[0].outcome.endedAt >= lastReport);
  assert.deepEqual(peekSubagentReportRuns(), [], "no mark survives the job");
});

test("stopping the report-turn announces nothing and the next finished prompt speaks its own span", async (t) => {
  withSubagentRuns(t, new Map());
  const sdk = startCompletionWrapper(t);

  withSubagentRuns(t, new Map([unsettledChild("child", "session-1")]));
  await sdk.wrapper.send({ type: "prompt", message: "explore in the background" });
  await nextTurn();
  await runSettled(sdk, { withPrompt: true });
  assert.deepEqual(sdk.completed, []);

  // Stop lands on the report-woken turn: an aborted run announces nothing, and the
  // stopped job's start must not leak into the next job's sentence.
  withSubagentRuns(t, new Map());
  markSubagentReportRun("session-1");
  await runSettled(sdk, { aborted: true });
  assert.equal(sdk.completed.length, 1, "the listener sees the aborted outcome to report it as such");
  assert.equal(sdk.completed[0].outcome.status, "aborted");
  assert.deepEqual(peekSubagentReportRuns(), [], "the mark is spent on the stopped run, not hoarded");

  await delay(30);
  const nextPrompt = Date.now();
  await sdk.wrapper.send({ type: "prompt", message: "a fresh task" });
  await nextTurn();
  const freshStart = await runSettled(sdk, { withPrompt: true });
  assert.equal(sdk.completed.length, 2);
  const fresh = sdk.completed[1].outcome;
  assert.equal(fresh.status, "done");
  assert.equal(fresh.startedAt, freshStart, "the new job speaks its own span, not the stopped job's");
  assert.ok(fresh.startedAt >= nextPrompt);
});

test("two sessions finishing their subagent jobs announce independently, once each", async (t) => {
  withSubagentRuns(t, new Map([
    unsettledChild("child-a", "session-1"),
    unsettledChild("child-b", "session-2"),
  ]));
  const one = startCompletionWrapper(t, "session-1");
  const two = startCompletionWrapper(t, "session-2");

  await one.wrapper.send({ type: "prompt", message: "work a" });
  await two.wrapper.send({ type: "prompt", message: "work b" });
  await nextTurn();
  await runSettled(one, { withPrompt: true });
  await runSettled(two, { withPrompt: true });
  assert.deepEqual([one.completed.length, two.completed.length], [0, 0], "both are mid-job");

  // Both subagents settle and both reports wake their parents in the same moment.
  withSubagentRuns(t, new Map());
  markSubagentReportRun("session-1");
  markSubagentReportRun("session-2");
  await runSettled(one);
  await runSettled(two);
  assert.equal(one.completed.length, 1, "session 1 announces once");
  assert.equal(two.completed.length, 1, "session 2 announces once — one job never suppresses the other");
  assert.equal(one.completed[0].id, "session-1");
  assert.equal(two.completed[0].id, "session-2");
});

test("a duplicate agent_settled of the report-woken run announces nothing a second time", async (t) => {
  withSubagentRuns(t, new Map());
  const sdk = startCompletionWrapper(t);

  withSubagentRuns(t, new Map([unsettledChild("child", "session-1")]));
  await sdk.wrapper.send({ type: "prompt", message: "explore" });
  await nextTurn();
  await runSettled(sdk, { withPrompt: true });

  withSubagentRuns(t, new Map());
  markSubagentReportRun("session-1");
  await runSettled(sdk);
  assert.equal(sdk.completed.length, 1);

  // A late/replayed settle of the same run (the settle arrives twice, a reconnect's
  // echo): the run's announcement is already booked and the flags say so.
  sdk.emit({ type: "agent_settled" });
  sdk.emit({ type: "agent_settled" });
  await nextTurn();
  assert.equal(sdk.completed.length, 1, "one announcement per run, whatever settles it");
});

test("a plain run with no subagents announces its own span, unmarked", async (t) => {
  withSubagentRuns(t, new Map());
  const sdk = startCompletionWrapper(t);

  await sdk.wrapper.send({ type: "prompt", message: "text only" });
  await nextTurn();
  const runStart = await runSettled(sdk, { withPrompt: true });
  assert.equal(sdk.completed.length, 1);
  assert.equal(sdk.completed[0].outcome.startedAt, runStart, "no kept job start rides on a plain run");
});

test("a report mark left for a run suppressed mid-job is consumed by the run that ends the job", async (t) => {
  withSubagentRuns(t, new Map());
  const sdk = startCompletionWrapper(t);

  withSubagentRuns(t, new Map([unsettledChild("child-a", "session-1"), unsettledChild("child-b", "session-1")]));
  await sdk.wrapper.send({ type: "prompt", message: "spawn two" });
  await nextTurn();
  await runSettled(sdk, { withPrompt: true });

  // A's report wakes a run that ends with B at work: the run is mid-job (silenced) and
  // the mark survives it; B's report wakes the ending run, and one consumed mark covers
  // the pair — the job announces exactly once.
  markSubagentReportRun("session-1");
  withSubagentRuns(t, new Map([unsettledChild("child-b", "session-1")]));
  await runSettled(sdk);
  assert.deepEqual(sdk.completed, []);
  assert.deepEqual(peekSubagentReportRuns(), ["session-1"], "the mark is not spent on a mid-job run");

  withSubagentRuns(t, new Map());
  await runSettled(sdk);
  assert.equal(sdk.completed.length, 1);
  assert.deepEqual(peekSubagentReportRuns(), []);
});
