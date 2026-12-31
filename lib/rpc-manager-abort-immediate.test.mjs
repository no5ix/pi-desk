import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");

/**
 * The shape the report describes: `inner.abort()` applies its signal synchronously (the
 * run's own end events fire) and its promise stays pending while the run unwinds - the
 * model request settling, the extension handlers at the run's end. Awaiting that promise
 * inside the command is what made the Stop POST answer seconds late, so the button read
 * as "nothing happens, then about five seconds later it stops".
 */
function makeInner() {
  const listeners = new Set();
  const state = { active: true };
  const inner = {
    sessionId: "sid-abort-immediate",
    sessionFile: "/tmp/sid-abort-immediate.jsonl",
    get isStreaming() { return state.active; },
    get isIdle() { return !state.active; },
    isCompacting: false,
    get isBashRunning() { return false; },
    sessionManager: { getCwd: () => "/tmp" },
    agent: { state: {} },
    settingsManager: { getDefaultTools: () => [] },
    getContextUsage: () => null,
    subscribe(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    dispose() { /* no-op */ },
    emit: (event) => { for (const l of listeners) l(event); },
    state,
    idleGate: null,
    abort: async () => {
      inner.emit({ type: "agent_end", messages: [] });
      state.active = false;
      inner.emit({ type: "agent_settled" });
      await inner.idleGate;
    },
  };
  let resolveIdle;
  inner.idleGate = new Promise((resolve) => { resolveIdle = resolve; });
  inner.resolveIdle = () => resolveIdle();
  return inner;
}

async function settle() {
  await new Promise((r) => setTimeout(r, 20));
}

test("Stop answers as soon as the signal is applied, while the run is still unwinding", async () => {
  const inner = makeInner();
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[inner.sessionId, wrapper]]);
  const ends = [];
  const off = wrapper.onEvent((event) => {
    if (event.type === "agent_end" || event.type === "agent_settled") ends.push(event.type);
  });
  try {
    const sendP = wrapper.send({ type: "abort" });
    const winner = await Promise.race([
      sendP.then(() => "answered"),
      new Promise((resolve) => setTimeout(() => resolve("still-winding"), 100)),
    ]);
    assert.equal(winner, "answered", "the Stop request answered while the run was still unwinding");
    // The run's end rides the events stream exactly as before.
    assert.ok(ends.includes("agent_end"));
    // The forced-shutdown arm is taken back only after the run has fully unwound.
    inner.resolveIdle();
    await settle();
    assert.equal(wrapper.isRunning(), false);
  } finally {
    off();
    wrapper.destroy();
    globalThis.__piSessions = previous;
  }
});

test("a Stop on an idle session still answers at once", async () => {
  const inner = makeInner();
  inner.state.active = false;
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[inner.sessionId, wrapper]]);
  try {
    const started = Date.now();
    const result = await wrapper.send({ type: "abort" });
    assert.ok(Date.now() - started < 100, "an idle Stop answers immediately");
    assert.equal(result, null);
  } finally {
    wrapper.destroy();
    globalThis.__piSessions = previous;
  }
});


test("Stop does not wait for an MCP preparation promise to settle", async () => {
  const inner = makeInner();
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[inner.sessionId, wrapper]]);
  const controller = new AbortController();
  let resolvePreparation;
  const done = new Promise((resolve) => { resolvePreparation = resolve; });
  wrapper.mcpPromptWait = { controller, done };
  try {
    const stop = wrapper.send({ type: "abort" });
    const winner = await Promise.race([
      stop.then(() => "answered"),
      new Promise((resolve) => setTimeout(() => resolve("blocked"), 100)),
    ]);
    assert.equal(winner, "answered", "Stop must not await MCP transport cleanup");
    assert.equal(controller.signal.aborted, true, "MCP preparation receives cancellation immediately");
    inner.resolveIdle();
    resolvePreparation();
    await settle();
  } finally {
    inner.resolveIdle();
    resolvePreparation();
    wrapper.destroy();
    globalThis.__piSessions = previous;
  }
});

test("Stop cancels a prompt still waiting for extension binding before it can start", async () => {
  const inner = makeInner();
  let promptCalls = 0;
  inner.prompt = async () => { promptCalls += 1; };
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[inner.sessionId, wrapper]]);
  let resolveBinding;
  const binding = new Promise((resolve) => { resolveBinding = resolve; });
  wrapper.extensionBindingPromise = binding;
  wrapper.extensionBindingError = null;
  try {
    const prompt = wrapper.send({ type: "prompt", message: "first prompt" });
    const stop = await wrapper.send({ type: "abort" });
    assert.equal(stop, null);
    const promptResult = await Promise.race([
      prompt.then(() => "resolved", (error) => error),
      new Promise((resolve) => setTimeout(() => resolve("still-waiting"), 100)),
    ]);
    assert.ok(promptResult instanceof Error, "Stop releases prompt admission without waiting for extension binding");
    assert.match(promptResult.message, /Stopped while MCP servers were connecting/);
    assert.equal(promptCalls, 0, "the prompt cannot start after Stop while binding was pending");
    resolveBinding();
    assert.equal(wrapper.isRunning(), false);
  } finally {
    resolveBinding();
    inner.resolveIdle();
    wrapper.destroy();
    globalThis.__piSessions = previous;
  }
});


test("Stop prevents a late compaction rejection from parking the cancelled prompt", async () => {
  const inner = makeInner();
  inner.isCompacting = true;
  let rejectPrompt;
  inner.prompt = () => new Promise((_resolve, reject) => { rejectPrompt = reject; });
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[inner.sessionId, wrapper]]);
  let parked = 0;
  const originalPark = wrapper.parkDuringCompaction.bind(wrapper);
  wrapper.parkDuringCompaction = (...args) => {
    parked += 1;
    return originalPark(...args);
  };
  try {
    const prompt = wrapper.send({ type: "prompt", clientRunId: "page-42-run-3", message: "cancel me" });
    // Admit the prompt, bounded. The first prompt of a session pays the admission's cwd probe
    // (lib/worktree.ts resolveProject: one cold git for a cwd not yet cached), so the prompt
    // entering its pending phase is not a fixed number of microtasks after send. A Stop before
    // that boundary is a different scenario (the "arrives late" tests cover it), so the bound
    // keeps the meaning: admitted and pending, then Stop lands mid-flight.
    const admittedBy = Date.now() + 500;
    while (typeof rejectPrompt !== "function" && Date.now() < admittedBy) await settle();
    assert.equal(typeof rejectPrompt, "function", "the SDK prompt has entered its pending phase");

    await wrapper.send({ type: "abort", clientRunId: "page-42-run-3" });
    assert.equal(
      wrapper.cancelledPromptRunIds.has("page-42-run-3"),
      false,
      "an already-admitted prompt does not leave a late-arrival cancellation marker",
    );
    rejectPrompt(new Error("Cannot submit a prompt while compaction is in progress"));

    await assert.rejects(prompt, /Stopped while MCP servers were connecting/);
    assert.equal(parked, 0, "a cancelled prompt cannot be resurrected in the compaction queue");
    assert.equal(wrapper.activePromptRunIds.has("page-42-run-3"), false, "settled prompt ids are released");
  } finally {
    inner.resolveIdle();
    wrapper.destroy();
    globalThis.__piSessions = previous;
  }
});

test("Stop during an existing run also cancels a prompt POST that arrives late", async () => {
  const inner = makeInner();
  let promptCalls = 0;
  inner.prompt = async () => { promptCalls += 1; };
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[inner.sessionId, wrapper]]);
  try {
    // The wrapper is busy when Stop arrives, so generation invalidation alone cannot
    // protect a prompt whose HTTP request has not reached send() yet.
    await wrapper.send({ type: "abort", clientRunId: "page-42-run-2" });
    await assert.rejects(
      wrapper.send({ type: "prompt", clientRunId: "page-42-run-2", message: "late prompt" }),
      /Stopped while MCP servers were connecting/,
    );
    assert.equal(promptCalls, 0, "the late prompt cannot start after Stop");
  } finally {
    inner.resolveIdle();
    wrapper.destroy();
    globalThis.__piSessions = previous;
  }
});

test("Stop arriving before the prompt command cancels that late prompt by client id", async () => {
  const inner = makeInner();
  inner.state.active = false;
  let promptCalls = 0;
  inner.prompt = async () => { promptCalls += 1; };
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[inner.sessionId, wrapper]]);
  try {
    await wrapper.send({ type: "abort", clientRunId: "page-42-run-1" });
    await assert.rejects(
      wrapper.send({ type: "prompt", clientRunId: "page-42-run-1", message: "first prompt" }),
      /Stopped while MCP servers were connecting/,
    );
    assert.equal(promptCalls, 0, "a late-arriving prompt from the stopped submission is never dispatched");
  } finally {
    inner.resolveIdle();
    wrapper.destroy();
    globalThis.__piSessions = previous;
  }
});
