"use client";

import { useSyncExternalStore } from "react";
import { scheduledApi } from "@/lib/scheduled-tasks/client";
import type { SchedulerOwnerInfo, SchedulerOwnerKind } from "@/lib/scheduled-tasks/client";
import { subscribeAppEvent } from "@/lib/app-events/bus";
import { nextRunningPollDelayMs, reconcileRunningTaskIds, runningPollNeeded, runningTaskIdsFromList } from "@/lib/scheduled-tasks/running-state";
import type { ScheduledTaskEvent, ScheduledTaskView } from "@/lib/scheduled-tasks/types";
import { ScheduledTaskTargetRegistry } from "@/lib/scheduled-tasks/session-classification";
import { errorMessage } from "@/lib/errors";

export interface ScheduledTasksState {
  tasks: ScheduledTaskView[];
  loaded: boolean;
  error: string | null;
  /** False when another process holds the scheduler lease and this one will not fire tasks. */
  schedulerOwner: boolean | null;
  /** Diagnostic metadata for the process holding the scheduler lease. */
  schedulerOwnerInfo: SchedulerOwnerInfo | null;
  /**
   * Which process fires the tasks: the Pi SDK runtime (the normal case, and the reason tasks fire
   * with the web server closed) or this web process as the fallback. The page's sentence differs.
   */
  schedulerOwnerKind: SchedulerOwnerKind | null;
  /** Why the fallback owns it (`runtime-absent`, `runtime-unsupported`, `owner-mode-web`, ...). */
  schedulerOwnerReason: string | null;
  /**
   * Task ids with a run in progress: learned from the event stream, reconciled against the task
   * list on every answer. The list is the authority, so a lost frame cannot keep a finished task badged.
   */
  runningTaskIds: ReadonlySet<string>;
  /**
   * Task id → the sessions its runs reached, as far as this window has heard (events plus the list).
   * A Send Later prompt is *in* that conversation once its run got there, and the frames that say
   * so arrive on the bus the page already holds — long before the task-list refetch lands. Read by
   * `sendLaterDeliveredTaskIds` so the conversation's waiting card retires with the prompt's bubble.
   * A task's sessions accumulate: a skipped slot or a failed re-run after a delivery names no
   * session and must not take the arrival back.
   */
  runDeliveries: ReadonlyMap<string, readonly string[]>;
}

const INITIAL: ScheduledTasksState = {
  tasks: [],
  loaded: false,
  error: null,
  schedulerOwner: null,
  schedulerOwnerInfo: null,
  schedulerOwnerKind: null,
  schedulerOwnerReason: null,
  runningTaskIds: new Set(),
  runDeliveries: new Map(),
};

/**
 * One store shared by the sidebar badge and the Scheduled view. Its stream only says
 * that something changed, so the list is refetched (debounced) rather than patched from
 * event payloads. The frames arrive on the browser's one shared app-events stream
 * (lib/app-events/bus.ts), whose tabs elect a leader: this store costs the page no
 * connection of its own.
 */
let state = INITIAL;
const listeners = new Set<() => void>();
let stopStream: (() => void) | null = null;
let refetchTimer: ReturnType<typeof setTimeout> | null = null;
/**
 * The store's own re-read while a run is in flight, and how many re-reads it has taken since one
 * was first believed. The frames are what normally ask for a re-read, and a run that ends with its
 * `run_finished` frame lost leaves nothing to ask — so both halves of the badge (the live set and
 * the list's own `lastRun`) stay as stale as the answer they came from, and the finished task sits
 * badged `Running` until some unrelated frame happens to land. `nextRunningPollDelayMs` is the whole
 * decision: fast while a run is close to its end, bounded so a long run is not hammered.
 */
let runningPollTimer: ReturnType<typeof setTimeout> | null = null;
let runningPolls = 0;
let loadId = 0;
/** Raw events, for consumers that act on them (notifications) rather than on the list. */
const eventHandlers = new Set<(event: ScheduledTaskEvent) => void>();
/** Sessions known to be produced by a scheduled run, from events and from each task's latest run. */
const scheduledSessionIds = new Set<string>();
/** Authoritative task routing metadata, independent of the asynchronously refreshed task list. */
const taskTargets = new ScheduledTaskTargetRegistry();

/**
 * Task id → the sessions its runs reached, kept across refetches so an arrival never un-becomes
 * known. Bounded twice: the newest sessions per task, and the newest tasks (a task's arrival older
 * than that is already carried by the list's own `deliveredSessionIds`).
 */
const runDeliveries = new Map<string, Set<string>>();
const MAX_DELIVERING_TASKS = 200;
const MAX_DELIVERED_SESSIONS_PER_TASK = 8;

/** Remember that this task's prompt reached that session. True when that is news, so callers re-render only on news. */
function recordDelivery(taskId: string, sessionId: string): boolean {
  const sessions = runDeliveries.get(taskId) ?? new Set<string>();
  if (sessions.has(sessionId)) return false;
  sessions.add(sessionId);
  while (sessions.size > MAX_DELIVERED_SESSIONS_PER_TASK) {
    const oldest = sessions.keys().next();
    if (oldest.done) break;
    sessions.delete(oldest.value);
  }
  // Re-set so the task is the newest entry: eviction reads the map's insertion order.
  runDeliveries.delete(taskId);
  runDeliveries.set(taskId, sessions);
  while (runDeliveries.size > MAX_DELIVERING_TASKS) {
    const oldestTask = runDeliveries.keys().next();
    if (oldestTask.done) break;
    runDeliveries.delete(oldestTask.value);
  }
  return true;
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  return JSON.stringify(a) === JSON.stringify(b);
}

function setIdsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

function deliveriesEqual(
  a: ReadonlyMap<string, readonly string[]>,
  b: ReadonlyMap<string, readonly string[]>,
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [taskId, sessions] of a) {
    const other = b.get(taskId);
    if (!other || other.length !== sessions.length) return false;
    for (let i = 0; i < sessions.length; i++) if (other[i] !== sessions[i]) return false;
  }
  return true;
}

/** The store's snapshot shape: fresh map, fresh arrays, so `useSyncExternalStore` sees a real change. */
function snapshotDeliveries(): ReadonlyMap<string, readonly string[]> {
  const copy = new Map<string, readonly string[]>();
  for (const [taskId, sessions] of runDeliveries) copy.set(taskId, [...sessions]);
  return copy;
}

/** A run frame: the three that name the session the run reached, and so where its prompt landed. */
type ScheduledRunFrame = Extract<ScheduledTaskEvent, { type: "run_started" | "run_attention" | "run_finished" }>;

function isRunFrame(event: ScheduledTaskEvent): event is ScheduledRunFrame {
  return event.type === "run_started" || event.type === "run_attention" || event.type === "run_finished";
}

/**
 * Whether the task behind a run prompts a conversation of the reader's own (Send Later).
 * Such a run's session is that conversation, not an output of the run: counting it here would
 * mute the conversation's own finished-run notification for as long as the tab lives.
 */
// Session classification lives in lib/scheduled-tasks/session-classification.ts so
// event-before-list ordering can be tested independently of the React external store.

/** Apply newly learned task routing metadata to run frames observed before the metadata arrived. */
function reconcileObservedTaskSessions(taskId: string): void {
  const classification = taskTargets.classify(taskId);
  if (classification === "unknown") return;
  for (const sessionId of runDeliveries.get(taskId) ?? []) {
    if (classification === "targeted") scheduledSessionIds.delete(sessionId);
    else scheduledSessionIds.add(sessionId);
  }
}

function setState(next: Partial<ScheduledTasksState>): void {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
  syncRunningPoll();
}

/** Arm or drop the in-flight re-read. Called on every state change, so the answer is always current. */
function syncRunningPoll(): void {
  const delay = nextRunningPollDelayMs({ tasks: state.tasks, running: state.runningTaskIds, polls: runningPolls });
  if (delay === null) {
    if (runningPollTimer) {
      clearTimeout(runningPollTimer);
      runningPollTimer = null;
    }
    // The count belongs to one run, not to the tab: it starts again with the next run.
    if (!runningPollNeeded(state.tasks, state.runningTaskIds)) runningPolls = 0;
    return;
  }
  if (runningPollTimer) return;
  runningPollTimer = setTimeout(() => {
    runningPollTimer = null;
    runningPolls += 1;
    void refreshScheduledTasks();
  }, delay);
}

/** Publish a mutation's answer immediately, without waiting for the next list round trip.
 * Invalidate reads that began before the mutation so an older list cannot erase the new row. */
/** Remove a task from the shared snapshot immediately after the server confirms deletion.
 * Invalidate every list read already in flight: an older response must not resurrect the card. */
export function removeScheduledTask(taskId: string): void {
  if (!taskId) return;
  loadId += 1;
  const tasks = state.tasks.filter((task) => task.id !== taskId);
  if (tasks.length !== state.tasks.length) setState({ tasks });
}

/** Publish a mutation's answer immediately, without waiting for the next list round trip.
 * Invalidate reads that began before the mutation so an older list cannot erase the new row. */
export function upsertScheduledTask(task: ScheduledTaskView): void {
  if (!task || typeof task.id !== "string") return;
  loadId += 1;
  const tasks = state.tasks.some((current) => current.id === task.id)
    ? state.tasks.map((current) => current.id === task.id ? task : current)
    : [...state.tasks, task];
  taskTargets.register(task.id, task.targetSessionId);
  reconcileObservedTaskSessions(task.id);
  setState({ tasks });
}

export async function refreshScheduledTasks(): Promise<void> {
  const id = ++loadId;
  // The running set as it stood when this request began. An answer about a task read before its
  // run started cannot retire that run, so this snapshot is what the reconciliation compares against.
  const askedRunning = new Set(state.runningTaskIds);
  try {
    const data = await scheduledApi.list();
    if (id !== loadId) return;
    // A complete list response is the durable source of task routing metadata. Rebuild the
    // registry on every successful refresh so reconnects recover associations without relying
    // on the React task-list snapshot for event classification.
    taskTargets.replace(data.tasks);
    for (const task of data.tasks) {
      // Only the sessions a run made are scheduled-run outputs. A Send Later run names the
      // reader's conversation as its session, and the list is the authority that says so: an
      // event may have recorded that id before the task list was loaded, so this pass both
      // adds and takes away.
      const runSessionId = task.lastRun?.sessionId;
      // Every session the task's runs reached is an arrival, not just the newest run's: the
      // chat's waiting card asks "did this prompt get here", and a skipped slot or a failed
      // re-run that landed after the delivery must not answer that with "no".
      for (const sessionId of task.deliveredSessionIds ?? (runSessionId ? [runSessionId] : [])) {
        recordDelivery(task.id, sessionId);
      }
      // A runtime event can beat the task-list refresh. Reconcile every session this
      // window observed for the task, not only lastRun: the task list is the authority on
      // whether those sessions are outputs or existing conversations targeted by Send Later.
      const observedSessionIds = new Set<string>([
        ...(runDeliveries.get(task.id) ?? []),
        ...(task.deliveredSessionIds ?? []),
        ...(runSessionId ? [runSessionId] : []),
      ]);
      for (const sessionId of observedSessionIds) {
        if (taskTargets.classify(task.id) === "targeted") scheduledSessionIds.delete(sessionId);
        else scheduledSessionIds.add(sessionId);
      }
    }
    // The list is the authority on which tasks have a run in progress: a task's newest run record
    // carries the server's own state. The frames are faster, but they are lossy (a reconnect, a
    // slept tab, a frame the stream's backlog dropped, a web process restarted mid-run), and a set
    // built from frames alone keeps an id whose `run_finished` never arrived — a finished task badged
    // `Running` for the life of the tab. Reconciled here, one lost frame is survivable.
    const runningTaskIds = reconcileRunningTaskIds({
      askedRunning,
      liveRunning: state.runningTaskIds,
      serverRunning: runningTaskIdsFromList(data.tasks),
    });
    const runDeliveries = snapshotDeliveries();
    // The runtime's scheduler beats frames on its own cycle, and every frame refetches
    // the list. When the answer is the same, the state must stay the same object too:
    // a fresh identity per beat re-renders every subscriber — the chat page, the
    // sidebar's rows, the Scheduled page — twice a second, and a 220 ms card fold
    // collides with a whole-page commit (the measured fold jitter on a phone).
    if (
      state.loaded &&
      state.error === null &&
      sameJson(state.tasks, data.tasks) &&
      setIdsEqual(state.runningTaskIds, runningTaskIds) &&
      deliveriesEqual(state.runDeliveries, runDeliveries) &&
      state.schedulerOwner === data.scheduler.owner &&
      sameJson(state.schedulerOwnerInfo, data.scheduler.ownerInfo) &&
      state.schedulerOwnerKind === (data.scheduler.ownerKind ?? null) &&
      state.schedulerOwnerReason === (data.scheduler.reason ?? null)
    ) {
      return;
    }
    setState({
      tasks: data.tasks,
      loaded: true,
      error: null,
      runningTaskIds,
      schedulerOwner: data.scheduler.owner,
      schedulerOwnerInfo: data.scheduler.ownerInfo,
      schedulerOwnerKind: data.scheduler.ownerKind ?? null,
      schedulerOwnerReason: data.scheduler.reason ?? null,
      runDeliveries,
    });
  } catch (error) {
    if (id !== loadId) return;
    setState({ loaded: true, error: errorMessage(error) });
  }
}

function scheduleRefetch(): void {
  if (refetchTimer) return;
  refetchTimer = setTimeout(() => {
    refetchTimer = null;
    void refreshScheduledTasks();
  }, 150);
}

function handleEvent(event: ScheduledTaskEvent): void {
  if (event.type === "task_changed" && Object.prototype.hasOwnProperty.call(event, "targetSessionId")) {
    // The create/update event carries the target so connected tabs register it immediately,
    // before the debounced task-list round trip. Invalidate reads that began before this event.
    taskTargets.register(event.taskId, event.targetSessionId, event.isSendLater === true);
    loadId += 1;
    reconcileObservedTaskSessions(event.taskId);
  }
  if ((event.type === "run_started" || event.type === "run_finished") && event.sessionId) {
    // Do not treat a missing task as an ordinary Scheduled task. On a cold tab, or when
    // another tab created the Send Later task, run_started can arrive before the first list
    // response. Unknown is deliberately deferred until refreshScheduledTasks can classify it.
    const classification = taskTargets.classify(event.taskId);
    if (classification === "scheduled") scheduledSessionIds.add(event.sessionId);
    else if (classification === "targeted") scheduledSessionIds.delete(event.sessionId);
  }
  for (const handler of eventHandlers) {
    try { handler(event); } catch { /* one consumer failing must not starve the others */ }
  }
  // The run reached a session, so its prompt is in that conversation from now on: recorded here,
  // on the frame the page is already being sent, because the list refetch underneath this is a
  // debounce plus a round trip and the chat's waiting card must not outlive the prompt.
  const deliveryRecorded = isRunFrame(event) && event.sessionId
    ? recordDelivery(event.taskId, event.sessionId)
    : false;
  if (event.type === "scheduler_owner") {
    setState({ schedulerOwner: event.owner });
    return;
  }
  if (event.type === "run_started") {
    setState({
      runningTaskIds: new Set([...state.runningTaskIds, event.taskId]),
      ...(deliveryRecorded ? { runDeliveries: snapshotDeliveries() } : {}),
    });
  } else if (event.type === "run_finished") {
    const next = new Set(state.runningTaskIds);
    next.delete(event.taskId);
    setState({
      runningTaskIds: next,
      ...(deliveryRecorded ? { runDeliveries: snapshotDeliveries() } : {}),
    });
  } else if (deliveryRecorded) {
    setState({ runDeliveries: snapshotDeliveries() });
  }
  scheduleRefetch();
}

function connect(): void {
  if (stopStream) return;
  // The scheduled topic rides the browser's one shared app-events stream
  // (lib/app-events/bus.ts): the tabs of a browser share the connection, and a
  // reconnect re-reads the list, exactly as the stream that ran on its own did.
  stopStream = subscribeAppEvent("scheduled", {
    onEvent: (frame) => handleEvent(frame as unknown as ScheduledTaskEvent),
    onOpen: () => { void refreshScheduledTasks(); },
  });
}

function disconnect(): void {
  stopStream?.();
  stopStream = null;
  if (refetchTimer) clearTimeout(refetchTimer);
  refetchTimer = null;
  if (runningPollTimer) clearTimeout(runningPollTimer);
  runningPollTimer = null;
  runningPolls = 0;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    connect();
    void refreshScheduledTasks();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) disconnect();
  };
}

/** Listen to every event. The stream must be held open separately; see retainScheduledTaskStream(). */
export function onScheduledTaskEvent(handler: (event: ScheduledTaskEvent) => void): () => void {
  eventHandlers.add(handler);
  return () => { eventHandlers.delete(handler); };
}

/** Keep the event stream open without subscribing to list state. Returns the release function. */
export function retainScheduledTaskStream(): () => void {
  return subscribe(() => undefined);
}

/** Whether a session is the output of a scheduled run, as far as this window has heard. */
export function isScheduledRunSession(sessionId: string): boolean {
  return scheduledSessionIds.has(sessionId);
}

const getSnapshot = () => state;
const getServerSnapshot = () => INITIAL;

export function useScheduledTasks(): ScheduledTasksState {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/** Totals for the sidebar row. */
export function summarizeScheduledTasks(tasks: readonly ScheduledTaskView[], running: ReadonlySet<string>) {
  return {
    unread: tasks.reduce((total, task) => total + task.unreadRuns, 0),
    // Events only cover runs this window saw start; a run begun before it opened shows on the task.
    running: running.size > 0 || tasks.some((task) => task.lastRun?.status === "running"),
    attention: tasks.some((task) => Boolean(task.autoPausedReason)),
  };
}
