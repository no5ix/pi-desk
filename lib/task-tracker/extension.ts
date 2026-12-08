import { Type } from "typebox";
import { defineTool, type InlineExtension } from "@earendil-works/pi-coding-agent";
import { createTaskPlan, taskPlanFromSessionEntries, TASK_TRACKER_SESSION_ENTRY_TYPE, TASK_TRACKER_WIDGET_KEY, type TaskPlanItem } from "./plan";

const TASK_TRACKER_GUIDANCE = `A task plan belongs to the current user request, not to the session. For each distinct new user request that asks you to do work, your first tool call must be update_plan, before reading, running, changing, checking, or delegating anything. Create a fresh plan for that request even when this session already has a saved plan: update_plan replaces the current visible plan and appends a new durable session entry, while earlier plans remain in session history. This applies to small fixes too — use a one-task plan when one task is enough, and split larger work into meaningful steps. A plain question that needs no tool or other work needs no plan. A follow-up that only clarifies or continues the current request keeps the existing plan; do not create another plan for assistant/tool continuation. Keep the plan current: mark a task in_progress when you begin it, completed only after its work is actually verified, and blocked when progress depends on an unresolved issue or on the user. Send the complete task list on every update. Keep completed plans visible until a distinct new actionable request replaces them; never clear a plan automatically when work finishes, and clear it only when the user explicitly asks.`;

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

      // The plan lifecycle is request-scoped, not session-scoped. Always give the same
      // instruction: an existing plan must not suppress a fresh plan for the next user request.
      pi.on("before_agent_start", (event) => {
        event.systemPromptOptions.sections.task_tracker = TASK_TRACKER_GUIDANCE;
        return undefined;
      });

      pi.registerTool(defineTool({
        name: "update_plan",
        label: "Update task plan",
        description: "Create or replace the visible task plan for the current user request, not the whole session. Call it before starting work on each distinct actionable request, even if a previous request already has a saved plan. Use one task for a small fix or multiple meaningful steps for larger work. Update the complete list as tasks start, finish, or become blocked; mark tasks completed only after verifying their work.",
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
