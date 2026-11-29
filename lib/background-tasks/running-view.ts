/**
 * The running feed, turned into the numbers the app's controls wear.
 *
 * The server's running index is per conversation (`lib/background-tasks/running-index.ts`), and
 * the frame that carries it is the whole map. The controls ask different questions:
 *
 * - A sidebar row asks about **its own** conversation, so it needs the per-conversation number.
 * - The title row's chip is a control of the **project**: it is on screen in a fresh composer
 *   with no conversation selected, in a conversation whose background work runs in a sibling, and
 *   on a page reload that never opened the card and took a lease. Keyed on the selected
 *   conversation alone it reads `0` in all three cases, and the chip hides while the work runs —
 *   so it wears the sum over the project's conversations, which is also the set the card it opens
 *   lists.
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
 * The project's numbers: the sum over every live conversation of one folder.
 *
 * A conversation that reported no project is in no project, and a folder nobody reported is
 * `{0, 0}` — the chip's gate is a plain presence test on this pair.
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
