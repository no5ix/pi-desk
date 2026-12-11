import { Type } from "typebox";
import { defineTool, type InlineExtension } from "@earendil-works/pi-coding-agent";
import {
  advanceTaskPlan,
  completeUnfinishedTasks,
  createStarterTaskPlan,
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

const TASK_TRACKER_GUIDANCE = `Every agent run begins with a durable starter plan created automatically from the submitted prompt. Simple requests get one step; checklists and sufficiently complex multi-part requests are seeded with several actionable steps before you start working, so the Task Progress panel does not depend on you remembering to create its initial structure. Inspect that plan immediately. If it does not cover all independently meaningful parts of the request, your first tool call must be update_plan to replace it with a complete plan before reading, running, changing, checking, or delegating anything. Do not collapse a multi-part request into a single generic step. A new agent run automatically starts a fresh plan and appends a durable session entry; earlier plans remain in session history. Do not create another plan for assistant/tool continuation within the same run. Keep the plan current throughout execution. When you finish and verify the active task, call advance_task immediately, before starting the next task; this completes the current step and activates the next pending step. Do not wait until the end of the run or batch several finished steps into one update. Call it once per completed step, including between delegated phases. If the work changes scope, use update_plan to revise the full list. Mark a task blocked with update_plan when progress depends on an unresolved issue or on the user. A task must not remain in_progress while you are actively working on a later task. The host automatically completes remaining pending and in_progress tasks only after a normal successful agent stop, while preserving blocked tasks; failed, aborted, or incomplete runs are not auto-completed. Keep completed plans visible until a new agent run replaces them; never clear a plan automatically when work finishes, and clear it only when the user explicitly asks.`;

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
  (ctx as TaskTrackerUi | undefined)?.ui?.setWidget?.(
    TASK_TRACKER_WIDGET_KEY,
    [JSON.stringify(payload)],
    { placement: "aboveEditor" },
  );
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
      // Asks spent on this run. The nudge is a prompt, and a prompt that repeats is noise.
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

      // Guarantee a durable plan before the model sees the request. A model can ignore
      // instructions to call update_plan, so the starter plan is created by the host lifecycle
      // hook rather than relying on the first generated tool call.
      pi.on("before_agent_start", (event, ctx) => {
        const prompt = (event as { prompt?: unknown }).prompt;
        const starterPlan = createStarterTaskPlan(prompt);
        pi.appendEntry(TASK_TRACKER_SESSION_ENTRY_TYPE, starterPlan);
        planChanged(starterPlan);
        nudgesThisRun = 0;
        publishPlan(ctx, starterPlan);
        event.systemPromptOptions.sections.task_tracker = TASK_TRACKER_GUIDANCE;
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
        if (plan.tasks.length < 2) return undefined;
        if (!plan.tasks.some((task) => task.status === "in_progress" || task.status === "pending")) return undefined;
        if (turnsSincePlanChange < PLAN_STALE_TURNS) return undefined;
        publishPlan(ctx, plan, { turns: turnsSincePlanChange, asks: nudgesThisRun });
        return undefined;
      });

      // The inference is the display's answer. This is the real one: ask the run to move its own
      // plan, on the widening ladder (`planNudgeDue`: 6, 18, 36, 60, 90 turns), at most
      // `PLAN_NUDGE_BUDGET` times a run. The old rule fired at turns 6, 12 and 18 and stopped, so
      // the measured 225-turn run was asked three times in its first few minutes and never again
      // while its panel sat on one step for the rest of the hour.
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

      // The model should keep the plan current, but it must not be responsible
      // for remembering one final update_plan call. Only a normal assistant
      // stop is evidence that the run finished successfully; aborts and errors
      // deliberately leave unfinished tasks untouched for accurate recovery.
      pi.on("agent_end", (event, ctx) => {
        const messages = (event as { messages?: Array<{ role?: string; stopReason?: string }> }).messages ?? [];
        const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
        if (lastAssistant?.stopReason !== "stop") return;

        const entries = (ctx as TaskTrackerUi | undefined)?.sessionManager?.getEntries?.() ?? [];
        const currentPlan = taskPlanFromSessionEntries(entries);
        if (!currentPlan) return;

        const completedPlan = completeUnfinishedTasks(currentPlan);
        if (!completedPlan) return;

        pi.appendEntry(TASK_TRACKER_SESSION_ENTRY_TYPE, completedPlan);
        publishedPlan = completedPlan;
        publishPlan(ctx, completedPlan);
      });

      pi.registerTool(defineTool({
        name: "update_plan",
        label: "Update task plan",
        description: "Expand or revise the host-generated starter plan for the current request. Use this before doing other work when the request needs more or better-defined steps; keep a one-step plan only for a genuinely tiny request. Send the complete list each time and mark tasks completed only after verifying their work. The tasks list may be an array of task objects or that array as a JSON string.",
        parameters: Type.Object({
          title: Type.String({ description: "Short title for the overall task." }),
          tasks: taskPlanItems,
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
          try {
            const plan = createTaskPlan({ title: params.title, tasks: parseTaskPlanTasks(params.tasks) });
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
        description: "Call immediately after the current in-progress task is finished and verified, before beginning the next task. Marks the active task completed and activates the next pending task in plan order. This is the lightweight progress checkpoint; use update_plan only when the task list itself needs to change.",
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
          return {
            content: [{
              type: "text",
              text: nextTask
                ? `Completed "${activeTask?.title ?? "current task"}"; now working on "${nextTask.title}".`
                : `Completed "${activeTask?.title ?? "current task"}"; no pending tasks remain.`,
            }],
            details: nextPlan,
          };
        },
      }));

      pi.registerTool(defineTool({
        name: "clear_plan",
        label: "Clear task plan",
        description: "Remove the visible task plan only when the user explicitly asks to clear or remove it. Do not use this when work finishes; completed plans remain visible as session history.",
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
