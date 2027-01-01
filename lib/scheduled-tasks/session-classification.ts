import type { ScheduledTaskView } from "./types";

/**
 * Classify a run's session only when its task metadata is known.
 *
 * A runtime run_started frame can arrive before this window has loaded (or refreshed) the task
 * list. Treating an unknown task as an ordinary Scheduled task temporarily hides an existing
 * conversation when the task is actually a targeted Send Later. Unknown must therefore be
 * deferred until the authoritative task list arrives.
 */
export type ScheduledRunSessionClassification = "scheduled" | "targeted" | "unknown";

export function classifyScheduledRunSession(
  taskId: string | undefined,
  tasks: readonly Pick<ScheduledTaskView, "id" | "targetSessionId">[],
): ScheduledRunSessionClassification {
  if (!taskId) return "unknown";
  const task = tasks.find((candidate) => candidate.id === taskId);
  if (!task) return "unknown";
  return task.targetSessionId ? "targeted" : "scheduled";
}
