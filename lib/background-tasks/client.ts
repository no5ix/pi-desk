/**
 * The background-task surface of the web process: the card's reads, the running counts, the feeds.
 *
 * The registry, the extension's host client, the running index and the completion gate all live in
 * the runtime (`bridges.ts`, `service.ts`, `running-index.ts`): the extension that runs the tasks
 * is activated there, by the sessions that ask for them, and it publishes changes to **one** host
 * client - not to two readers. A web process that read the registry directly would be a second
 * registry, and the card would be reconciling two truths. That is the whole reason this file
 * exists: the names the routes and the sidebar already use, answered over the runtime connection.
 *
 * What is mirrored and what is asked:
 *   - The **running counts** are the client's cache, updated by the runtime's change frames,
 *     because the sidebar reads them for every row and the composer's stop control reads them on
 *     every render. A mirror is a cache; the runtime is the authority.
 *   - A **snapshot, a detail, a log window, an action** is asked of the runtime, which owns the
 *     extension that wrote them. A page that acted on a mirror could stop a task the extension no
 *     longer has.
 *
 * The types come from the modules that own them, imported as types only: they are erased at build,
 * so naming a shape never pulls the runtime's registry into a web bundle, and the shapes cannot
 * drift from the host interface the extension answers.
 */
import {
  listBackgroundTasksRunning as listRunningFromMirror,
  readBackgroundTaskDetail as fetchDetail,
  readBackgroundTaskLogs as fetchLogs,
  readBackgroundTasksSnapshot as fetchSnapshot,
  runBackgroundTasksAction as fetchAction,
  subscribeBackgroundTasksChanges as subscribeChanges,
} from "../runtime-client.ts";

import type { BackgroundTaskHostClient } from "./host-client.ts";
import type { BgHostErrorCode } from "./protocol.ts";
import type {
  BackgroundTasksActionOutcome,
  BackgroundTasksActionPayload,
  BackgroundTasksChange,
  BackgroundTasksSnapshot,
} from "./service.ts";
import type { BackgroundTasksRunningMap } from "./running-index.ts";

export {
  backgroundTasksRunningCount,
  hasBackgroundTasksRunningIn,
  subscribeBackgroundTasksRunning,
  subscribeBackgroundTasksRunningChanges,
} from "../runtime-client.ts";

export type { BackgroundTasksRunningEntry, BackgroundTasksRunningMap } from "./running-index.ts";
export type {
  BackgroundTasksActionOutcome,
  BackgroundTasksActionPayload,
  BackgroundTasksChange,
  BackgroundTasksSnapshot,
} from "./service.ts";

/** The host interface's answer, in the shape the service hands the routes. */
export type BackgroundTaskAnswer<T> = { ok: true; result: T } | { ok: false; code: BgHostErrorCode; message: string };
export type BackgroundTaskDetailResult = BackgroundTaskAnswer<Awaited<ReturnType<BackgroundTaskHostClient["detail"]>>>;
export type BackgroundTaskLogsResult = BackgroundTaskAnswer<Awaited<ReturnType<BackgroundTaskHostClient["logs"]>>>;

/**
 * This conversation's task snapshot.
 *
 * The runtime reads it from the extension's registry for this conversation (the extension's page
 * size and per-activation cursors travel unchanged), and says why it is unavailable when the
 * extension is not installed, not activated, or its activation has ended. Nothing here is cached: a
 * page that shows a stale task list is worse than one that shows nothing.
 */
export async function readBackgroundTasksSnapshot(
  sessionId: string,
  options: { limit?: number; cursors?: Record<string, string> } = {},
): Promise<BackgroundTasksSnapshot> {
  return fetchSnapshot(sessionId, options) as Promise<BackgroundTasksSnapshot>;
}

export async function readBackgroundTaskDetail(sessionId: string, taskId: string): Promise<BackgroundTaskDetailResult> {
  return fetchDetail(sessionId, taskId) as Promise<BackgroundTaskDetailResult>;
}

/** One bounded log window, with the exact byte range the extension reported. */
export async function readBackgroundTaskLogs(
  sessionId: string,
  taskId: string,
  options: { maxBytes?: number; tail?: boolean } = {},
): Promise<BackgroundTaskLogsResult> {
  return fetchLogs(sessionId, taskId, options) as Promise<BackgroundTaskLogsResult>;
}

/** `stop`, `stop-all`, `rerun`, `mark-seen`. The answer is the extension's, code included. */
export async function runBackgroundTasksAction(
  sessionId: string,
  payload: BackgroundTasksActionPayload,
): Promise<BackgroundTasksActionOutcome> {
  return fetchAction(sessionId, payload as unknown as Record<string, unknown>) as Promise<BackgroundTasksActionOutcome>;
}

/**
 * The change feed for one conversation: an invalidation, not data.
 *
 * The runtime takes the extension's subscription (the extension publishes at most one coalesced
 * frame per 100 ms, and only while a lease is live - and the lease lives where the extension is
 * activated) and forwards the frames. A page's open stream is the reason the feed is taken.
 */
export function subscribeBackgroundTasksChanges(sessionId: string, listener: (change: BackgroundTasksChange) => void): () => void {
  return subscribeChanges(sessionId, (change) => listener(change as BackgroundTasksChange));
}

/** Which conversations have tasks running, from this process's mirror of the runtime's index. */
export function listBackgroundTasksRunning(): BackgroundTasksRunningMap {
  return listRunningFromMirror() as unknown as BackgroundTasksRunningMap;
}
