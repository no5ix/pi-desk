import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

// The installation's command default is **off** for this file, which is the whole point: the
// net being tested is the one for a command nothing will stop, and `PI_WEB_COMMAND_TIMEOUT_MS`
// / `PI_WEB_COMMAND_CEILING_MS` are resolved once when lib/rpc-manager.ts is first imported,
// so they are set before the import below (each test file is its own process).
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalCommandTimeout = process.env.PI_WEB_COMMAND_TIMEOUT_MS;
const originalCeiling = process.env.PI_WEB_COMMAND_CEILING_MS;
const testAgentDir = await mkdtemp(join(tmpdir(), "pi-web-unbounded-agent-"));
process.env.PI_CODING_AGENT_DIR = testAgentDir;
process.env.PI_WEB_COMMAND_TIMEOUT_MS = "0";
process.env.PI_WEB_COMMAND_CEILING_MS = "0";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { RUN_LIVENESS_TICK_MS } = await jiti.import("./agent-run-liveness.ts");
const { createLivenessHarness } = await jiti.import("./run-liveness-test-harness.mjs");
const { nextTurn, started, makeInner, watch } = createLivenessHarness(AgentSessionWrapper);

after(async () => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  if (originalCommandTimeout === undefined) delete process.env.PI_WEB_COMMAND_TIMEOUT_MS;
  else process.env.PI_WEB_COMMAND_TIMEOUT_MS = originalCommandTimeout;
  if (originalCeiling === undefined) delete process.env.PI_WEB_COMMAND_CEILING_MS;
  else process.env.PI_WEB_COMMAND_CEILING_MS = originalCeiling;
  await rm(testAgentDir, { recursive: true, force: true });
});

/** The call from a real session: a bash command with no `timeout` whose binary never exits. */
const hungCommand = {
  toolCallId: "call-xctest",
  toolName: "bash",
  args: { command: "xcrun swiftc -o /tmp/xctest2/run … && /tmp/xctest2/run" },
};

test("a shell command with no bound is noticed, then ends the run, exactly once", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 6_000_000 });
  const warn = t.mock.method(console, "warn", () => {});
  const error = t.mock.method(console, "error", () => {});
  const inner = makeInner({ hang: true });
  const seen = watch(inner, t, {
    noticeMs: 30_000,
    abortMs: 0,
    toolNoticeMs: 60_000,
    unboundedCommandMs: 5 * 60_000,
  });

  void seen.wrapper.send({ type: "prompt", message: "build it" });
  assert.ok(await started(inner), "the prompt reached the SDK, so there is a run to watch");
  await nextTurn();
  inner.emit({ type: "tool_execution_start", ...hungCommand });
  await nextTurn();

  // The clock is shown before anything is ended: 7h41m of "Waiting for model…" with a
  // silent command under it is the failure being repaired, not the ending.
  t.mock.timers.tick(60_000);
  await nextTurn();
  assert.equal(seen.stalled().length, 1, "the tool's silence is said out loud");
  assert.equal(seen.stalled()[0].phase, "tool");
  assert.equal(seen.stalled()[0].unboundedCommand, true, "the frame says what is unbounded");
  assert.equal(inner.abortCalls, 0, "the notice is not the kill");

  // Before anything is ended, the state read carries it, so a page that opens the session
  // mid-hang sees the command, its name, and that nothing is coming.
  const held = await seen.wrapper.send({ type: "get_state" });
  assert.equal(held.runLiveness.phase, "tool");
  assert.equal(held.runLiveness.runningTool.name, "bash");
  assert.equal(held.runLiveness.runningTool.bounded, false);
  assert.equal(held.runLiveness.unboundedCommand, true);

  t.mock.timers.tick(5 * 60_000);
  await nextTurn();
  assert.equal(inner.abortCalls, 1, "a command nothing will ever stop ends the run");
  const kill = seen.stalled()[seen.stalled().length - 1];
  assert.equal(kill.reason, "unbounded_command", "the window is told why the run ended");
  assert.ok(warn.mock.calls.length >= 1, "the notice reaches the server log");
  assert.ok(error.mock.calls.length >= 1, "the ending reaches the server log");

  // The ending settles the run, so the tool is no longer held: the card stops claiming a
  // live process, and the clock is over.
  const ended = await seen.wrapper.send({ type: "get_state" });
  assert.equal(ended.runLiveness.phase, "idle");
  assert.equal(ended.runLiveness.runningTool, null, "the run's tool events are cleared with the run");

  t.mock.timers.tick(30 * 60_000);
  await nextTurn();
  assert.equal(inner.abortCalls, 1, "never a second ending for the same run");
});

test("a bounded command of the same length is left alone: the rule is the bound, not the length", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 7_000_000 });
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
  inner.emit({
    type: "tool_execution_start",
    toolCallId: "call-build",
    toolName: "bash",
    args: { command: "npm run build", timeout: 1200 },
  });
  await nextTurn();

  t.mock.timers.tick(40 * 60_000);
  await nextTurn();
  assert.equal(seen.stalled().length, 1, "noticed once, on the patient tool clock");
  assert.equal(seen.stalled()[0].phase, "tool");
  assert.equal(inner.abortCalls, 0, "a build the model gave its own timeout to is not a hang");
  const state = await seen.wrapper.send({ type: "get_state" });
  assert.equal(state.runLiveness.runningTool.bounded, true);
  assert.equal(state.runLiveness.unboundedCommand, false);
});

test("progress is the answer: a command that keeps printing is never ended", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 8_000_000 });
  const inner = makeInner({ hang: true });
  const seen = watch(inner, t, {
    noticeMs: 30_000,
    abortMs: 0,
    toolNoticeMs: 60_000,
    unboundedCommandMs: 5 * 60_000,
  });

  void seen.wrapper.send({ type: "prompt", message: "watch mode" });
  assert.ok(await started(inner), "the prompt reached the SDK, so there is a run to watch");
  await nextTurn();
  inner.emit({ type: "tool_execution_start", ...hungCommand });
  await nextTurn();

  // Six hours of a command streaming output: every tick is a progress event, so the clock
  // the bound rule reads never reaches its threshold.
  for (let hour = 0; hour < 6; hour += 1) {
    for (let minute = 0; minute < 12; minute += 1) {
      t.mock.timers.tick(RUN_LIVENESS_TICK_MS);
      inner.emit({
        type: "tool_execution_update",
        toolCallId: hungCommand.toolCallId,
        toolName: "bash",
        args: hungCommand.args,
        partialResult: { output: "…" },
      });
    }
  }
  await nextTurn();

  assert.equal(seen.stalled().length, 0, "a command that reports is not silent, and silence is the whole test");
  assert.equal(inner.abortCalls, 0);
});

test("the tool notice and the unbounded net can both be turned off", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 9_000_000 });
  const inner = makeInner({ hang: true });
  const seen = watch(inner, t, {
    noticeMs: 30_000,
    abortMs: 0,
    toolNoticeMs: 0,
    unboundedCommandMs: 0,
  });

  void seen.wrapper.send({ type: "prompt", message: "the user's own watch" });
  assert.ok(await started(inner), "the prompt reached the SDK, so there is a run to watch");
  await nextTurn();
  inner.emit({ type: "tool_execution_start", ...hungCommand });
  await nextTurn();

  t.mock.timers.tick(10 * 60 * 60_000);
  await nextTurn();
  assert.equal(seen.stalled().length, 0, "PI_WEB_RUN_TOOL_NOTICE_MS=0 silences the sentence");
  assert.equal(inner.abortCalls, 0, "PI_WEB_RUN_UNBOUNDED_COMMAND_MS=0 never ends the run");
  const state = await seen.wrapper.send({ type: "get_state" });
  assert.equal(state.runLiveness.phase, "tool", "the phase is still reported, so the client knows");
  assert.equal(state.runLiveness.runningTool.bounded, false, "and that it is unbounded is still reported");
});
