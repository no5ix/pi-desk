import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createTaskTrackerExtension } = await jiti.import("./extension.ts");
const { TASK_TRACKER_SESSION_ENTRY_TYPE, TASK_TRACKER_WIDGET_KEY } = await jiti.import("./plan.ts");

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
  const initial = await pi.tools.get("update_plan").execute("call-plan", {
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
