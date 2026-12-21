/**
 * One background-task host client per live session, in this process.
 *
 * The extension's task registry belongs to an *activation*: it lives in the session's
 * extension runtime and dies with it. So a background task is reachable exactly while the
 * conversation that started it is live in this Pi process — the extension says the same
 * about reload (kill, unless the task opted into `surviveReload`) and about a process
 * restart (nothing is resurrected, nothing is adopted). pi-desk mirrors that boundary
 * instead of inventing persistence: the bridge exists with the session wrapper and is
 * released with it, and a conversation whose wrapper is gone is reported as closed, with no
 * invented task state.
 *
 * `globalThis`, like the session registry: Next's hot reload re-evaluates this module, and a
 * `Map` in module scope would forget bridges whose sessions are still running (leaving the
 * extension's listeners on a bus nobody reads).
 */

import { BackgroundTaskHostClient, type EventBusLike } from "./host-client";
import { flushHeldCompletion, noteBackgroundTasksSettled } from "../task-completion-server";
import {
  clearSupervisedBackgroundTaskWatch,
  isSupervisedSession,
  noteSupervisedBackgroundTaskProgress,
  noteSupervisedBackgroundTasks,
  type SupervisorBackgroundTaskFacts,
} from "../agent-supervisor";
import { getSupervisorTimeoutsForTestSync } from "../supervisor-settings";
import { MAX_LIVENESS_COMMAND_CHARS } from "../agent-run-liveness";
import { clearBackgroundTaskCompletions, noteBackgroundTaskSettlement } from "./completion-gate";
import { BG_HOST_MAX_PAGE_SIZE, type BgActivationFacts, type BgTaskSnapshot } from "./protocol";
import { clearBackgroundTasksRunning, recordBackgroundTasksRunning } from "./running-index";

export interface BackgroundTasksBridge {
  sessionId: string;
  cwd: string;
  client: BackgroundTaskHostClient;
  createdAt: number;
}

interface BridgeRegistry {
  bridges: Map<string, BackgroundTasksBridge>;
  listeners: Set<() => void>;
}

const REGISTRY_KEY = "__piWebBackgroundTaskBridges";

/**
 * How many task pages one watch read walks.
 *
 * The extension pages its registry at 50, and the watch needs the running tasks' output counters, so an
 * activation that keeps hundreds of finished tasks must not hide a running one behind the first page. Five
 * pages is 250 rows of a registry the panel reads the same way, and a read that runs out of pages reports
 * the tasks it saw — the count of running tasks the frame carried stays authoritative for whether anything
 * is being waited on, so a page that was never reached cannot clear a watch.
 */
const BG_WATCH_MAX_PAGES = 5;

/** Reads already under way, so a burst of change frames costs one task-registry round-trip. */
const watchReads = new Map<string, Promise<SupervisorBackgroundTaskFacts | null>>();

const freshCountReads = new Map<string, Promise<number | null>>();

/**
 * What this conversation's background work looks like, in the shape the supervisor's work watch reads.
 *
 * The extension is the only source of task state, and the bridge owns the only lease that can ask for it, so
 * this is where task facts are built — the coordinator keeps the thresholds and the rules, and never
 * invents a task list of its own.
 *
 * The facts answer two questions the reader's threshold cannot answer from a count: has the work **moved**
 * (which tasks are running, and how many bytes of output they have written), and how long has it been
 * running at all (the oldest task's start). A shell task publishing steadily is working, and the clock
 * restarts; a task that wrote nothing for the whole window is the conversation's job sitting still.
 *
 * `runningCount` is the frame's own count, and it is authoritative for "is anything being waited on": the
 * page is detail, and a page that never reached a running task must not settle a watch.
 */
export function readBackgroundTaskWatchFacts(
  sessionId: string,
  runningCount?: number,
): Promise<SupervisorBackgroundTaskFacts | null> {
  const existing = watchReads.get(sessionId);
  if (existing) return existing;
  const read = readBackgroundTaskWatchFactsOnce(sessionId, runningCount)
    .finally(() => {
      if (watchReads.get(sessionId) === read) watchReads.delete(sessionId);
    });
  watchReads.set(sessionId, read);
  return read;
}

async function readBackgroundTaskWatchFactsOnce(
  sessionId: string,
  runningCount?: number,
): Promise<SupervisorBackgroundTaskFacts | null> {
  const bridge = registry().bridges.get(sessionId);
  // No bridge is not "no tasks": it is a conversation this process is no longer holding, and its watch is
  // taken back by `releaseBackgroundTasksBridge`. Answering null here keeps the two cases separate.
  if (!bridge) return null;
  // The bridge is attached with its session wrapper, before the extension has necessarily received
  // session_start. A list request in that interval can only answer UNAVAILABLE; the ready frame
  // takes the lease and its initial counts re-arm this watch. Treat "not ready yet" as no observation,
  // not as a failed supervisor read (and do not turn it into an empty task list).
  if (!bridge.client.getState().ready) return null;
  const running: BgTaskSnapshot[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < BG_WATCH_MAX_PAGES; page += 1) {
    const result = await bridge.client.list(cursor
      ? { cursor, limit: BG_HOST_MAX_PAGE_SIZE }
      : { limit: BG_HOST_MAX_PAGE_SIZE });
    for (const view of result.tasks) {
      if (view.task.status === "running") running.push(view.task);
    }
    cursor = result.nextCursor ?? undefined;
    if (!cursor) break;
  }
  const observedAt = Date.now();
  const runningTotal = Math.max(0, Math.floor(runningCount ?? running.length));
  if (running.length === 0) {
    return { running: runningTotal, observedAt, oldestStartAt: null, bytesWritten: 0, taskIds: [], task: null };
  }
  let oldest = running[0];
  for (const task of running) {
    if (Number.isFinite(task.startTime) && (!Number.isFinite(oldest.startTime) || task.startTime < oldest.startTime)) oldest = task;
  }
  const bytesWritten = running.reduce((sum, task) => sum + (Number.isFinite(task.bytesWritten) ? task.bytesWritten : 0), 0);
  const command = typeof oldest.command === "string" ? oldest.command.trim() : "";
  const name = typeof oldest.name === "string" ? oldest.name.trim() : "";
  return {
    running: runningTotal,
    observedAt,
    oldestStartAt: Number.isFinite(oldest.startTime) ? oldest.startTime : null,
    bytesWritten,
    taskIds: running.map((task) => task.id),
    task: {
      id: oldest.id,
      name: name || null,
      // A sentence's worth, for the same reason the liveness report carries one: this text is quoted in the
      // evaluator's brief and in a prompt the worker is sent, and a base64 blob must not become either.
      command: command ? command.slice(0, MAX_LIVENESS_COMMAND_CHARS) : null,
      status: oldest.status,
      isAgent: oldest.isAgent === true,
      timeoutSeconds: typeof oldest.timeoutSeconds === "number" && Number.isFinite(oldest.timeoutSeconds)
        ? oldest.timeoutSeconds
        : null,
    },
    // Keep each task's measurements separate. Summed output and the oldest command are useful for
    // the supervisor's aggregate watch, but cannot tell a compaction policy which concurrent task
    // is a long build versus a short inspection command.
    tasks: running.map((task) => ({
      id: task.id,
      name: typeof task.name === "string" && task.name.trim() ? task.name.trim().slice(0, 120) : null,
      command: typeof task.command === "string" && task.command.trim()
        ? task.command.trim().slice(0, MAX_LIVENESS_COMMAND_CHARS)
        : null,
      startTime: Number.isFinite(task.startTime) ? task.startTime : observedAt,
      bytesWritten: Number.isFinite(task.bytesWritten) ? task.bytesWritten : 0,
      isAgent: task.isAgent === true,
      timeoutSeconds: typeof task.timeoutSeconds === "number" && Number.isFinite(task.timeoutSeconds)
        ? task.timeoutSeconds
        : null,
    })),
  };
}

function registry(): BridgeRegistry {
  const host = globalThis as typeof globalThis & { [REGISTRY_KEY]?: BridgeRegistry };
  const existing = host[REGISTRY_KEY];
  if (existing) return existing;
  const created: BridgeRegistry = { bridges: new Map(), listeners: new Set() };
  Object.defineProperty(host, REGISTRY_KEY, { value: created, configurable: true, writable: true });
  return created;
}

function notify(): void {
  for (const listener of [...registry().listeners]) {
    try {
      listener();
    } catch {
      // A bridge-registry listener is a fan-out (an SSE pump); a throwing one must not
      // stop the others, and it has no caller to report to.
    }
  }
}

/**
 * Creates the session's host client on the session's own EventBus — the instance the
 * extension's activation was handed. Called when the wrapper is created; released when it
 * closes. The client subscribes to the bus immediately: the cost is two listeners, and the
 * extension's service arms no timers and builds no snapshot while no lease is open, so an
 * open bridge with no panel is nearly free.
 */
export function attachBackgroundTasksBridge(
  sessionId: string,
  cwd: string,
  eventBus: EventBusLike,
): BackgroundTasksBridge {
  const bridges = registry().bridges;
  bridges.get(sessionId)?.client.dispose();
  const client = new BackgroundTaskHostClient(eventBus, {
    // Stable per bridge: the service answers a repeat `subscribe` with the same lease, and a
    // bridge that came back after a hot reload is a new consumer that wants its own.
    clientId: `pi-web:${sessionId}:${String(process.pid)}:${Math.random().toString(36).slice(2, 10)}`,
  });
  const bridge: BackgroundTasksBridge = { sessionId, cwd, client, createdAt: Date.now() };
  bridges.set(sessionId, bridge);
  // The highest change frame this bridge has applied, as (activation, revision).
  //
  // A late `subscribe` answer bypasses the client's own change-frame de-duplication
  // (`isNewBgChangeFrame` gates `onChanges`, not `onCounts`): a lease answer that takes its time
  // and lands after a `changed` frame carrying `running: 1` re-records the pre-start `running: 0`
  // and deletes the running-index entry — the conversation loses its running mark, its sidebar
  // row goes quiet, and (2026-02) the idle valve loses the reason that keeps the wrapper loaded
  // while the task runs. An older fact of the same activation is stale news, not the current state.
  const appliedWatermark = { activationId: "", revision: -1 };
  // The composer's stop control and the sidebar's running mark read the running index, and they
  // are on screen for conversations whose card is closed. So every frame this conversation's own
  // activation pushes is recorded here, listener or no listener: the extension is the source, and
  // pi-desk keeps only the count of what it said is running.
  const applyCounts = (facts: BgActivationFacts, observedAt: number): void => {
    const counts = facts.counts;
    if (facts.activationId === appliedWatermark.activationId && facts.revision < appliedWatermark.revision) return;
    // The watermark only guards what it has seen: a late `subscribe` answer carries the
    // activation's pre-change revision and counts, and with the watermark never written the
    // guard matched nothing, so that answer landed after a `changed` frame carrying
    // `running: 1` and erased the running mark the frame had recorded — the conversation
    // lost its running count at the exact instants the announcer and the idle valve read it.
    if (facts.activationId !== appliedWatermark.activationId) {
      appliedWatermark.activationId = facts.activationId;
      appliedWatermark.revision = facts.revision;
    } else if (facts.revision > appliedWatermark.revision) {
      appliedWatermark.revision = facts.revision;
    }
    recordBackgroundTasksRunning(sessionId, {
      running: counts.running,
      unseenFailed: counts.unseenFailed,
      observedAt,
      // The bridge is the only place the conversation's project is known on this path, and the
      // running index is per conversation: the folder is what lets a folder-wide question be
      // answered. The title row's chip is not one — it reads this conversation's entry — and a
      // sibling's running task is the sidebar's per-row mark.
      cwd: bridge.cwd,
    });
    // A finished task announces nothing on its own. The card is where a finished task is read — the
    // row moves, a failure wears its mark, the log is there — and the conversation's notice waits
    // for the conversation to go quiet, which is the end of what the user asked for. So the
    // settlement only opens the quiet window (task-completion-server.ts).
    if (counts.running === 0) noteBackgroundTasksSettled(sessionId, observedAt);
    // The supervisor is asked by the same frame, for the opposite reason: a run that ended while this
    // conversation's tasks ran owes a supervision check, and the frame that says nothing of the
    // conversation's is running is the moment that check is due (lib/agent-supervisor.ts).
    noteSupervisedBackgroundTasks(sessionId, counts.running);
    // A task that left `running` and settled is news the extension is about to tell: its notice
    // lands in the conversation and, by its default, it asks the agent for a turn about the
    // result. That turn is not the user's task ending, and the app announces a finished run on
    // the desktop, over push and over ntfy — so the session is told which run this is, and the
    // card is left as the one place that says it (background-tasks/completion-gate.ts).
    noteBackgroundTaskSettlement({
      sessionId,
      running: counts.running,
      settled: counts.completed + counts.failed + counts.killed,
      at: observedAt,
    });
    // The reader's "No progress during a Background Task" threshold. A change frame carries counts and a
    // revision and no task data — that is its contract — so the facts the threshold is a rule about (which
    // tasks run, and how much output they have written) are asked of the leased client, on the frame that
    // says there is work outstanding.
    //
    // Two gates, because a task-registry read is a round-trip into a session's extension runtime: a
    // conversation the coordinator does not supervise (a chat, a side chat, a subagent run, an evaluator) has
    // no watch to feed, and a reader who left the threshold at 0 asked for no watch at all.
    if (counts.running > 0 && isSupervisedSession(sessionId) && getSupervisorTimeoutsForTestSync().backgroundTaskNoProgressMs > 0) {
      void readBackgroundTaskWatchFacts(sessionId, counts.running)
        .then((facts) => {
          if (facts) noteSupervisedBackgroundTaskProgress(sessionId, facts);
        })
        .catch((error: unknown) => {
          console.error(`[supervisor] ${sessionId.slice(0, 8)}: the background-task progress watch could not read the task manager:`, error instanceof Error ? error.message : error);
        });
    }
  };
  // The subscribe response carries the registry's counts, so the first thing the app knows about
  // this conversation is what is running in it now — not zero until the next change. Registering
  // the listener is also what takes the lease: the extension publishes only while one is live.
  client.onCounts((facts) => applyCounts(facts, facts.observedAt));
  client.onChanges((frame) => {
    if (frame.kind === "closed") {
      clearBackgroundTasksRunning(sessionId);
      clearBackgroundTaskCompletions(sessionId);
      // The activation is gone, so nothing is outstanding any more: a watch that kept ticking would open an
      // evaluator for a task registry this process can no longer see.
      clearSupervisedBackgroundTaskWatch(sessionId);
      return;
    }
    applyCounts(frame, frame.observedAt);
  });
  scheduleLeaseRetries(sessionId, client);
  notify();
  return bridge;
}

/**
 * A bridge that attached before its session's extensions activated can ask for the lease at
 * the worst moment: the subscribe request lands on a bus whose extension is not answering,
 * times out, and — with no `ready` frame behind it — is never asked again. That bridge is
 * blind for the whole life of the conversation: no counts frames, no running mark, and a
 * completion announcer reading "nothing running" for a conversation whose tasks are running.
 * The bridge retries the eager lease on a bounded backoff until it has one, and the chain
 * stops with the bridge.
 */
const LEASE_RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 15_000, 30_000];

function scheduleLeaseRetries(sessionId: string, client: BackgroundTaskHostClient): void {
  let attempt = 0;
  const step = (): void => {
    if (registry().bridges.get(sessionId)?.client !== client) return;
    if (client.getState().leased) return;
    void client.ensureLease().then(() => {
      if (registry().bridges.get(sessionId)?.client !== client) return;
      if (client.getState().leased) return;
      if (attempt >= LEASE_RETRY_DELAYS_MS.length) return;
      const timer = setTimeout(step, LEASE_RETRY_DELAYS_MS[attempt]);
      attempt += 1;
      timer.unref?.();
    });
  };
  step();
}

/**
 * The direct registry read at the announcer's decision moments.
 *
 * The running index records what the change frames said. A bridge that leased late, a frame
 * that never arrived, a lease answer that landed late — each leaves the cache saying "nothing
 * running" while a task runs, and the announcer must not treat a cache-only verdict as
 * permission to speak a run finished. This read asks the extension, re-records the index as
 * it goes (the chip and the sidebar marks recover with it), and answers the count. It is a
 * snapshot, not a change frame: it never plants a completion and never opens a quiet window —
 * the frames stay the announcer's news channel.
 *
 * null says the read is impossible: no bridge, a closed activation, a timeout. The caller
 * falls back to the cache, and the announcement never blocks on the answer.
 */
export function readBackgroundTaskCountsFresh(sessionId: string): Promise<number | null> {
  const existing = freshCountReads.get(sessionId);
  if (existing) return existing;
  const read = readBackgroundTaskCountsFreshOnce(sessionId).finally(() => {
    if (freshCountReads.get(sessionId) === read) freshCountReads.delete(sessionId);
  });
  freshCountReads.set(sessionId, read);
  return read;
}

async function readBackgroundTaskCountsFreshOnce(sessionId: string): Promise<number | null> {
  const bridge = registry().bridges.get(sessionId);
  if (!bridge) return null;
  const observedAt = Date.now();
  try {
    const result = await bridge.client.list({ limit: 1 });
    recordBackgroundTasksRunning(sessionId, {
      ...result.counts,
      observedAt,
      cwd: bridge.cwd,
    });
    noteSupervisedBackgroundTasks(sessionId, result.counts.running);
    return result.counts.running;
  } catch {
    return null;
  }
}

export function getBackgroundTasksBridge(sessionId: string): BackgroundTasksBridge | undefined {
  return registry().bridges.get(sessionId);
}

export function releaseBackgroundTasksBridge(sessionId: string): boolean {
  const bridges = registry().bridges;
  const bridge = bridges.get(sessionId);
  if (!bridge) return false;
  bridges.delete(sessionId);
  bridge.client.dispose();
  // A conversation the server is not holding has no running tasks: its mark goes with it, so a
  // sidebar row cannot keep wearing a spinner for a conversation that ended.
  clearBackgroundTasksRunning(sessionId);
  clearBackgroundTaskCompletions(sessionId);
  clearSupervisedBackgroundTaskWatch(sessionId);
  // The kept notice is spoken, not destroyed: this release is where a finished conversation's
  // wrapper goes away (idle sweep, memory valve, session delete), and destroying the notice here
  // is the report "the session completed and no notification came" (lib/task-completion-server.ts).
  // A conversation whose tasks are genuinely still running keeps the old rule inside the flush.
  flushHeldCompletion(sessionId);
  notify();
  return true;
}

export function listBackgroundTasksBridges(): BackgroundTasksBridge[] {
  return [...registry().bridges.values()];
}

/** Every bridge of the same project: the tasks of the conversations open in this process. */
export function listBackgroundTasksBridgesForCwd(cwd: string): BackgroundTasksBridge[] {
  return listBackgroundTasksBridges().filter((bridge) => bridge.cwd === cwd);
}

export function releaseAllBackgroundTasksBridges(): number {
  const bridges = [...registry().bridges.keys()];
  for (const sessionId of bridges) releaseBackgroundTasksBridge(sessionId);
  return bridges.length;
}

/** Fires when a bridge is attached or released, so an open panel notices an opened conversation. */
export function subscribeBackgroundTasksBridgeRegistry(listener: () => void): () => void {
  const listeners = registry().listeners;
  listeners.add(listener);
  return () => listeners.delete(listener);
}
