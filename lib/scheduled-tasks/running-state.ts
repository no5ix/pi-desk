import type { ScheduledTaskView } from "./types";

/**
 * Which tasks have a run in progress, and how the browser's live set is kept honest.
 *
 * The page learns about a run from two sources that answer at very different speeds: the
 * `run_started` / `run_finished` frames on the shared app-events stream, and the task list it
 * refetches after every frame. The frames are the fast one, and they are lossy — a reconnect,
 * a tab that slept, a frame the stream's backlog dropped, a web process restarted mid-run: any
 * of them swallows the `run_finished` that closes a run. A set built from frames alone then
 * keeps the id forever, and the Scheduled page shows a finished task as `Running` for the life
 * of the tab (its `Last run:` clock keeps ticking behind the badge).
 *
 * The list is the authority: a task's newest run record carries the server's own state, so
 * `runningTaskIdsFromList` is the truth about which tasks are running. Reconciling the frame
 * set against it on every list answer is what makes one lost frame survivable.
 */

/** Tasks whose newest run record says a run is in progress. */
export function runningTaskIdsFromList(tasks: readonly Pick<ScheduledTaskView, "id" | "lastRun">[]): Set<string> {
  const running = new Set<string>();
  for (const task of tasks) {
    if (task.lastRun?.status === "running") running.add(task.id);
  }
  return running;
}

/**
 * The running set after a list answer lands.
 *
 * `askedRunning` is the set as it stood when the request began, `liveRunning` as it stands when
 * the answer lands, `serverRunning` what the answer says. Three rules, in order:
 *
 * - A task the list says is running is running. This is also the half that turns a badge **on**
 *   for a run the page never heard about: one opened mid-run, or a `run_started` lost the same
 *   way its `run_finished` was.
 * - A task the list says has finished stops being running — the finished frame's job, done by
 *   the answer that outlives it.
 * - A task added between the request and its answer stays running. A list read *before* the run
 *   began cannot speak about that run, and taking its badge away for the length of a debounce
 *   plus a round trip would make the honest answer look like a flicker.
 */
export function reconcileRunningTaskIds(options: {
  askedRunning: ReadonlySet<string>;
  liveRunning: ReadonlySet<string>;
  serverRunning: ReadonlySet<string>;
}): Set<string> {
  const { askedRunning, liveRunning, serverRunning } = options;
  const next = new Set<string>();
  for (const taskId of liveRunning) {
    if (serverRunning.has(taskId) || !askedRunning.has(taskId)) next.add(taskId);
  }
  for (const taskId of serverRunning) next.add(taskId);
  return next;
}

/**
 * Re-read the list while a run is in flight, because the frames that trigger a re-read can be the
 * very frames that are missing.
 *
 * The store re-fetches the list when a frame lands. A run that ends with its `run_finished` frame
 * swallowed has no frame left to ask: the list this window holds is the one read while the run was
 * going, so its newest run record still says `running`, and the finished task sits badged `Running`
 * — with the list's own `lastRun` stale, the reconcile cannot correct it either, because both halves
 * of the badge are read from the same stale answer. Measured: a Send Later whose conversation had
 * finished showed `Running` on the Scheduled page for 20-30 seconds, the time until some unrelated
 * frame (the next tick's news, a reconnect) happened to ask.
 *
 * So while this window believes a run is in flight, it asks the list on its own, quickly at first
 * and then gently: a lost frame is repaired in about a second, and a run that genuinely runs for
 * hours costs a read every `RUNNING_POLL_MAX_MS`, never a 1.5-second hammer.
 */
export const RUNNING_POLL_MIN_MS = 1_500;
export const RUNNING_POLL_MAX_MS = 15_000;
/**
 * Consecutive in-flight re-reads before the poll stops asking. Past this the run is long-running
 * (the schedule's own limits are minutes), the window is being served by the frames, and a store
 * that polls forever behind a `running` record no process owns is a leak with a nice name. Any
 * frame re-arms the poll, so a record the scheduler repairs (`recoverOrphanedRuns`) is repaired in
 * the page too.
 */
export const MAX_RUNNING_POLLS = 24;

/** Whether this window has a run it believes is in flight: from a frame, or from the list it holds. */
export function runningPollNeeded(
  tasks: readonly Pick<ScheduledTaskView, "lastRun">[],
  running: ReadonlySet<string>,
): boolean {
  return running.size > 0 || tasks.some((task) => task.lastRun?.status === "running");
}

/**
 * The delay before the next in-flight re-read, or null to stop asking.
 *
 * `polls` counts the re-reads taken since a run was first believed in flight. The answer is the
 * whole decision — needed, budget, backoff — so the caller keeps no policy of its own.
 */
export function nextRunningPollDelayMs(options: {
  tasks: readonly Pick<ScheduledTaskView, "lastRun">[];
  running: ReadonlySet<string>;
  polls: number;
}): number | null {
  if (!runningPollNeeded(options.tasks, options.running)) return null;
  if (options.polls >= MAX_RUNNING_POLLS) return null;
  const step = Math.max(0, Math.floor(options.polls));
  return Math.min(RUNNING_POLL_MIN_MS * 2 ** Math.min(step, 8), RUNNING_POLL_MAX_MS);
}
