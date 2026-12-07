"use client";

import { useSyncExternalStore } from "react";
import { scheduledApi } from "@/lib/scheduled-tasks/client";
import type { SchedulerOwnerInfo, SchedulerOwnerKind } from "@/lib/scheduled-tasks/client";
import { subscribeAppEvent } from "@/lib/app-events/bus";
import type { ScheduledTaskEvent, ScheduledTaskView } from "@/lib/scheduled-tasks/types";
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
  /** Task ids with a run in progress, from the event stream. */
  runningTaskIds: ReadonlySet<string>;
  /**
   * Task id → the session its run reached, as far as this window has heard (events plus the list).
   * A Send Later prompt is *in* that conversation once its run got there, and the frames that say
   * so arrive on the bus the page already holds — long before the task-list refetch lands. Read by
   * `sendLaterDeliveredTaskIds` so the conversation's waiting card retires with the prompt's bubble.
   */
  runDeliveries: ReadonlyMap<string, string>;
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
let loadId = 0;
/** Raw events, for consumers that act on them (notifications) rather than on the list. */
const eventHandlers = new Set<(event: ScheduledTaskEvent) => void>();
/** Sessions known to be produced by a scheduled run, from events and from each task's latest run. */
const scheduledSessionIds = new Set<string>();

/**
 * Task id → the session its run reached, kept across refetches so the arrival of a prompt never
 * un-becomes known. Bounded: a task is recorded once per run, so this is the running set of the
 * scheduler's history, not a per-run log, and the oldest entries leave first (an old arrival is
 * already carried by the task's own `lastRun`).
 */
const runDeliveries = new Map<string, string>();
const MAX_RUN_DELIVERIES = 200;

/** Remember the session a run reached. True when that is news, so callers re-render only on news. */
function recordDelivery(taskId: string, sessionId: string): boolean {
  if (runDeliveries.get(taskId) === sessionId) return false;
  runDeliveries.delete(taskId);
  runDeliveries.set(taskId, sessionId);
  while (runDeliveries.size > MAX_RUN_DELIVERIES) {
    const oldest = runDeliveries.keys().next();
    if (oldest.done) break;
    runDeliveries.delete(oldest.value);
  }
  return true;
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
function isTargetedTask(taskId: string | undefined): boolean {
  if (!taskId) return false;
  return state.tasks.some((task) => task.id === taskId && Boolean(task.targetSessionId));
}

function setState(next: Partial<ScheduledTasksState>): void {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

export async function refreshScheduledTasks(): Promise<void> {
  const id = ++loadId;
  try {
    const data = await scheduledApi.list();
    if (id !== loadId) return;
    for (const task of data.tasks) {
      // Only the sessions a run made are scheduled-run outputs. A Send Later run names the
      // reader's conversation as its session, and the list is the authority that says so: an
      // event may have recorded that id before the task list was loaded, so this pass both
      // adds and takes away.
      const runSessionId = task.lastRun?.sessionId;
      if (!runSessionId) continue;
      recordDelivery(task.id, runSessionId);
      if (task.targetSessionId) scheduledSessionIds.delete(runSessionId);
      else scheduledSessionIds.add(runSessionId);
    }
    setState({
      tasks: data.tasks,
      loaded: true,
      error: null,
      schedulerOwner: data.scheduler.owner,
      schedulerOwnerInfo: data.scheduler.ownerInfo,
      schedulerOwnerKind: data.scheduler.ownerKind ?? null,
      schedulerOwnerReason: data.scheduler.reason ?? null,
      runDeliveries: new Map(runDeliveries),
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
  if ((event.type === "run_started" || event.type === "run_finished")
    && event.sessionId
    && !isTargetedTask(event.taskId)) {
    scheduledSessionIds.add(event.sessionId);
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
      ...(deliveryRecorded ? { runDeliveries: new Map(runDeliveries) } : {}),
    });
  } else if (event.type === "run_finished") {
    const next = new Set(state.runningTaskIds);
    next.delete(event.taskId);
    setState({
      runningTaskIds: next,
      ...(deliveryRecorded ? { runDeliveries: new Map(runDeliveries) } : {}),
    });
  } else if (deliveryRecorded) {
    setState({ runDeliveries: new Map(runDeliveries) });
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
