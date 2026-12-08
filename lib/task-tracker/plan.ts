export const TASK_TRACKER_WIDGET_KEY = "task-progress";

export type TaskStatus = "pending" | "in_progress" | "completed" | "blocked";

export interface TaskPlanItem {
  id: string;
  title: string;
  status: TaskStatus;
  description?: string;
}

export interface TaskPlan {
  version: 1;
  title: string;
  tasks: TaskPlanItem[];
  updatedAt: number;
}

export function createTaskPlan(input: {
  title: string;
  tasks: TaskPlanItem[];
}, now = Date.now()): TaskPlan {
  const title = input.title.trim().slice(0, 160);
  if (!title) throw new Error("A task plan needs a title.");
  if (!Array.isArray(input.tasks) || input.tasks.length < 1 || input.tasks.length > 30) {
    throw new Error("A task plan must contain between 1 and 30 tasks.");
  }
  const ids = new Set<string>();
  const tasks = input.tasks.map((task) => {
    const id = task.id.trim().slice(0, 80);
    const taskTitle = task.title.trim().slice(0, 240);
    if (!id || !taskTitle) throw new Error("Every task needs a non-empty id and title.");
    if (ids.has(id)) throw new Error(`Duplicate task id: ${id}`);
    ids.add(id);
    if (!["pending", "in_progress", "completed", "blocked"].includes(task.status)) {
      throw new Error(`Invalid status for task ${id}.`);
    }
    const description = task.description?.trim().slice(0, 500);
    return { id, title: taskTitle, status: task.status, ...(description ? { description } : {}) };
  });
  if (tasks.filter((task) => task.status === "in_progress").length > 1) {
    throw new Error("Only one task can be in progress at a time.");
  }
  return { version: 1, title, tasks, updatedAt: now };
}

export function parseTaskPlanValue(value: unknown): TaskPlan | null {
  if (!value || typeof value !== "object") return null;
  try {
    const parsed = value as TaskPlan;
    if (parsed.version !== 1 || typeof parsed.title !== "string" || !Array.isArray(parsed.tasks)) return null;
    return createTaskPlan({ title: parsed.title, tasks: parsed.tasks }, parsed.updatedAt);
  } catch {
    return null;
  }
}

export function parseTaskPlanLines(lines: string[] | undefined): TaskPlan | null {
  if (!lines || lines.length !== 1 || lines[0].length > 16_000) return null;
  try {
    return parseTaskPlanValue(JSON.parse(lines[0]));
  } catch {
    return null;
  }
}

/** Recover the latest declared plan from persisted tool results after a runtime restart. */
export function taskPlanFromMessages(
  messages: Array<{ role?: string; toolName?: string; details?: unknown }>,
): TaskPlan | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "toolResult") continue;
    if (message.toolName === "clear_plan") return null;
    if (message.toolName === "update_plan") {
      const details = message.details as { clearTaskPlan?: unknown } | undefined;
      if (details?.clearTaskPlan === true) return null;
      return parseTaskPlanValue(message.details);
    }
  }
  return null;
}

export function taskPlanProgress(plan: TaskPlan): { completed: number; total: number; percent: number } {
  const completed = plan.tasks.filter((task) => task.status === "completed").length;
  return { completed, total: plan.tasks.length, percent: Math.round((completed / plan.tasks.length) * 100) };
}
