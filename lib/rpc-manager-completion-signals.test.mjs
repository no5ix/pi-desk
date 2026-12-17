import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// The completion signals the wrapper carries to the announcer (lib/rpc-manager.ts,
// notifyAgentRunComplete).
//
// The bug these tests pin (session 01a282a4, 2026-12-17): the model started its background
// tasks from inside codemode scripts, and the wrapper marked background work only on a
// top-level tool event named bg_run — the events said "codemode", the run ended mid-build,
// and every notification channel spoke "the task ended". A run whose composer tray still
// holds queued prompts is likewise not the job's end: the tray's claim starts the next run
// within moments. The wrapper now marks both facts and hands them to the announcer.
const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  moduleCache: false,
});
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");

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

let sessionSeq = 0;

function startWrapper(t) {
  const sessionId = `signals-session-${++sessionSeq}`;
  const { inner, emit } = makeInner(sessionId);
  const completed = [];
  const wrapper = new AgentSessionWrapper(inner, {
    onAgentRunComplete: (id, outcome, requestedAt, backgroundWorkStarted, composerWorkPending) => {
      completed.push({ backgroundWorkStarted, composerWorkPending });
    },
  });
  t.after(() => wrapper.destroy());
  wrapper.start();
  return { inner, emit, wrapper, completed };
}

async function runSettled(sdk, { onRun } = {}) {
  sdk.inner.isStreaming = true;
  sdk.emit({ type: "agent_start" });
  if (onRun) await onRun(sdk);
  sdk.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "done" }] });
  sdk.inner.isStreaming = false;
  sdk.emit({ type: "agent_settled", aborted: false });
  await nextTurn();
}

test("bg_run called directly is background work (the case that always worked)", async (t) => {
  const sdk = startWrapper(t);
  await runSettled(sdk, {
    onRun: async (s) => {
      s.emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bg_run", args: {} });
      s.emit({ type: "tool_execution_end", toolCallId: "call-1", toolName: "bg_run", result: {} });
      await nextTurn();
    },
  });
  assert.equal(sdk.completed.at(-1)?.backgroundWorkStarted, true);
});

test("bg_run started from inside a codemode script marks the run as background work", async (t) => {
  const sdk = startWrapper(t);
  await runSettled(sdk, {
    onRun: async (s) => {
      s.emit({
        type: "tool_execution_start",
        toolCallId: "call-1",
        toolName: "codemode",
        args: { code: "return await tools.bg_run({ command: 'npm run build', label: 'full build verify' })" },
      });
      s.emit({ type: "tool_execution_end", toolCallId: "call-1", toolName: "codemode", result: {} });
      await nextTurn();
    },
  });
  assert.equal(sdk.completed.at(-1)?.backgroundWorkStarted, true,
    "the nested call is invisible in the events — the script's own text names the work");
});

test("a codemode script that never names bg_run leaves the signal false", async (t) => {
  const sdk = startWrapper(t);
  await runSettled(sdk, {
    onRun: async (s) => {
      s.emit({
        type: "tool_execution_start",
        toolCallId: "call-1",
        toolName: "codemode",
        args: { code: "return await tools.read({ path: 'package.json' })" },
      });
      s.emit({ type: "tool_execution_end", toolCallId: "call-1", toolName: "codemode", result: {} });
      await nextTurn();
    },
  });
  assert.equal(sdk.completed.at(-1)?.backgroundWorkStarted, false);
});

test("ctx_execute with background: true marks the run as background work", async (t) => {
  const sdk = startWrapper(t);
  await runSettled(sdk, {
    onRun: async (s) => {
      s.emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "ctx_execute", args: { language: "shell", code: "npm run build", background: true } });
      s.emit({ type: "tool_execution_end", toolCallId: "call-1", toolName: "ctx_execute", result: {} });
      await nextTurn();
    },
  });
  assert.equal(sdk.completed.at(-1)?.backgroundWorkStarted, true);
});

test("a run that ends with prompts queued in the composer tray carries composerWorkPending", async (t) => {
  const sdk = startWrapper(t);
  sdk.inner.isStreaming = true; // the run is live: the idle drain must not claim the row mid-test
  await sdk.wrapper.send({ type: "queue_composer", message: "then run the tests", images: [] });
  await runSettled(sdk);
  assert.equal(sdk.completed.at(-1)?.composerWorkPending, true,
    "the tray's claim starts the next run: this run's end is not the job's end");
});

test("a run that ends with an empty composer tray carries composerWorkPending false", async (t) => {
  const sdk = startWrapper(t);
  await runSettled(sdk);
  assert.equal(sdk.completed.at(-1)?.composerWorkPending, false);
});

// The report from session 01a2842b (2026-12-17): a conversation ran, finished, and **no**
// completion notification came on any channel. Both run ends logged
// "skipped background-tasks … queued true" with an **empty tray** — because `pendingPromptCount`
// is always ≥ 1 at `agent_settled`: the SDK resolves `prompt()` only after `agent_end`/
// `agent_settled` were broadcast (`finishPrompt`'s own comment), so every run end stamped the
// queue mark true, and the only writers that clear the held mark are a tray op or a *next*
// run's `agent_start` — the last run of a conversation never has one. The quiet window's tick
// re-armed on the latched mark; the bridge release destroyed the kept notice. These drive a
// **real** `send()` admission, which the event-only cases above never exercised.
test("the run's own prompt admission is not queued work: a live send ends queued false", async (t) => {
  const sdk = startWrapper(t);
  let resolvePrompt;
  sdk.inner.prompt = (message, options) => {
    options.preflightResult();
    return new Promise((resolve) => { resolvePrompt = resolve; });
  };
  await sdk.wrapper.send({ type: "prompt", message: "the job" });
  await runSettled(sdk);
  assert.equal(sdk.completed.at(-1)?.composerWorkPending, false,
    "the prompt driving this run is admitted, not queued: the tray is the queued work");
  resolvePrompt();
  await nextTurn();
});

test("a steered prompt riding a live run is not queued work either", async (t) => {
  const sdk = startWrapper(t);
  let resolvePrompt;
  sdk.inner.prompt = (message, options) => {
    options.preflightResult();
    return new Promise((resolve) => { resolvePrompt = resolve; });
  };
  await sdk.wrapper.send({ type: "prompt", message: "the job" });
  sdk.inner.isStreaming = true;
  const steer = sdk.wrapper.send({ type: "prompt", message: "don\u2019t do visual test", streamingBehavior: "steer" });
  await steer;
  await runSettled(sdk);
  assert.equal(sdk.completed.at(-1)?.composerWorkPending, false,
    "the steered prompt joins this run — its admission must not read as work waiting for the next run");
  resolvePrompt();
  await nextTurn();
});
