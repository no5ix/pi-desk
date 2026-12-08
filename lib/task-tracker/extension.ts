import { Type } from "typebox";
import { defineTool, type InlineExtension } from "@earendil-works/pi-coding-agent";
import { advanceTaskPlan, completeUnfinishedTasks, createStarterTaskPlan, createTaskPlan, taskPlanFromSessionEntries, TASK_TRACKER_SESSION_ENTRY_TYPE, TASK_TRACKER_WIDGET_KEY, type TaskPlanItem } from "./plan";

const TASK_TRACKER_GUIDANCE = `Every agent run begins with a durable starter plan created automatically from the submitted prompt. Simple requests get one step; checklists and sufficiently complex multi-part requests are seeded with several actionable steps before you start working, so the Task Progress panel does not depend on you remembering to create its initial structure. Inspect that plan immediately. If it does not cover all independently meaningful parts of the request, your first tool call must be update_plan to replace it with a complete plan before reading, running, changing, checking, or delegating anything. Do not collapse a multi-part request into a single generic step. A new agent run automatically starts a fresh plan and appends a durable session entry; earlier plans remain in session history. Do not create another plan for assistant/tool continuation within the same run. Keep the plan current throughout execution. When you finish and verify the active task, call advance_task immediately, before starting the next task; this completes the current step and activates the next pending step. Do not wait until the end of the run or batch several finished steps into one update. Call it once per completed step, including between delegated phases. If the work changes scope, use update_plan to revise the full list. Mark a task blocked with update_plan when progress depends on an unresolved issue or on the user. A task must not remain in_progress while you are actively working on a later task. The host automatically completes remaining pending and in_progress tasks only after a normal successful agent stop, while preserving blocked tasks; failed, aborted, or incomplete runs are not auto-completed. Keep completed plans visible until a new agent run replaces them; never clear a plan automatically when work finishes, and clear it only when the user explicitly asks.`;

const taskStatus = Type.Union([
  Type.Literal("pending"),
  Type.Literal("in_progress"),
  Type.Literal("completed"),
  Type.Literal("blocked"),
]);

type TaskTrackerUi = {
  ui?: {
    setWidget?: (key: string, lines: string[] | undefined, options?: { placement?: "aboveEditor" | "belowEditor" }) => void;
  };
  sessionManager?: {
    getEntries?: () => Array<{ type?: string; customType?: string; data?: unknown }>;
  };
};

function publishPlan(ctx: unknown, plan: ReturnType<typeof createTaskPlan>): void {
  (ctx as TaskTrackerUi | undefined)?.ui?.setWidget?.(
    TASK_TRACKER_WIDGET_KEY,
    [JSON.stringify(plan)],
    { placement: "aboveEditor" },
  );
}

function clearPlan(ctx: unknown): void {
  (ctx as TaskTrackerUi | undefined)?.ui?.setWidget?.(TASK_TRACKER_WIDGET_KEY, undefined);
}

function restorePlan(ctx: unknown): void {
  const entries = (ctx as TaskTrackerUi | undefined)?.sessionManager?.getEntries?.() ?? [];
  const plan = taskPlanFromSessionEntries(entries);
  if (plan) publishPlan(ctx, plan);
  else clearPlan(ctx);
}

export function createTaskTrackerExtension(): InlineExtension {
  return {
    name: "pi-desk-task-tracker",
    hidden: true,
    factory: (pi) => {
      // Unlike a transient extension widget, custom session entries survive
      // runtime/server restarts and are restored whenever this session opens.
      pi.on("session_start", (_event, ctx) => {
        restorePlan(ctx);
      });

      // Guarantee a durable plan before the model sees the request. A model can ignore
      // instructions to call update_plan, so the starter plan is created by the host lifecycle
      // hook rather than relying on the first generated tool call.
      pi.on("before_agent_start", (event, ctx) => {
        const prompt = (event as { prompt?: unknown }).prompt;
        const starterPlan = createStarterTaskPlan(prompt);
        pi.appendEntry(TASK_TRACKER_SESSION_ENTRY_TYPE, starterPlan);
        publishPlan(ctx, starterPlan);
        event.systemPromptOptions.sections.task_tracker = TASK_TRACKER_GUIDANCE;
        return undefined;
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
        publishPlan(ctx, completedPlan);
      });

      pi.registerTool(defineTool({
        name: "update_plan",
        label: "Update task plan",
        description: "Expand or revise the host-generated starter plan for the current request. Use this before doing other work when the request needs more or better-defined steps; keep a one-step plan only for a genuinely tiny request. Send the complete list each time and mark tasks completed only after verifying their work.",
        parameters: Type.Object({
          title: Type.String({ description: "Short title for the overall task." }),
          tasks: Type.Array(Type.Object({
            id: Type.String({ description: "Stable unique ID for this task." }),
            title: Type.String({ description: "Short action-oriented task title." }),
            status: taskStatus,
            description: Type.Optional(Type.String({ description: "Optional concise detail about the task." })),
          }), { minItems: 1, maxItems: 30 }),
        }),
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
          try {
            const plan = createTaskPlan({ title: params.title, tasks: params.tasks as TaskPlanItem[] });
            pi.appendEntry(TASK_TRACKER_SESSION_ENTRY_TYPE, plan);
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
