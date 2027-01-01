import type { ScheduledTaskView } from "./types";

/**
 * A task's target is routing metadata, not a property inferred from the session list.
 * Keep the task-ID association independently so a run frame can be classified even
 * when it arrives before a list refresh or while the list is being reconciled.
 */
export type ScheduledRunSessionClassification = "scheduled" | "targeted" | "unknown";

export interface ScheduledTaskTarget {
  id: string;
  targetSessionId?: string | null;
}

export class ScheduledTaskTargetRegistry {
  private readonly targets = new Map<string, string | null>();

  /** Register one task as soon as its create/update response or task_changed event arrives. */
  register(taskId: string, targetSessionId: string | null | undefined): void {
    if (!taskId) return;
    this.targets.set(taskId, typeof targetSessionId === "string" && targetSessionId ? targetSessionId : null);
  }

  /** Replace the registry from a complete authoritative task-list response. */
  replace(tasks: readonly ScheduledTaskTarget[]): void {
    this.targets.clear();
    for (const task of tasks) this.register(task.id, task.targetSessionId);
  }

  classify(taskId: string | undefined): ScheduledRunSessionClassification {
    if (!taskId || !this.targets.has(taskId)) return "unknown";
    return this.targets.get(taskId) ? "targeted" : "scheduled";
  }

  getTargetSessionId(taskId: string): string | null | undefined {
    return this.targets.get(taskId);
  }
}

/** Backwards-compatible pure helper used by focused tests and callers with a task snapshot. */
export function classifyScheduledRunSession(
  taskId: string | undefined,
  tasks: readonly Pick<ScheduledTaskView, "id" | "targetSessionId">[],
): ScheduledRunSessionClassification {
  if (!taskId) return "unknown";
  const task = tasks.find((candidate) => candidate.id === taskId);
  if (!task) return "unknown";
  return task.targetSessionId ? "targeted" : "scheduled";
}
