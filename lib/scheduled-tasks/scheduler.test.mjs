import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { makeDeps, makeSession } from "./test-helpers.mjs";

const jiti = createJiti(import.meta.url);
const { Scheduler, isRunRejectedError, isSchedulerTakeoverError } = await jiti.import("./scheduler.ts");
const store = await jiti.import("./store.ts");
const { subscribeScheduledTaskEvents } = await jiti.import("./events.ts");

const ID = (n) => `00000000-0000-4000-8000-00000000000${n}`;
const at = (iso) => new Date(iso);

function setup(t, { behavior, pid = 100, alive = () => true, now = "2026-10-07T09:00:30Z", cwd, extra = {} } = {}) {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-web-sched-"));
  const work = mkdtempSync(join(tmpdir(), "pi-web-sched-cwd-"));
  t.after(() => { rmSync(agentDir, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); });
  const clock = { now: at(now) };
  const deps = makeDeps({ behavior, clock: () => clock.now, extra });
  const make = (overridePid = pid) => new Scheduler({ runnerDeps: deps, agentDir, pid: overridePid, isPidAlive: alive, now: () => clock.now });
  const scheduler = make();
  const addTask = (n, extra = {}) => store.mutateTasks((tasks) => {
    const task = {
      id: ID(n), name: `task ${n}`, prompt: "go", cwd: cwd ?? work,
      schedule: { kind: "cron", expr: "0 9 * * *", timezone: "UTC" },
      toolPreset: "read-only", maxDurationMin: 30, enabled: true,
      createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z",
      lastScheduledFor: "2026-10-06T09:00:00.000Z", consecutiveFailures: 0, ...extra,
    };
    return { tasks: [...tasks, task], result: task };
  }, agentDir);
  const settle = async () => {
    for (let i = 0; i < 200 && scheduler.activeRunCount() > 0; i += 1) await new Promise((r) => setImmediate(r));
  };
  // A held run only hears prompt_done once its prompt is in.
  const prompted = async () => {
    for (let i = 0; i < 200 && !deps.started.every(({ session }) => session.sent.some((c) => c.type === "prompt")); i += 1) {
      await new Promise((r) => setImmediate(r));
    }
  };
  return { agentDir, work, clock, deps, scheduler, make, addTask, settle, prompted };
}
const runsOf = (s, n = 1) => store.listRuns(ID(n), s.agentDir);
const taskOf = (s, n = 1) => store.getTask(ID(n), s.agentDir);

test("a task fires on time, once, and records the run against its session", async (t) => {
  const s = setup(t);
  s.addTask(1);
  await s.scheduler.tick();
  await s.settle();

  const [run] = runsOf(s);
  assert.equal(runsOf(s).length, 1);
  assert.equal(run.status, "succeeded");
  assert.equal(run.trigger, "schedule");
  assert.equal(run.scheduledFor, "2026-10-07T09:00:00.000Z");
  assert.equal(run.sessionId, "session-1");
  assert.equal(run.pid, 100);
  assert.equal(taskOf(s).lastScheduledFor, "2026-10-07T09:00:00.000Z");

  s.clock.now = at("2026-10-07T09:01:00Z");
  await s.scheduler.tick();
  await s.settle();
  assert.equal(runsOf(s).length, 1, "the same slot is not fired twice");
});

test("a task whose slot has not come yet does nothing, and neither does a paused or manual one", async (t) => {
  const s = setup(t, { now: "2026-10-07T08:59:00Z" });
  s.addTask(1);
  s.addTask(2, { enabled: false, now: undefined });
  s.addTask(3, { schedule: { kind: "manual" } });
  await s.scheduler.tick();
  assert.equal(s.deps.started.length, 0);

  s.clock.now = at("2026-10-07T09:00:30Z");
  await s.scheduler.tick();
  await s.settle();
  assert.deepEqual(s.deps.started.map((x) => x.cwd), [s.work], "only the enabled cron task ran");
});

test("a machine that slept through the slot gets one catch-up run", async (t) => {
  const s = setup(t, { now: "2026-10-07T14:00:00Z" });
  s.addTask(1, { lastScheduledFor: "2026-10-03T09:00:00.000Z" });
  await s.scheduler.tick();
  await s.settle();
  const [run] = runsOf(s);
  assert.equal(run.trigger, "catch-up");
  assert.equal(run.scheduledFor, "2026-10-07T09:00:00.000Z");
  assert.equal(run.skippedSlots, 3);
});

test("a slot too old to catch up is recorded as skipped and starts nothing", async (t) => {
  const s = setup(t, { now: "2026-10-20T12:00:00Z" });
  s.addTask(1, {
    schedule: { kind: "cron", expr: "0 9 1 * *", timezone: "UTC" },
    lastScheduledFor: "2026-09-01T09:00:00.000Z",
  });
  await s.scheduler.tick();
  const [run] = runsOf(s);
  assert.equal(run.status, "skipped");
  assert.equal(run.skipReason, "app-asleep");
  assert.equal(s.deps.started.length, 0);
  assert.equal(taskOf(s).lastScheduledFor, "2026-10-01T09:00:00.000Z");
});

test("a one-time task runs once and switches itself off", async (t) => {
  const s = setup(t);
  s.addTask(1, { schedule: { kind: "once", at: "2026-10-07T09:00:00.000Z" }, lastScheduledFor: "2026-10-07T08:00:00.000Z" });
  await s.scheduler.tick();
  await s.settle();
  assert.equal(runsOf(s)[0].status, "succeeded");
  assert.equal(taskOf(s).enabled, false);
  await s.scheduler.tick();
  assert.equal(runsOf(s).length, 1);
});

test("a slot that arrives while the task is still running is skipped as an overlap", async (t) => {
  const s = setup(t, { alive: (pid) => pid === 555 });
  s.addTask(1);
  // Another live process (pid 555) is mid-run on this task.
  store.appendRun({ runId: "other", taskId: ID(1), trigger: "manual", status: "running", startedAt: "2026-10-07T08:55:00.000Z", pid: 555 }, s.agentDir);
  await s.scheduler.tick();
  const skipped = runsOf(s).find((r) => r.status === "skipped");
  assert.equal(skipped.skipReason, "overlap");
  assert.equal(s.deps.started.length, 0);
  assert.equal(taskOf(s).lastScheduledFor, "2026-10-07T09:00:00.000Z");
});

test("at most two scheduled runs start at once; the rest wait for a free slot", async (t) => {
  const s = setup(t, { behavior: () => "hold" });
  s.addTask(1); s.addTask(2); s.addTask(3);
  await s.scheduler.tick();
  assert.equal(s.deps.started.length, 2);
  assert.equal(taskOf(s, 3).lastScheduledFor, "2026-10-06T09:00:00.000Z", "the waiting task's slot is not claimed");

  await s.prompted();
  for (const { session } of s.deps.started) session.finish("ok");
  await s.settle();
  await s.scheduler.tick();
  await s.settle();
  assert.equal(s.deps.started.length, 3);
  assert.equal(runsOf(s, 3)[0].trigger, "schedule");
  // The third session also holds; end it so its time-limit timer does not outlive the test.
  await s.prompted();
  s.deps.started[2].session.finish("ok");
  await s.settle();
});

test("only the lease holder fires tasks, and another process takes over after it stops", async (t) => {
  const s = setup(t);
  s.addTask(1);
  const other = s.make(200);
  await s.scheduler.tick();
  assert.equal(s.scheduler.isOwner(), true);
  await other.tick();
  assert.equal(other.isOwner(), false);
  await s.settle();
  assert.equal(s.deps.started.length, 1);

  // A second task becomes due; the non-owner still does not fire it.
  s.addTask(2);
  await other.tick();
  assert.equal(s.deps.started.length, 1);

  await s.scheduler.stop();
  await other.tick();
  await s.settle();
  assert.equal(other.isOwner(), true);
  assert.equal(s.deps.started.length, 2);
});

test("manual takeover is refused for a live owner and succeeds when it is gone", async (t) => {
  let deadPid = 999;
  const s = setup(t, { alive: (pid) => pid !== deadPid, now: "2026-10-07T09:00:00Z" });
  const other = s.make(555);
  await other.tick();
  assert.equal(other.isOwner(), true);
  await assert.rejects(
    () => s.scheduler.takeover(),
    (error) => isSchedulerTakeoverError(error) && error.info.pid === 555 && error.info.fresh,
  );
  assert.equal(s.scheduler.isOwner(), false);

  deadPid = 555;
  assert.equal(await s.scheduler.takeover(), true);
  assert.equal(s.scheduler.isOwner(), true);
  await other.stop();
});

test("two owners racing for one slot cannot both claim it", async (t) => {
  const s = setup(t);
  s.addTask(1);
  const rival = s.make(200);
  // Both believe they own the lease and decide on the same stored state.
  rival.owner = true;
  s.scheduler.owner = true;
  const task = taskOf(s);
  const since = new Date(task.lastScheduledFor);
  const slot = at("2026-10-07T09:00:00Z");
  const first = s.scheduler.claimSlot(task, since, slot);
  const second = rival.claimSlot(task, since, slot);
  assert.ok(first);
  assert.equal(second, undefined);
});

test("the fifth failure in a row pauses the task, a success resets the count", async (t) => {
  const s = setup(t, { behavior: () => "startFails" });
  s.addTask(1, { consecutiveFailures: 4 });
  await s.scheduler.tick();
  await s.settle();
  const paused = taskOf(s);
  assert.equal(paused.enabled, false);
  assert.equal(paused.consecutiveFailures, 5);
  assert.equal(paused.autoPausedReason, "could not start", "it records the error of the run that paused it");

  const ok = setup(t);
  ok.addTask(1, { consecutiveFailures: 3 });
  await ok.scheduler.tick();
  await ok.settle();
  assert.equal(taskOf(ok).consecutiveFailures, 0);
  assert.equal(taskOf(ok).enabled, true);
});

test("a folder that has disappeared fails the run without starting a session", async (t) => {
  const s = setup(t, { cwd: "/definitely/not/here" });
  s.addTask(1);
  await s.scheduler.tick();
  await s.settle();
  const [run] = runsOf(s);
  assert.equal(run.status, "failed");
  assert.match(run.error, /Directory does not exist/);
  assert.equal(run.errorCode, "cwd-missing");
  assert.deepEqual(run.errorParams, { path: "/definitely/not/here" });
  assert.equal(s.deps.started.length, 0);
  assert.equal(taskOf(s).consecutiveFailures, 1);
});

test("runs left 'running' by a dead process are closed when this process takes over", async (t) => {
  const s = setup(t, { alive: (pid) => pid !== 555 });
  s.addTask(1, { schedule: { kind: "manual" } });
  store.appendRun({ runId: "ghost", taskId: ID(1), trigger: "schedule", status: "running", startedAt: "2026-10-07T08:00:00.000Z", pid: 555 }, s.agentDir);
  await s.scheduler.tick();
  const [ghost] = runsOf(s);
  assert.equal(ghost.status, "aborted");
  assert.match(ghost.error, /Interrupted/);
  assert.equal(ghost.errorCode, "interrupted");
  assert.ok(ghost.endedAt);
});

test("a manual run is executed by the process that was asked, not only by the lease holder", async (t) => {
  const s = setup(t, { behavior: () => "hold" });
  s.addTask(1, { schedule: { kind: "manual" } });
  // A live process the page cannot reach owns the lease: the desktop app's own web server, a runtime
  // booted from another checkout. The reader who pressed "Send it now" must get their prompt sent.
  const other = s.make(200);
  await other.tick();
  assert.equal(other.isOwner(), true);

  const { run, done } = await s.scheduler.runNow(ID(1));
  assert.equal(run.trigger, "manual");
  assert.equal(run.sessionId, "session-1", "the non-owner ran it, and the prompt reached its conversation");
  assert.equal(run.pid, 100, "the record names the process that ran it, so the owner sees a live run");
  assert.equal(s.deps.started.length, 1, "a non-owner runs the manual task it was asked for");
  assert.equal(other.isOwner(), true, "asking for a run does not steal the schedule");
  assert.equal(s.scheduler.isOwner(), false);

  await assert.rejects(
    () => s.scheduler.runNow(ID(1)),
    (error) => isRunRejectedError(error) && error.code === "already_running",
    "the per-task run claim, not the lease, is what keeps one run per task",
  );

  s.deps.started[0].session.finish("ok");
  const finished = await done;
  assert.equal(finished.status, "succeeded");
  await other.stop();
});

test("Send Now consumes a due one-time schedule so its timer cannot deliver a duplicate", async (t) => {
  const s = setup(t, { behavior: () => "hold" });
  s.addTask(1, { schedule: { kind: "once", at: "2026-10-07T09:00:00.000Z" } });
  const { run, done } = await s.scheduler.runNow(ID(1));
  assert.equal(run.trigger, "manual");
  assert.equal(run.sessionId, "session-1");
  assert.equal(taskOf(s).enabled, false);
  assert.equal(runsOf(s).length, 1);
  s.deps.started[0].session.finish("ok");
  await done;
  s.clock.now = at("2026-10-07T09:02:00Z");
  await s.scheduler.tick();
  await s.settle();
  assert.equal(runsOf(s).length, 1);
  assert.equal(s.deps.started.length, 1);
});

test("non-Send-Later targeted tasks for one conversation retain their sequential exclusion", async (t) => {
  const s = setup(t, { behavior: () => "ok" });
  const targetSessionId = "shared-target-chat";
  s.addTask(1, { targetSessionId });
  s.addTask(2, { targetSessionId });
  const sessions = [];
  s.deps.startTargetSession = async (task) => {
    const session = makeSession(sessions.length === 0 ? "hold" : "ok");
    sessions.push(session);
    s.deps.started.push({ session, sessionId: targetSessionId, task });
    return { session, sessionId: targetSessionId, targetConfirmed: true };
  };

  await s.scheduler.tick();
  assert.equal(sessions.length, 1, "the first task owns the target conversation");
  assert.equal(runsOf(s, 1)[0].status, "running");
  assert.equal(runsOf(s, 2).length, 0, "the second task waits instead of overlapping or being skipped");
  assert.equal(taskOf(s, 2).lastScheduledFor, "2026-10-06T09:00:00.000Z",
    "the later task's due slot remains available");

  sessions[0].finish("ok");
  await s.settle();
  await s.scheduler.tick();
  await s.settle();

  assert.equal(sessions.length, 2, "the second task starts after the first releases the conversation");
  assert.equal(runsOf(s, 2).length, 1);
  assert.equal(runsOf(s, 2)[0].status, "succeeded");
});

test("tasks sharing a conversation are ordered by their actual due slots across schedule kinds", async (t) => {
  const s = setup(t, { now: "2026-10-07T09:30:30Z" });
  const targetSessionId = "mixed-schedule-target";
  // The one-time task is inserted first, but its due slot is later than the cron task's.
  s.addTask(1, {
    targetSessionId,
    schedule: { kind: "once", at: "2026-10-07T09:30:00.000Z" },
    lastScheduledFor: "2026-10-07T08:00:00.000Z",
  });
  s.addTask(2, { targetSessionId });
  const sessions = [];
  s.deps.startTargetSession = async (task) => {
    const session = makeSession(sessions.length === 0 ? "hold" : "ok");
    sessions.push(session);
    s.deps.started.push({ session, sessionId: targetSessionId, task });
    return { session, sessionId: targetSessionId, targetConfirmed: true };
  };

  await s.scheduler.tick();
  assert.equal(runsOf(s, 2)[0].status, "running", "the earlier cron slot runs first");
  assert.equal(runsOf(s, 1).length, 0, "the later one-time slot waits");

  sessions[0].finish("ok");
  await s.settle();
  await s.scheduler.tick();
  await s.settle();
  assert.equal(runsOf(s, 1).length, 1, "the one-time task runs after the earlier cron task");
  assert.equal(runsOf(s, 1)[0].status, "succeeded");
});

test("runNow starts a run, reports its session, and refuses a second while it runs", async (t) => {
  const s = setup(t, { behavior: () => "hold" });
  s.addTask(1, { schedule: { kind: "manual" } });
  const { run, done } = await s.scheduler.runNow(ID(1));
  assert.equal(run.trigger, "manual");
  assert.equal(run.sessionId, "session-1");
  await assert.rejects(() => s.scheduler.runNow(ID(1)), (error) => isRunRejectedError(error) && error.code === "already_running");
  s.deps.started[0].session.finish("ok");
  const finished = await done;
  assert.equal(finished.status, "succeeded");
  assert.ok(finished.endedAt);
  await assert.rejects(() => s.scheduler.runNow(ID(2)), (error) => isRunRejectedError(error) && error.code === "not_found");
});

test("a manual run fails fast, with a record, when the session cannot start", async (t) => {
  const s = setup(t, { behavior: () => "startFails" });
  s.addTask(1, { schedule: { kind: "manual" } });
  const { run } = await s.scheduler.runNow(ID(1));
  assert.equal(run.status, "failed");
  assert.equal(run.error, "could not start");
});

test("Send Later's \"Send it now\" retires the one-time task, so its moment sends the prompt once", async (t) => {
  // The report: "even if I send now, the timer didn't stop, the message would still be sent
  // when the timer is up". The Send-now press runs the task; arriving IS the one-time
  // schedule's purpose, so the task retires with the delivery and the slot fires nothing.
  const s = setup(t, {
    extra: {
      startTargetSession: async (task) => ({
        session: makeSession("ok"),
        sessionId: task.targetSessionId,
        targetConfirmed: true,
      }),
    },
  });
  s.addTask(1, {
    name: "Send later · 09:30 · work",
    schedule: { kind: "once", at: "2026-10-07T09:30:00.000Z" },
    targetSessionId: "target-chat",
  });
  const { run, done } = await s.scheduler.runNow(ID(1));
  assert.equal(run.sessionId, "target-chat", "the prompt reached its conversation");
  assert.equal(taskOf(s).enabled, false, "the arrival ends the one-time schedule: the timer is over");
  const finished = await done;
  assert.equal(finished.status, "succeeded");

  s.clock.now = at("2026-10-07T09:30:30Z");
  await s.scheduler.tick();
  await s.settle();
  assert.equal(runsOf(s).length, 1, "the moment sends nothing after Send it now delivered the prompt");
});

test("a targeted run that failed before prompt acceptance remains retryable", async (t) => {
  let attempts = 0;
  const targetSessionId = "retryable-target";
  const s = setup(t, {
    extra: {
      startTargetSession: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("temporary target open failure");
        return {
          session: makeSession("ok"),
          sessionId: targetSessionId,
          targetConfirmed: true,
        };
      },
    },
  });
  s.addTask(1, {
    schedule: { kind: "once", at: "2026-10-07T09:30:00.000Z" },
    targetSessionId,
  });

  const first = await s.scheduler.runNow(ID(1));
  assert.equal((await first.done).status, "failed");
  assert.equal(taskOf(s).enabled, true, "a prompt that was never accepted remains waiting");

  const retry = await s.scheduler.runNow(ID(1));
  assert.equal((await retry.done).status, "succeeded");
  assert.equal(attempts, 2);
  assert.equal(runsOf(s).length, 2);
});

test("a delivered Send Later cannot be replayed when opening its target remints the session ID", async (t) => {
  const targetSessionId = "pre-flush-target";
  const s = setup(t, {
    extra: {
      startTargetSession: async () => ({
        session: makeSession("ok"),
        sessionId: "reminted-session-id",
        targetConfirmed: true,
      }),
    },
  });
  s.addTask(1, {
    schedule: { kind: "once", at: "2026-10-07T09:30:00.000Z" },
    targetSessionId,
  });

  const { done } = await s.scheduler.runNow(ID(1));
  const finished = await done;
  assert.equal(finished.status, "succeeded");
  assert.equal(finished.sessionId, "reminted-session-id");
  assert.equal(runsOf(s)[0].targetSessionId, targetSessionId);
  assert.equal(runsOf(s)[0].promptAccepted, true);
  await assert.rejects(
    () => s.scheduler.runNow(ID(1)),
    (error) => isRunRejectedError(error) && error.code === "already_running",
    "the same delivered prompt must not be sent twice merely because Pi reminted its session ID",
  );
});

test("a Send Later for a new conversation retires when its Send-now run created the session", async (t) => {
  const s = setup(t);
  s.addTask(1, {
    name: "Send later · 09:30 · first message",
    schedule: { kind: "once", at: "2026-10-07T09:30:00.000Z" },
  });
  const { run, done } = await s.scheduler.runNow(ID(1));
  const finished = await done;
  assert.equal(finished.status, "succeeded");
  assert.equal(run.sessionId, "session-1", "the prompt arrived in the session the run created");
  assert.equal(taskOf(s).enabled, false, "the composer prompt is one message, sent once");
  s.clock.now = at("2026-10-07T09:30:30Z");
  await s.scheduler.tick();
  await s.settle();
  assert.equal(runsOf(s).length, 1, "the moment sends nothing a second time");
});

test("a Send Later whose Send-now sent nothing re-arms the moment", async (t) => {
  const s = setup(t, {
    extra: {
      startTargetSession: async () => { throw new Error("the conversation is gone"); },
    },
  });
  s.addTask(1, {
    name: "Send later · 09:30 · work",
    schedule: { kind: "once", at: "2026-10-07T09:30:00.000Z" },
    targetSessionId: "gone-chat",
  });
  const { done } = await s.scheduler.runNow(ID(1));
  const finished = await done;
  assert.equal(finished.status, "failed");
  assert.equal(taskOf(s).enabled, true, "the prompt is still waiting: the card keeps its promise");
  s.clock.now = at("2026-10-07T09:30:30Z");
  await s.scheduler.tick();
  await s.settle();
  assert.equal(runsOf(s).length, 2, "the moment sends the prompt the early press could not");
});

test("a plain once task retires when a manual run delivers, and re-arms when the run sends nothing", async (t) => {
  const s = setup(t);
  s.addTask(1, { schedule: { kind: "once", at: "2026-10-07T09:30:00.000Z" } });
  const { done } = await s.scheduler.runNow(ID(1));
  const finished = await done;
  assert.equal(finished.status, "succeeded");
  assert.equal(taskOf(s).enabled, false, "the prompt arrived: the one-time task retires, the moment sends nothing");
  s.clock.now = at("2026-10-07T09:30:30Z");
  await s.scheduler.tick();
  await s.settle();
  assert.equal(runsOf(s).length, 1, "no second delivery at the moment");

  const s2 = setup(t, { behavior: () => "startFails" });
  s2.addTask(1, { schedule: { kind: "once", at: "2026-10-07T09:30:00.000Z" } });
  const r2 = await s2.scheduler.runNow(ID(1));
  const finished2 = await r2.done;
  assert.equal(finished2.status, "failed");
  assert.equal(taskOf(s2).enabled, true, "a run that opened no session re-arms: the retry knob stays real");
});

test("events describe a run from start to finish", async (t) => {
  const s = setup(t);
  s.addTask(1);
  const seen = [];
  const unsubscribe = subscribeScheduledTaskEvents((event) => seen.push(event));
  t.after(unsubscribe);
  await s.scheduler.tick();
  await s.settle();
  const types = seen.map((event) => event.type);
  assert.ok(types.indexOf("run_started") < types.indexOf("run_finished"));
  assert.ok(types.includes("scheduler_owner"));
  assert.ok(types.includes("task_changed"));

  const started = seen.find((event) => event.type === "run_started");
  const done = seen.find((event) => event.type === "run_finished");
  assert.equal(started.taskName, "task 1");
  assert.equal(done.taskName, "task 1");
  assert.equal(done.trigger, "schedule");
  assert.equal(done.status, "succeeded");
  assert.equal(done.autoPaused, undefined);
});

test("the run that pauses a task says so in its event, and the user's own Stop is recognisable", async (t) => {
  const failing = setup(t, { behavior: () => "startFails" });
  failing.addTask(1, { consecutiveFailures: 4 });
  const seen = [];
  const unsubscribe = subscribeScheduledTaskEvents((event) => seen.push(event));
  t.after(unsubscribe);
  await failing.scheduler.tick();
  await failing.settle();
  const done = seen.find((event) => event.type === "run_finished");
  assert.equal(done.status, "failed");
  assert.equal(done.autoPaused, true);

  const stopped = setup(t, { behavior: () => "userAborted" });
  stopped.addTask(1);
  const seenStop = [];
  const off = subscribeScheduledTaskEvents((event) => seenStop.push(event));
  t.after(off);
  await stopped.scheduler.tick();
  await stopped.settle();
  const end = seenStop.find((event) => event.type === "run_finished");
  assert.equal(end.status, "aborted");
  assert.equal(end.errorCode, "stopped");
});

test("a damaged tasks file is reported by the tick, not turned into data loss", async (t) => {
  const s = setup(t);
  mkdirSync(s.agentDir, { recursive: true });
  writeFileSync(store.scheduledTasksFile(s.agentDir), "{ broken");
  const original = console.error;
  console.error = () => {};
  t.after(() => { console.error = original; });
  await s.scheduler.tick();
  assert.equal(s.deps.started.length, 0);
});


test("Send Later delivery bypasses the scheduled model-run concurrency cap", async (t) => {
  const s = setup(t, { behavior: () => "hold" });
  const targetSessionId = "send-later-cap-target";
  const session = makeSession("hold");
  s.addTask(1);
  s.addTask(2);
  s.addTask(3, {
    name: "Send later · priority message",
    schedule: { kind: "once", at: "2026-10-07T09:00:00.000Z" },
    lastScheduledFor: "2026-10-07T08:00:00.000Z",
    targetSessionId,
  });
  s.deps.startTargetSession = async () => ({
    session,
    sessionId: targetSessionId,
    targetConfirmed: true,
  });

  await s.scheduler.tick();
  assert.equal(s.deps.started.length, 2, "two ordinary scheduled model runs occupy the run cap");
  assert.equal(session.sent.filter((command) => command.type === "prompt").length, 1,
    "the due Send Later is still submitted despite the unrelated model-run cap");
  assert.equal(session.sent.find((command) => command.type === "prompt").streamingBehavior, "steer");
  // tick() dispatches runs without awaiting their asynchronous prompt admission. Wait only
  // for the Send Later delivery to finish; the two ordinary scheduled runs are deliberately
  // held open below to prove they do not consume the Send Later delivery path.
  for (let i = 0; i < 100 && runsOf(s, 3)[0]?.status === "running"; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(runsOf(s, 3)[0].status, "succeeded");

  for (const { session: ordinary } of s.deps.started) ordinary.finish("ok");
  await s.settle();
});

test("a second Send Later is dispatched when its timer expires while the first task is still running", async (t) => {
  const targetSessionId = "same-conversation-target";
  const session = makeSession("hold");
  session.isRunning = () => true;
  const admissions = [];
  session.send = async (command) => {
    session.sent.push(command);
    if (command.type === "prompt") {
      return new Promise((resolve) => admissions.push(resolve));
    }
    return null;
  };
  const s = setup(t, {
    extra: {
      startTargetSession: async () => ({
        session,
        sessionId: targetSessionId,
        targetConfirmed: true,
      }),
    },
  });
  const sendLater = (id, at) => ({
    name: `Send later · message ${id}`,
    schedule: { kind: "once", at },
    lastScheduledFor: "2026-10-07T08:00:00.000Z",
    targetSessionId,
  });
  s.addTask(1, sendLater(1, "2026-10-07T09:00:00.000Z"));
  s.addTask(2, sendLater(2, "2026-10-07T09:01:00.000Z"));

  await s.scheduler.tick();
  for (let i = 0; i < 100 && admissions.length < 1; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(admissions.length, 1, "the first timer dispatched its prompt");
  assert.equal(runsOf(s, 1)[0].status, "running", "the first task is deliberately still awaiting admission");

  // The second timer expires while the first task still owns a running record. It must be
  // submitted to the same session rather than being blocked by the first task's target lock.
  s.clock.now = at("2026-10-07T09:01:30Z");
  await s.scheduler.tick();
  for (let i = 0; i < 100 && admissions.length < 2; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(admissions.length, 2, "the second timer dispatches without waiting for the first task to finish");
  const prompts = session.sent.filter((command) => command.type === "prompt");
  assert.deepEqual(prompts.map((command) => command.streamingBehavior), ["steer", "steer"]);

  for (const resolve of admissions) resolve(null);
  await s.settle();
  assert.equal(runsOf(s, 1)[0].status, "succeeded");
  assert.equal(runsOf(s, 2)[0].status, "succeeded");
  assert.equal(runsOf(s, 1)[0].promptAccepted, true);
  assert.equal(runsOf(s, 2)[0].promptAccepted, true);
  assert.ok(!session.sent.some((command) => command.type === "abort"));
});

test("Send Later runNow submissions can target one conversation while an earlier reply is still running", async (t) => {
  const targetSessionId = "concurrent-runner-target";
  const session = makeSession("hold");
  const s = setup(t, {
    extra: {
      startTargetSession: async () => ({
        session,
        sessionId: targetSessionId,
        targetConfirmed: true,
      }),
    },
  });
  const sendLater = (id) => ({
    name: `Send later · message ${id}`,
    schedule: { kind: "once", at: "2099-01-01T00:00:00.000Z" },
    targetSessionId,
  });
  s.addTask(1, sendLater(1));
  s.addTask(2, sendLater(2));

  const firstPromise = s.scheduler.runNow(ID(1));
  const secondPromise = s.scheduler.runNow(ID(2));
  const [first, second] = await Promise.all([firstPromise, secondPromise]);
  assert.equal(first.run.sessionId, targetSessionId);
  assert.equal(second.run.sessionId, targetSessionId);
  assert.equal(session.sent.filter((command) => command.type === "prompt").length, 2,
    "both task prompts are submitted to the same session wrapper");
  assert.deepEqual(session.sent.filter((command) => command.type === "prompt").map((command) => command.streamingBehavior),
    ["steer", "steer"]);
  // The fixture deliberately holds assistant completion; finish it explicitly so
  // both scheduler run promises can settle and the test process can exit cleanly.
  session.finish("ok");
  assert.equal((await first.done).status, "succeeded");
  assert.equal((await second.done).status, "succeeded");
  assert.ok(!session.sent.some((command) => command.type === "abort"));
});
