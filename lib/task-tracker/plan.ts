export const TASK_TRACKER_WIDGET_KEY = "task-progress";
export const TASK_TRACKER_SESSION_ENTRY_TYPE = "pi-desk-task-plan";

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

/**
 * A guaranteed starter plan to publish before the model begins a run.
 * Simple prompts get one step; complex prompts are decomposed into actionable steps.
 */
function summarizeStarterPrompt(request: string): { title: string; taskTitle: string } {
  const compact = request.replace(/\s+/g, " ").trim();
  if (!compact) return { title: "New task", taskTitle: "Complete the requested task" };

  // Common UI requests benefit from a short, topic-focused label rather than a copy of
  // the user's full instruction (which often includes execution directives and a checklist).
  if (/task progress/i.test(compact) && /hover/i.test(compact)) {
    return {
      title: "Task Progress hover styling",
      taskTitle: /header/i.test(compact) && /task row|every task row/i.test(compact)
        ? "Update header and task-row hover states"
        : "Refine Task Progress hover states",
    };
  }

  // Preserve concise prompts as authored. Long prompts and checklists get a stable,
  // readable starter label; the model can replace it with a richer plan when needed.
  const hasChecklist = /(?:^|\n)\s*(?:\d+[.)]|[-*])\s/m.test(request);
  if (compact.length <= 72 && !hasChecklist) {
    return { title: compact, taskTitle: "Implement the requested change" };
  }

  const hasUiScope = /\b(ui|interface|button|panel|header|style|layout)\b/i.test(compact);
  const hasFixIntent = /\b(fix|bug|broken|error|issue)\b/i.test(compact);
  return {
    title: hasUiScope ? "Requested UI refinements" : hasFixIntent ? "Requested bug fix" : "Requested changes",
    taskTitle: hasUiScope ? "Apply the requested UI changes" : hasFixIntent ? "Resolve the reported issue" : "Implement the requested changes",
  };
}

function starterTasksForPrompt(request: string, fallbackTitle: string): TaskPlanItem[] {
  // Preserve explicit user checklists as the initial plan. This is host-side
  // decomposition, so the panel is multi-step even if the model overlooks
  // the instruction to call update_plan before its first tool.
  const checklist = request.split(/\r?\n/)
    .map((line) => line.match(/^\s*(?:\d+[.)]|[-*])\s+(.+?)\s*$/)?.[1]?.trim())
    .filter((line): line is string => Boolean(line))
    .slice(0, 8);

  if (checklist.length >= 2) {
    return checklist.map((title, index) => ({
      id: "step-" + (index + 1),
      title: title.replace(/^\*\*(.+)\*\*$/, "$1").slice(0, 240),
      status: index === 0 ? "in_progress" : "pending",
    }));
  }

  const compact = request.replace(/\s+/g, " ").trim();
  const complex = compact.length >= 180
    || /\b(and then|in addition|additionally|multiple|several|end-to-end|across the|both .{1,50} and)\b/i.test(compact);
  if (complex) {
    return [
      { id: "inspect", title: "Inspect the relevant code and identify the required changes", status: "in_progress" },
      { id: "implement", title: "Implement the requested changes", status: "pending" },
      { id: "verify", title: "Review the implementation and verify the expected behavior", status: "pending" },
    ];
  }

  return [{ id: "request", title: fallbackTitle, status: "in_progress" }];
}

export function createStarterTaskPlan(prompt: unknown, now = Date.now()): TaskPlan {
  const request = typeof prompt === "string" ? prompt.trim() : "";
  const summary = summarizeStarterPrompt(request);
  return createTaskPlan({
    title: summary.title,
    tasks: starterTasksForPrompt(request, summary.taskTitle),
  }, now);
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
      const plan = parseTaskPlanValue(message.details);
      // A rejected update_plan call wrote no plan (isError, details undefined):
      // keep walking back to the last plan the session actually has.
      if (plan) return plan;
    }
  }
  return null;
}

/** Recover the latest durable task-plan entry written to the session log. */
export function taskPlanFromSessionEntries(
  entries: Array<{
    type?: string;
    customType?: string;
    data?: unknown;
    message?: { role?: string; toolName?: string; details?: unknown };
  }>,
): TaskPlan | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.type === "custom" && entry.customType === TASK_TRACKER_SESSION_ENTRY_TYPE) {
      if ((entry.data as { clearTaskPlan?: unknown } | undefined)?.clearTaskPlan === true) return null;
      const plan = parseTaskPlanValue(entry.data);
      if (plan) return plan;
      continue;
    }
    // Migrate sessions created before durable custom entries were introduced.
    // The tool result is part of the session log even when the live widget is gone.
    if (entry.type === "message" && entry.message?.role === "toolResult") {
      if (entry.message.toolName === "clear_plan"
        || (entry.message.details as { clearTaskPlan?: unknown } | undefined)?.clearTaskPlan === true) return null;
      if (entry.message.toolName === "update_plan") {
        const plan = parseTaskPlanValue(entry.message.details);
        if (plan) return plan;
      }
    }
  }
  return null;
}

/**
 * Close unfinished tasks when an agent run settles successfully.
 * Blocked tasks remain visible because they represent unresolved work.
 */
export function completeUnfinishedTasks(plan: TaskPlan, now = Date.now()): TaskPlan | null {
  // A normal successful agent stop means the requested run is finished.
  // Close pending and active steps together, but retain blocked steps because
  // those explicitly represent work that could not be completed.
  if (!plan.tasks.some((task) => task.status === "in_progress" || task.status === "pending")) return null;
  return createTaskPlan({
    title: plan.title,
    tasks: plan.tasks.map((task) => task.status === "in_progress" || task.status === "pending"
      ? { ...task, status: "completed" as const }
      : task),
  }, now);
}

/**
 * Complete the active step and activate the next pending step.
 * This keeps the common sequential checkpoint cheap: callers do not need to
 * resend the full task list just to advance one completed phase.
 */
export function advanceTaskPlan(plan: TaskPlan, now = Date.now()): TaskPlan | null {
  const activeIndex = plan.tasks.findIndex((task) => task.status === "in_progress");
  if (activeIndex < 0) return null;

  let nextPendingIndex = -1;
  for (let index = activeIndex + 1; index < plan.tasks.length; index += 1) {
    if (plan.tasks[index].status === "pending") {
      nextPendingIndex = index;
      break;
    }
  }

  return createTaskPlan({
    title: plan.title,
    tasks: plan.tasks.map((task, index) => {
      if (index === activeIndex) return { ...task, status: "completed" as const };
      if (index === nextPendingIndex) return { ...task, status: "in_progress" as const };
      return task;
    }),
  }, now);
}

export function taskPlanProgress(plan: TaskPlan): { completed: number; total: number; percent: number } {
  const completed = plan.tasks.filter((task) => task.status === "completed").length;
  return { completed, total: plan.tasks.length, percent: Math.round((completed / plan.tasks.length) * 100) };
}


export interface SubagentProgressItem {
  sessionId: string;
  profile: string;
  description: string;
  status: "starting" | "queued" | "running" | "completed" | "failed" | "aborted" | "interrupted";
  createdAt?: string;
}

function subagentProgressFromDetails(value: unknown): SubagentProgressItem | null {
  if (!value || typeof value !== "object") return null;
  const details = value as Record<string, unknown>;
  if (details.kind !== "pi-web-subagent" || typeof details.sessionId !== "string") return null;
  const status = ["starting", "queued", "running", "completed", "failed", "aborted", "interrupted"].includes(String(details.status))
    ? details.status as SubagentProgressItem["status"]
    : "starting";
  return {
    sessionId: details.sessionId,
    profile: typeof details.profile === "string" ? details.profile : "Agent",
    description: typeof details.description === "string" ? details.description : "Delegated task",
    status,
    ...(typeof details.createdAt === "string" ? { createdAt: details.createdAt } : {}),
  };
}

/** Aggregate delegated runs from persisted tool results and the latest live tool snapshots. */
export function subagentProgressFromMessages(
  messages: readonly { role?: string; details?: unknown }[],
  activeToolResults?: ReadonlyMap<string, { details?: unknown }>,
): SubagentProgressItem[] {
  const bySession = new Map<string, SubagentProgressItem>();
  for (const message of messages) {
    if (message.role !== "toolResult" && message.role !== "custom") continue;
    const item = subagentProgressFromDetails(message.details);
    if (item) bySession.set(item.sessionId, item);
  }
  // Live tool updates arrive after the transcript snapshot and are authoritative.
  for (const result of activeToolResults?.values() ?? []) {
    const item = subagentProgressFromDetails(result.details);
    if (item) bySession.set(item.sessionId, item);
  }
  return [...bySession.values()].sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
}
