export const TASK_TRACKER_WIDGET_KEY = "task-progress";
export const TASK_TRACKER_SESSION_ENTRY_TYPE = "pi-desk-task-plan";

export type TaskStatus = "pending" | "in_progress" | "completed" | "blocked";

export interface TaskPlanItem {
  id: string;
  title: string;
  status: TaskStatus;
  description?: string;
}

export interface TaskPlanFocus {
  /** Index into `tasks` — the row the run is standing on. */
  index: number;
  /** True when the host, not the agent, moved the row there. The card draws that row's dot as a
   *  hollow ring and says so on the pointer: the checks and the header's fraction stay the agent's
   *  claim about finished work, and an inference is never painted as one. */
  inferred: boolean;
}

export interface TaskPlan {
  version: 1;
  title: string;
  tasks: TaskPlanItem[];
  updatedAt: number;
  /** The row the card dots. Absent means "the row the agent marked `in_progress`". */
  focus?: TaskPlanFocus;
}

/** Turns a run spends on one row before the card lets its dot walk to the next one, for a plan of
 *  one step. A plan's rows are not that cheap: the cost of one row is
 *  `INFERRED_FOCUS_TURNS * taskCount` (`inferredFocusTurnsPerRow`).
 *  The flat four was measured lying: a 10-step session (225 assistant turns, an hour) walked the
 *  dot from row 2 to row 10 in ten minutes and then sat on the last row for the remaining fifty,
 *  because the walk is clamped to the last row and a dot already there is no news. "The last step
 *  is running" printed for an hour beside a `1/10` meter is worse than no dot at all. */
export const INFERRED_FOCUS_TURNS = 4;

/** Turns a run must spend to earn one row of inference on a plan of `taskCount` rows. The dot's
 *  job is to track the run's length against the plan's length: on a 3-step plan a row is worth 12
 *  turns, on a 10-step plan 40 — so the dot of a long plan walks at a tenth of the pace, and the
 *  reader of an hour-long run sees "six rows in", not "the final step". */
export function inferredFocusTurnsPerRow(taskCount: number): number {
  return INFERRED_FOCUS_TURNS * Math.max(1, taskCount);
}

/** Turns a plan may go untouched before the run is asked, once, to move it. Cheaper than the dot
 *  and the honest fix: the agent's own `advance_task` is the truth, the dot is the inference. */
export const PLAN_NUDGE_TURNS = 6;

/** Asks one run may spend. A model that will not move its plan after a few asks is not moved by
 *  another, and a prompt that repeats every six turns is a run that burns tokens on the card. The
 *  asks widen (`planNudgeTurnThreshold`): the measured 225-turn run spent all three of its asks
 *  inside its first 18 turns and then never heard about its plan again for the rest of the hour. */
export const PLAN_NUDGE_BUDGET = 5;

/** The turn count at which ask number `nudgesSoFar + 1` is due — 6, 18, 36, 60, 90. The gap grows
 *  with every ask, so a run that ignores the card is asked less, not more, while a long run is
 *  still asked through the hour rather than only in its opening minutes. */
export function planNudgeTurnThreshold(nudgesSoFar: number): number {
  const ask = Math.max(0, nudgesSoFar) + 1;
  return (PLAN_NUDGE_TURNS * ask * (ask + 1)) / 2;
}

/** True on the beat that the next ask is due. The caller counts its own asks, because the ask is a
 *  context transform and the plan does not know how many the run has already ignored. */
export function planNudgeDue(turnsSincePlanChange: number, nudgesSoFar: number): boolean {
  if (nudgesSoFar >= PLAN_NUDGE_BUDGET) return false;
  return turnsSincePlanChange >= planNudgeTurnThreshold(nudgesSoFar);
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

function normalizeTaskPlanFocus(focus: TaskPlanFocus | null | undefined, taskCount: number): TaskPlanFocus | undefined {
  if (!focus || typeof focus !== "object") return undefined;
  const index = focus.index;
  if (!Number.isInteger(index) || index < 0 || index >= taskCount) return undefined;
  return { index, inferred: focus.inferred === true };
}

export function createTaskPlan(input: {
  title: string;
  tasks: TaskPlanItem[];
  focus?: TaskPlanFocus | null;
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
  const focus = normalizeTaskPlanFocus(input.focus, tasks.length);
  return { version: 1, title, tasks, updatedAt: now, ...(focus ? { focus } : {}) };
}

export function parseTaskPlanValue(value: unknown): TaskPlan | null {
  if (!value || typeof value !== "object") return null;
  try {
    const parsed = value as TaskPlan;
    if (parsed.version !== 1 || typeof parsed.title !== "string" || !Array.isArray(parsed.tasks)) return null;
    return createTaskPlan({ title: parsed.title, tasks: parsed.tasks, focus: parsed.focus }, parsed.updatedAt);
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

/**
 * The row the plan itself says the run is on: the `in_progress` task; failing that, the row after
 * the last completed one; `-1` when every row is accounted for, because a finished plan has no
 * row to dot.
 */
export function taskPlanActiveIndex(plan: TaskPlan): number {
  const inProgress = plan.tasks.findIndex((task) => task.status === "in_progress");
  if (inProgress >= 0) return inProgress;
  let lastCompleted = -1;
  for (let index = 0; index < plan.tasks.length; index += 1) {
    if (plan.tasks[index].status === "completed") lastCompleted = index;
  }
  if (lastCompleted === plan.tasks.length - 1) return -1;
  return lastCompleted + 1;
}

/**
 * The plan with the card's dot moved to where a run that has not touched its plan for
 * `turnsSincePlanChange` turns has walked to.
 *
 * The card is a fixture of a running conversation, and the measured reality of this app's own
 * sessions is that the agent calls no plan tool at all during a run: a 12-minute run through
 * steps 2, 3 and 4 published exactly one plan — the starter plan, with row 1 in progress — and
 * then the auto-complete at a successful stop. So the reader watched row 1 for the whole run.
 *
 * The inference moves **only the dot**. It marks no task completed and never touches the header's
 * fraction, because a run that stayed on row 1 for 20 turns has not proven rows 2 and 3 finished;
 * `advance_task` and `update_plan` are what prove that. `focus.inferred` is what lets the card
 * draw that row's dot with the inference's own ring and name the inference on the pointer.
 *
 * The walk is scaled to the plan (`inferredFocusTurnsPerRow`) and capped at the plan's last
 * **unfinished** row, skipping rows the plan already claims are done. It never parks on the final
 * row of a long plan: the measured 10-step session reached row 10 ten minutes into an hour-long
 * run and froze there, which reads as "the run is finishing" for fifty minutes.
 *
 * Returns null when there is nothing to show: a one-row plan, a finished plan, a run that has not
 * spent a full scaled cycle on the current row, or a dot already exactly there (so a beat that
 * changes nothing publishes nothing).
 */
export function inferTaskPlanFocus(plan: TaskPlan, turnsSincePlanChange: number, now = Date.now()): TaskPlan | null {
  if (plan.tasks.length < 2) return null;
  const base = taskPlanActiveIndex(plan);
  if (base < 0) return null;
  // Rows the run can honestly be standing on: after the agent's own row, and never a row the plan
  // says is finished — dotting a checked row as "running" is a contradiction on one line.
  const ahead = plan.tasks
    .map((task, index) => ({ task, index }))
    .filter(({ task, index }) => index > base && task.status !== "completed")
    .map(({ index }) => index);
  if (ahead.length === 0) return null;
  const perRow = inferredFocusTurnsPerRow(plan.tasks.length);
  const steps = Math.floor(Math.max(0, turnsSincePlanChange) / perRow);
  if (steps <= 0) return null;
  const target = Math.min(base + steps, ahead[ahead.length - 1]);
  if (target <= base) return null;
  if (plan.focus?.inferred && plan.focus.index === target) return null;
  return createTaskPlan({ title: plan.title, tasks: plan.tasks, focus: { index: target, inferred: true } }, now);
}

/**
 * The one sentence that asks a run to move its own plan, or null when it must not be asked:
 * a one-row plan has nothing to move, a plan with no active row is finished, and a plan that has
 * been touched recently is not stale. The caller fires this at multiples of `PLAN_NUDGE_TURNS`
 * turns, at most `PLAN_NUDGE_BUDGET` times per run.
 */
export function taskPlanNudgeText(plan: TaskPlan, turnsSincePlanChange: number): string | null {
  if (plan.tasks.length < 2) return null;
  const active = plan.tasks.find((task) => task.status === "in_progress");
  if (!active) return null;
  if (turnsSincePlanChange < PLAN_NUDGE_TURNS) return null;
  const completed = plan.tasks.filter((task) => task.status === "completed").length;
  return [
    `Task Progress: "${active.title}" is marked in progress and the plan has not changed for ${turnsSincePlanChange} turns (${completed}/${plan.tasks.length} completed).`,
    "The panel above the composer still shows this as the active step, so the reader cannot see how far in the run is.",
    "If that step is finished, call advance_task now. If the work has moved to a later step, call advance_task or update_plan so the plan matches what you are doing; if the plan no longer describes the work, replace it with update_plan.",
    "Do not answer this note in prose — make the tool call and carry on.",
  ].join(" ");
}

/**
 * The plan the card shows.
 *
 * The live extension widget and the transcript's last persisted plan are two views of one plan,
 * and presence is not freshness: a widget published at `before_agent_start` is the oldest view
 * there is, so preferring it because it exists is the card that sat on step 1 while the session
 * ran steps 3 and 4. The newer `updatedAt` wins, and a tie keeps the live widget.
 */
export function freshestTaskPlan(
  live: TaskPlan | null | undefined,
  persisted: TaskPlan | null | undefined,
): TaskPlan | null {
  if (!live) return persisted ?? null;
  if (!persisted) return live;
  return (persisted.updatedAt ?? 0) > (live.updatedAt ?? 0) ? persisted : live;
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
