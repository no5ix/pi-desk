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
