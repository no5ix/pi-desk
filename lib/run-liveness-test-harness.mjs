/**
 * The SDK-session fake and the wrapper watcher the run-liveness tests share, handed the
 * wrapper constructor as a factory. The command-bound switches
 * (`PI_WEB_COMMAND_TIMEOUT_MS`, `PI_WEB_COMMAND_CEILING_MS`) are resolved once when
 * lib/rpc-manager.ts is first imported, so a test that needs them set imports the wrapper
 * itself and builds its harness from here.
 */
export function createLivenessHarness(AgentSessionWrapper) {
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

/**
 * The wrapper's prompt path awaits several real macrotasks before it reaches the SDK, so a
 * test on fake `Date` has to let the real timers run before the run exists. With the clock
 * mocked, real milliseconds cost nothing and the mocked clock stays where the test put it.
 */
async function started(inner, turns = 80) {
  for (let turn = 0; turn < turns; turn += 1) {
    if (inner.prompts.length > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return inner.prompts.length > 0;
}

/**
 * An SDK session that behaves as pi's does: `prompt()` resolves only after the run's
 * `agent_settled`, `isIdle` spans the post-run pipeline, and `abort()` ends the run with
 * its own `agent_end` / `agent_settled`. A run the model never answers is a `prompt()`
 * that starts streaming and stays there — exactly what the wrapper sees in the field.
 */
function makeInner(options = {}) {
  const listeners = new Set();
  const state = { streaming: false, idle: true };
  const inner = {
    sessionId: "liveness-session",
    sessionFile: "",
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    autoCompactionEnabled: true,
    autoRetryEnabled: true,
    pendingMessageCount: 0,
    model: undefined,
    systemPrompt: "",
    agent: { state: {} },
    extensionRunner: {},
    sessionManager: {
      getCwd: () => process.cwd(),
      getEntries: () => [],
      getBranch: () => [],
      getSessionName: () => "named session",
      isPersisted: () => false,
    },
    settingsManager: { getCacheWarmingMode: () => undefined, getDefaultTools: () => [] },
    steering: [],
    followUp: [],
    getSteeringMessages: () => [...inner.steering],
    getFollowUpMessages: () => [...inner.followUp],
    getContextUsage: () => undefined,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {},
    /** How often the watchdog's stop reached the SDK. */
    abortCalls: 0,
    /** Every `prompt()` call, for the "a recovered session runs again" assertions. */
    prompts: [],
    async abort() {
      inner.abortCalls += 1;
      inner.emit({ type: "agent_end", messages: [] });
      state.streaming = false;
      state.idle = true;
      inner.emit({ type: "agent_settled", aborted: true });
      // pi's `prompt()` settles when the run's signal aborts: a cancelled prompt whose
      // promise stayed outstanding would keep `isRunning()` true forever.
      inner.settlePrompt?.();
    },
    prompt(message, promptOptions) {
      inner.prompts.push(message);
      state.streaming = true;
      state.idle = false;
      inner.emit({ type: "agent_start" });
      promptOptions?.preflightResult?.("started");
      return new Promise((resolve) => {
        // `hang`: every prompt hangs. `hangFirst`: only the first, so a test can watch a
        // run the watchdog stopped and then prove the same session answers the next one.
        const hangs = options.hang === true || (options.hangFirst === true && inner.prompts.length === 1);
        if (hangs) {
          // The provider request never answers: no further event, no resolution — until
          // a Stop aborts the run, which settles it the way the SDK's own signal does.
          inner.settlePrompt = () => resolve();
          return;
        }
        inner.emit({ type: "message_start", message: { role: "assistant", content: [] } });
        inner.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "ok" } });
        inner.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" } });
        inner.emit({ type: "agent_end", messages: [] });
        state.streaming = false;
        state.idle = true;
        inner.emit({ type: "agent_settled" });
        resolve();
      });
    },
  };
  Object.defineProperty(inner, "isStreaming", {
    get: () => state.streaming,
    configurable: true,
  });
  Object.defineProperty(inner, "isIdle", {
    get: () => state.idle,
    configurable: true,
  });
  inner.emit = (event) => {
    for (const listener of [...listeners]) listener(event);
  };
  /** Settles the outstanding `prompt()`, as the SDK's abort path does. */
  inner.settlePrompt = () => {
    state.streaming = false;
    state.idle = true;
  };
  return inner;
}

/** Start a wrapper, watch its events, and tear it down after the test. */
function watch(inner, t, liveness) {
  const wrapper = new AgentSessionWrapper(inner, liveness ? { liveness } : {});
  const events = [];
  const unsubscribe = wrapper.onEvent((event) => {
    events.push(event);
  });
  wrapper.start();
  t.after(() => {
    unsubscribe();
    wrapper.destroy();
  });
  return {
    wrapper,
    events,
    stalled: () => events.filter((event) => event.type === "agent_stalled"),
    of: (type) => events.filter((event) => event.type === type),
  };
}
  return { nextTurn, started, makeInner, watch };
}
