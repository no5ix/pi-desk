/**
 * The sidebar's rows for a Send Later prompt its conversation has not answered yet.
 *
 * A Send Later sent from the new-session page creates the conversation first — a prompt can
 * only be scheduled into a session that exists (`hooks/useAgentSession.ts` `handleSendLater`) —
 * and then waits. pi writes the session file the moment the conversation is created (header,
 * reservation settings, model entries — no prompt), so the scan lists it as an empty
 * `(no messages)` row. `titleSendLaterSessions` names that row by the send, on the same label
 * rule the synthetic row uses, so the sidebar reads the same from the page that scheduled the
 * send, from a click on the row, and from a fresh web page.
 *
 * The synthetic row (`sendLaterSidebarRows`) is for the send whose conversation has no row of
 * its own at all: a Scheduled-page send that names no conversation, or a conversation whose
 * file is gone. It is a `SessionInfo` shaped for the sidebar's own grouping, folds and
 * ordering, carrying `sendLater` so the row draws a clock, the moment it waits for, and no
 * disk-backed menu. It is never a session record, so the sidebar's disk rules (rename, delete,
 * pin, the file reveal, the prefetch) leave it alone. Its click opens the **conversation** the
 * prompt waits in — the chat is where the reader reads the prompt as the dashed waiting bubble
 * and keeps working — and falls back to the task on the Scheduled page only when that
 * conversation cannot be opened at all. It leaves on its own when the conversation gains a row
 * of its own (the file exists — pi writes it at creation, and `titleSendLaterSessions` titles
 * the empty one) or the task is cancelled — the same rule the chat's waiting card reads, so the
 * two never disagree.
 */

import { isSendLaterTask, sendLaterMomentMs, sendLaterPromptArrived } from "./send-later";
import type { ScheduledTaskView } from "./scheduled-tasks/types";
import type { SessionInfo } from "./types";

/** The name `sendLaterTaskName` gives every Send Later task, and the separator inside it. */
const SEND_LATER_NAME_PREFIX = "Send later · ";
const NAME_PART_SEPARATOR = " · ";

/**
 * The id of a sidebar row that stands for a scheduled prompt rather than a session. It is
 * namespaced so the row can never be read, prefetched, renamed or deleted as a session file, and
 * so no real session id can ever collide with it. The conversation to open is carried separately,
 * as `sendLater.sessionId`.
 */
export function sendLaterRowId(taskId: string): string {
  return `send-later:${taskId}`;
}

/** The task a sidebar row stands for, or null for an ordinary conversation row. */
export function sendLaterTaskIdOfRow(session: Pick<SessionInfo, "sendLater">): string | null {
  return session.sendLater?.taskId ?? null;
}

/**
 * The label the reader recognises: the conversation the prompt belongs to, which is what
 * `sendLaterTaskName` put into the task's name after its own moment. A task with no label in
 * its name (an older send, a renamed one) falls back to the prompt's first words, which is
 * what the row showed before the conversation had a name of its own.
 */
export function sendLaterRowTitle(task: ScheduledTaskView): string {
  const name = (task.name ?? "").trim();
  if (name.startsWith(SEND_LATER_NAME_PREFIX)) {
    // `Send later · <moment> · <conversation>`: the moment is the send's own stamp, so the
    // conversation is everything after it. The stamp carries no separator of its own —
    // `sendLaterTaskName` replaces the `/` and `,` it would be built from.
    const label = name
      .slice(SEND_LATER_NAME_PREFIX.length)
      .split(NAME_PART_SEPARATOR)
      .slice(1)
      .join(NAME_PART_SEPARATOR)
      .trim();
    if (label) return label;
  }
  const prompt = (task.prompt ?? "").replace(/\s+/g, " ").trim();
  return prompt.slice(0, 48);
}

/**
 * The project fields a row needs to land in the group the prompt will run in.
 *
 * The task names a folder, not a project: a worktree's cwd belongs to its repo's group, and
 * the sidebar groups on `projectRoot`. A session already listed in that same folder carries
 * the answer the server computed; without one the row falls back to the cwd, which is what
 * `groupByProject` does for a session whose root was never attached.
 */
function projectFieldsOf(sessions: readonly SessionInfo[], cwd: string) {
  const twin = sessions.find((session) => session.cwd === cwd);
  return {
    ...(twin?.projectRoot ? { projectRoot: twin.projectRoot } : {}),
    ...(twin?.projectKey ? { projectKey: twin.projectKey } : {}),
    ...(twin?.worktreeBranch ? { worktreeBranch: twin.worktreeBranch } : {}),
    ...(twin?.branch ? { branch: twin.branch } : {}),
    ...(twin?.isWorktree !== undefined ? { isWorktree: twin.isWorktree } : {}),
  };
}

/** One waiting Send Later, as the row the sidebar lists in its conversation's project. */
function sendLaterRow(
  task: ScheduledTaskView,
  sessions: readonly SessionInfo[],
  atMs: number,
  isChatCwd: (cwd: string) => boolean,
): SessionInfo {
  const when = new Date(atMs).toISOString();
  const title = sendLaterRowTitle(task);
  return {
    id: sendLaterRowId(task.id),
    // No file: the conversation this prompt waits in has not been written yet.
    path: "",
    cwd: task.cwd,
    // Identity comes from the same server-supplied signal the sidebar uses for every row; the
    // browser never derives the hidden chat path, so a chat folder the sidebar has never seen
    // reads as a folder here exactly as it reads as one in the sidebar's own project pick.
    workspaceKind: isChatCwd(task.cwd) ? "chat" : "project",
    created: when,
    // The moment leads the row's sort, so a send that is about to land sits at the top of its
    // project the way a conversation with fresh activity does.
    modified: when,
    messageCount: 0,
    firstMessage: title,
    // Nothing disk-backed is available for it: the sidebar hides rename, delete, pin, the
    // file reveal and the row's whole action menu behind this flag.
    transient: true,
    ...projectFieldsOf(sessions, task.cwd),
    // The conversation this prompt waits in. The row's click opens it, so the reader lands in the
    // chat (where the waiting prompt reads as the dashed bubble) exactly as they do in a
    // conversation that already has a file; a Scheduled-page send names no conversation, and the
    // shell takes that as "open the task".
    sendLater: { taskId: task.id, atMs, paused: task.enabled === false, sessionId: task.targetSessionId ?? null },
  };
}

/** One conversation's waiting Send Later prompt, as its own sidebar row wears it. */
export interface SendLaterSessionMark {
  /** The soonest waiting prompt's task — the one the row's tooltip names. */
  taskId: string;
  /** That prompt's moment, epoch ms. */
  atMs: number;
  /** The task is switched off: the prompt waits for the reader to switch it back on. */
  paused: boolean;
  /** How many prompts this conversation waits for. The row marks the wait once, not N times. */
  count: number;
}

/**
 * `{ sessionId: mark }` for the conversations with a Send Later prompt still waiting in them.
 *
 * A Send Later prompt is not in the session file: it is a `Once` task pointed at the conversation
 * (`ScheduledTask.targetSessionId`), and the sidebar lists conversations from disk. So the wait is
 * derived from the task list, by the chat's own rule for what still counts as waiting —
 * {@link sendLaterPromptArrived} (the run's record says the prompt landed here) and the
 * window's live `runDeliveries` (the scheduler's frame carried this session before the list
 * refetched). A prompt that has arrived reads as a prompt, not as a wait; a paused one still
 * waits, and the mark says so.
 *
 * The conversations with no row of their own are not here — {@link sendLaterSidebarRows} makes a
 * synthetic row for those, and that row is the send itself. This map is the other half: the row of
 * a real conversation that is holding a prompt for later.
 */
export function sendLaterSessionMarks(
  tasks: readonly ScheduledTaskView[],
  deliveries: ReadonlyMap<string, readonly string[]> = new Map(),
): Map<string, SendLaterSessionMark> {
  const delivered = new Set<string>();
  for (const [taskId, sessions] of deliveries) {
    for (const sessionId of sessions) delivered.add(`${taskId}\u0000${sessionId}`);
  }
  const marks = new Map<string, SendLaterSessionMark>();
  for (const task of tasks) {
    const sessionId = task.targetSessionId;
    if (!sessionId || !isSendLaterTask(task)) continue;
    const atMs = sendLaterMomentMs(task);
    if (atMs === null) continue;
    const deliveryKey = `${task.id}\u0000${sessionId}`;
    // Keep the conversation's established title while its scheduled prompt is starting.
    // The run_started frame arrives before the refreshed task list; dropping this mark in
    // that gap makes the original empty session row lose its Send Later title.
    const runInProgress = task.lastRun?.status === "running" || (!task.lastRun && delivered.has(deliveryKey));
    if (!runInProgress && (sendLaterPromptArrived(task, sessionId) || delivered.has(deliveryKey))) continue;
    const current = marks.get(sessionId);
    if (!current) {
      marks.set(sessionId, { taskId: task.id, atMs, paused: task.enabled === false, count: 1 });
      continue;
    }
    current.count += 1;
    if (atMs < current.atMs) {
      current.taskId = task.id;
      current.atMs = atMs;
      current.paused = task.enabled === false;
    }
  }
  return marks;
}

/**
 * The sidebar rows for the Send Later prompts this window is waiting on.
 *
 * A prompt gets a row while it is genuinely waiting and its conversation is not listed:
 *
 * - Only Send Later tasks. A cron task is a job of the Scheduled page, not a conversation the
 *   reader is holding, and its runs live under Scheduled (the sidebar hides `relation.kind ===
 *   "scheduled"` sessions for the same reason).
 * - No run record. A run — landed, failed, skipped — means the words are in a conversation with
 *   a file, and that row is where they read; a second row for the same prompt is a duplicate.
 * - No run in flight, and the prompt has not already arrived. The task list's `lastRun` lands
 *   only on the store's debounced refetch, while the conversation's own row appears the moment
 *   the run starts — so the synthetic row would shadow the starting conversation for exactly the
 *   window that reads as a duplicated session. The store's live frames retire it on the tick they
 *   arrive: the task is in `runningTaskIds`, or a session is recorded for it in `deliveries` (the
 *   `run_started` frame's arrival — the rule the chat's waiting card and {@link
 *   sendLaterSessionMarks} already read, so the row, the mark and the card never disagree).
 * - The conversation is not in the list. pi writes the session file when a conversation is
 *   created, so the target of a new-session Send Later is listed the moment the send is
 *   accepted, and its own row is the row — titled by `titleSendLaterSessions` for as long as
 *   its file carries no prompt — while this synthetic one would shadow it. What reaches this
 *   row is the send whose conversation has no listing at all: the Scheduled page's own task
 *   (it names no conversation), and a conversation whose file the reader deleted.
 * - A paused task keeps its row: the prompt still waits, and the row is where the reader can
 *   see that it will not send until they switch it back on.
 */
export function sendLaterSidebarRows(
  tasks: readonly ScheduledTaskView[],
  sessions: readonly SessionInfo[],
  options: {
    isChatCwd?: (cwd: string) => boolean;
    runningTaskIds?: ReadonlySet<string>;
    deliveries?: ReadonlyMap<string, readonly string[]>;
  } = {},
): SessionInfo[] {
  const isChatCwd = options.isChatCwd ?? (() => false);
  const runningTaskIds = options.runningTaskIds;
  const deliveries = options.deliveries;
  const listed = new Set<string>();
  for (const session of sessions) listed.add(session.id);
  const rows: SessionInfo[] = [];
  for (const task of tasks) {
    if (!isSendLaterTask(task)) continue;
    if (task.lastRun) continue;
    // The run is in flight, or its prompt has reached a conversation: that conversation's own
    // row is on screen (or lands with the scan), and this row shadowing it is the duplicate.
    if (runningTaskIds?.has(task.id)) continue;
    const reached = deliveries?.get(task.id);
    if (reached && reached.length > 0) continue;
    const atMs = sendLaterMomentMs(task);
    if (atMs === null) continue;
    if (task.targetSessionId && listed.has(task.targetSessionId)) continue;
    rows.push(sendLaterRow(task, sessions, atMs, isChatCwd));
  }
  return rows.sort((a, b) => b.modified.localeCompare(a.modified));
}

/**
 * The rows of conversations that are **holding** a Send Later prompt, with the send's name.
 *
 * A Send Later sent from the new-session page creates its conversation first, and pi writes the
 * session file the moment the conversation opens — a header and the settings entries, no prompt.
 * The scanner lists that file with no first message, so the sidebar row reads `(no messages)`
 * for a conversation the reader has already given words to; the send's label is in the task.
 * The row of a conversation the run has not answered yet is named by the prompt waiting in it,
 * the same label {@link sendLaterRowTitle} gives the synthetic row, so the row reads the same
 * from every angle: the page that scheduled the send, a click on the row, a fresh web page.
 *
 * Only a row with nothing of its own is titled: a conversation with a name, with a first prompt,
 * or with the delivered prompt in its file is already named by what the reader wrote. A task
 * with a run record is left out on the same rule the synthetic row uses — the words landed in a
 * conversation that has its own rows, and a run that failed leaves no prompt to name an empty
 * file with.
 */
export function titleSendLaterSessions(
  sessions: readonly SessionInfo[],
  tasks: readonly ScheduledTaskView[],
  marks: ReadonlyMap<string, SendLaterSessionMark>,
): SessionInfo[] {
  if (marks.size === 0) return sessions as SessionInfo[];
  const taskById = new Map<string, ScheduledTaskView>();
  for (const task of tasks) taskById.set(task.id, task);
  let changed = false;
  const titled = sessions.map((session) => {
    const mark = marks.get(session.id);
    if (!mark) return session;
    if (session.name) return session;
    const first = (session.firstMessage ?? "").trim();
    if (session.messageCount > 0 || (first && first !== "(no messages)")) return session;
    const task = taskById.get(mark.taskId);
    // Keep the Send Later title on the empty conversation while its prompt is running.
    // Once the run settles, the transcript supplies the real first message.
    if (!task || (task.lastRun && task.lastRun.status !== "running")) return session;
    const title = sendLaterRowTitle(task);
    if (!title) return session;
    changed = true;
    return { ...session, firstMessage: title };
  });
  return changed ? titled : (sessions as SessionInfo[]);
}

