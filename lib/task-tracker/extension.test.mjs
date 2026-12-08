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
    appendEntry(type, data) { appended.push({ type, data }); },
  };
  const extension = createTaskTrackerExtension();
  extension.factory(pi);
  const section = () => {
    const event = { systemPromptOptions: { sections: {} } };
    handlers.get("before_agent_start")(event, ctx);
    return event.systemPromptOptions.sections.task_tracker;
  };
  return { handlers, tools, appended, widgets, ctx, section };
}

test("the extension registers the plan tools", () => {
  const { tools } = fakePi();
  assert.ok(tools.has("update_plan"));
  assert.ok(tools.has("clear_plan"));
});

test("a new actionable request gets a plan-first instruction even when the session has no plan", () => {
  const section = fakePi().section();
  assert.match(section, /A task plan belongs to the current user request, not to the session/);
  assert.match(section, /For each distinct new user request/);
  assert.match(section, /your first tool call must be update_plan/);
  assert.match(section, /use a one-task plan when one task is enough/);
  assert.match(section, /A plain question that needs no tool or other work needs no plan/);
});

test("an existing session plan never suppresses the instruction to replace it for a new request", () => {
  const section = fakePi([
    { type: "custom", customType: TASK_TRACKER_SESSION_ENTRY_TYPE, data: planData },
  ]).section();
  assert.match(section, /For each distinct new user request/);
  assert.match(section, /even when this session already has a saved plan/);
  assert.match(section, /earlier plans remain in session history/);
  assert.match(section, /A follow-up that only clarifies or continues the current request keeps the existing plan/);
  assert.doesNotMatch(section, /This session has no task plan yet/);
});

test("a cleared plan asks for a plan again, and the persisted plan reaches the widget", () => {
  const cleared = fakePi([
    { type: "custom", customType: TASK_TRACKER_SESSION_ENTRY_TYPE, data: planData },
    { type: "custom", customType: TASK_TRACKER_SESSION_ENTRY_TYPE, data: { clearTaskPlan: true } },
  ]);
  assert.match(cleared.section(), /For each distinct new user request/);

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
