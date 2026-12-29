import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

// The wrapper names a session after a finished run when the setting is on; keep that, and
// every settings read, out of ~/.pi.
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const testAgentDir = await mkdtemp(join(tmpdir(), "pi-web-liveness-agent-"));
process.env.PI_CODING_AGENT_DIR = testAgentDir;

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { RUN_LIVENESS_TICK_MS } = await jiti.import("./agent-run-liveness.ts");

after(async () => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  await rm(testAgentDir, { recursive: true, force: true });
});

const { createLivenessHarness } = await jiti.import("./run-liveness-test-harness.mjs");
const { nextTurn, started, makeInner, watch } = createLivenessHarness(AgentSessionWrapper);

test("a prompt that completes normally is never reported as stalled", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
  const inner = makeInner();
  const seen = watch(inner, t);

  await seen.wrapper.send({ type: "prompt", message: "hi" });
  t.mock.timers.tick(RUN_LIVENESS_TICK_MS * 40);
  await nextTurn();

  assert.equal(seen.stalled().length, 0, "a finished run must not leave a stall behind");
  assert.equal(seen.wrapper.isRunning(), false);
  const state = await seen.wrapper.send({ type: "get_state" });
  assert.equal(state.runLiveness.phase, "idle");
  assert.equal(state.runLiveness.noProgressMs, 0);
  assert.equal(state.runLiveness.stalledMs, 0);
  assert.equal(state.isStreaming, false);
  assert.equal(state.isPromptRunning, false, "the prompt promise settles with the run, so the client can finish");
});

test("a model request that never answers is noticed once, and the state read says so", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 2_000_000 });
  const warn = t.mock.method(console, "warn", () => {});
  const inner = makeInner({ hang: true });
  const seen = watch(inner, t, { noticeMs: 60_000, abortMs: 0 });

  void seen.wrapper.send({ type: "prompt", message: "hi" });
  await nextTurn();

  t.mock.timers.tick(RUN_LIVENESS_TICK_MS);
  assert.equal(seen.stalled().length, 0, "the window has not passed");
  t.mock.timers.tick(RUN_LIVENESS_TICK_MS * 3);
  assert.equal(seen.stalled().length, 1, "one notice once the silence passes the window");
  const notice = seen.stalled()[0];
  assert.equal(notice.phase, "waiting_model");
  assert.ok(notice.noProgressMs >= 60_000);

  // Two hours later, with nothing in between: still the one notice, and the state read
  // carries it, so a reloading page learns the run is stuck without the event.
  t.mock.timers.tick(2 * 60 * RUN_LIVENESS_TICK_MS * 60);
  await nextTurn();
  assert.equal(seen.stalled().length, 1, "the same silence is never announced twice");
  const state = await seen.wrapper.send({ type: "get_state" });
  assert.equal(state.runLiveness.phase, "waiting_model");
  assert.ok(state.runLiveness.stalledMs >= 60_000, "the state read reports the notice the client missed");
  assert.equal(state.isStreaming, true, "the SDK is right: the run is still outstanding");
  assert.ok(warn.mock.calls.length >= 1, "the server log records the stall");
});

test("a run that keeps streaming for hours is never noticed", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 3_000_000 });
  const inner = makeInner({ hang: true });
  const seen = watch(inner, t, { noticeMs: 60_000, abortMs: 120_000 });

  void seen.wrapper.send({ type: "prompt", message: "long task" });
  await nextTurn();

  // Six hours of a model producing output, one event every tick of the watchdog.
  for (let hour = 0; hour < 6; hour += 1) {
    t.mock.timers.tick(RUN_LIVENESS_TICK_MS);
    inner.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "…" } });
    t.mock.timers.tick(RUN_LIVENESS_TICK_MS);
    inner.emit({ type: "tool_execution_start", toolCallId: `c${hour}`, toolName: "bash" });
    inner.emit({ type: "tool_execution_update", toolCallId: `c${hour}`, toolName: "bash", partialResult: {} });
    inner.emit({ type: "tool_execution_end", toolCallId: `c${hour}`, toolName: "bash" });
  }
  await nextTurn();

  assert.equal(seen.stalled().length, 0, "progress is the answer: a run that moves is not stalled");
  assert.equal(inner.abortCalls, 0, "a watchdog must never stop a run that is working");
  assert.equal(seen.wrapper.isRunning(), true);
});

test("a tool call that runs for hours is said out loud, and never ended", async (t) => {
  // The rule changed on purpose. This phase used to be silent: a real session held a
  // compiled GUI binary in this phase for 7h41m, and the window read "Waiting for model…"
  // with no clock because nothing was ever noticed. A tool's length is still not evidence
  // of a hang — the silence is, and the silence is what gets said — and the stall abort is
  // configured here at a minute specifically to prove the tool phase never reaches it.
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 4_000_000 });
  const inner = makeInner({ hang: true });
  const seen = watch(inner, t, { noticeMs: 30_000, abortMs: 60_000, toolNoticeMs: 10 * 60_000 });

  void seen.wrapper.send({ type: "prompt", message: "delegate" });
  await nextTurn();
  inner.emit({ type: "tool_execution_start", toolCallId: "sub-1", toolName: "get_subagent_result" });
  await nextTurn();

  t.mock.timers.tick(10 * 60 * 60_000);
  await nextTurn();

  assert.equal(seen.stalled().length, 1, "the silence is said, once");
  assert.equal(seen.stalled()[0].phase, "tool");
  assert.equal(inner.abortCalls, 0, "stopping it would cancel the subagent the user asked for");
  const state = await seen.wrapper.send({ type: "get_state" });
  assert.equal(state.runLiveness.phase, "tool");
  assert.equal(state.runLiveness.runningTool.name, "get_subagent_result");
  assert.equal(state.runLiveness.runningTool.bounded, undefined, "not a shell command: the bound question is not its");
  assert.equal(state.runLiveness.unboundedCommand, false, "and the bound rule has nothing to end");
  // The ids, not only the name: a reloaded page has no events, and its card for this call
  // concludes "cancelled" from the absence of a result unless the run says it holds the call.
  assert.deepEqual(state.runLiveness.runningToolCallIds, ["sub-1"]);

  inner.emit({ type: "tool_execution_end", toolCallId: "sub-1", toolName: "get_subagent_result" });
  await nextTurn();
  const after = await seen.wrapper.send({ type: "get_state" });
  assert.deepEqual(after.runLiveness.runningToolCallIds, [],
    "the id leaves with the call, so a card rendered after it ends is never held open as running");
});

test("a bash call with no timeout argument arms the net even with the installation's default set", async (t) => {
  // The installation's default is baked into the spawn of pi-desk's own operations, and the
  // `bash` that answers a call may be pi's built-in (whose schema says "optional, no default
  // timeout") or a user extension that owns the name. The settling check is the case:
  // PI_WEB_COMMAND_TIMEOUT_MS=5000 and `sleep 60` with no `timeout` — the fork's bash answers
  // in 5 seconds, the built-in hangs, and a rule that credited the app's default reported
  // both as bounded and ended neither. So the bound is read from the arguments.
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 4_500_000 });
  const inner = makeInner({ hang: true });
  const seen = watch(inner, t, {
    noticeMs: 30_000,
    abortMs: 0,
    toolNoticeMs: 60_000,
    unboundedCommandMs: 5 * 60_000,
  });

  void seen.wrapper.send({ type: "prompt", message: "the build" });
  assert.ok(await started(inner), "the prompt reached the SDK, so there is a run to watch");
  await nextTurn();
  inner.emit({ type: "tool_execution_start", toolCallId: "b1", toolName: "bash", args: { command: "npm run build" } });
  await nextTurn();

  // The watchdog's own beat, one tick at a time: a single long tick fires the interval
  // back-to-back, and the stages of the rule (notice, then the bound) are what is being
  // asserted, so they are walked in the order the timer produces them.
  for (let step = 0; step < 4; step += 1) {
    t.mock.timers.tick(RUN_LIVENESS_TICK_MS);
    await nextTurn();
  }
  assert.equal(seen.stalled().length, 1, "said out loud on the tool clock first");
  assert.equal(seen.stalled()[0].phase, "tool");
  assert.equal(inner.abortCalls, 0, "the notice is not the kill");

  for (let step = 0; step < 16; step += 1) {
    t.mock.timers.tick(RUN_LIVENESS_TICK_MS);
    await nextTurn();
  }

  assert.equal(seen.stalled().length, 2, "then ended by the bound rule");
  assert.equal(seen.stalled()[1].reason, "unbounded_command");
  assert.equal(inner.abortCalls, 1, "the run ends; a command nothing bounds is not the user's forever");
  const state = await seen.wrapper.send({ type: "get_state" });
  assert.equal(state.runLiveness.runningTool, null, "the ending releases the call");
});

test("a bash call that carries its own timeout is never ended by the bound rule", async (t) => {
  // The pair to the test above: the rule answers "do the arguments bound this?", not "is
  // this long?". A build the model gave two hours to is not a hang, in any bash implementation.
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 4_800_000 });
  const inner = makeInner({ hang: true });
  const seen = watch(inner, t, {
    noticeMs: 30_000,
    abortMs: 0,
    toolNoticeMs: 60_000,
    unboundedCommandMs: 5 * 60_000,
  });

  void seen.wrapper.send({ type: "prompt", message: "the long build" });
  assert.ok(await started(inner), "the prompt reached the SDK, so there is a run to watch");
  await nextTurn();
  inner.emit({ type: "tool_execution_start", toolCallId: "b2", toolName: "bash", args: { command: "npm run build", timeout: 1200 } });
  await nextTurn();

  t.mock.timers.tick(40 * 60_000);
  await nextTurn();

  assert.equal(seen.stalled().length, 1, "noticed once on the tool clock");
  assert.equal(inner.abortCalls, 0, "its arguments bound it: the net stands down");
  const state = await seen.wrapper.send({ type: "get_state" });
  assert.equal(state.runLiveness.runningTool.bounded, true);
  assert.equal(state.runLiveness.unboundedCommand, false);
});

test("an unanswered extension dialog is tracked as awaiting input, not as a model stall", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 5_000_000 });
  const inner = makeInner({ hang: true });
  const seen = watch(inner, t, { noticeMs: 30_000, abortMs: 60_000 });

  void seen.wrapper.send({ type: "prompt", message: "ask me" });
  await nextTurn();
  // An extension parks the run on a dialog the browser has not answered: the request the
  // SDK's runner would have raised, raised through the same context the wrapper gives it.
  void seen.wrapper.createExtensionUiContext().confirm("Proceed?", "Details");
  await nextTurn();

  t.mock.timers.tick(3 * 60 * 60_000);
  await nextTurn();
  assert.equal(seen.wrapper.isAwaitingInput(), true);
  const notices = seen.stalled();
  assert.equal(notices.length, 1, "the configured input-wait threshold produces one notice");
  assert.equal(notices[0].phase, "awaiting_input", "the dialog wait is never mislabeled as model silence");
  assert.equal(inner.abortCalls, 0, "waiting for a person never triggers the run-stall abort");
});

test("with the stop configured, a silent run is stopped once, and the session runs again after", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 6_000_000 });
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  const inner = makeInner({ hangFirst: true });
  const seen = watch(inner, t, { noticeMs: 60_000, abortMs: 300_000 });

  const first = seen.wrapper.send({ type: "prompt", message: "hangs" });
  await nextTurn();
  t.mock.timers.tick(290_000);
  assert.equal(inner.abortCalls, 0, "not before the configured window has passed");
  assert.equal(seen.stalled().length, 1);

  t.mock.timers.tick(30_000);
  await nextTurn();
  assert.equal(inner.abortCalls, 1, "the stop goes to the SDK, whose own events close the run");

  t.mock.timers.tick(600_000);
  await nextTurn();
  assert.equal(inner.abortCalls, 1, "never a second stop for the same run");
  assert.equal(seen.of("agent_end").length, 1, "the SDK's agent_end closes the run; the watchdog invents none");
  assert.equal(seen.of("agent_settled").length, 1, "one settle, so no duplicate completion notification");
  assert.equal(seen.wrapper.isRunning(), false);

  // The point of recovering: the session takes the next prompt the user sends.
  const second = await seen.wrapper.send({ type: "prompt", message: "try again" });
  assert.equal(second, null);
  assert.deepEqual(inner.prompts, ["hangs", "try again"]);
  await first.catch(() => undefined);
  const state = await seen.wrapper.send({ type: "get_state" });
  assert.equal(state.runLiveness.phase, "idle", "the recovered session reports no silence");
  assert.equal(seen.stalled().length, 1, "the new run starts with a clean slate");
});

test("a lost agent_settled still leaves the session idle for the client to reconcile", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 7_000_000 });
  const inner = makeInner();
  const realEmit = inner.emit;
  // The event the browser never receives: the SSE stream dropped at that moment.
  inner.emit = (event) => {
    if (event.type === "agent_settled") return;
    realEmit(event);
  };
  const seen = watch(inner, t, { noticeMs: 60_000, abortMs: 0 });

  await seen.wrapper.send({ type: "prompt", message: "hi" });
  await nextTurn();

  assert.equal(seen.of("agent_settled").length, 0);
  assert.equal(seen.wrapper.isRunning(), false, "the wrapper is idle, so GET /api/agent/[id] says not busy and the client settles");
  assert.equal(seen.wrapper.getRunLiveness().phase, "idle");
  const state = await seen.wrapper.send({ type: "get_state" });
  assert.equal(state.isStreaming, false);
  assert.equal(state.isPromptRunning, false);
});

test("a lost agent_end with the run reported by agent_settled alone still settles", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 8_000_000 });
  const inner = makeInner();
  const realEmit = inner.emit;
  // pi answers a Stop during retry back-off with `agent_settled` and no new `agent_end`.
  inner.emit = (event) => {
    if (event.type === "agent_end") return;
    realEmit(event);
  };
  const seen = watch(inner, t, { noticeMs: 60_000, abortMs: 0 });

  await seen.wrapper.send({ type: "prompt", message: "hi" });
  await nextTurn();

  assert.equal(seen.of("agent_end").length, 0);
  assert.equal(seen.of("agent_settled").length, 1);
  assert.equal(seen.wrapper.isRunning(), false);
  assert.equal(seen.wrapper.getRunLiveness().stalledMs, 0, "the settle closes the clock even with the end missing");
});

test("events that arrive after the run settled cannot revive it, and the next run starts clean", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 9_000_000 });
  const inner = makeInner({ hang: true });
  const seen = watch(inner, t, { noticeMs: 30_000, abortMs: 0 });

  void seen.wrapper.send({ type: "prompt", message: "one" });
  await nextTurn();
  inner.emit({ type: "tool_execution_start", toolCallId: "late-1", toolName: "bash" });
  // Stop, as the browser's Stop: the SDK aborts and the run settles.
  await seen.wrapper.send({ type: "abort" });
  await nextTurn();
  assert.equal(seen.wrapper.isRunning(), false);

  // The buffered tail of the dead run arrives late.
  inner.emit({ type: "tool_execution_end", toolCallId: "late-1", toolName: "bash" });
  inner.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "stale" } });
  t.mock.timers.tick(60 * 60_000);
  await nextTurn();

  assert.equal(seen.wrapper.getDebugSnapshot().run.runningTools, 0, "a late end cannot leave a tool counted as running");
  assert.equal(seen.stalled().length, 0, "an idle session is never announced as stalled");
  assert.equal(seen.wrapper.getRunLiveness().phase, "idle");

  // And the next run gets its own clock: the previous run's stall must not carry into it.
  void seen.wrapper.send({ type: "prompt", message: "two" });
  await nextTurn();
  t.mock.timers.tick(45_000);
  assert.equal(seen.stalled().length, 1, "the new run is noticed on its own silence, exactly once");
  assert.equal(seen.stalled()[0].noProgressMs >= 30_000, true);
});

test("Stop while a model request is pending reaches the SDK and clears the run", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 10_000_000 });
  const inner = makeInner({ hang: true });
  const seen = watch(inner, t, { noticeMs: 60_000, abortMs: 0 });

  void seen.wrapper.send({ type: "prompt", message: "cancel me" });
  await nextTurn();
  await seen.wrapper.send({ type: "abort" });
  await nextTurn();

  assert.equal(inner.abortCalls, 1, "the cancellation reaches the SDK, whose signal ends the provider request");
  assert.equal(seen.wrapper.isRunning(), false);
  assert.equal(seen.wrapper.getRunLiveness().phase, "idle");
  const state = await seen.wrapper.send({ type: "get_state" });
  assert.equal(state.isStreaming, false);
});

test("a compaction that produces nothing is left to finish, and the run continues after it", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 11_000_000 });
  const inner = makeInner({ hang: true });
  const seen = watch(inner, t, { noticeMs: 30_000, abortMs: 60_000 });

  void seen.wrapper.send({ type: "prompt", message: "compact me" });
  await nextTurn();
  inner.emit({ type: "compaction_start", reason: "threshold" });
  inner.isCompacting = true;
  await nextTurn();

  t.mock.timers.tick(40 * 60_000);
  await nextTurn();
  assert.equal(seen.stalled().length, 0, "a compaction's length is its own");
  assert.equal(inner.abortCalls, 0, "stopping it would end the run the user is compacting");
  assert.equal((await seen.wrapper.send({ type: "get_state" })).runLiveness.phase, "compaction");

  // It finishes: the clock is live again for the model request that follows.
  inner.isCompacting = false;
  inner.emit({ type: "compaction_end", reason: "threshold" });
  t.mock.timers.tick(45_000);
  await nextTurn();
  assert.equal(seen.stalled().length, 1, "the model request after it is noticed on its own silence");
  assert.equal(seen.stalled()[0].phase, "waiting_model");
});

test("a run that resumes is no longer reported as stalled by the silence that ended", async (t) => {
  // The report: a conversation read "no progress for 5min 9s" above a turn that had been
  // running for seconds. The notice had fired for an earlier silence **of the same run** —
  // a steer, a queued prompt, an auto-retry and a subagent report all continue one run with
  // no new `agent_start` — and the state read kept naming its number for the rest of the
  // run. The number belongs to the silence that measured it, not to the run: an SDK event
  // saying work advanced ends that silence, and the state read goes quiet with it.
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 12_000_000 });
  const inner = makeInner({ hang: true });
  const seen = watch(inner, t, { noticeMs: 60_000, abortMs: 0 });

  void seen.wrapper.send({ type: "prompt", message: "hi" });
  assert.ok(await started(inner), "the prompt reached the SDK, so there is a run to watch");
  await nextTurn();

  t.mock.timers.tick(5 * 60_000);
  await nextTurn();
  assert.equal(seen.stalled().length, 1, "the silence is noticed");
  assert.ok(seen.stalled()[0].noProgressMs >= 60_000);
  const stalledDuring = await seen.wrapper.send({ type: "get_state" });
  assert.ok(stalledDuring.runLiveness.stalledMs >= 60_000, "while the silence lasts, the state read carries it");

  // The provider starts answering: the turn moves.
  inner.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "…" } });
  t.mock.timers.tick(1_000);
  await nextTurn();

  const resumed = await seen.wrapper.send({ type: "get_state" });
  assert.equal(resumed.runLiveness.phase, "waiting_model", "the run is still going");
  assert.ok(resumed.runLiveness.noProgressMs < 5_000, "the silence restarted with the event");
  assert.equal(resumed.runLiveness.stalledMs, 0,
    "the notice is history: a state read must not dress a live turn as stuck");
});

test("a run that goes quiet again is noticed on its own clock, not the first silence's", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 13_000_000 });
  const inner = makeInner({ hang: true });
  const seen = watch(inner, t, { noticeMs: 60_000, abortMs: 0 });

  void seen.wrapper.send({ type: "prompt", message: "hi" });
  assert.ok(await started(inner), "the prompt reached the SDK, so there is a run to watch");
  await nextTurn();

  // The first silence: noticed at the first beat past the window, and said once.
  t.mock.timers.tick(5 * RUN_LIVENESS_TICK_MS);
  await nextTurn();
  assert.equal(seen.stalled().length, 1);
  t.mock.timers.tick(10 * 60_000);
  await nextTurn();
  assert.equal(seen.stalled().length, 1, "one silence is announced once");
  const held = await seen.wrapper.send({ type: "get_state" });
  assert.ok(held.runLiveness.noProgressMs > held.runLiveness.stalledMs,
    "the silence keeps growing while the notice's number stays where it was said — so a label must read the clock, not the notice");

  // The run moves: eleven minutes of work, each phase inside the window, and the run never ends.
  for (let step = 0; step < 20; step += 1) {
    inner.emit({ type: "turn_start", turnIndex: step });
    inner.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "…" } });
    inner.emit({ type: "turn_end", turnIndex: step });
    t.mock.timers.tick(40_000);
    await nextTurn();
  }
  assert.equal(seen.stalled().length, 1, "a run that moves is never noticed");
  const moving = await seen.wrapper.send({ type: "get_state" });
  assert.equal(moving.runLiveness.stalledMs, 0, "a run that is working has nothing to say about silence");

  // Then it goes quiet for its own reason: the second notice measures the second silence.
  t.mock.timers.tick(5 * RUN_LIVENESS_TICK_MS);
  await nextTurn();
  assert.equal(seen.stalled().length, 2, "a fresh silence earns a fresh notice");
  const secondMs = seen.stalled()[1].noProgressMs;
  assert.ok(secondMs >= 60_000, "the window is the same");
  assert.ok(secondMs < 5 * 60_000, `the number is the new silence (${secondMs}ms), not the run's history`);
});


test("Stop clears the awaiting-input liveness clock owned by the stopped run", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 7_000_000 });
  const inner = makeInner({ hang: true });
  const seen = watch(inner, t, { noticeMs: 30_000, abortMs: 0 });

  void seen.wrapper.send({ type: "prompt", message: "ask before continuing" });
  await nextTurn();
  const dialog = seen.wrapper.createExtensionUiContext().confirm("Continue?", "Waiting for the reader");
  // Stop intentionally rejects the extension's pending operation with AbortError. Attach
  // the handler before issuing Stop so the test observes the cancellation without a
  // transient unhandled-rejection warning.
  const dialogSettled = dialog.catch(() => undefined);
  await nextTurn();
  assert.equal(seen.wrapper.isAwaitingInput(), true);
  assert.notEqual(seen.wrapper.awaitingInputSince, null);

  await seen.wrapper.send({ type: "abort" });
  await nextTurn();
  await dialogSettled;
  assert.equal(seen.wrapper.isRunning(), false);
  assert.equal(seen.wrapper.awaitingInputSince, null);
  assert.equal(seen.wrapper.awaitingInputNotified, false);

  t.mock.timers.tick(10 * 60_000);
  await nextTurn();
  assert.equal(seen.stalled().length, 0, "the stopped dialog cannot trigger a delayed supervisor escalation");
});
