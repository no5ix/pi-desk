import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// End-to-end over the whole server-side notification pipeline: the SDK's own event feed
// (inner.subscribe) → AgentSessionWrapper run bookkeeping (lib/rpc-manager.ts) → the
// production report mark (lib/subagent-report-runs.ts) → the one announcer
// (lib/task-completion-server.ts) → the three page-less channels' fan-out (the fake
// channels record exactly what a phone push, an ntfy publish and the Mac's
// Notification Center row would receive). The browser is not in this pipeline: the page
// raises no completion notification (the server announces with no page open), so the
// scenarios below cover the full chain that the "no notification at all" report lives in.
//
// This file is the integration half of the regression net for the report-run rule: the
// wrapper-level tests (lib/rpc-manager-subagent-completion.test.mjs) prove the wrapper
// announces the last report's turn; the announcer unit tests
// (lib/task-completion-server.test.mjs) prove the gates; this file wires the real pieces
// together and asserts the channels.
const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  moduleCache: false,
});
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { markSubagentReportRun, peekSubagentReportRuns } = await jiti.import("./subagent-report-runs.ts");
const { announceRunEnd, resetCompletionAnnouncements } = await jiti.import("./task-completion-server.ts");

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let clock = Date.parse("2026-02-01T10:00:00.000Z");
function channelsEnv() {
  const push = [];
  const ntfy = [];
  const local = [];
  const env = {
    now: () => { clock += 1000; return clock; },
    notifyPush: async (sessionId, event, sessionName) => { push.push({ sessionId, event, sessionName }); },
    publishNtfy: async (message) => { ntfy.push(message); return { sent: true, status: "sent" }; },
    raiseLocal: async (options) => { local.push(options); return true; },
    localSettings: () => ({ enabled: true, locale: "en" }),
    lastRun: async () => null,
    sessionTitle: async () => null,
    backgroundTasksRunning: () => 0,
    backgroundTasksObserved: () => false,
    runWokeByBackgroundTask: () => false,
    supervisorEnabled: () => true,
  };
  return { env, push, ntfy, local };
}

function makeInner(sessionId) {
  let finishPrompt = () => {};
  const inner = {
    sessionId,
    isBashRunning: false,
    isStreaming: false,
    extensionRunner: {},
    sessionManager: { getCwd: () => "/tmp", getSessionName: () => "Subagent job", getEntries: () => [] },
    systemPrompt: "",
    agent: { state: {} },
    getContextUsage: () => null,
    getSteeringMessages: () => [],
    getFollowUpMessages: () => [],
    prompt: (_message, options) => {
      options.preflightResult("started");
      return new Promise((resolve) => { finishPrompt = resolve; });
    },
    dispose() {},
  };
  return { inner, finishPrompt: () => finishPrompt() };
}

/**
 * A wrapper wired the way startRpcSession wires the announcer: every settled run goes to
 * the one announcer with the session's name, its outcome and its request stamp.
 */
function startAnnouncingWrapper(t, sessionName, env, sessionId = "session-1") {
  const { inner, finishPrompt } = makeInner(sessionId);
  let sdkListener;
  // Only the first subscription is the wrapper's event handler: send()
  // subscribes a compaction watch of its own, and capturing that one would
  // fire the watch, not the run bookkeeping.
  inner.subscribe = (listener) => {
    if (!sdkListener) sdkListener = listener;
    return () => {};
  };
  const announced = [];
  const wrapper = new AgentSessionWrapper(inner, {
    onAgentRunComplete: (id, outcome, requestedAt, backgroundWorkStarted) => {
      const run = announceRunEnd({ sessionId: id, sessionName, outcome, requestedAt, backgroundWorkStarted }, env);
      announced.push(run);
    },
  });
  t.after(() => wrapper.destroy());
  wrapper.start();
  return {
    inner,
    wrapper,
    finishPrompt,
    announced,
    emit: (event) => sdkListener(event),
  };
}

async function runSettled(sdk, { aborted = false, withPrompt = false } = {}) {
  const startedAt = Date.now();
  sdk.inner.isStreaming = true;
  sdk.emit({ type: "agent_start" });
  sdk.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: aborted ? "aborted" : "done" }] });
  sdk.inner.isStreaming = false;
  sdk.emit({ type: "agent_settled", aborted });
  if (withPrompt) {
    sdk.finishPrompt();
    await nextTurn();
  }
  return startedAt;
}

function withSubagentRuns(t, runs) {
  const previous = globalThis.__piSubagentRuns;
  globalThis.__piSubagentRuns = runs;
  t.after(() => { globalThis.__piSubagentRuns = previous; });
}

test.beforeEach(() => resetCompletionAnnouncements());

test("a subagent job reaches push, ntfy and the Mac exactly once, with the job's sentence", async (t) => {
  withSubagentRuns(t, new Map());
  const { env, push, ntfy, local } = channelsEnv();
  const sdk = startAnnouncingWrapper(t, "Refactor the parser", env);

  // The launch run ends mid-job: no channel hears anything.
  withSubagentRuns(t, new Map([["child", { run: { sessionId: "child", parentSessionId: "session-1", ordinal: 0 } }]]));
  await sdk.wrapper.send({ type: "prompt", message: "split the work into two explorers" });
  await nextTurn();
  const jobStart = await runSettled(sdk, { withPrompt: true });
  await Promise.all(sdk.announced);
  assert.deepEqual([push.length, ntfy.length, local.length], [0, 0, 0], "mid-job silence on every channel");

  // The report wakes the parent: that turn ends the job, and every channel speaks.
  await delay(30);
  withSubagentRuns(t, new Map());
  markSubagentReportRun("session-1");
  const reportEnd = await runSettled(sdk);
  await Promise.all(sdk.announced);
  assert.equal(push.length, 1, "one phone push");
  assert.equal(ntfy.length, 1, "one ntfy message");
  assert.equal(local.length, 1, "one Mac Notification Center row");
  assert.equal(push[0].sessionId, "session-1");
  assert.equal(push[0].event.kind, "complete");
  // The wrapper stamps the run on `agent_start`, a tick after the test captures
  // its own `startedAt`, so the sentence speaks from the launch run within a tick.
  assert.ok(Math.abs(push[0].event.startedAt - jobStart) <= 10, "the sentence speaks the whole job, from the launch run start");
  assert.ok(push[0].event.endedAt >= reportEnd);
  assert.equal(ntfy[0].title, "Refactor the parser");
  assert.match(ntfy[0].body, /^The task lasted \d+h?\d*m\d+s, started at \d\d:\d\d:\d\d, and ended at \d\d:\d\d:\d\d\./);
  assert.deepEqual(peekSubagentReportRuns(), []);

  // A replayed settle of the same run (reconnect echo) never reaches a channel again.
  const outcome = { status: "done", startedAt: push[0].event.startedAt, endedAt: push[0].event.endedAt };
  const replay = await announceRunEnd({ sessionId: "session-1", sessionName: "Refactor the parser", outcome }, env);
  assert.equal(replay.skipped, "announced", "the same run is announced once, over every path, forever");
  assert.deepEqual([push.length, ntfy.length, local.length], [1, 1, 1]);
});

test("a stopped report-turn reaches no channel, and the next finished task speaks on all three", async (t) => {
  withSubagentRuns(t, new Map());
  const { env, push, ntfy, local } = channelsEnv();
  const sdk = startAnnouncingWrapper(t, "Nightly audit", env);

  withSubagentRuns(t, new Map([["child", { run: { sessionId: "child", parentSessionId: "session-1", ordinal: 0 } }]]));
  await sdk.wrapper.send({ type: "prompt", message: "audit in the background" });
  await nextTurn();
  await runSettled(sdk, { withPrompt: true });
  await Promise.all(sdk.announced);
  assert.deepEqual([push.length, ntfy.length, local.length], [0, 0, 0]);

  withSubagentRuns(t, new Map());
  markSubagentReportRun("session-1");
  await runSettled(sdk, { aborted: true });
  await Promise.all(sdk.announced);
  assert.deepEqual([push.length, ntfy.length, local.length], [0, 0, 0], "the reader stopped this job: no channel buzzes");

  // The next task of the same session is news on its own terms.
  await delay(30);
  sdk.announced.length = 0;
  await sdk.wrapper.send({ type: "prompt", message: "a fresh request" });
  await nextTurn();
  await runSettled(sdk, { withPrompt: true });
  await Promise.all(sdk.announced);
  assert.deepEqual([push.length, ntfy.length, local.length], [1, 1, 1], "a permanent per-session silence is the bug, not the rule");
});

test("two sessions completing their subagent jobs buzz exactly twice, once per job", async (t) => {
  withSubagentRuns(t, new Map([
    ["child-a", { run: { sessionId: "child-a", parentSessionId: "session-1", ordinal: 0 } }],
    ["child-b", { run: { sessionId: "child-b", parentSessionId: "session-2", ordinal: 1 } }],
  ]));
  const { env, push, ntfy, local } = channelsEnv();
  const one = startAnnouncingWrapper(t, "Job A", env, "session-1");
  const two = startAnnouncingWrapper(t, "Job B", env, "session-2");

  await one.wrapper.send({ type: "prompt", message: "work a" });
  await two.wrapper.send({ type: "prompt", message: "work b" });
  await nextTurn();
  await runSettled(one, { withPrompt: true });
  await runSettled(two, { withPrompt: true });
  await Promise.all(one.announced.concat(two.announced));
  assert.deepEqual([push.length, ntfy.length, local.length], [0, 0, 0]);

  // Both reports wake both parents at once: two independent completions.
  withSubagentRuns(t, new Map());
  markSubagentReportRun("session-1");
  markSubagentReportRun("session-2");
  await runSettled(one);
  await runSettled(two);
  await Promise.all(one.announced.concat(two.announced));
  assert.deepEqual([push.length, ntfy.length, local.length], [2, 2, 2], "one notification per eligible completion");
  assert.deepEqual(new Set(push.map((entry) => entry.sessionId)), new Set(["session-1", "session-2"]));
});
