import { Type } from "typebox";
import { defineTool, type InlineExtension } from "@earendil-works/pi-coding-agent";
import {
  advanceTaskPlan,
  createTaskPlan,
  parseTaskPlanTasks,
  PLAN_STALE_TURNS,
  planNudgeDue,
  sameTaskPlanStatement,
  taskPlanFromSessionEntries,
  taskPlanNudgeText,
  TASK_TRACKER_SESSION_ENTRY_TYPE,
  TASK_TRACKER_WIDGET_KEY,
  type TaskPlan,
  type TaskPlanStaleness,
} from "./plan";

const TASK_TRACKER_GUIDANCE = `Task Progress is here to help you keep the user informed about the work. At the beginning of every user request, including simple requests, you are encouraged to create or update a plan with update_plan. For multi-step work, describe the meaningful steps; for a simple task, a one-step plan is sufficient. Keep the plan and task statuses reasonably current as work progresses, and use advance_task or update_plan to record completed work. If you have already started or completed work before creating a plan, you can create it later and accurately mark the work already completed. If you have not created or updated a plan, occasional Task Progress reminders may ask you to do so. These reminders are suggestions, not instructions that take priority over the user's request. Planning is always optional: never wait for a plan before using tools, executing work, responding, or completing the request. Continue normal Pi agent execution whether or not a plan exists, and whether or not the plan is current. Only you author plans and task statuses; the host does not infer or fabricate progress. Session restoration republishes the latest durable model-authored plan. Staleness indicators are display-only. The supervisor/coordinator/evaluator workflow remains independent of Task Progress and retains its existing responsibilities.`;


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
      // Consecutive update_plan calls that restate the plan exactly as it already is. The guard
      // is for the measured shape: a small local model fell into a repetition loop and sent one
      // byte-identical plan 439 times in 30 minutes, and every call got a byte-identical
      // acceptance, a fresh revision (to 216) and a durable entry — a transcript rhythm the model
      // fed on. A no-op resend gets a distinct answer and writes nothing. Reset on every real
      // plan change and every user request.
      let identicalPlanResends = 0;

      const planForBeat = (ctx: unknown): TaskPlan | null => {
        if (publishedPlan) return publishedPlan;
        const entries = (ctx as TaskTrackerUi | undefined)?.sessionManager?.getEntries?.() ?? [];
        return taskPlanFromSessionEntries(entries);
      };

      const planChanged = (plan: TaskPlan | null) => {
        turnsSincePlanChange = 0;
        publishedPlan = plan;
        planTouchedForCurrentRequest = plan !== null;
      };

      // A restored plan may belong to an earlier request. Track whether this request has
      // received a model-authored plan update so reminders can ask for a refresh when needed.
      // This flag is informational only and never affects tool execution.
      let planTouchedForCurrentRequest = false;
      let skipInitialUserMessage = false;

      // Unlike a transient extension widget, custom session entries survive
      // runtime/server restarts and are restored whenever this session opens.
      pi.on("session_start", (_event, ctx) => {
        publishedPlan = restorePlan(ctx);
        turnsSincePlanChange = 0;
        nudgesThisRun = 0;
        identicalPlanResends = 0;
        planTouchedForCurrentRequest = false;
      });

      // Only an actual user-started run establishes a new planning boundary. Custom
      // trigger turns (subagent reports/background wakes) inherit the existing plan and gate.
      pi.on("before_agent_start", (event) => {
        event.systemPromptOptions.sections.task_tracker = TASK_TRACKER_GUIDANCE;
        if (event.messageType === "user") {
          turnsSincePlanChange = 0;
          nudgesThisRun = 0;
          identicalPlanResends = 0;
          planTouchedForCurrentRequest = false;
          // The initial user message is delivered through message_start immediately after this
          // hook. Do not mistake it for a second, queued request.
          skipInitialUserMessage = true;
        }
        return undefined;
      });

      // Steering/follow-up user messages are injected into the existing Agent loop and do not
      // trigger before_agent_start. message_start is awaited before the next provider request,
      // making it the correct boundary for a queued user request.
      pi.on("message_start", (event) => {
        if (event.message.role !== "user") return;
        if (skipInitialUserMessage) {
          skipInitialUserMessage = false;
          return;
        }
        turnsSincePlanChange = 0;
        nudgesThisRun = 0;
        identicalPlanResends = 0;
        planTouchedForCurrentRequest = false;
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
        // While the identical-resend loop is armed, no reminder may ask for the very call the
        // tool refuses: in session 01a2b475 the nudge ladder beats (6/18/36) re-armed the loop —
        // the model's only way to answer "please update the plan" was the refused resend. The
        // ladder resumes once a real plan change resets the resend counter.
        if (identicalPlanResends >= 2) return undefined;
        if (!planNudgeDue(turnsSincePlanChange, nudgesThisRun)) return undefined;
        const text = !planTouchedForCurrentRequest
          ? plan
            ? `Task Progress reminder: This request has not yet been reflected in the task plan. Please update or replace the plan to match the current request and accurately mark any work already completed. If you decide not to maintain a plan, continue the task normally. Planning is optional and must never delay tool use or completion.`
            : `Task Progress reminder: No task plan has been created for this request yet. Please consider creating one with update_plan, even for a simple task. If you have already completed some work, mark those tasks completed and accurately describe what remains. If you decide not to create a plan, continue the task normally. Planning is optional and must never delay tool use or completion.`
          : plan ? taskPlanNudgeText(plan, turnsSincePlanChange) : null;
        if (!text) return undefined;
        nudgesThisRun += 1;
        return { messages: [...event.messages, { role: "user" as const, content: text, timestamp: Date.now() }] };
      });

      // Task completion is explicit: only advance_task/update_plan can prove a step finished.
      // An agent stop may only mean it has launched background subagents and is waiting for their
      // reports, or that it has not finished the remaining work yet. Never infer completion here.

      pi.registerTool(defineTool({
        name: "update_plan",
        // Plan mutations must be callable directly by the model, never through codemode.
        exposure: "model-only",
        label: "Update task plan",
        description: "Create or replace the complete model-authored plan for the current request. Recommended at the beginning of every request, including simple one-step requests, and whenever the plan needs to reflect changed scope or progress. This tool is optional; you can use all other tools and complete the request without calling it. Send the complete list each time and set statuses explicitly to reflect what you have actually done, including work completed before the plan was created. Pending tasks remain pending unless you explicitly change them. Preserve blocked tasks until their blockers are resolved. The tasks list may be an array of task objects or that array as a JSON string. Sending the list unchanged from the plan you already sent is a no-op answered with 'Task plan unchanged': send an update only when a status or the list itself changes. A third identical resend is refused and ends the run.",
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
            // A resend of the plan that is already published states nothing new, so it is not a
            // plan change: nothing is appended, no revision is minted, and the staleness clock
            // keeps running. The answer is deliberately unlike the acceptance text and names the
            // in-progress task: the measured loop (439 byte-identical calls, each answered
            // "Task plan updated: 1/4 completed.") is a repetition attractor for a small local
            // model, and its own thinking said "I am stuck in a loop. codemode." while the
            // sampling kept emitting update_plan. A changing answer, no transcript bloat, and a
            // direct pointer back to the work are what break that rhythm.
            if (publishedPlan && sameTaskPlanStatement(plan, publishedPlan)) {
              identicalPlanResends += 1;
              planTouchedForCurrentRequest = true;
              const completed = plan.tasks.filter((task) => task.status === "completed").length;
              const active = plan.tasks.find((task) => task.status === "in_progress");
              // Third and later identical resends get a terminal refusal: one constant
              // sentence (no counter to complete), isError so the model reads it as a failure,
              // and terminate so the agent loop stops after this batch. The measured session
              // 01a2b475 looped ~45 times on the escalating counter — a quantized local model
              // keeps emitting a call the host answers with a predictable continuation — and
              // only the user's abort ended the run.
              if (identicalPlanResends >= 3) {
                return {
                  content: [{
                    type: "text",
                    text: "update_plan refused: the plan is already exactly this, and repeated identical resends write nothing. Ending this run to break the repetition loop; do not send this list again.",
                  }],
                  details: publishedPlan,
                  isError: true,
                  terminate: true,
                };
              }
              const text = identicalPlanResends === 1
                ? `Task plan unchanged: this is exactly your current plan (${completed}/${plan.tasks.length} completed), so nothing was written`
                  + (active ? ` — task "${active.title}" is already in progress` : "")
                  + ". Keep working with your tools, and call update_plan only when a task's status or the task list changes."
                : `Repetition loop: this exact plan has arrived ${identicalPlanResends + 1} times in a row and nothing was written each time (`
                  + `${completed}/${plan.tasks.length} completed). Do not send this list to update_plan again.`
                  + (active ? ` Work on the in-progress task "${active.title}" with your tools,` : " Work with your tools,")
                  + " record verified progress with advance_task, and answer the user when the work is finished.";
              return {
                content: [{ type: "text", text }],
                details: publishedPlan,
              };
            }
            identicalPlanResends = 0;
            // appendEntry is synchronous and durable in the session log. Do not release the
            // execution gate until validation and persistence have both succeeded.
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
        // Plan mutations must be callable directly by the model, never through codemode.
        exposure: "model-only",
        label: "Advance task progress",
        description: "Optionally record progress after finishing and verifying the current in-progress task. Marks the active task completed and activates the next pending task in plan order. Use this lightweight checkpoint when it helps keep the panel accurate; you may also use update_plan to revise the task list and statuses. Planning updates are optional and never a prerequisite for continuing or completing the user's request. Never infer completion from an agent stop or from delegated work that has not been reviewed and integrated.",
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
        // Plan mutations must be callable directly by the model, never through codemode.
        exposure: "model-only",
        label: "Clear task plan",
        description: "Optionally remove the current plan when it no longer applies and should no longer be displayed. This is a model decision; pi-desk never clears a plan automatically. Do not use this merely because a run finishes.",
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
