import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createTaskTrackerExtension } = await jiti.import("./extension.ts");
const { INFERRED_FOCUS_TURNS, inferredFocusTurnsPerRow, PLAN_NUDGE_BUDGET, PLAN_NUDGE_TURNS, TASK_TRACKER_SESSION_ENTRY_TYPE, TASK_TRACKER_WIDGET_KEY } = await jiti.import("./plan.ts");

const planData = {
  version: 1,
  title: "Fix the gate",
  tasks: [{ id: "a", title: "Read the report", status: "in_progress" }],
  updatedAt: 1_700_000_000_000,
};

function fakePi(entries = []) {
  const handlers = new Map();
  const tools = new Map();
  const appended = [];
  const widgets = [];
  const ctx = {
    ui: { setWidget: (key, lines, options) => widgets.push({ key, lines, options }) },
    sessionManager: { getEntries: () => entries },
  };
  const pi = {
    on(event, handler) { handlers.set(event, handler); },
    registerTool(tool) { tools.set(tool.name, tool); },
    appendEntry(type, data) {
      appended.push({ type, data });
      entries.push({ type: "custom", customType: type, data });
    },
  };
  const extension = createTaskTrackerExtension();
  extension.factory(pi);
  const start = (prompt = "") => {
    const event = { prompt, systemPromptOptions: { sections: {} } };
    handlers.get("before_agent_start")(event, ctx);
    return event;
  };
  const section = (prompt = "") => start(prompt).systemPromptOptions.sections.task_tracker;
  return { handlers, tools, appended, widgets, ctx, section, start };
}

test("the extension registers the plan tools", () => {
  const { tools } = fakePi();
  assert.ok(tools.has("update_plan"));
  assert.ok(tools.has("advance_task"));
  assert.ok(tools.has("clear_plan"));
});

test("every agent run creates and publishes a durable starter plan before model work", () => {
  const pi = fakePi();
  const event = pi.start("Change the button background to blue");
  assert.match(event.systemPromptOptions.sections.task_tracker, /durable starter plan created automatically/);
  assert.match(event.systemPromptOptions.sections.task_tracker, /Do not collapse a multi-part request into a single generic step/);
  assert.match(event.systemPromptOptions.sections.task_tracker, /first tool call must be update_plan/);
  assert.match(event.systemPromptOptions.sections.task_tracker, /call advance_task immediately/);
  assert.match(event.systemPromptOptions.sections.task_tracker, /Do not wait until the end of the run/);
  assert.equal(pi.appended.length, 1);
  assert.equal(pi.appended[0].type, TASK_TRACKER_SESSION_ENTRY_TYPE);
  assert.equal(pi.appended[0].data.title, "Change the button background to blue");
  assert.deepEqual(pi.appended[0].data.tasks, [{
    id: "request",
    title: "Implement the requested change",
    status: "in_progress",
  }]);
  assert.equal(pi.widgets.length, 1);
  assert.equal(pi.widgets[0].key, TASK_TRACKER_WIDGET_KEY);
  assert.deepEqual(JSON.parse(pi.widgets[0].lines[0]), pi.appended[0].data);
});

test("a complex request publishes multiple actionable steps before the model starts", () => {
  const pi = fakePi();
  pi.start("Please inspect the existing implementation, then refactor the runtime lifecycle so background tasks survive a server restart. Also update the UI, add regression coverage, and verify that failures are handled without losing task state.");
  const plan = JSON.parse(pi.widgets.at(-1).lines[0]);
  assert.equal(plan.tasks.length, 3);
  assert.deepEqual(plan.tasks.map((task) => task.status), ["in_progress", "pending", "pending"]);
  assert.match(plan.tasks[0].title, /Inspect/);
  assert.match(plan.tasks[1].title, /Implement/);
  assert.match(plan.tasks[2].title, /Review/);
});

test("each new run replaces the visible plan even when the session already has a saved plan", () => {
  const pi = fakePi([
    { type: "custom", customType: TASK_TRACKER_SESSION_ENTRY_TYPE, data: planData },
  ]);
  pi.start("Fix the tooltip spacing");
  pi.start("Add keyboard navigation");
  assert.equal(pi.appended.length, 2);
  assert.equal(pi.appended[0].data.title, "Fix the tooltip spacing");
  assert.equal(pi.appended[1].data.title, "Add keyboard navigation");
  assert.equal(JSON.parse(pi.widgets.at(-1).lines[0]).title, "Add keyboard navigation");
  const nextEvent = pi.start("Add keyboard navigation");
  assert.match(nextEvent.systemPromptOptions.sections.task_tracker, /A new agent run automatically starts a fresh plan/);
});

test("advance_task persists progress and activates the next task without resending the plan", async () => {
  const pi = fakePi();
  pi.start("Migrate the panel");
  await pi.tools.get("update_plan").execute("call-plan", {
    title: "Migration",
    tasks: [
      { id: "inspect", title: "Inspect legacy code", status: "in_progress" },
      { id: "model", title: "Extract model logic", status: "pending" },
      { id: "view", title: "Build SwiftUI view", status: "pending" },
    ],
  }, undefined, undefined, pi.ctx);

  const first = await pi.tools.get("advance_task").execute("call-advance-1", {}, undefined, undefined, pi.ctx);
  assert.deepEqual(first.details.tasks.map((task) => task.status), [
    "completed", "in_progress", "pending",
  ]);
  assert.match(first.content[0].text, /now working on "Extract model logic"/);
  assert.deepEqual(JSON.parse(pi.widgets.at(-1).lines[0]), first.details);

  const second = await pi.tools.get("advance_task").execute("call-advance-2", {}, undefined, undefined, pi.ctx);
  assert.deepEqual(second.details.tasks.map((task) => task.status), [
    "completed", "completed", "in_progress",
  ]);
  assert.match(second.content[0].text, /now working on "Build SwiftUI view"/);
  assert.equal(pi.appended.length, 4);
});

test("a successful agent end automatically completes the active task and persists the final plan", () => {
  const pi = fakePi();
  pi.start("Read package.json and inspect the runtime");
  assert.equal(JSON.parse(pi.widgets.at(-1).lines[0]).tasks[0].status, "in_progress");

  pi.handlers.get("agent_end")({
    messages: [{ role: "assistant", stopReason: "stop" }],
  }, pi.ctx);

  assert.equal(pi.appended.length, 2);
  const finalPlan = pi.appended.at(-1).data;
  assert.equal(finalPlan.tasks[0].status, "completed");
  assert.equal(JSON.parse(pi.widgets.at(-1).lines[0]).tasks[0].status, "completed");
});

test("a successful run completes every inferred step but leaves blocked steps visible", () => {
  const pi = fakePi();
  pi.start("Please inspect the existing implementation, then refactor the runtime lifecycle so background tasks survive a server restart. Also update the UI, add regression coverage, and verify that failures are handled without losing task state.");
  pi.handlers.get("agent_end")({
    messages: [{ role: "assistant", stopReason: "stop" }],
  }, pi.ctx);

  const finalPlan = pi.appended.at(-1).data;
  assert.deepEqual(finalPlan.tasks.map((task) => task.status), ["completed", "completed", "completed"]);
  assert.equal(JSON.parse(pi.widgets.at(-1).lines[0]).tasks.length, 3);
});

test("an aborted or failed agent run does not auto-complete the active task", () => {
  for (const stopReason of ["aborted", "error", "length"]) {
    const pi = fakePi();
    pi.start("Do some work");
    pi.handlers.get("agent_end")({
      messages: [{ role: "assistant", stopReason }],
    }, pi.ctx);

    assert.equal(pi.appended.length, 1, `unexpected completion for ${stopReason}`);
    assert.equal(JSON.parse(pi.widgets.at(-1).lines[0]).tasks[0].status, "in_progress");
  }
});

test("a successful run does not rewrite a plan with no in-progress tasks", () => {
  const completed = {
    version: 1,
    title: "Already complete",
    tasks: [{ id: "a", title: "Done", status: "completed" }],
    updatedAt: 1,
  };
  const pi = fakePi([
    { type: "custom", customType: TASK_TRACKER_SESSION_ENTRY_TYPE, data: completed },
  ]);
  pi.handlers.get("agent_end")({
    messages: [{ role: "assistant", stopReason: "stop" }],
  }, pi.ctx);
  assert.equal(pi.appended.length, 0);
});

test("a cleared plan asks for a plan again, and the persisted plan reaches the widget", () => {
  const cleared = fakePi([
    { type: "custom", customType: TASK_TRACKER_SESSION_ENTRY_TYPE, data: planData },
    { type: "custom", customType: TASK_TRACKER_SESSION_ENTRY_TYPE, data: { clearTaskPlan: true } },
  ]);
  assert.match(cleared.section("Do another task"), /automatically starts a fresh plan/);

  const opened = fakePi([
    { type: "custom", customType: TASK_TRACKER_SESSION_ENTRY_TYPE, data: planData },
  ]);
  opened.handlers.get("session_start")(undefined, opened.ctx);
  assert.equal(opened.widgets[0].key, TASK_TRACKER_WIDGET_KEY);
  assert.deepEqual(JSON.parse(opened.widgets[0].lines[0]).tasks[0].title, "Read the report");

  const empty = fakePi([]);
  empty.handlers.get("session_start")(undefined, empty.ctx);
  assert.equal(empty.widgets[0].lines, undefined);
});

test("update_plan persists the plan, publishes it, and reports the progress", async () => {
  const pi = fakePi();
  const result = await pi.tools.get("update_plan").execute("call-1", {
    title: planData.title,
    tasks: planData.tasks,
  }, undefined, undefined, pi.ctx);
  assert.deepEqual(pi.appended[0].type, TASK_TRACKER_SESSION_ENTRY_TYPE);
  assert.equal(pi.widgets[0].key, TASK_TRACKER_WIDGET_KEY);
  assert.equal(pi.widgets[0].options.placement, "aboveEditor");
  assert.equal(result.details.tasks.length, 1);
  assert.match(result.content[0].text, /0\/1 completed/);
});

const fourSteps = [
  { id: "s1", title: "Investigate", status: "in_progress" },
  { id: "s2", title: "Fix the first report", status: "pending" },
  { id: "s3", title: "Fix the second report", status: "pending" },
  { id: "s4", title: "Commit and push", status: "pending" },
];
// The dot's row costs `INFERRED_FOCUS_TURNS` turns per row of the plan, so this plan's row is worth
// four cycles — the flat per-turn pace is what let a 10-step plan reach its last row in minutes.
const rowBeats = inferredFocusTurnsPerRow(fourSteps.length);

async function runWithPlan(turns = 0) {
  const pi = fakePi();
  pi.start("Fix the reports");
  await pi.tools.get("update_plan").execute("call-plan", { title: "Four steps", tasks: fourSteps }, undefined, undefined, pi.ctx);
  for (let turn = 0; turn < turns; turn += 1) await pi.handlers.get("turn_end")({ turnIndex: turn }, pi.ctx);
  return pi;
}

test("the dot walks on its own when the agent never moves its plan", async () => {
  const pi = await runWithPlan(rowBeats - 1);
  const published = pi.widgets.length;
  assert.deepEqual(JSON.parse(pi.widgets.at(-1).lines[0]).focus, undefined, "one turn short of a row's cost moves nothing");
  await pi.handlers.get("turn_end")({ turnIndex: rowBeats - 1 }, pi.ctx);
  const plan = JSON.parse(pi.widgets.at(-1).lines[0]);
  assert.equal(pi.widgets.length, published + 1, "the beat publishes the moved dot");
  assert.deepEqual(plan.focus, { index: 1, inferred: true });
  // The inference is a dot, never a check: the agent's statuses are untouched.
  assert.deepEqual(plan.tasks.map((task) => task.status), ["in_progress", "pending", "pending", "pending"]);
  // The inference is a display state, not a durable plan. The measured session held 16 plan entries
  // for one `update_plan` and one `advance_task`: the agent's plan is the record, and a page that
  // reopens the session must read the agent's row, not an inference the run has already outgrown.
  assert.deepEqual(pi.appended.at(-1).data.focus, undefined, "an inference appends no session entry");
  // A turn that changes nothing publishes nothing.
  const beats = pi.widgets.length;
  await pi.handlers.get("turn_end")({ turnIndex: rowBeats }, pi.ctx);
  assert.equal(pi.widgets.length, beats);
});

test("the agent moving its own plan is the truth, and it resets the dot's clock", async () => {
  const pi = await runWithPlan(rowBeats * 2);
  const inferred = JSON.parse(pi.widgets.at(-1).lines[0]);
  assert.equal(inferred.focus.index, 2);
  const result = await pi.tools.get("advance_task").execute("call-advance", {}, undefined, undefined, pi.ctx);
  const plan = JSON.parse(pi.widgets.at(-1).lines[0]);
  assert.equal(plan.focus, undefined, "the agent's own row is the dot; no inference rides on it");
  assert.deepEqual(plan.tasks.map((task) => task.status), ["completed", "in_progress", "pending", "pending"]);
  assert.match(result.content[0].text, /now working on "Fix the first report"/);
  // The clock restarts, so the dot does not jump to the last row from turns the agent already spent.
  await pi.handlers.get("turn_end")({ turnIndex: rowBeats * 3 }, pi.ctx);
  assert.deepEqual(JSON.parse(pi.widgets.at(-1).lines[0]).focus, undefined);
});

test("a run that leaves its plan behind is asked on the widening ladder, to the budget", async () => {
  const early = await runWithPlan(PLAN_NUDGE_TURNS - 1);
  assert.equal(
    early.handlers.get("context")({ messages: [{ role: "user", content: "go", timestamp: 1 }] }, early.ctx),
    undefined,
    "one turn short of the threshold asks nothing",
  );
  const pi = await runWithPlan(PLAN_NUDGE_TURNS);
  const context = pi.handlers.get("context");
  const ask = () => context({ messages: [{ role: "user", content: "go", timestamp: 1 }] }, pi.ctx);
  const messages = [{ role: "user", content: "go", timestamp: 1 }];
  const nudged = context({ messages }, pi.ctx);
  assert.equal(nudged.messages.length, 2);
  assert.match(nudged.messages[1].content, /Investigate/);
  assert.match(nudged.messages[1].content, /advance_task/);
  assert.deepEqual(messages.length, 1, "the ask is a context transform, never a transcript write");
  assert.ok(!pi.appended.some((entry) => JSON.stringify(entry.data).includes("advance_task")));
  const askedAt = [];
  let asks = nudged ? 1 : 0;
  for (let turn = PLAN_NUDGE_TURNS; turn <= 120; turn += 1) {
    await pi.handlers.get("turn_end")({ turnIndex: turn }, pi.ctx);
    if (ask()) {
      asks += 1;
      askedAt.push(turn);
    }
  }
  assert.equal(asks, PLAN_NUDGE_BUDGET, "the ask repeats to the budget, then stops burning the run's tokens");
  // The ladder widens (6, 18, 36, 60, 90): the measured 225-turn run spent all of its asks inside
  // its first 18 turns and left its panel on one step for the rest of the hour. The loop's index is
  // the turn it is *about to finish*, so a +1 puts the record on the turn count the rule names.
  assert.deepEqual(askedAt.map((turn) => turn + 1), [18, 36, 60, 90]);
});
