import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// The supervision arm for the run a finished background task woke, at the wrapper boundary
// (lib/rpc-manager.ts, notifyAgentRunComplete).
//
// The bug these tests pin: the wake branch skips the completion listeners on purpose — the card
// is the announcer for a machine-woken turn — and skipping the listeners used to skip
// supervision with them. The wake run is very often the last run there ever is: the worker
// answers the finished build, starts the rebuild, ends with "I'll continue when the
// notification arrives", owed no check at all, and the supervisor never asked — the switch was
// on, the session finished, and the supervisor did not come out (session 01a27b67, 2026-12-15:
// the runtime log holds no supervision sentence for that session, armed or deferred, because
// nothing was ever owed). The wake branch now arms THIS run's own facts (outcome, the
// background work it started) before the quiet checkpoint, and keeps every announcement skipped.
const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  moduleCache: false,
});
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const {
  noteBackgroundTaskSettlement,
  clearBackgroundTaskCompletions,
} = await jiti.import("./background-tasks/completion-gate.ts");

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

function makeInner(sessionId) {
  let sdkListener;
  const inner = {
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
    prompt: async () => {},
    dispose() {},
    subscribe(listener) {
      sdkListener = listener;
      return () => {};
    },
  };
  return { inner, emit: (event) => sdkListener(event) };
}

/** A wrapper with every supervision seam recorded, over the SDK's own event feed. */
function startWrapper(t, sessionId) {
  const { inner, emit } = makeInner(sessionId);
  const completed = [];
  const woken = [];
  const quiet = [];
  const wrapper = new AgentSessionWrapper(inner, {
    onAgentRunComplete: (id, outcome, requestedAt, backgroundWorkStarted) => {
      completed.push({ outcome, backgroundWorkStarted });
    },
    onWokenRunSettled: (id, outcome, requestedAt, backgroundWorkStarted) => {
      woken.push({ outcome, backgroundWorkStarted });
    },
    onConversationQuiet: () => quiet.push(1),
  });
  t.after(() => {
    wrapper.destroy();
    clearBackgroundTaskCompletions(sessionId);
  });
  wrapper.start();
  return { inner, emit, wrapper, completed, woken, quiet };
}

/** One run over the SDK's event order: agent_start, an optional mid-run tool call, agent_end, agent_settled. */
async function runSettled(sdk, { onStart } = {}) {
  sdk.inner.isStreaming = true;
  sdk.emit({ type: "agent_start" });
  onStart?.();
  sdk.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "done" }] });
  sdk.inner.isStreaming = false;
  sdk.emit({ type: "agent_settled", aborted: false });
  await nextTurn();
}

/** The extension's own frames: a task of this conversation leaves `running` and settles. */
function settleOneTask(sessionId, at = Date.now()) {
  noteBackgroundTaskSettlement({ sessionId, running: 1, settled: 0, at });
  noteBackgroundTaskSettlement({ sessionId, running: 0, settled: 1, at });
}

test("the woken run's end arms supervision and checkpoints quiet, announcing nothing", async (t) => {
  const sessionId = "woken-run-arms";
  const sdk = startWrapper(t, sessionId);
  settleOneTask(sessionId);
  await runSettled(sdk, {
    // The woken turn starts the rebuild — exactly the worker's last turn in 01a27b67.
    onStart: () => sdk.emit({ type: "tool_execution_start", toolCallId: "bg1", toolName: "bg_run" }),
  });
  assert.equal(sdk.woken.length, 1, "the woken run's end arms supervision exactly once");
  assert.equal(sdk.woken[0].outcome.status, "done", "the arm carries this run's outcome");
  assert.equal(sdk.woken[0].backgroundWorkStarted, true, "the arm carries the work this run started");
  assert.equal(sdk.completed.length, 0, "the announcements stay skipped: the card is this turn's announcer");
  assert.equal(sdk.quiet.length, 1, "the quiet checkpoint is asked beside the arm");
});

test("a plain run is supervised by the completion listener, never by the woken arm", async (t) => {
  const sessionId = "woken-run-plain";
  const sdk = startWrapper(t, sessionId);
  await runSettled(sdk);
  assert.equal(sdk.completed.length, 1, "the plain run reaches the completion listener");
  assert.equal(sdk.completed[0].backgroundWorkStarted, false);
  assert.equal(sdk.woken.length, 0, "a run nobody woke is not a woken run");
});

test("a completion note expires: the later run is the user's, announced and supervised by the listener", async (t) => {
  const sessionId = "woken-run-expired";
  const sdk = startWrapper(t, sessionId);
  // A completion older than the window cannot explain a run that starts now.
  settleOneTask(sessionId, Date.now() - 60_000);
  await runSettled(sdk);
  assert.equal(sdk.woken.length, 0, "an expired note does not silence supervision on the listener path");
  assert.equal(sdk.completed.length, 1, "the user's own run is announced as usual");
});
