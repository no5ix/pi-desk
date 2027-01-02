import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "fs";
import { createHash } from "crypto";
import { join } from "path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "../atomic-file";
import { isPidAlive } from "./lease";
import {
  MAX_RUNS_PER_TASK,
  type ScheduledRun,
  type ScheduledTask,
} from "./types";

/**
 * Persistence for scheduled tasks and their runs.
 *
 * Mutations are synchronous and guarded by a cross-process file lock: the runtime and
 * Next.js may update the same task/run records at the same time. Atomic rename protects
 * readers from partial JSON; the lock protects the whole read-modify-write transaction.
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STORE_LOCK_WAIT_MS = 10_000;
const STORE_LOCK_POLL_MS = 10;

/** Serialize read-modify-write operations across the runtime and Next.js processes. */
function withStoreLock<T>(agentDir: string, action: () => T): T {
  const dir = scheduledTasksDir(agentDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "store.lock");
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + STORE_LOCK_WAIT_MS;
  let fd: number | undefined;
  while (fd === undefined) {
    try { fd = openSync(path, "wx", 0o600); writeSync(fd, JSON.stringify({ pid: process.pid, token })); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let stale = false;
      try { const lock = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown }; stale = typeof lock.pid !== "number" ? Date.now() - statSync(path).mtimeMs > 30_000 : !isPidAlive(lock.pid); }
      catch { try { stale = Date.now() - statSync(path).mtimeMs > 30_000; } catch { stale = true; } }
      if (stale) { try { unlinkSync(path); } catch { /* another waiter removed it */ } continue; }
      if (Date.now() >= deadline) throw new Error("Timed out waiting for the scheduled-task store lock");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, STORE_LOCK_POLL_MS);
    }
  }
  try { return action(); }
  finally {
    try { closeSync(fd); } catch { /* already closed */ }
    try { const lock = JSON.parse(readFileSync(path, "utf8")) as { token?: unknown }; if (lock.token === token) unlinkSync(path); }
    catch { /* already recovered */ }
  }
}

export class TaskRunActiveError extends Error {
  constructor() {
    super("This task cannot be changed while its run is starting or active");
    this.name = "TaskRunActiveError";
  }
}

export function isTaskRunActiveError(error: unknown): error is TaskRunActiveError {
  return Boolean(error && typeof error === "object" && (error as { name?: unknown }).name === "TaskRunActiveError");
}

/** Called only while the store lock is held. A live claim protects the run/mutation boundary. */
function taskRunIsActiveLocked(taskId: string, agentDir: string): boolean {
  const path = join(scheduledTasksDir(agentDir), "active", `${taskId}.lock`);
  try {
    const current = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown; runId?: unknown; createdAt?: unknown };
    const prior = typeof current.runId === "string" ? readRuns(agentDir, taskId).find((run) => run.runId === current.runId) : undefined;
    const age = typeof current.createdAt === "number" ? Date.now() - current.createdAt : 0;
    if (typeof current.pid === "number" && isPidAlive(current.pid) && (prior ? prior.status === "running" : age < 30_000)) return true;
    unlinkSync(path);
  } catch {
    try { rmSync(path, { force: true }); } catch { /* already gone */ }
  }
  return false;
}

/** Called only while the store lock is held. One conversation can have only one active run, even across different task IDs. */
function targetSessionRunIsActiveLocked(sessionId: string, agentDir: string): boolean {
  const key = createHash("sha256").update(sessionId).digest("hex");
  const path = join(scheduledTasksDir(agentDir), "active", `session-${key}.lock`);
  try {
    const current = JSON.parse(readFileSync(path, "utf8")) as {
      pid?: unknown; runId?: unknown; taskId?: unknown; createdAt?: unknown;
    };
    const prior = typeof current.taskId === "string" && UUID_PATTERN.test(current.taskId)
      && typeof current.runId === "string"
      ? readRuns(agentDir, current.taskId).find((run) => run.runId === current.runId)
      : undefined;
    const age = typeof current.createdAt === "number" ? Date.now() - current.createdAt : 0;
    if (typeof current.pid === "number" && isPidAlive(current.pid) && (prior ? prior.status === "running" : age < 30_000)) {
      return true;
    }
    unlinkSync(path);
  } catch {
    try { rmSync(path, { force: true }); } catch { /* already gone */ }
  }
  return false;
}

function targetSessionLockPath(sessionId: string, agentDir: string): string {
  const key = createHash("sha256").update(sessionId).digest("hex");
  return join(scheduledTasksDir(agentDir), "active", `session-${key}.lock`);
}

/** Atomically claim the task, append its run record and consume a one-time schedule. */
export function claimTaskRun(
  taskId: string,
  runId: string,
  agentDir = getAgentDir(),
  runRecord?: ScheduledRun,
  options: { lockTargetSession?: boolean } = {},
): boolean {
  if (!UUID_PATTERN.test(taskId) || !UUID_PATTERN.test(runId)) return false;
  if (runRecord && (runRecord.runId !== runId || runRecord.taskId !== taskId)) return false;
  return withStoreLock(agentDir, () => {
    const dir = join(scheduledTasksDir(agentDir), "active");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `${taskId}.lock`);
    if (taskRunIsActiveLocked(taskId, agentDir)) return false;
    const targetSessionId = typeof runRecord?.targetSessionId === "string" && runRecord.targetSessionId
      ? runRecord.targetSessionId
      : null;
    // Send Later tasks submit a steer into the existing session. The session wrapper serializes
    // prompt admission; a target-session lock here would incorrectly serialize them through the
    // preceding task's whole run lifetime and strand timers that expire during that run.
    const lockTargetSession = options.lockTargetSession !== false;
    if (targetSessionId && lockTargetSession && targetSessionRunIsActiveLocked(targetSessionId, agentDir)) return false;
    const targetPath = targetSessionId && lockTargetSession
      ? targetSessionLockPath(targetSessionId, agentDir)
      : null;
    const taskPath = scheduledTasksFile(agentDir);
    const stored = runRecord ? readStored(taskPath) : null;
    const index = runRecord ? stored!.tasks.findIndex((task) => task.id === taskId) : -1;
    if (runRecord && index < 0) return false;
    const previousRuns = runRecord ? readRuns(agentDir, taskId) : [];
    const createdAt = Date.now();
    try {
      writeFileSync(path, JSON.stringify({ pid: process.pid, runId, createdAt, ...(targetSessionId ? { targetSessionId } : {}) }), { flag: "wx", mode: 0o600 });
      if (targetPath) {
        writeFileSync(targetPath, JSON.stringify({ pid: process.pid, runId, taskId, createdAt }), { flag: "wx", mode: 0o600 });
      }
      if (runRecord) {
        const nextTasks = [...stored!.tasks];
        if (nextTasks[index].schedule.kind === "once") nextTasks[index] = { ...nextTasks[index], enabled: false };
        writeStored(taskPath, { ...stored!, tasks: nextTasks });
        writeRuns(agentDir, taskId, [...previousRuns, runRecord]);
      }
      return true;
    } catch (error) {
      try { rmSync(path, { force: true }); } catch { /* best effort rollback */ }
      if (targetPath) {
        try {
          const lock = JSON.parse(readFileSync(targetPath, "utf8")) as { runId?: unknown };
          if (lock.runId === runId) unlinkSync(targetPath);
        } catch { /* already gone or owned by another run */ }
      }
      if (runRecord) {
        try { writeStored(taskPath, stored!); writeRuns(agentDir, taskId, previousRuns); }
        catch { /* preserve the original failure */ }
      }
      throw error;
    }
  });
}

export function releaseTaskRun(taskId: string, runId: string, agentDir = getAgentDir()): void {
  if (!UUID_PATTERN.test(taskId) || !UUID_PATTERN.test(runId)) return;
  withStoreLock(agentDir, () => {
    const path = join(scheduledTasksDir(agentDir), "active", `${taskId}.lock`);
    try {
      const current = JSON.parse(readFileSync(path, "utf8")) as { runId?: unknown; targetSessionId?: unknown };
      if (current.runId !== runId) return;
      unlinkSync(path);
      if (typeof current.targetSessionId === "string" && current.targetSessionId) {
        const targetPath = targetSessionLockPath(current.targetSessionId, agentDir);
        try {
          const target = JSON.parse(readFileSync(targetPath, "utf8")) as { runId?: unknown };
          if (target.runId === runId) unlinkSync(targetPath);
        } catch { /* already released or recovered */ }
      }
    } catch { /* already released or recovered */ }
  });
}

export function scheduledTasksFile(agentDir = getAgentDir()): string {
  return join(agentDir, "scheduled-tasks.json");
}

export function scheduledTasksDir(agentDir = getAgentDir()): string {
  return join(agentDir, "scheduled-tasks");
}

function runsFile(agentDir: string, taskId: string): string {
  // The id becomes a file name, so it must be exactly a uuid.
  if (!UUID_PATTERN.test(taskId)) throw new Error("Invalid task id");
  return join(scheduledTasksDir(agentDir), "runs", `${taskId}.jsonl`);
}

/**
 * Runs pushed out of the capped history keep one line here: which session they made.
 * That is all the session list needs to go on hiding them. Without it each new run
 * would drop an old one from the history and an old session back into the project tree.
 */
function archiveFile(agentDir: string, taskId: string): string {
  if (!UUID_PATTERN.test(taskId)) throw new Error("Invalid task id");
  return join(scheduledTasksDir(agentDir), "runs", `${taskId}.archive.jsonl`);
}

const ARCHIVE_SUFFIX = ".archive.jsonl";

function isTask(value: unknown): value is ScheduledTask {
  if (typeof value !== "object" || value === null) return false;
  const task = value as Record<string, unknown>;
  return typeof task.id === "string" && UUID_PATTERN.test(task.id)
    && typeof task.name === "string"
    && typeof task.prompt === "string"
    && typeof task.cwd === "string"
    && typeof task.schedule === "object" && task.schedule !== null
    && typeof task.enabled === "boolean";
}

interface StoredFile {
  /** Fields this build does not know about, written back untouched. */
  extra: Record<string, unknown>;
  tasks: ScheduledTask[];
  /** Entries that failed validation; kept so a newer build's tasks are not lost. */
  foreign: unknown[];
}

function readStored(path: string): StoredFile {
  if (!existsSync(path)) return { extra: {}, tasks: [], foreign: [] };
  // A damaged file throws instead of reading as empty: the next write would
  // otherwise replace every task with nothing.
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Invalid scheduled tasks file: expected an object");
  }
  const extra = { ...(parsed as Record<string, unknown>) };
  const rawTasks = extra.tasks;
  delete extra.version;
  delete extra.tasks;
  const list = Array.isArray(rawTasks) ? rawTasks : [];
  return {
    extra,
    tasks: list.filter(isTask).map((task) => ({
      ...task,
      toolPreset: task.toolPreset ?? "read-only",
      consecutiveFailures: typeof task.consecutiveFailures === "number" ? task.consecutiveFailures : 0,
    })),
    foreign: list.filter((entry) => !isTask(entry)),
  };
}

function writeStored(path: string, stored: StoredFile): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writePrivateFileAtomicSync(
    path,
    `${JSON.stringify({ ...stored.extra, version: 1, tasks: [...stored.foreign, ...stored.tasks] }, null, 2)}\n`,
  );
}

export function listTasks(agentDir = getAgentDir()): ScheduledTask[] {
  return readStored(scheduledTasksFile(agentDir)).tasks;
}

export function getTask(id: string, agentDir = getAgentDir()): ScheduledTask | undefined {
  return listTasks(agentDir).find((task) => task.id === id);
}

/**
 * Read, change and write the tasks in one step. `change` receives the current
 * tasks and returns the list to store (it may also edit them in place).
 */
export function mutateTasks<T>(
  change: (tasks: ScheduledTask[]) => { tasks: ScheduledTask[]; result: T },
  agentDir = getAgentDir(),
): T {
  return withStoreLock(agentDir, () => {
    const path = scheduledTasksFile(agentDir);
    const stored = readStored(path);
    const { tasks, result } = change(stored.tasks);
    writeStored(path, { ...stored, tasks });
    return result;
  });
}

export function updateTask(
  id: string,
  change: (task: ScheduledTask) => ScheduledTask,
  agentDir = getAgentDir(),
): ScheduledTask | undefined {
  return mutateTasks((tasks) => {
    const index = tasks.findIndex((task) => task.id === id);
    if (index === -1) return { tasks, result: undefined };
    const next = [...tasks];
    next[index] = change(tasks[index]);
    return { tasks: next, result: next[index] };
  }, agentDir);
}

/** Update a task only if no run has claimed it; the check and write share the run-claim lock. */
export function updateTaskIfIdle(
  id: string,
  change: (task: ScheduledTask, tasks: readonly ScheduledTask[]) => ScheduledTask,
  agentDir = getAgentDir(),
): ScheduledTask | undefined {
  return withStoreLock(agentDir, () => {
    const path = scheduledTasksFile(agentDir);
    const stored = readStored(path);
    const index = stored.tasks.findIndex((task) => task.id === id);
    if (index === -1) return undefined;
    if (taskRunIsActiveLocked(id, agentDir)) throw new TaskRunActiveError();
    const next = [...stored.tasks];
    next[index] = change(stored.tasks[index], stored.tasks);
    writeStored(path, { ...stored, tasks: next });
    return next[index];
  });
}

export function deleteTask(id: string, options: { removeRuns?: boolean } = {}, agentDir = getAgentDir()): boolean {
  return withStoreLock(agentDir, () => {
    if (taskRunIsActiveLocked(id, agentDir)) throw new TaskRunActiveError();
    const path = scheduledTasksFile(agentDir);
    const stored = readStored(path);
    const next = stored.tasks.filter((task) => task.id !== id);
    if (next.length === stored.tasks.length) return false;
    writeStored(path, { ...stored, tasks: next });
    if (options.removeRuns) {
      rmSync(runsFile(agentDir, id), { force: true });
      rmSync(archiveFile(agentDir, id), { force: true });
    }
    return true;
  });
}

function readRuns(agentDir: string, taskId: string): ScheduledRun[] {
  const path = runsFile(agentDir, taskId);
  if (!existsSync(path)) return [];
  const runs: ScheduledRun[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const run = JSON.parse(line) as ScheduledRun;
      if (typeof run.runId === "string" && run.taskId === taskId) runs.push(run);
    } catch {
      // A torn line from a crash mid-write must not hide the rest.
    }
  }
  return runs;
}

function writeRuns(agentDir: string, taskId: string, runs: ScheduledRun[]): void {
  const path = runsFile(agentDir, taskId);
  mkdirSync(join(path, ".."), { recursive: true });
  const kept = runs.slice(-MAX_RUNS_PER_TASK);
  const dropped = runs.slice(0, runs.length - kept.length).filter((run) => run.sessionId);
  if (dropped.length > 0) {
    appendFileSync(
      archiveFile(agentDir, taskId),
      dropped.map((run) => JSON.stringify({ runId: run.runId, sessionId: run.sessionId })).join("\n") + "\n",
      { mode: 0o600 },
    );
  }
  writePrivateFileAtomicSync(path, kept.map((run) => JSON.stringify(run)).join("\n") + (kept.length ? "\n" : ""));
}

function readArchive(agentDir: string, taskId: string): ScheduledRun[] {
  const path = archiveFile(agentDir, taskId);
  if (!existsSync(path)) return [];
  const archived: ScheduledRun[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as { runId?: unknown; sessionId?: unknown };
      if (typeof entry.runId === "string" && typeof entry.sessionId === "string") {
        // Only the session link survives; the rest of the record is gone.
        archived.push({ runId: entry.runId, taskId, trigger: "schedule", status: "succeeded", sessionId: entry.sessionId });
      }
    } catch {
      // A torn line must not hide the rest.
    }
  }
  return archived;
}

/** Runs of a task, oldest first. */
export function listRuns(taskId: string, agentDir = getAgentDir()): ScheduledRun[] {
  return readRuns(agentDir, taskId);
}
/** One run's record, by id. A run is read by id when a notice is claimed and by the run rows. */
export function getRun(taskId: string, runId: string, agentDir = getAgentDir()): ScheduledRun | undefined {
  return readRuns(agentDir, taskId).find((run) => run.runId === runId);
}
/**
 * Take the one-per-run right to announce that run, across processes.
 *
 * The run record's own `notifiedAt` cannot be the claim: a read-modify-write is atomic inside one
 * process and last-writer-wins between two, so a runtime and the web's fallback can each read
 * "not notified" and each send, and the user reads one finished task as two. An exclusive create
 * (`O_EXCL`) has exactly one winner, and the marker is the durable stamp: a runtime that restarts
 * mid-announce does not announce the same run a second time.
 *
 * Bounded: one small marker per announced run, and the oldest past `MAX_NOTICE_MARKERS` are
 * removed on the same call. A store that only grows is a leak with a nice name.
 */
export function claimRunNotice(runId: string, agentDir = getAgentDir()): boolean {
  if (!UUID_PATTERN.test(runId)) return false;
  const dir = join(scheduledTasksDir(agentDir), "notices");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${runId}.notice`);
  try {
    writeFileSync(path, JSON.stringify({ pid: process.pid, claimedAt: Date.now() }), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== "EEXIST") throw error;
    // A claim left by a crashed process is retryable. A live process keeps its claim regardless
    // of elapsed time, so a slow notification request cannot race a second delivery.
    try {
      const current = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown };
      if (typeof current.pid === "number" && isPidAlive(current.pid)) return false;
      if (typeof current.pid !== "number" && Date.now() - statSync(path).mtimeMs <= 90_000) return false;
    } catch {
      try { if (Date.now() - statSync(path).mtimeMs <= 90_000) return false; } catch { /* vanished */ }
    }
    try { rmSync(path, { force: true }); } catch { return false; }
    try { writeFileSync(path, JSON.stringify({ pid: process.pid, claimedAt: Date.now() }), { flag: "wx", mode: 0o600 }); }
    catch (retryError) {
      if ((retryError as { code?: string } | null)?.code === "EEXIST") return false;
      throw retryError;
    }
  }
  pruneMarkers(dir, MAX_NOTICE_MARKERS);
  return true;
}

/** Release this process's in-flight claim after delivery or a retryable failure. */
export function releaseRunNotice(runId: string, agentDir = getAgentDir()): void {
  if (!UUID_PATTERN.test(runId)) return;
  const path = join(scheduledTasksDir(agentDir), "notices", `${runId}.notice`);
  try {
    const current = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown };
    if (current.pid === process.pid) rmSync(path, { force: true });
  } catch { /* already released or a legacy marker */ }
}

/** The notice markers are a bounded set, oldest first out. */
export const MAX_NOTICE_MARKERS = 500;
/** The slot claims are bounded the same way: one small marker per claimed slot. */
export const MAX_SLOT_MARKERS = 500;
/** How long a slot marker's owner gets to advance the task before a peer may take the slot. */
const SLOT_TAKEOVER_MS = 60_000;

/** A bounded directory of small markers, oldest first out. */
function pruneMarkers(dir: string, max: number): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  if (names.length <= max) return;
  const stat = names.map((name) => {
    try {
      return { name, mtime: statSync(join(dir, name)).mtimeMs };
    } catch {
      // A marker that vanished mid-list is already gone: drop it from the list, delete nothing.
      return { name, mtime: Number.POSITIVE_INFINITY };
    }
  }).sort((a, b) => a.mtime - b.mtime);
  for (const entry of stat.slice(0, names.length - max)) {
    try {
      rmSync(join(dir, entry.name), { force: true });
    } catch {
      // The next claim prunes again; a marker that will not delete is not worth a crash.
    }
  }
}

/** The marker name of one task's one slot: a file name, so the id is validated and the stamp is escaped. */
function slotMarkerName(taskId: string, slot: Date): string {
  if (!UUID_PATTERN.test(taskId)) throw new Error("Invalid task id");
  return `${taskId}-${slot.toISOString().replace(/[:.]/g, "-")}.slot`;
}

function slotMarkerDir(agentDir: string): string {
  const dir = join(scheduledTasksDir(agentDir), "slots");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Take the one-per-slot right to run a task's slot, across processes.
 *
 * `claimSlot`'s value test (`lastScheduledFor` equals the slot the process read) is a
 * read-compare-write: it is atomic inside one process and last-writer-wins **between** two, so
 * three processes that booted over a dead owner's scheduler lease all pass the same test, all
 * advance the value, and all start a run. A reader's Send Later prompt then lands in their
 * conversation once per process — two copies of the words and two copies of the pictures, which
 * is the report "the images and prompt were duplicated". A comparison of stored values cannot fix
 * that, because all three write the *same* value: there is nothing left to tell them apart.
 *
 * So the slot is claimed the way a run's notice is claimed: an exclusive create (`O_EXCL`) has
 * exactly one winner, and the losers are refused. The claim is taken **after** the value test, so
 * a process that fails the test never consumes the slot for the peer that passed it.
 */
export function claimScheduledSlot(taskId: string, slot: Date, agentDir = getAgentDir()): boolean {
  // The id becomes a file name, exactly as a notice marker's does: a name that is not a uuid is
  // not a task, and it never reaches the filesystem.
  if (!UUID_PATTERN.test(taskId)) return false;
  const dir = slotMarkerDir(agentDir);
  const path = join(dir, slotMarkerName(taskId, slot));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(path, `${process.pid} ${slot.toISOString()}\n`, { flag: "wx", mode: 0o600 });
      pruneMarkers(dir, MAX_SLOT_MARKERS);
      return true;
    } catch (error) {
      // EEXIST is the honest answer: somebody else owns this slot.
      if ((error as { code?: string } | null)?.code !== "EEXIST") throw error;
      if (attempt === 0 && releaseDeadSlotMarker(path)) continue;
      return false;
    }
  }
  return false;
}

/**
 * Free a slot this process claimed and did not use (its task vanished between the claim and the
 * write), so the slot is retryable rather than spent. Only a marker naming this process is removed:
 * a peer's claim is never touched.
 */
export function releaseScheduledSlot(taskId: string, slot: Date, agentDir = getAgentDir()): void {
  if (!UUID_PATTERN.test(taskId)) return;
  const path = join(slotMarkerDir(agentDir), slotMarkerName(taskId, slot));
  try {
    const owner = Number.parseInt(readFileSync(path, "utf8").trim().split(/\s+/)[0] ?? "", 10);
    if (owner !== process.pid) return;
    rmSync(path, { force: true });
  } catch {
    // Nothing of ours to release.
  }
}

/**
 * Take a slot from an owner that died holding it: the marker names a pid, and a process that is
 * gone cannot advance the task, so the slot would strand with it. Only a dead owner past a grace
 * period is taken, so a live owner mid-`updateTask` never loses its claim.
 */
function releaseDeadSlotMarker(path: string): boolean {
  try {
    const owner = Number.parseInt(readFileSync(path, "utf8").trim().split(/\s+/)[0] ?? "", 10);
    if (!Number.isFinite(owner) || owner === process.pid || isPidAlive(owner)) return false;
    if (Date.now() - statSync(path).mtimeMs < SLOT_TAKEOVER_MS) return false;
    rmSync(path, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function appendRun(run: ScheduledRun, agentDir = getAgentDir()): void {
  withStoreLock(agentDir, () => writeRuns(agentDir, run.taskId, [...readRuns(agentDir, run.taskId), run]));
}

export function updateRun(
  taskId: string,
  runId: string,
  change: (run: ScheduledRun) => ScheduledRun,
  agentDir = getAgentDir(),
): ScheduledRun | undefined {
  return withStoreLock(agentDir, () => {
    const runs = readRuns(agentDir, taskId);
    const index = runs.findIndex((run) => run.runId === runId);
    if (index === -1) return undefined;
    runs[index] = change(runs[index]);
    writeRuns(agentDir, taskId, runs);
    return runs[index];
  });
}

/** Every run of every task, for building the session-to-run index. */
export function listAllRuns(agentDir = getAgentDir()): ScheduledRun[] {
  const dir = join(scheduledTasksDir(agentDir), "runs");
  if (!existsSync(dir)) return [];
  const runs: ScheduledRun[] = [];
  for (const file of readdirSync(dir)) {
    if (file.endsWith(ARCHIVE_SUFFIX)) {
      const taskId = file.slice(0, -ARCHIVE_SUFFIX.length);
      if (UUID_PATTERN.test(taskId)) runs.push(...readArchive(agentDir, taskId));
      continue;
    }
    const taskId = file.replace(/\.jsonl$/, "");
    if (!UUID_PATTERN.test(taskId)) continue;
    runs.push(...readRuns(agentDir, taskId));
  }
  return runs;
}
