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
