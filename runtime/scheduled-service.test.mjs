import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

import { makeDeps } from "../lib/scheduled-tasks/test-helpers.mjs";

const jiti = createJiti(import.meta.url);
const service = await jiti.import("../lib/scheduled-tasks/service-runtime.ts");
const store = await jiti.import("../lib/scheduled-tasks/store.ts");
const { Scheduler } = await jiti.import("../lib/scheduled-tasks/scheduler.ts");

const ID = (n) => `00000000-0000-4000-8000-00000000000${n}`;
const at = (iso) => new Date(iso);
const CRON_0900 = { kind: "cron", expr: "0 9 * * *", timezone: "UTC" };
/** Far enough out that the scheduler's startup pass does nothing: the manual run is the only run. */
const YEAR_2030 = { kind: "once", at: "2030-01-01T00:00:00.000Z" };

/** A run is started asynchronously by a tick: the test watches for it, it does not assume it landed. */
async function until(predicate, what = "the condition", timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * The runtime process's scheduler, measured with a fake runner seam.
 *
 * These tests pin the handover the feature exists for: the clock runs where the runtime runs, it
 * publishes over the runtime's own frame channel, and it holds the lease that stops a web process
 * from ticking the same tasks a second time. The announcement is switched off
 * (`PI_RUNTIME_SCHEDULER_ANNOUNCE=0`), because a scheduler that announces in a test sends real
 * pushes to the user's real devices.
 */
async function setup(t, { env = {}, behavior = () => "ok", pid = 4242, schedule = CRON_0900, name = "nightly" } = {}) {
  // The service is a process singleton, like the scheduler it owns: each test stops the previous
  // one, so it measures its own store, its own lease and its own runner seam.
  await service.stopRuntimeSchedulerService();
  const agentDir = mkdtempSync(join(tmpdir(), "pi-desk-runtime-sched-"));
  const work = mkdtempSync(join(tmpdir(), "pi-desk-runtime-sched-cwd-"));
  const lease = await jiti.import("../lib/scheduled-tasks/lease.ts");
  const published = [];
  const clock = { now: at("2026-10-07T09:00:30Z") };
  const deps = makeDeps({ behavior, clock: () => clock.now });
  const task = {
    id: ID(1),
    name,
    prompt: "sweep",
    cwd: work,
    schedule,
    toolPreset: "read-only",
    maxDurationMin: 30,
    enabled: true,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
    consecutiveFailures: 0,
  };
  store.mutateTasks((tasks) => { tasks.push(task); return { tasks, result: null }; }, agentDir);
  const handle = service.startRuntimeSchedulerService({
    runnerDeps: deps,
    agentDir,
    pid,
    now: () => clock.now,
    env: { ...env, PI_RUNTIME_SCHEDULER_ANNOUNCE: "0" },
    publish: (event) => published.push(event),
  });
  const leaseInfo = () => lease.readLeaseInfo(store.scheduledTasksDir(agentDir), { now: clock.now, alive: () => true });
  t.after(async () => {
    if (handle) await handle.stop();
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  });
  return { agentDir, work, deps, published, handle, clock, task, leaseInfo };
}

test("the runtime's scheduler fires the task and publishes every frame the page needs", async (t) => {
  const { handle, deps, published } = await setup(t);
  assert.ok(handle, "auto mode gives the runtime the schedule");
  await handle.tick();
  await until(() => (published.some((event) => event.type === "run_finished") ? true : null), "the run to settle");
  assert.equal(deps.started.length, 1, "the run happened in this process");
  const types = published.map((event) => event.type);
  // Claiming the slot consumes a due one-time schedule and flips the task, so the page is told
  // the row changed the moment the run is claimed, before the frames of the run itself;
  // the claim is the boundary that keeps a later tick from delivering the prompt twice.
  assert.deepEqual(types, ["scheduler_owner", "task_changed", "run_started", "run_finished", "task_changed"]);
  const startedFrame = published.find((event) => event.type === "run_started");
  const finishedFrame = published.find((event) => event.type === "run_finished");
  assert.equal(startedFrame.trigger, "schedule", "the frame names the trigger the page's rows read");
  assert.equal(finishedFrame.status, "succeeded");
  assert.equal(finishedFrame.sessionId, "session-1", "a frame that opened a conversation names it");
  assert.equal(finishedFrame.announced, undefined, "the announcement is off here, and the event says so");
  assert.ok(published.every((event) => typeof event.type === "string"));
});

test("the runtime owns the lease, so a web process reading the same lease sees a live foreign owner", async (t) => {
  const { agentDir, handle, leaseInfo, clock } = await setup(t);
  await handle.tick();
  const info = await until(leaseInfo, "the lease to be written");
  assert.equal(info.alive, true);
  assert.equal(info.fresh, true);
  assert.equal(info.pid, 4242);
  // A scheduler in another process, measuring the same lease with the owner's pid live, will not
  // take it over: a live owner is refused, and only a stale heartbeat or a dead pid is takable.
  const outsider = new Scheduler({
    runnerDeps: makeDeps({}),
    agentDir,
    pid: 9999,
    isPidAlive: (ownerPid) => ownerPid === 4242,
    now: () => clock.now,
  });
  await outsider.tick();
  assert.equal(outsider.isOwner(), false);
});

test("stopping the runtime scheduler releases the lease for whoever is next", async (t) => {
  const { agentDir, handle, leaseInfo } = await setup(t);
  await handle.tick();
  const held = await until(() => (leaseInfo()?.pid === 4242 ? leaseInfo() : null), "the lease to name this scheduler");
  assert.equal(held.pid, 4242, "while it runs, the lease names this scheduler");
  await handle.stop();
  const next = new Scheduler({ runnerDeps: makeDeps({}), agentDir, pid: 777 });
  await next.tick();
  assert.equal(next.isOwner(), true, "a released lease is takable");
});

test("run now, status and takeover answer the way the routes need", async (t) => {
  const { handle, deps, agentDir } = await setup(t, { schedule: YEAR_2030 });
  const started = await handle.runNow(ID(1));
  assert.equal(started.run.status, "running");
  await started.done.catch(() => undefined);
  assert.equal(deps.started.length, 1);
  assert.equal(store.getRun(started.run.taskId, started.run.runId, agentDir).status, "succeeded");
  await handle.tick();
  assert.equal((await handle.status()).owner, true);
  assert.equal((await handle.status()).ownerInfo.pid, 4242);
  assert.equal(await handle.takeover(), true, "this process owns the lease, so the answer is yes");
});

test("the runtime is the owner by default; PI_SCHEDULER_OWNER=web leaves the clock to the web process", async (t) => {
  const { handle } = await setup(t, { env: { PI_SCHEDULER_OWNER: "web" } });
  assert.equal(handle, null, "the web process owns it, so the runtime starts no scheduler and takes no lease");
});

test("PI_WEB_DISABLE_SCHEDULER switches the clock off in the runtime too", async (t) => {
  const { handle } = await setup(t, { env: { PI_WEB_DISABLE_SCHEDULER: "1" } });
  assert.equal(handle, null);
});


test("the runtime publishes Send Later preparation before admitting the prompt", async (t) => {
  const { handle, published, deps } = await setup(t, {
    schedule: { kind: "once", at: "2026-10-07T09:00:00.000Z" },
    name: "Send later · Review the commits",
  });
  await handle.tick();
  await until(() => (published.some((event) => event.type === "run_finished") ? true : null), "the Send Later run to settle");
  const types = published.map((event) => event.type);
  assert.ok(types.indexOf("run_preparing") >= 0, "the active chat receives a preparation frame");
  assert.ok(types.indexOf("run_preparing") < types.indexOf("run_started"),
    "the optimistic row can animate before the runner admits the prompt");
  assert.equal(deps.started.length, 1);
});
