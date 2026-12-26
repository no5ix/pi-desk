export const TASK_TRACKER_WIDGET_KEY = "task-progress";
export const TASK_TRACKER_SESSION_ENTRY_TYPE = "pi-desk-task-plan";

export type TaskStatus = "pending" | "in_progress" | "completed" | "blocked";

export interface TaskPlanItem {
  id: string;
  title: string;
  status: TaskStatus;
  description?: string;
}

export interface TaskPlanStaleness {
  /** Turns the run has spent since the plan last changed. Display only: the extension publishes it
   *  beside the plan, and no tool writes it into a durable entry. */
  turns: number;
  /** Number of progressively spaced reminders already issued during this run. */
  asks: number;
}

export interface TaskPlan {
  version: 1;
  title: string;
  tasks: TaskPlanItem[];
  updatedAt: number;
  /** Monotonic within a plan lineage; resolves same-millisecond snapshot races. */
  revision?: number;
  /** The card's own note that a run has left its plan behind. Absent means the plan is current. */
  stale?: TaskPlanStaleness;
}

/** Turns a run may spend before the card says, in words, that the plan has not moved with it.
 *  The row the dot marks is the row the agent marked `in_progress` — and only that row. A position
 *  inferred from elapsed turns is a guess about *which* step is running, and the card shipped one:
 *  the measured 10-step session showed a breathing dot on the final row with rows 2 to 9 still
 *  hollow, and the reader's sentence was "it just skips 2-9 and jumps from the 1st step to the
 *  10th". A dot downstream of unchecked rows reads as "those rows are done", which is exactly what
 *  the inference cannot know. So the dot never moves on its own; the card states the one fact the
 *  run does prove — that its plan has sat untouched for N turns — and asks the run to move it. */
export const PLAN_STALE_TURNS = 6;

/** Turns a plan may go untouched before the run is asked, once, to move it. Cheaper than the dot
 *  and the honest fix: the agent's own `advance_task` is the truth, the dot is the inference. */
export const PLAN_NUDGE_TURNS = PLAN_STALE_TURNS;

/** Reminder intervals widen after each ignored ask. This keeps nudges useful in short runs
 *  while still reaching long-running sessions without a fixed reminder ceiling. */
/** The turn count at which ask number `nudgesSoFar + 1` is due. The triangular schedule
 *  (6, 18, 36, 60, 90, 126, ...) widens indefinitely, keeping long runs accountable without
 *  repeating a reminder every few turns. */
export function planNudgeTurnThreshold(nudgesSoFar: number): number {
  const ask = Math.max(0, nudgesSoFar) + 1;
  return (PLAN_NUDGE_TURNS * ask * (ask + 1)) / 2;
}

/** True on the beat that the next ask is due. The caller counts its own asks, because the ask is a
 *  context transform and the plan does not know how many the run has already ignored. */
export function planNudgeDue(turnsSincePlanChange: number, nudgesSoFar: number): boolean {
  return turnsSincePlanChange >= planNudgeTurnThreshold(nudgesSoFar);
}

function normalizeTaskPlanStaleness(stale: TaskPlanStaleness | null | undefined): TaskPlanStaleness | undefined {
  if (!stale || typeof stale !== "object") return undefined;
  const turns = Number.isFinite(stale.turns) ? Math.max(0, Math.floor(stale.turns)) : -1;
  if (turns < PLAN_STALE_TURNS) return undefined;
  const asks = Number.isFinite(stale.asks) ? Math.max(0, Math.floor(stale.asks)) : 0;
  return { turns, asks };
}

export function createTaskPlan(input: {
  title: string;
  tasks: TaskPlanItem[];
  stale?: TaskPlanStaleness | null;
  revision?: number;
}, now = Date.now()): TaskPlan {
  const title = input.title.trim().slice(0, 160);
  if (!title) throw new Error("A task plan needs a title.");
  if (!Array.isArray(input.tasks) || input.tasks.length < 1 || input.tasks.length > 30) {
    throw new Error("A task plan must contain between 1 and 30 tasks.");
  }
  const ids = new Set<string>();
  const tasks = input.tasks.map((task) => {
    // A task that is not an object at all is the shape pi-schema's coercion produces when a client
    // serializes the list into text: the string survives as one item of an array. Say what is wrong
    // in the plan's own words, so the model gets a repairable message, not a TypeError from `.trim`.
    if (!task || typeof task !== "object") throw new Error("Every task needs a non-empty id and title.");
    const id = typeof task.id === "string" ? task.id.trim().slice(0, 80) : "";
    const taskTitle = typeof task.title === "string" ? task.title.trim().slice(0, 240) : "";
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
  // Statuses are the model's explicit claims. Never promote pending work or infer an active task.
  const stale = normalizeTaskPlanStaleness(input.stale);
  const revision = Number.isSafeInteger(input.revision) && (input.revision ?? 0) > 0
    ? input.revision!
    : 1;
  return { version: 1, title, tasks, updatedAt: now, revision, ...(stale ? { stale } : {}) };
}

/** True when two plans state the same thing: the same title, and the same tasks with the same
 *  id, title, status and description in the same order. `revision` and `updatedAt` are the host's
 *  bookkeeping, not the model's statement, so a resend of an unchanged plan compares equal across
 *  revisions. The `update_plan` tool uses this to answer a no-op resend with its own distinct
 *  text: byte-identical answers to byte-identical calls are the repetition attractor a small
 *  local model cannot climb out of (measured: 439 identical update_plan calls in one run, the
 *  plan's revision climbing to 216, the transcript growing a 1.6 MB rhythm the model fed on). */
export function sameTaskPlanStatement(a: TaskPlan, b: TaskPlan): boolean {
  if (a.title !== b.title) return false;
  if (a.tasks.length !== b.tasks.length) return false;
  for (let i = 0; i < a.tasks.length; i += 1) {
    const x = a.tasks[i];
    const y = b.tasks[i];
    if (x.id !== y.id || x.title !== y.title || x.status !== y.status) return false;
    if ((x.description ?? "") !== (y.description ?? "")) return false;
  }
  return true;
}

/** One fenced code block around a JSON body, as models wrap the task list. */
function stripJsonFence(text: string): string {
  const trimmed = text.trim();
  const fence = /^```[a-z]*\n?([\s\S]*?)\n?```$/i.exec(trimmed);
  return (fence ? fence[1] : trimmed).trim();
}

/** A value that reads as a single task, e.g. `{"id":"1","title":"…","status":"pending"}`. */
function looksLikeTask(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const task = value as Record<string, unknown>;
  return typeof task.title === "string" || typeof task.id === "string";
}

const TASK_PLAN_TASKS_HINT =
  'The tasks argument must be a list of tasks, e.g. [{"id":"1","title":"Do the work","status":"in_progress"}].';

/**
 * The `tasks` argument of `update_plan`, in every shape a client actually sends it.
 *
 * A schema that names only `Type.Array(Type.Object(...))` is not enough: pi-schema's coercion
 * (the pass `validateToolArguments` runs before the check) turns a single value into a **one-item
 * array of that value**, so a client that serializes a list argument as text arrives as
 * `["[{\"id\":\"1\",…}]"]` and the call dies as `tasks.0: expected object, got string` — the plan
 * tool becomes unreachable from that client, exactly as the reported session showed, three calls
 * in a row. The tool's schema therefore admits a string, and this function is the single place
 * that reads it back into tasks. Accepts the array, a JSON string holding the array, a JSON string
 * holding the whole `{ tasks: [...] }` object, one fenced JSON block, a double-encoded string, and
 * a single task object. Every rejection says what the argument has to be.
 */
export function parseTaskPlanTasks(value: unknown): TaskPlanItem[] {
  if (Array.isArray(value)) return value as TaskPlanItem[];

  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.tasks)) return record.tasks as TaskPlanItem[];
    if (looksLikeTask(record)) return [record as unknown as TaskPlanItem];
    throw new Error(TASK_PLAN_TASKS_HINT);
  }

  if (typeof value !== "string") throw new Error(TASK_PLAN_TASKS_HINT);

  // Decode at most twice: a client that stringifies twice (`"\"[{…}]\""`) still lands on the list.
  let text = stripJsonFence(value);
  let decoded: unknown = undefined;
  for (let pass = 0; pass < 2; pass += 1) {
    try {
      decoded = JSON.parse(text);
    } catch {
      throw new Error(`${TASK_PLAN_TASKS_HINT} The string sent was not JSON: ${text.slice(0, 120)}`);
    }
    if (Array.isArray(decoded)) return decoded as TaskPlanItem[];
    if (decoded && typeof decoded === "object") {
      const record = decoded as Record<string, unknown>;
      if (Array.isArray(record.tasks)) return record.tasks as TaskPlanItem[];
      if (looksLikeTask(record)) return [record as unknown as TaskPlanItem];
      throw new Error(TASK_PLAN_TASKS_HINT);
    }
    if (typeof decoded !== "string") break;
    text = stripJsonFence(decoded);
  }

  throw new Error(TASK_PLAN_TASKS_HINT);
}

export function parseTaskPlanValue(value: unknown): TaskPlan | null {
  if (!value || typeof value !== "object") return null;
  try {
    const parsed = value as TaskPlan;
    if (parsed.version !== 1 || typeof parsed.title !== "string" || !Array.isArray(parsed.tasks)) return null;
    return createTaskPlan({
      title: parsed.title,
      tasks: parsed.tasks,
      stale: parsed.stale,
      revision: parsed.revision,
    }, parsed.updatedAt);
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
    if (message.toolName === "update_plan" || message.toolName === "advance_task") {
      const details = message.details as { clearTaskPlan?: unknown } | undefined;
      if (details?.clearTaskPlan === true) return null;
      const plan = parseTaskPlanValue(message.details);
      // Both plan tools return the canonical snapshot. A rejected call has no valid snapshot;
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
      if (entry.message.toolName === "update_plan" || entry.message.toolName === "advance_task") {
        const plan = parseTaskPlanValue(entry.message.details);
        if (plan) return plan;
      }
    }
  }
  return null;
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
    revision: (plan.revision ?? 0) + 1,
    tasks: plan.tasks.map((task, index) => {
      if (index === activeIndex) return { ...task, status: "completed" as const };
      if (index === nextPendingIndex) return { ...task, status: "in_progress" as const };
      return task;
    }),
  }, now);
}

/** Only the row explicitly marked in_progress by the model is active. */
export function taskPlanActiveIndex(plan: TaskPlan): number {
  return plan.tasks.findIndex((task) => task.status === "in_progress");
}

/**
 * A periodic suggestion to refresh the model-authored plan. This is advisory only:
 * reminders never gate tools, require a plan mutation, or prevent the agent from settling.
 * The caller fires this on an unbounded widening ladder (`planNudgeDue`), so long-running
 * sessions continue receiving increasingly spaced reminders.
 */
export function taskPlanNudgeText(plan: TaskPlan, turnsSincePlanChange: number): string | null {
  const active = plan.tasks.find((task) => task.status === "in_progress");
  if (!active) return null;
  if (turnsSincePlanChange < PLAN_NUDGE_TURNS) return null;
  const completed = plan.tasks.filter((task) => task.status === "completed").length;
  return [
    `Task Progress suggestion: "${active.title}" is marked in progress and the plan has not changed for ${turnsSincePlanChange} turns (${completed}/${plan.tasks.length} completed).`,
    "Consider updating the plan so the panel reflects the work you have actually completed and what remains. If the active task is finished, advance_task can record that progress; update_plan can revise the task list or statuses when the work has changed.",
    "If the plan has pending tasks but no active task, consider using update_plan to select the next task as in_progress. Preserve blocked tasks until their blockers are resolved; never mark work complete merely because a run stopped.",
    "These are optional progress updates. Continue working normally whether or not you update the plan; do not delay tools, the response, or task completion for a planning call.",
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
  const liveUpdatedAt = live.updatedAt ?? 0;
  const persistedUpdatedAt = persisted.updatedAt ?? 0;
  if (liveUpdatedAt !== persistedUpdatedAt) return persistedUpdatedAt > liveUpdatedAt ? persisted : live;
  // Revisions only break ties within the same timestamp window; timestamps still distinguish
  // separate runs whose revision counters restart from their starter plan.
  return (persisted.revision ?? 0) > (live.revision ?? 0) ? persisted : live;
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
