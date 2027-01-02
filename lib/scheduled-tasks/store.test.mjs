import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const store = await createJiti(import.meta.url).import("./store.ts");

function agentDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-sched-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const id = (n) => `00000000-0000-4000-8000-00000000000${n}`;
const task = (n, extra = {}) => ({
  id: id(n), name: `task ${n}`, prompt: "p", cwd: "/", schedule: { kind: "manual" },
  toolPreset: "read-only", maxDurationMin: 30, enabled: true,
  createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z", consecutiveFailures: 0, ...extra,
});
const add = (dir, t) => store.mutateTasks((tasks) => ({ tasks: [...tasks, t], result: t }), dir);

test("an absent file reads as no tasks", (t) => {
  assert.deepEqual(store.listTasks(agentDir(t)), []);
});

test("tasks round-trip and the file is versioned", (t) => {
  const dir = agentDir(t);
  add(dir, task(1));
  add(dir, task(2));
  assert.deepEqual(store.listTasks(dir).map((x) => x.id), [id(1), id(2)]);
  assert.equal(JSON.parse(readFileSync(store.scheduledTasksFile(dir), "utf8")).version, 1);
});

test("unknown top-level fields, unknown task fields and unreadable entries survive a write", (t) => {
  const dir = agentDir(t);
  writeFileSync(store.scheduledTasksFile(dir), JSON.stringify({
    version: 1, futureSetting: { a: 1 },
    tasks: [task(1, { futureField: "keep me" }), { id: "not-a-uuid", from: "a newer build" }],
  }));
  store.updateTask(id(1), (x) => ({ ...x, name: "renamed" }), dir);
  const written = JSON.parse(readFileSync(store.scheduledTasksFile(dir), "utf8"));
  assert.deepEqual(written.futureSetting, { a: 1 });
  assert.ok(written.tasks.some((x) => x.from === "a newer build"));
  const kept = written.tasks.find((x) => x.id === id(1));
  assert.equal(kept.futureField, "keep me");
  assert.equal(kept.name, "renamed");
});

test("a damaged file throws rather than reading as empty", (t) => {
  const dir = agentDir(t);
  writeFileSync(store.scheduledTasksFile(dir), "{ not json");
  assert.throws(() => store.listTasks(dir));
  assert.throws(() => add(dir, task(1)));
  assert.equal(readFileSync(store.scheduledTasksFile(dir), "utf8"), "{ not json");
});

test("updateTask and deleteTask report whether the task existed", (t) => {
  const dir = agentDir(t);
  add(dir, task(1));
  assert.equal(store.updateTask(id(9), (x) => x, dir), undefined);
  assert.equal(store.deleteTask(id(9), {}, dir), false);
  assert.equal(store.deleteTask(id(1), {}, dir), true);
  assert.deepEqual(store.listTasks(dir), []);
});

const run = (n, extra = {}) => ({ runId: `run-${n}`, taskId: id(1), trigger: "manual", status: "running", ...extra });

test("task run claims are exclusive and only their owner can release them", (t) => {
  const dir = agentDir(t);
  assert.equal(store.claimTaskRun(id(1), id(2), dir), true);
  assert.equal(store.claimTaskRun(id(1), id(3), dir), false);
  store.releaseTaskRun(id(1), id(3), dir);
  assert.equal(store.claimTaskRun(id(1), id(3), dir), false, "a different run cannot release the claim");
  store.releaseTaskRun(id(1), id(2), dir);
  assert.equal(store.claimTaskRun(id(1), id(3), dir), true);
  store.releaseTaskRun(id(1), id(3), dir);
});

test("run claims serialize different tasks that target the same conversation", (t) => {
  const dir = agentDir(t);
  add(dir, task(1));
  add(dir, task(2));
  const first = {
    runId: id(3), taskId: id(1), trigger: "manual", status: "running",
    startedAt: new Date().toISOString(), targetSessionId: "target-chat", pid: process.pid,
  };
  const second = {
    runId: id(4), taskId: id(2), trigger: "manual", status: "running",
    startedAt: new Date().toISOString(), targetSessionId: "target-chat", pid: process.pid,
  };

  assert.equal(store.claimTaskRun(id(1), id(3), dir, first), true);
  assert.equal(store.claimTaskRun(id(2), id(4), dir, second), false,
    "a second task cannot acquire the same target while the first run is active");
  store.releaseTaskRun(id(2), id(4), dir);
  assert.equal(store.claimTaskRun(id(2), id(4), dir, second), false,
    "a non-owner cannot release another task's conversation lock");

  store.releaseTaskRun(id(1), id(3), dir);
  assert.equal(store.claimTaskRun(id(2), id(4), dir, second), true,
    "the next task can claim the conversation after the owner releases it");
  store.releaseTaskRun(id(2), id(4), dir);
});

test("Send Later run claims keep per-task exclusivity without taking a conversation-wide lock", (t) => {
  const dir = agentDir(t);
  add(dir, task(1));
  add(dir, task(2));
  const targetSessionId = "send-later-shared-target";
  const first = {
    runId: id(3), taskId: id(1), trigger: "schedule", status: "running",
    startedAt: new Date().toISOString(), targetSessionId, pid: process.pid,
  };
  const second = {
    runId: id(4), taskId: id(2), trigger: "schedule", status: "running",
    startedAt: new Date().toISOString(), targetSessionId, pid: process.pid,
  };

  assert.equal(store.claimTaskRun(id(1), id(3), dir, first, { lockTargetSession: false }), true);
  assert.equal(store.claimTaskRun(id(1), id(5), dir, first, { lockTargetSession: false }), false,
    "the same task still has an exclusive run claim");
  assert.equal(store.claimTaskRun(id(2), id(4), dir, second, { lockTargetSession: false }), true,
    "a different Send Later task may submit to the same conversation");
  store.releaseTaskRun(id(1), id(3), dir);
  store.releaseTaskRun(id(2), id(4), dir);
});

test("one-time run claims consume the schedule and block edits/deletes until release", (t) => {
  const dir = agentDir(t);
  add(dir, task(1, { schedule: { kind: "once", at: "2026-10-07T09:00:00.000Z" } }));
  const record = { runId: id(2), taskId: id(1), trigger: "manual", status: "running", startedAt: "2026-10-07T09:00:00.000Z", pid: process.pid };
  assert.equal(store.claimTaskRun(id(1), id(2), dir, record), true);
  assert.equal(store.getTask(id(1), dir).enabled, false);
  assert.equal(store.listRuns(id(1), dir).length, 1);
  assert.throws(() => store.updateTaskIfIdle(id(1), (current) => ({ ...current, name: "changed" }), dir), { name: "TaskRunActiveError" });
  assert.throws(() => store.deleteTask(id(1), { removeRuns: true }, dir), { name: "TaskRunActiveError" });
  store.releaseTaskRun(id(1), id(2), dir);
  assert.equal(store.updateTaskIfIdle(id(1), (current) => ({ ...current, name: "changed" }), dir).name, "changed");
  assert.equal(store.deleteTask(id(1), { removeRuns: true }, dir), true);
});

test("runs append, update in place and list oldest first", (t) => {
  const dir = agentDir(t);
  store.appendRun(run(1), dir);
  store.appendRun(run(2), dir);
  store.updateRun(id(1), "run-1", (r) => ({ ...r, status: "succeeded" }), dir);
  const runs = store.listRuns(id(1), dir);
  assert.deepEqual(runs.map((r) => [r.runId, r.status]), [["run-1", "succeeded"], ["run-2", "running"]]);
  assert.equal(store.updateRun(id(1), "nope", (r) => r, dir), undefined);
});

test("history is capped at 200 runs per task", (t) => {
  const dir = agentDir(t);
  for (let i = 0; i < 205; i += 1) store.appendRun(run(i), dir);
  const runs = store.listRuns(id(1), dir);
  assert.equal(runs.length, 200);
  assert.equal(runs[0].runId, "run-5");
  assert.equal(runs.at(-1).runId, "run-204");
});

test("a run pushed out of the history still marks its session as a scheduled run", (t) => {
  const dir = agentDir(t);
  for (let i = 0; i < 205; i += 1) store.appendRun(run(i, { sessionId: `s${i}` }), dir);
  assert.equal(store.listRuns(id(1), dir).length, 200, "the visible history stays capped");
  const sessions = new Set(store.listAllRuns(dir).map((r) => r.sessionId));
  assert.equal(sessions.size, 205, "every session, old and new, is still known");
  for (let i = 0; i < 205; i += 1) assert.ok(sessions.has(`s${i}`), `s${i}`);
});

test("runs without a session leave nothing in the archive, and deleting the task removes it", (t) => {
  const dir = agentDir(t);
  add(dir, task(1));
  for (let i = 0; i < 203; i += 1) store.appendRun(run(i, i < 3 ? {} : { sessionId: `s${i}` }), dir);
  const archive = join(dir, "scheduled-tasks", "runs", `${id(1)}.archive.jsonl`);
  assert.equal(existsSync(archive), false, "the three dropped runs had no session");

  for (let i = 203; i < 210; i += 1) store.appendRun(run(i, { sessionId: `s${i}` }), dir);
  assert.equal(existsSync(archive), true);
  store.deleteTask(id(1), { removeRuns: true }, dir);
  assert.equal(existsSync(archive), false);
  assert.deepEqual(store.listAllRuns(dir), []);
});

test("a torn line in the runs file does not hide the others", (t) => {
  const dir = agentDir(t);
  store.appendRun(run(1), dir);
  const file = join(dir, "scheduled-tasks", "runs", `${id(1)}.jsonl`);
  writeFileSync(file, `${readFileSync(file, "utf8")}{"runId":"torn\n`);
  assert.deepEqual(store.listRuns(id(1), dir).map((r) => r.runId), ["run-1"]);
});

test("a task id that is not a uuid cannot reach the filesystem", (t) => {
  const dir = agentDir(t);
  assert.throws(() => store.listRuns("../../etc/passwd", dir), /Invalid task id/);
  assert.throws(() => store.appendRun({ ...run(1), taskId: "../x" }, dir), /Invalid task id/);
});

test("deleting a task removes its history only on request", (t) => {
  const dir = agentDir(t);
  add(dir, task(1));
  store.appendRun(run(1), dir);
  const file = join(dir, "scheduled-tasks", "runs", `${id(1)}.jsonl`);
  store.deleteTask(id(1), {}, dir);
  assert.equal(existsSync(file), true);
  add(dir, task(1));
  store.deleteTask(id(1), { removeRuns: true }, dir);
  assert.equal(existsSync(file), false);
});

test("listAllRuns gathers every task's runs", (t) => {
  const dir = agentDir(t);
  store.appendRun(run(1), dir);
  store.appendRun({ ...run(2), taskId: id(2) }, dir);
  assert.deepEqual(store.listAllRuns(dir).map((r) => r.runId).sort(), ["run-1", "run-2"]);
});

test("a task's slot is claimed by exactly one caller, and its owner can give it back", (t) => {
  // The scheduler's value test (`lastScheduledFor`) is a read-compare-write: three processes that
  // booted over a dead owner's lease all pass it and all start a run, so a Send Later prompt lands
  // in the reader's conversation once per process. The claim of the slot is an exclusive create, so
  // exactly one of them runs.
  const dir = agentDir(t);
  const slot = new Date("2026-10-01T09:00:00.000Z");
  assert.equal(store.claimScheduledSlot(id(1), slot, dir), true);
  assert.equal(store.claimScheduledSlot(id(1), slot, dir), false);
  // A later slot of the same task is a different claim, and the same slot of another task too.
  assert.equal(store.claimScheduledSlot(id(1), new Date(slot.getTime() + 60_000), dir), true);
  assert.equal(store.claimScheduledSlot(id(2), slot, dir), true);
  // A claim taken and not used is released by its owner, and the slot is claimable again.
  store.releaseScheduledSlot(id(1), slot, dir);
  assert.equal(store.claimScheduledSlot(id(1), slot, dir), true);
  // An id that is not a uuid never reaches the filesystem.
  assert.equal(store.claimScheduledSlot("not-a-uuid", slot, dir), false);
  // The markers live in their own bounded directory, so a claimed slot leaves no stray file in the
  // runs history, and a task id that is not a uuid never reaches it.
  assert.ok(existsSync(join(store.scheduledTasksDir(dir), "slots")));
});


test("a target-session lock left by a dead process is reclaimed on the next claim", (t) => {
  const dir = agentDir(t);
  add(dir, task(1));
  add(dir, task(2));
  const targetSessionId = "recovery-target";
  const key = createHash("sha256").update(targetSessionId).digest("hex");
  const lockDir = join(store.scheduledTasksDir(dir), "active");
  mkdirSync(lockDir, { recursive: true });
  const lockPath = join(lockDir, `session-${key}.lock`);
  const deadPid = 2_000_000_000;
  writeFileSync(lockPath, JSON.stringify({
    pid: deadPid, runId: id(3), taskId: id(1), createdAt: Date.now(),
  }));

  const record = {
    runId: id(4), taskId: id(2), trigger: "manual", status: "running",
    startedAt: new Date().toISOString(), targetSessionId, pid: process.pid,
  };
  assert.equal(store.claimTaskRun(id(2), id(4), dir, record), true,
    "the dead owner's conversation lock is stale and must not block a new run");
  store.releaseTaskRun(id(2), id(4), dir);
});

test("a target-session lock owned by a live process is not stolen or removed", (t) => {
  const dir = agentDir(t);
  add(dir, task(1));
  add(dir, task(2));
  const targetSessionId = "live-owner-target";
  const key = createHash("sha256").update(targetSessionId).digest("hex");
  const lockDir = join(store.scheduledTasksDir(dir), "active");
  mkdirSync(lockDir, { recursive: true });
  const lockPath = join(lockDir, `session-${key}.lock`);
  const owner = {
    pid: process.pid, runId: id(3), taskId: id(1), createdAt: Date.now(),
  };
  writeFileSync(lockPath, JSON.stringify(owner));

  const record = {
    runId: id(4), taskId: id(2), trigger: "manual", status: "running",
    startedAt: new Date().toISOString(), targetSessionId, pid: process.pid,
  };
  assert.equal(store.claimTaskRun(id(2), id(4), dir, record), false,
    "a live owner retains exclusive access to its target conversation");
  assert.deepEqual(JSON.parse(readFileSync(lockPath, "utf8")), owner,
    "a rejected contender must leave the live owner's lock intact");
});
