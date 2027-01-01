import type { ScheduledTaskView } from "./types";

/**
 * A Send Later task can target an existing conversation or a folder whose conversation is
 * created only when the timer expires. Neither output is a Scheduled-task-owned session.
 */
export type ScheduledRunSessionClassification = "scheduled" | "targeted" | "unknown";

export interface ScheduledTaskTarget {
  id: string;
  targetSessionId?: string | null;
  name?: string;
  schedule?: { kind?: string };
  isSendLater?: boolean;
}

function isSendLaterMetadata(task: Pick<ScheduledTaskTarget, "name" | "schedule" | "isSendLater">): boolean {
  return task.isSendLater === true
    || (task.schedule?.kind === "once" && (task.name ?? "").startsWith("Send later · "));
}

/** Keep task routing metadata independently of the asynchronously refreshed React task list. */
export class ScheduledTaskTargetRegistry {
  private readonly targets = new Map<string, { targetSessionId: string | null; sendLater: boolean }>();

  /** Register one task as soon as its create/update event or response arrives. */
  register(
    taskId: string,
    targetSessionId: string | null | undefined,
    sendLater = false,
  ): void {
    if (!taskId) return;
    this.targets.set(taskId, {
      targetSessionId: typeof targetSessionId === "string" && targetSessionId ? targetSessionId : null,
      sendLater,
    });
  }

  /** Replace the registry from a complete authoritative task-list response. */
  replace(tasks: readonly ScheduledTaskTarget[]): void {
    this.targets.clear();
    for (const task of tasks) {
      this.register(task.id, task.targetSessionId, isSendLaterMetadata(task));
    }
  }

  classify(taskId: string | undefined): ScheduledRunSessionClassification {
    if (!taskId || !this.targets.has(taskId)) return "unknown";
    const task = this.targets.get(taskId)!;
    // Both forms of Send Later produce ordinary conversation rows. Only ordinary Scheduled
    // tasks own their output sessions and should hide those sessions from the project sidebar.
    return task.sendLater || task.targetSessionId ? "targeted" : "scheduled";
  }

  getTargetSessionId(taskId: string): string | null | undefined {
    return this.targets.get(taskId)?.targetSessionId;
  }
}

/** Backwards-compatible pure helper for task snapshots. */
export function classifyScheduledRunSession(
  taskId: string | undefined,
  tasks: readonly Pick<ScheduledTaskView, "id" | "targetSessionId" | "name" | "schedule">[],
): ScheduledRunSessionClassification {
  if (!taskId) return "unknown";
  const task = tasks.find((candidate) => candidate.id === taskId);
  if (!task) return "unknown";
  return isSendLaterMetadata(task) || task.targetSessionId ? "targeted" : "scheduled";
}
