/**
 * The running feed, turned into the numbers the app's controls wear.
 *
 * The server's running index is per conversation (`lib/background-tasks/running-index.ts`), and
 * the frame that carries it is the whole map. The controls ask different questions:
 *
 * - A sidebar row asks about **its own** conversation, so it needs the per-conversation number.
 * - The title row's chip belongs to the **conversation** the header is showing, because the card
 *   it opens answers for one conversation (`app/api/background-tasks` takes a session id). The
 *   folder sum below is kept for a control that asks the folder-wide question; worn by the chip it
 *   was a number nobody could check — a breathing `1` above a card that said "No background
 *   tasks", and a chip on the fresh composer for work that conversation had none of.
 *
 * Pure, because the sum is the whole rule and it is worth being able to state it in a test.
 */

/** What the extensions report per conversation: running tasks and unacknowledged failures. */
export interface BackgroundTasksRunningCounts {
  running: number;
  unseenFailed: number;
  /** The project the conversation belongs to, as the bridge reported it. Null = in no project. */
  cwd: string | null;
}

/** The wire's entry: what one conversation's extension published. */
export interface BackgroundTasksRunningWireEntry {
  running?: number | null;
  unseenFailed?: number | null;
  cwd?: string | null;
}

/**
 * The frame's map, as the app's numbers.
 *
 * A conversation with nothing to report is dropped: an entry is news, and an entry that means
 * nothing would give a row a mark and the chip a reason to show. A count that is not a number
 * reads as zero, never as `NaN` — the chip's number goes into the DOM.
 */
export function runningCountsFromSessions(
  sessions: Record<string, BackgroundTasksRunningWireEntry> | null | undefined,
): Record<string, BackgroundTasksRunningCounts> {
  const counts: Record<string, BackgroundTasksRunningCounts> = {};
  for (const [sessionId, entry] of Object.entries(sessions ?? {})) {
    const running = Number(entry?.running ?? 0) || 0;
    const unseenFailed = Number(entry?.unseenFailed ?? 0) || 0;
    if (running > 0 || unseenFailed > 0) {
      counts[sessionId] = { running, unseenFailed, cwd: typeof entry?.cwd === "string" ? entry.cwd : null };
    }
  }
  return counts;
}

/** The sidebar's rows: `{ sessionId: runningCount }`, only for conversations with news. */
export function runningBySession(counts: Record<string, BackgroundTasksRunningCounts>): Record<string, number> {
  return Object.fromEntries(Object.entries(counts).map(([sessionId, entry]) => [sessionId, entry.running]));
}

/**
 * The conversations a list places in its **running** tier: a live agent run, plus every
 * conversation whose background tasks have not finished.
 *
 * The sidebar's tiers are "live work" against "finished", and a conversation with a running
 * background task is live work even though the agent itself is idle between the task's start and
 * the run its completion wakes. Counting only `/api/agent/running` read it as finished: its row
 * sat down in the recency band, under conversations that had ended a quarter of an hour earlier,
 * while the same row wore the task glyph. This is the set the ordering, the project's running
 * chip and the preview window all ask, so the three cannot drift.
 *
 * A conversation the feed gives `0` is not live: the feed drops an entry with nothing to report,
 * and a task that has stopped must move its row back down the list.
 */
export function runningConversationIds(
  agentRunningIds: Iterable<string> | undefined,
  backgroundRunning: Record<string, number> | undefined,
): Set<string> {
  const ids = new Set<string>(agentRunningIds ?? []);
  for (const [sessionId, running] of Object.entries(backgroundRunning ?? {})) {
    if (running > 0) ids.add(sessionId);
  }
  return ids;
}

/**
 * The folder's numbers: the sum over every live conversation of one folder.
 *
 * A conversation that reported no project is in no project, and a folder nobody reported is
 * `{0, 0}`. Presence of news on this pair is the gate shape every control of this feed uses; the
 * title row's chip applies it to the conversation's own pair.
 */
export function projectCounts(
  counts: Record<string, BackgroundTasksRunningCounts>,
  cwd: string | null | undefined,
): { running: number; unseenFailed: number } {
  if (!cwd) return { running: 0, unseenFailed: 0 };
  let running = 0;
  let unseenFailed = 0;
  for (const entry of Object.values(counts)) {
    if (entry.cwd !== cwd) continue;
    running += entry.running;
    unseenFailed += entry.unseenFailed;
  }
  return { running, unseenFailed };
}
