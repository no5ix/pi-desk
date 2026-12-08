import { Type } from "typebox";
import { defineTool, type InlineExtension } from "@earendil-works/pi-coding-agent";
import { createTaskPlan, taskPlanFromSessionEntries, TASK_TRACKER_SESSION_ENTRY_TYPE, TASK_TRACKER_WIDGET_KEY, type TaskPlanItem } from "./plan";

const TASK_TRACKER_GUIDANCE = `Every session that asks for work carries a visible task plan, so the reader can track it. Create the plan with the update_plan tool as your first action of the run that starts the session's work — the steps you intend to take, before you take them — and keep it current from then on: mark a task in_progress when you begin it, completed only after its work is actually verified, and blocked when progress depends on an unresolved issue or on the user. Send the complete task list on every update. A plain question that runs no tool needs no plan; anything with a step to read, run, change, check, or delegate does. Keep the completed plan visible as a durable session record: never clear it when work finishes, replace it when a new task begins in this session, and clear it only when the user explicitly asks.`;

// A session with no plan is the case the guidance alone kept missing: a model that opens its
// answer with prose never creates one, and the reader's Task Progress card has nothing to show.
// The prompt says so for the run that starts the session, and stops saying it once a plan exists.
const TASK_TRACKER_START_GUIDANCE = `${TASK_TRACKER_GUIDANCE}
This session has no task plan yet: when the user's message asks for work of any kind, your first tool call is update_plan with this session's steps, before any other work.`;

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

      pi.on("before_agent_start", (event, ctx) => {
        const entries = (ctx as TaskTrackerUi | undefined)?.sessionManager?.getEntries?.() ?? [];
        event.systemPromptOptions.sections.task_tracker = taskPlanFromSessionEntries(entries)
          ? TASK_TRACKER_GUIDANCE
          : TASK_TRACKER_START_GUIDANCE;
        return undefined;
      });

      pi.registerTool(defineTool({
        name: "update_plan",
        label: "Update task plan",
        description: "Create or replace the visible task plan for this session. Start a session's work with it: as the first action of the run that begins the work, send the steps you intend to take, then update the plan as tasks start, finish, or become blocked. Send the complete current task list each time, and mark tasks completed only after verifying their work.",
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
