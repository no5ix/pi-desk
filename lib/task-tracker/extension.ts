import { Type } from "typebox";
import { defineTool, type InlineExtension } from "@earendil-works/pi-coding-agent";
import {
  advanceTaskPlan,
  createTaskPlan,
  parseTaskPlanTasks,
  PLAN_STALE_TURNS,
  planNudgeDue,
  taskPlanFromSessionEntries,
  taskPlanNudgeText,
  TASK_TRACKER_SESSION_ENTRY_TYPE,
  TASK_TRACKER_WIDGET_KEY,
  type TaskPlan,
  type TaskPlanStaleness,
} from "./plan";

const TASK_TRACKER_GUIDANCE = `You own the Task Progress plan. Every new user request must have a plan immediately, before substantive work begins. pi-desk creates a temporary one-task starter so the panel is never empty; you own the meaningful plan: immediately call update_plan to replace that starter with a plan that reflects your understanding of the current request. For a simple, focused request, use one clear task. For meaningful multi-step work, decompose it into the steps needed to complete the request. Do not leave the generic starter in place once you understand the request. Mark only the task you are actually working on as in_progress and leave other unfinished tasks pending or blocked as appropriate. Keep the plan current by calling update_plan when its scope or statuses need to change. When you finish and verify the active task, call advance_task before beginning the next task; this explicitly completes the current task and activates the next pending task. Call advance_task after the final task too, but only when you have actually finished and verified it. Never claim completion merely because a run stopped, a tool returned, or delegated work has not been reviewed and integrated. If an existing plan no longer describes the current request, replace it with update_plan. Use clear_plan only when the current request genuinely has no remaining work to track or the user explicitly asks to clear the plan. A new user request always receives a fresh starter plan. Session restoration republishes the latest durable plan. Host reminders and staleness indicators are display-only and do not change task statuses. The supervisor/evaluator does not create, revise, advance, or complete task plans; task-plan ownership stays here with you.`;


const taskStatus = Type.Union([
  Type.Literal("pending"),
  Type.Literal("in_progress"),
  Type.Literal("completed"),
  Type.Literal("blocked"),
]);

const taskPlanItem = Type.Object({
  id: Type.String({ description: "Stable unique ID for this task." }),
  title: Type.String({ description: "Short action-oriented task title." }),
  status: taskStatus,
  description: Type.Optional(Type.String({ description: "Optional concise detail about the task." })),
});

/**
 * The task list as `update_plan` accepts it: the array, **or** a string holding that array as JSON.
 *
 * The string branch is not decoration. Some clients serialize a list argument into text before the
 * call reaches pi, and pi-schema's coercion (`validateToolArguments` → `parse()`, the TypeBox
 * `Value.Convert` rules) turns a single value into a **one-item array of that value**. A schema that
 * names only the array therefore sees `["[{\"id\":\"1\",…}]"]` and rejects the call as
 * `tasks.0: expected object, got string`: the model cannot state a plan at all, and the Task
 * Progress panel keeps the starter plan for the whole run. With the union the string survives
 * validation and `parseTaskPlanTasks` reads it back. `Type.Union` keeps the array as the first
 * branch, so a real array is never touched by the string path.
 */
const taskPlanItems = Type.Union([
  Type.Array(taskPlanItem, { minItems: 1, maxItems: 30 }),
  Type.String({ description: "The same task list as a JSON array string, for clients that serialize list arguments as text." }),
]);

type TaskTrackerUi = {
  ui?: {
    setWidget?: (key: string, lines: string[] | undefined, options?: { placement?: "aboveEditor" | "belowEditor" }) => void;
  };
  sessionManager?: {
    getEntries?: () => Array<{ type?: string; customType?: string; data?: unknown }>;
  };
};

/** Publish the plan to the card. `stale` is a **display** field the host computes from the run's
 *  length: it rides the widget and nothing else, because a durable entry is the record of what the
 *  agent stated, and the measured session carried 16 plan entries for the two plan calls the agent
 *  really made. */
function publishPlan(ctx: unknown, plan: TaskPlan, stale?: TaskPlanStaleness): void {
  const payload = stale ? { ...plan, stale } : plan;
  // The durable session entry is authoritative. A transient widget failure must not turn a
  // successfully persisted checkpoint into a failed tool call or lose the saved progress.
  try {
    (ctx as TaskTrackerUi | undefined)?.ui?.setWidget?.(
      TASK_TRACKER_WIDGET_KEY,
      [JSON.stringify(payload)],
      { placement: "aboveEditor" },
    );
  } catch {
    // The next session restore republishes the latest durable plan.
  }
}

function clearPlan(ctx: unknown): void {
  (ctx as TaskTrackerUi | undefined)?.ui?.setWidget?.(TASK_TRACKER_WIDGET_KEY, undefined);
}

function restorePlan(ctx: unknown): TaskPlan | null {
  const entries = (ctx as TaskTrackerUi | undefined)?.sessionManager?.getEntries?.() ?? [];
  const plan = taskPlanFromSessionEntries(entries);
  if (plan) publishPlan(ctx, plan);
  else clearPlan(ctx);
  return plan;
}

export function createTaskTrackerExtension(): InlineExtension {
  return {
    name: "pi-desk-task-tracker",
    hidden: true,
    factory: (pi) => {
      // The plan this extension published last. The card's dot and the nudge both need it on every
      // turn, and reading it back out of the session log per request is a full walk of the entry
      // list per LLM call for a fact the extension just wrote.
      let publishedPlan: TaskPlan | null = null;
      // Turns since the plan last changed. The measured reality of this app's own sessions is that
      // a run calls no plan tool at all, so this counter, not the agent, is what knows the plan is
      // stale: a 12-minute run published one plan and left the card on row 1 the whole time.
      let turnsSincePlanChange = 0;
      // Number of reminders already issued on this run. The interval widens without a hard cap,
      // so a long-running session cannot silently outlive its last reminder.
      let nudgesThisRun = 0;

      const planForBeat = (ctx: unknown): TaskPlan | null => {
        if (publishedPlan) return publishedPlan;
        const entries = (ctx as TaskTrackerUi | undefined)?.sessionManager?.getEntries?.() ?? [];
        return taskPlanFromSessionEntries(entries);
      };

      const planChanged = (plan: TaskPlan | null) => {
        turnsSincePlanChange = 0;
        publishedPlan = plan;
      };

      // Unlike a transient extension widget, custom session entries survive
      // runtime/server restarts and are restored whenever this session opens.
      pi.on("session_start", (_event, ctx) => {
        publishedPlan = restorePlan(ctx);
        turnsSincePlanChange = 0;
        nudgesThisRun = 0;
      });

      // Every real user request gets a durable one-task starter before the model begins. This
      // guarantees a visible plan without asking the host to interpret or decompose the request:
      // the model immediately replaces the generic row with its own one-step or multi-step plan.
      // Custom trigger turns (subagent reports/background wakes) have no prompt and must not reset
      // the user's plan or create a new request boundary.
      pi.on("before_agent_start", (event, ctx) => {
        event.systemPromptOptions.sections.task_tracker = TASK_TRACKER_GUIDANCE;
        const prompt = typeof event.prompt === "string" ? event.prompt.trim() : "";
        if (!prompt) return undefined;

        // Only a new user request starts a new plan/reminder lifecycle. Custom trigger turns
        // must leave the current plan's staleness clock and reminder budget untouched.
        turnsSincePlanChange = 0;
        nudgesThisRun = 0;

        const entries = (ctx as TaskTrackerUi | undefined)?.sessionManager?.getEntries?.() ?? [];
        const previousPlan = taskPlanFromSessionEntries(entries);
        const revision = (previousPlan?.revision ?? publishedPlan?.revision ?? 0) + 1;
        const starter = createTaskPlan({
          title: "Current request",
          tasks: [{
            id: `request-${revision}`,
            title: "Complete the current request",
            status: "in_progress",
          }],
          revision,
        });
        pi.appendEntry(TASK_TRACKER_SESSION_ENTRY_TYPE, starter);
        planChanged(starter);
        publishPlan(ctx, starter);
        return undefined;
      });

      // A turn the agent did not move its plan on is evidence that the plan is behind the work. The
      // card states that evidence in words — the plan has sat at this row for N turns — and the dot
      // stays on the row the agent marked. It used to walk forward on a guess derived from elapsed
      // turns, and the reader's sentence about the result was exact: "it just skips 2-9 and jumps
      // from the 1st step to the 10th". A dot downstream of nine unchecked rows reads as "those rows
      // are done", which is the one thing the host cannot know: only `advance_task`/`update_plan`
      // prove a step finished. So the dot never moves on its own.
      pi.on("turn_end", (_event, ctx) => {
        turnsSincePlanChange += 1;
        const plan = planForBeat(ctx);
        if (!plan) return undefined;
        // Nothing to move means nothing to report: a one-row plan, and a plan with no row left to
        // work on (every row accounted for) — the run is at its end, not behind its plan.
        if (!plan.tasks.some((task) => task.status === "in_progress" || task.status === "pending")) return undefined;
        if (turnsSincePlanChange < PLAN_STALE_TURNS) return undefined;
        publishPlan(ctx, plan, { turns: turnsSincePlanChange, asks: nudgesThisRun });
        return undefined;
      });

      // The inference is the display's answer. This is the real one: ask the run to move its own
      // plan on an unbounded widening ladder (6, 18, 36, 60, 90, 126, ...). A long-running session
      // continues to receive reminders, but each ignored reminder makes the next one less frequent.
      // The message is a context transform, not a transcript write — a run that answers with
      // `advance_task` never sees it again, and a reader's transcript gains no note about the card.
      pi.on("context", (event) => {
        const plan = publishedPlan;
        if (!plan) return undefined;
        if (!planNudgeDue(turnsSincePlanChange, nudgesThisRun)) return undefined;
        const text = taskPlanNudgeText(plan, turnsSincePlanChange);
        if (!text) return undefined;
        nudgesThisRun += 1;
        return { messages: [...event.messages, { role: "user" as const, content: text, timestamp: Date.now() }] };
      });

      // Task completion is explicit: only advance_task/update_plan can prove a step finished.
      // An agent stop may only mean it has launched background subagents and is waiting for their
      // reports, or that it has not finished the remaining work yet. Never infer completion here.

      pi.registerTool(defineTool({
        name: "update_plan",
        label: "Update task plan",
        description: "Replace the generic starter with the model-authored plan for the current request. Call at the beginning of every request, including simple one-step requests. Send the complete list each time and set statuses explicitly to reflect what you have actually done. Pending tasks remain pending unless you explicitly change them. Preserve blocked tasks until their blockers are resolved. The tasks list may be an array of task objects or that array as a JSON string.",
        parameters: Type.Object({
          title: Type.String({ description: "Short title for the overall task." }),
          tasks: taskPlanItems,
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
          try {
            const plan = createTaskPlan({
              title: params.title,
              tasks: parseTaskPlanTasks(params.tasks),
              revision: (publishedPlan?.revision ?? 0) + 1,
            });
            pi.appendEntry(TASK_TRACKER_SESSION_ENTRY_TYPE, plan);
            planChanged(plan);
            publishPlan(ctx, plan);
            const completed = plan.tasks.filter((task) => task.status === "completed").length;
            return {
              content: [{ type: "text", text: `Task plan updated: ${completed}/${plan.tasks.length} completed.` }],
              details: plan,
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
              details: undefined,
              isError: true,
            };
          }
        },
      }));

      pi.registerTool(defineTool({
        name: "advance_task",
        label: "Advance task progress",
        description: "Call immediately after the current in-progress task is finished and verified, before beginning the next task. ALWAYS call it again after the final task is finished and verified; the plan is complete only when this call succeeds and every task is marked completed. Marks the active task completed and activates the next pending task in plan order. This is the lightweight progress checkpoint; use update_plan only when the task list itself needs to change. Never infer completion from an agent stop or from delegated work that has not been reviewed and integrated.",
        parameters: Type.Object({}),
        async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
          const entries = (ctx as TaskTrackerUi | undefined)?.sessionManager?.getEntries?.() ?? [];
          const currentPlan = taskPlanFromSessionEntries(entries);
          if (!currentPlan) {
            return {
              content: [{ type: "text", text: "There is no active task plan to advance." }],
              details: undefined,
            };
          }

          const activeTask = currentPlan.tasks.find((task) => task.status === "in_progress");
          const nextPlan = advanceTaskPlan(currentPlan);
          if (!nextPlan) {
            return {
              content: [{ type: "text", text: "There is no in-progress task to advance." }],
              details: currentPlan,
            };
          }

          pi.appendEntry(TASK_TRACKER_SESSION_ENTRY_TYPE, nextPlan);
          planChanged(nextPlan);
          publishPlan(ctx, nextPlan);
          const nextTask = nextPlan.tasks.find((task) => task.status === "in_progress");
          const pendingTasks = nextPlan.tasks.filter((task) => task.status === "pending");
          const blockedTasks = nextPlan.tasks.filter((task) => task.status === "blocked");
          const allCompleted = nextPlan.tasks.every((task) => task.status === "completed");
          return {
            content: [{
              type: "text",
              text: nextTask
                ? `Completed "${activeTask?.title ?? "current task"}"; now working on "${nextTask.title}".`
                : allCompleted
                  ? `Completed "${activeTask?.title ?? "current task"}"; all ${nextPlan.tasks.length} tasks are complete.`
                  : `Completed "${activeTask?.title ?? "current task"}"; ${pendingTasks.length} pending and ${blockedTasks.length} blocked tasks remain. The plan is not complete.`,
            }],
            details: nextPlan,
          };
        },
      }));

      pi.registerTool(defineTool({
        name: "clear_plan",
        label: "Clear task plan",
        description: "Explicitly remove the current plan when it no longer applies to the current request and no plan should remain visible. This is a model decision; pi-desk never clears a plan automatically. Do not use this merely because a run finishes.",
        parameters: Type.Object({}),
        async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
          pi.appendEntry(TASK_TRACKER_SESSION_ENTRY_TYPE, { clearTaskPlan: true });
          planChanged(null);
          clearPlan(ctx);
          return {
            content: [{ type: "text", text: "Task plan cleared." }],
            details: { clearTaskPlan: true },
          };
        },
      }));
    },
  };
}
