import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { makeDeps } from "./test-helpers.mjs";

const runner = await createJiti(import.meta.url).import("./runner.ts");

const task = (extra = {}) => ({
  id: "00000000-0000-4000-8000-000000000001", name: "Daily review", prompt: "Review the commits", cwd: "/work",
  schedule: { kind: "manual" }, toolPreset: "read-only", maxDurationMin: 30, enabled: true,
  createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z", consecutiveFailures: 0, ...extra,
});
const info = { runId: "run-1", trigger: "schedule", scheduledFor: "2026-10-07T09:00:00.000Z" };

test("a finished run succeeds, is tagged and named, and sends the prompt", async () => {
  const deps = makeDeps({ clock: () => new Date(2026, 9, 7, 9, 5) });
  const order = [];
  const outcome = await runner.executeRun(task(), info, deps, () => order.push("ready"));
  const { session, sessionId } = deps.started[0];

  assert.deepEqual(outcome, { status: "succeeded", sessionId, countsAsFailure: false });
  assert.deepEqual(session.entries, [{
    customType: runner.SCHEDULED_RUN_ENTRY_TYPE,
    data: { version: 1, taskId: task().id, runId: "run-1", taskName: "Daily review", trigger: "schedule", scheduledFor: info.scheduledFor },
  }]);
  assert.deepEqual(session.sent.map((c) => c.type), ["set_session_name", "prompt"]);
  assert.equal(session.sent[0].name, "Daily review · 10-07 09:05");
  assert.equal(session.sent[1].message, "Review the commits");
  assert.deepEqual(order, ["ready"]);
});

test("a Send Later task with no target opens an ordinary conversation: no run stamp, no run name", async () => {
  const deps = makeDeps();
  const outcome = await runner.executeRun(
    task({ name: "Send later · Review the commits", schedule: { kind: "once", at: "2099-01-01T00:00:00.000Z" } }),
    info,
    deps,
  );
  const { session } = deps.started[0];
  assert.equal(outcome.status, "succeeded");
  assert.deepEqual(session.entries, [],
    "the transcript carries no scheduled-run stamp: the conversation the moment opened is an ordinary one, and the sidebar must show its row, not hide it under the task");
  assert.deepEqual(session.sent.map((c) => c.type), ["prompt"],
    "the prompt stands alone: the row's title comes from the conversation's own first message, not from the task's run name");
});

test("the tool preset reaches the session as an explicit tool list", async () => {
  for (const [preset, tools] of [
    ["read-only", ["read", "grep", "find", "ls"]],
    ["none", []],
    ["default", ["read", "bash", "edit", "write"]],
  ]) {
    const deps = makeDeps();
    await runner.executeRun(task({ toolPreset: preset }), info, deps);
    assert.deepEqual(deps.started[0].options.toolNames, tools, preset);
  }
});

test("model, thinking level and cwd are passed through, with model fallback allowed", async () => {
  const deps = makeDeps();
  await runner.executeRun(task({ model: { provider: "p", modelId: "m" }, thinkingLevel: "high" }), info, deps);
  const [{ cwd, options }] = deps.started;
  assert.equal(cwd, "/work");
  assert.deepEqual(options.initialModel, { provider: "p", modelId: "m" });
  assert.equal(options.thinkingLevel, "high");
  assert.equal(options.allowInitialModelFallback, true);
});

test("a model error in the last reply fails the run", async () => {
  const outcome = await runner.executeRun(task(), info, makeDeps({ behavior: () => "error" }));
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error, "boom");
  assert.equal(outcome.countsAsFailure, true);
});

test("a prompt error fails the run", async () => {
  const outcome = await runner.executeRun(task(), info, makeDeps({ behavior: () => "promptError" }));
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error, "preflight exploded");
});

test("stopping the session by hand is aborted and does not count against the task", async () => {
  const outcome = await runner.executeRun(task(), info, makeDeps({ behavior: () => "userAborted" }));
  assert.equal(outcome.status, "aborted");
  assert.equal(outcome.countsAsFailure, false);
});

test("a run that exceeds its time limit is aborted and counted as a failure", async () => {
  const deps = makeDeps({ behavior: () => "hang", extra: { durationMs: 20, abortGraceMs: 200 } });
  const outcome = await runner.executeRun(task({ maxDurationMin: 1 }), info, deps);
  assert.equal(outcome.status, "aborted");
  assert.equal(outcome.countsAsFailure, true);
  assert.match(outcome.error, /1 minute limit/);
  assert.ok(deps.started[0].session.sent.some((c) => c.type === "abort"));
});

test("a session that ignores the abort is given up on after the grace period", async () => {
  const deps = makeDeps({ behavior: () => "hold", extra: { durationMs: 10, abortGraceMs: 30 } });
  const outcome = await runner.executeRun(task(), info, deps);
  assert.equal(outcome.status, "aborted");
  assert.ok(deps.started[0].session.sent.some((c) => c.type === "abort"));
});

test("a rejected prompt and a session that cannot start both fail the run", async () => {
  let rejectedReady = false;
  const rejected = await runner.executeRun(task(), info, makeDeps({ behavior: () => "rejectSend" }), () => { rejectedReady = true; });
  assert.equal(rejected.status, "failed");
  assert.equal(rejected.error, "prompt rejected");
  assert.ok(rejected.sessionId, "the session exists even though the prompt was rejected");
  assert.equal(rejectedReady, false, "opening a session is not delivery");

  let acceptedReady = false;
  const accepted = await runner.executeRun(task(), info, makeDeps(), () => { acceptedReady = true; });
  assert.equal(accepted.status, "succeeded");
  assert.equal(acceptedReady, true, "the callback runs after send() accepts the prompt");

  const failed = await runner.executeRun(task(), info, makeDeps({ behavior: () => "startFails" }));
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "could not start");
  assert.equal(failed.sessionId, undefined);
});

test("a dialog that blocks the run is reported once, and the run keeps waiting for an answer", async () => {
  const deps = makeDeps({ behavior: () => "hold", extra: { durationMs: 200, abortGraceMs: 20 } });
  let asked = 0;
  const pending = runner.executeRun(task(), info, deps, undefined, () => { asked += 1; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const { session } = deps.started[0];

  session.emit({ type: "extension_ui_request", id: "d1", method: "confirm", title: "Run rm?", message: "sure?" });
  session.emit({ type: "extension_ui_request", id: "d1", method: "confirm", title: "Run rm?", message: "sure?" });
  session.emit({ type: "extension_ui_request", id: "n1", method: "notify", message: "just so you know" });
  session.emit({ type: "extension_ui_request", id: "d2", method: "input", title: "Name?" });
  assert.equal(asked, 2, "each blocking request once; a plain notice and a repeat are not asked for again");

  session.finish("ok");
  assert.equal((await pending).status, "succeeded");
});

test("the time limit covers starting the session, and a session that arrives late is closed unused", async () => {
  const deps = makeDeps({ extra: { durationMs: 10, abortGraceMs: 30 } });
  const startNow = deps.startSession;
  let arrive;
  const arrived = new Promise((resolve) => { arrive = resolve; });
  let destroyed = 0;
  let ready = 0;
  deps.startSession = (cwd, options) => new Promise((resolve) => {
    arrive(async () => {
      const started = await startNow(cwd, options);
      started.session.destroy = () => { destroyed += 1; };
      resolve(started);
      return started;
    });
  });

  const outcome = await runner.executeRun(task({ maxDurationMin: 1 }), info, deps, () => { ready += 1; });
  assert.equal(outcome.status, "aborted");
  assert.equal(outcome.errorCode, "time-limit");
  assert.equal(outcome.countsAsFailure, true);
  assert.equal(outcome.sessionId, undefined);

  const { session } = await (await arrived)();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(destroyed, 1, "the late session is closed");
  assert.deepEqual(session.sent, [], "no name or prompt reaches the late session");
  assert.deepEqual(session.entries, []);
  assert.equal(ready, 0);
});

test("the time limit covers a prompt that is never admitted", async () => {
  const deps = makeDeps({ extra: { durationMs: 10, abortGraceMs: 30 } });
  const startNow = deps.startSession;
  deps.startSession = async (cwd, options) => {
    const started = await startNow(cwd, options);
    const send = started.session.send;
    started.session.send = (command) => command.type === "prompt"
      ? (started.session.sent.push(command), new Promise(() => {}))
      : send(command);
    return started;
  };

  const outcome = await runner.executeRun(task(), info, deps);
  const { session, sessionId } = deps.started[0];
  assert.equal(outcome.status, "aborted");
  assert.equal(outcome.errorCode, "time-limit");
  assert.equal(outcome.sessionId, sessionId);
  assert.deepEqual(session.sent.map((c) => c.type), ["set_session_name", "prompt", "abort"]);
});

test("the time limit covers naming the session, and no prompt follows", async () => {
  const deps = makeDeps({ extra: { durationMs: 10, abortGraceMs: 30 } });
  const startNow = deps.startSession;
  deps.startSession = async (cwd, options) => {
    const started = await startNow(cwd, options);
    const send = started.session.send;
    started.session.send = (command) => command.type === "set_session_name"
      ? (started.session.sent.push(command), new Promise(() => {}))
      : send(command);
    return started;
  };

  const outcome = await runner.executeRun(task(), info, deps);
  assert.equal(outcome.errorCode, "time-limit");
  assert.deepEqual(deps.started[0].session.sent.map((c) => c.type), ["set_session_name", "abort"]);
});

test("a prompt admitted after the limit is aborted again, since the first abort came too early", async () => {
  const deps = makeDeps({ behavior: () => "hold", extra: { durationMs: 10, abortGraceMs: 500 } });
  const startNow = deps.startSession;
  deps.startSession = async (cwd, options) => {
    const started = await startNow(cwd, options);
    const send = started.session.send;
    started.session.send = (command) => command.type === "prompt"
      ? new Promise((resolve) => setTimeout(() => resolve(send(command)), 30))
      : send(command);
    return started;
  };

  const startedAt = Date.now();
  const outcome = await runner.executeRun(task(), info, deps);
  assert.equal(outcome.errorCode, "time-limit");
  assert.ok(Date.now() - startedAt < 400, "does not wait out the grace period once the prompt is in");
  assert.deepEqual(deps.started[0].session.sent.map((c) => c.type), ["set_session_name", "abort", "prompt", "abort"]);
});

/**
 * A target conversation with a run in flight. The queued user row may be appended before the
 * original run ends; the scheduled run must then wait for the follow-up's own agent_start/end.
 */
function makeBusyTarget() {
  const listeners = new Set();
  const session = {
    sent: [],
    running: true,
    isRunning: () => session.running,
    emit(event) { for (const listener of listeners) listener(event); },
    async send(command) {
      session.sent.push(command);
      if (command.type === "prompt") {
        queueMicrotask(() => {
          // Pi admits the queued user row while the original response is still finishing.
          // Its following agent_end must not be mistaken for this prompt's completion.
          session.emit({ type: "message_start", message: { role: "user", content: command.message } });
          session.emit({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
          session.emit({ type: "agent_end", willRetry: false });
          session.emit({ type: "prompt_done" });
          session.running = false;
          setTimeout(() => {
            session.emit({ type: "agent_start" });
            session.emit({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "from our queued prompt" } });
            session.emit({ type: "agent_end", willRetry: false });
          }, 5);
        });
      }
      return null;
    },
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  return session;
}

const targetDeps = (session, extra = {}) => ({
  now: () => new Date(),
  async startSession() { throw new Error("a targeted run never starts its own session"); },
  startTargetSession: async () => ({ session, sessionId: "target-1", targetConfirmed: true }),
  ...extra,
});

test("a busy Send Later target receives an immediate steer and the scheduler run ends on acceptance", async () => {
  const session = makeBusyTarget();
  const sendLater = task({
    name: "Send later · Review the commits",
    schedule: { kind: "once", at: "2099-01-01T00:00:00.000Z" },
    targetSessionId: "target-1",
  });
  const outcome = await runner.executeRun(sendLater, info, targetDeps(session));
  const prompt = session.sent.find((c) => c.type === "prompt");
  assert.equal(prompt.streamingBehavior, "steer", "a busy conversation receives the same behavior as the manual Steer action");
  assert.equal(outcome.status, "succeeded", "acceptance is delivery; assistant generation is not part of the scheduled task");
  assert.equal(outcome.sessionId, "target-1");
  assert.ok(!session.sent.some((c) => c.type === "abort"), "the reader's run is never aborted by a scheduled steer");
});

test("a queued Send Later that runs out of time says the prompt is queued and touches no run", async () => {
  const session = makeBusyTarget();
  session.send = async (command) => { session.sent.push(command); return null; };
  const deps = targetDeps(session, { durationMs: 20, abortGraceMs: 200 });
  const outcome = await runner.executeRun(task({ targetSessionId: "target-1" }), info, deps);
  assert.equal(outcome.status, "aborted");
  assert.equal(outcome.countsAsFailure, false, "the reader's busy conversation is not this task's failure");
  assert.equal(outcome.error, runner.QUEUED_FOLLOWUP_LIMIT_ERROR);
  assert.ok(!session.sent.some((c) => c.type === "abort"));
});

test("an idle target conversation keeps the plain prompt path", async () => {
  const session = makeBusyTarget();
  session.running = false;
  const outcome = await runner.executeRun(task({ targetSessionId: "target-1" }), info, targetDeps(session));
  const prompt = session.sent.find((c) => c.type === "prompt");
  assert.equal(prompt.streamingBehavior, undefined, "idle: pi starts the run directly");
  assert.equal(outcome.status, "succeeded");
  assert.equal(outcome.sessionId, "target-1");
});

test("a targeted session that cannot admit the prompt in time is left alone, not aborted", async () => {
  const session = makeBusyTarget();
  session.send = async (command) => {
    session.sent.push(command);
    if (command.type === "prompt") return new Promise(() => {});
    return null;
  };
  const deps = targetDeps(session, { durationMs: 20, abortGraceMs: 30 });
  const outcome = await runner.executeRun(task({ targetSessionId: "target-1" }), info, deps);
  assert.equal(outcome.status, "aborted");
  assert.equal(outcome.errorCode, "time-limit");
  assert.ok(!session.sent.some((c) => c.type === "abort"), "a run this session never admitted is not this clock's to end");
});


test("a targeted Send Later run announces UI preparation before the prompt is admitted", async () => {
  let promptBehavior;
  const deps = makeDeps({
    extra: {
      async startTargetSession(target) {
        const session = (await import("./test-helpers.mjs")).makeSession();
        const originalSend = session.send.bind(session);
        session.send = async (command) => {
          order.push(command.type === "prompt" ? "prompt" : command.type);
          if (command.type === "prompt") promptBehavior = command.streamingBehavior;
          return originalSend(command);
        };
        return { session, sessionId: target.targetSessionId, targetConfirmed: true };
      },
    },
  });
  const order = [];
  const taskWithTarget = task({
    name: "Send later · Review the commits",
    schedule: { kind: "once", at: "2099-01-01T00:00:00.000Z" },
    targetSessionId: "conversation-1",
  });
  const outcome = await runner.executeRun(
    taskWithTarget,
    info,
    deps,
    undefined,
    undefined,
    (sessionId) => order.push(`preparing:${sessionId}`),
  );

  assert.equal(outcome.status, "succeeded");
  assert.deepEqual(order, ["preparing:conversation-1", "prompt"],
    "the UI preparation notification is immediately followed by prompt dispatch, without a presentation delay");
  assert.equal(promptBehavior, "steer", "idle and busy targets both use the composer's manual Steer semantics");
});

test("ordinary Scheduled runs do not request Send Later presentation", async () => {
  const deps = makeDeps();
  const preparation = [];
  const outcome = await runner.executeRun(task(), info, deps, undefined, undefined,
    (sessionId) => preparation.push(sessionId));
  assert.equal(outcome.status, "succeeded");
  assert.deepEqual(preparation, []);
});


test("a folder-targeted Send Later run announces its newly created session before dispatch", async () => {
  const deps = makeDeps();
  const order = [];
  const folderTask = task({
    name: "Send later · Review the commits",
    schedule: { kind: "once", at: "2099-01-01T00:00:00.000Z" },
  });
  const outcome = await runner.executeRun(
    folderTask,
    info,
    deps,
    undefined,
    undefined,
    (sessionId) => order.push(`preparing:${sessionId}`),
  );
  assert.equal(outcome.status, "succeeded");
  assert.deepEqual(order, ["preparing:session-1"]);
  assert.equal(deps.started[0].session.sent.find((command) => command.type === "prompt").message, folderTask.prompt);
});


test("manual Send Now does not wait for the automatic timer presentation path", async () => {
  const deps = makeDeps();
  const preparation = [];
  const sendLaterTask = task({
    name: "Send later · Review the commits",
    schedule: { kind: "once", at: "2099-01-01T00:00:00.000Z" },
  });
  const outcome = await runner.executeRun(
    sendLaterTask,
    { ...info, trigger: "manual" },
    deps,
    undefined,
    undefined,
    (sessionId) => preparation.push(sessionId),
  );
  assert.equal(outcome.status, "succeeded");
  assert.deepEqual(preparation, [],
    "the manual Send Now action already performs its own optimistic row and entrance before dispatch");
});
