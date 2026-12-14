import assert from "node:assert/strict";
import test from "node:test";
import { compile } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import { createJiti } from "jiti";

/** The validator a tool call really meets: pi-ai compiles `tool.parameters` with coercion on
 *  (`validateToolArguments` → `parse()`), and that coercion is the half that wraps a serialized
 *  list into a one-item array. Tests go through the same compiler, not a hand-written check. */
function compileToolSchema(parameters) {
  return compile(parameters, { formats, coerce: true, unresolvedRefs: "reject" });
}

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createTaskTrackerExtension } = await jiti.import("./extension.ts");
const {
  PLAN_NUDGE_TURNS,
  PLAN_STALE_TURNS,
  TASK_TRACKER_SESSION_ENTRY_TYPE,
  TASK_TRACKER_WIDGET_KEY,
  advanceTaskPlan,
  createTaskPlan,
  freshestTaskPlan,
  taskPlanActiveIndex,
  planNudgeDue,
  taskPlanFromMessages,
  taskPlanFromSessionEntries,
} = await jiti.import("./plan.ts");

// A durable entry as the model's own tool call writes it: every createTaskPlan output carries
// a revision, and a restored plan must land on the card byte for byte.
const planData = {
  version: 1,
  title: "Fix the gate",
  tasks: [{ id: "a", title: "Read the report", status: "in_progress" }],
  updatedAt: 1_700_000_000_000,
  revision: 1,
};

function fakePi(entries = []) {
  const handlers = new Map();
  const tools = new Map();
  const appended = [];
  const widgets = [];
  const notifications = [];
  const availableTools = new Set(["bash", "read", "write", "edit", "grep", "find", "ls"]);
  let activeTools = [...availableTools];
  let failAppend = false;
  const ctx = {
    ui: {
      setWidget: (key, lines, options) => widgets.push({ key, lines, options }),
      notify: (message, type) => notifications.push({ message, type }),
    },
    sessionManager: { getEntries: () => entries },
  };
  const pi = {
    on(event, handler) { handlers.set(event, handler); },
    registerTool(tool) {
      tools.set(tool.name, tool);
      availableTools.add(tool.name);
      activeTools.push(tool.name);
    },
    getActiveTools() { return [...activeTools]; },
    getAllTools() { return [...availableTools].map((name) => ({ name, exposure: "direct" })); },
    setActiveTools(names) { activeTools = [...new Set(names)].filter((name) => availableTools.has(name)); },
    appendEntry(type, data) {
      if (failAppend) throw new Error("session persistence failed");
      appended.push({ type, data });
      entries.push({ type: "custom", customType: type, data });
    },
  };
  const extension = createTaskTrackerExtension();
  extension.factory(pi);
  const start = (prompt = "") => {
    const event = { messageType: "user", prompt, systemPromptOptions: { sections: {} } };
    handlers.get("before_agent_start")(event, ctx);
    // The initial prompt is delivered through message_start after before_agent_start.
    handlers.get("message_start")({
      message: { role: "user", content: prompt, timestamp: Date.now() },
    }, ctx);
    return event;
  };
  const startCustom = (message = { customType: "subagent-report", content: "The subagent reported." }) => {
    const event = { messageType: "custom", message, systemPromptOptions: { sections: {} } };
    handlers.get("before_agent_start")(event, ctx);
    return event;
  };
  const deliverUserMessage = (content = "A queued follow-up") => {
    const event = { message: { role: "user", content, timestamp: Date.now() } };
    handlers.get("message_start")(event, ctx);
    return event;
  };
  const section = (prompt = "") => start(prompt).systemPromptOptions.sections.task_tracker;
  return {
    handlers, tools, appended, widgets, notifications, ctx, section, start, startCustom,
    deliverUserMessage, get activeTools() { return [...activeTools]; },
    registerDynamicTool(name) {
      availableTools.add(name);
      activeTools.push(name);
    },
    set failAppend(value) { failAppend = value; },
    get failAppend() { return failAppend; },
  };
}

test("plan creation is model-owned and custom trigger turns do not create or reset plans", () => {
  const pi = fakePi();
  const event = pi.start("Please inspect the code, implement the fix, and verify it.");
  assert.match(event.systemPromptOptions.sections.task_tracker, /Every new user request must have a model-authored plan/);
  assert.match(event.systemPromptOptions.sections.task_tracker, /immediately call update_plan yourself/);
  assert.match(event.systemPromptOptions.sections.task_tracker, /pi-desk does not create/);
  assert.equal(pi.appended.length, 0);
  assert.equal(pi.widgets.length, 0);

  for (let turn = 0; turn < PLAN_STALE_TURNS; turn += 1) {
    pi.handlers.get("turn_end")({ turnIndex: turn }, pi.ctx);
  }
  const widgetsBeforeCustom = pi.widgets.length;
  pi.startCustom();
  assert.equal(pi.appended.length, 0, "custom turns never create plans");
  assert.equal(pi.widgets.length, widgetsBeforeCustom);

  pi.start("A different request");
  assert.equal(pi.appended.length, 0, "a new request still waits for the model to call update_plan");
  assert.equal(pi.widgets.length, 0);
});
test("session restoration displays the latest model-authored plan without host mutation", () => {
  const pi = fakePi([
    { type: "custom", customType: TASK_TRACKER_SESSION_ENTRY_TYPE, data: planData },
  ]);
  pi.handlers.get("session_start")(undefined, pi.ctx);
  assert.deepEqual(JSON.parse(pi.widgets.at(-1).lines[0]), planData);
  const before = pi.appended.length;
  pi.start("Continue the work");
  assert.equal(pi.appended.length, before);
  assert.deepEqual(JSON.parse(pi.widgets.at(-1).lines[0]), planData);
});

test("the extension registers model-invoked plan tools without creating plans", () => {
  const pi = fakePi();
  assert.ok(pi.tools.has("update_plan"));
  assert.ok(pi.tools.has("advance_task"));
  assert.ok(pi.tools.has("clear_plan"));
  assert.equal(pi.tools.get("update_plan").exposure, "model-only");
  assert.equal(pi.tools.get("advance_task").exposure, "model-only");
  assert.equal(pi.tools.get("clear_plan").exposure, "model-only");
  pi.start("Investigate this issue");
  assert.equal(pi.appended.length, 0);
  assert.equal(pi.widgets.length, 0);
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
  // Only explicit model tool calls persist plan changes: update_plan, advance, advance.
  assert.equal(pi.appended.length, 3);

  const final = await pi.tools.get("advance_task").execute("call-advance-3", {}, undefined, undefined, pi.ctx);
  assert.deepEqual(final.details.tasks.map((task) => task.status), [
    "completed", "completed", "completed",
  ]);
  assert.match(final.content[0].text, /all 3 tasks are complete/);
  assert.equal(final.details.revision, second.details.revision + 1);
});

test("plan validation preserves model-authored pending and blocked statuses", () => {
  const repaired = createTaskPlan({
    title: "Repair missing active task",
    tasks: [
      { id: "blocked", title: "Wait for dependency", status: "blocked" },
      { id: "next", title: "Continue independent work", status: "pending" },
      { id: "later", title: "Finish later work", status: "pending" },
    ],
  });
  assert.deepEqual(repaired.tasks.map((task) => task.status), ["blocked", "pending", "pending"]);
  assert.throws(() => createTaskPlan({
    title: "Invalid plan",
    tasks: [
      { id: "one", title: "One", status: "in_progress" },
      { id: "two", title: "Two", status: "in_progress" },
    ],
  }), /Only one task can be in progress/);
  const completed = createTaskPlan({
    title: "Finished",
    tasks: [{ id: "done", title: "Done", status: "completed" }],
  });
  assert.equal(completed.tasks[0].status, "completed", "fully completed plans need no active task");
  assert.equal(taskPlanActiveIndex(repaired), -1, "pending work is not implicitly marked active");
});

test("a normal agent stop does not create or infer a task plan", () => {
  const pi = fakePi();
  pi.start("Read package.json and inspect the runtime");
  assert.equal(pi.handlers.has("agent_end"), false);
  assert.equal(pi.appended.length, 0);
  assert.equal(pi.widgets.length, 0);
});

test("the model creates its own multi-step plan through update_plan", async () => {
  const pi = fakePi();
  pi.start("Please inspect the existing implementation, refactor the runtime lifecycle, update the UI, and verify the behavior.");
  assert.equal(pi.widgets.length, 0);
  await pi.tools.get("update_plan").execute("model-plan", {
    title: "Runtime lifecycle",
    tasks: [
      { id: "inspect", title: "Inspect the implementation", status: "in_progress" },
      { id: "refactor", title: "Refactor the lifecycle", status: "pending" },
      { id: "verify", title: "Verify the behavior", status: "pending" },
    ],
  }, undefined, undefined, pi.ctx);
  assert.deepEqual(JSON.parse(pi.widgets.at(-1).lines[0]).tasks.map((task) => task.status), ["in_progress", "pending", "pending"]);
  assert.equal(pi.appended.length, 1);
  assert.equal(JSON.parse(pi.widgets.at(-1).lines[0]).title, "Runtime lifecycle");
});

test("a simple request receives a one-step plan only when the model calls update_plan", async () => {
  const pi = fakePi();
  pi.start("Convert 3 miles to kilometers");
  assert.equal(pi.widgets.length, 0);

  const updated = await pi.tools.get("update_plan").execute("simple-plan", {
    title: "Convert distance",
    tasks: [{ id: "convert", title: "Convert miles to kilometers", status: "in_progress" }],
  }, undefined, undefined, pi.ctx);
  assert.equal(updated.details.tasks.length, 1);
  assert.equal(updated.details.title, "Convert distance");

  const completed = await pi.tools.get("advance_task").execute("simple-advance", {}, undefined, undefined, pi.ctx);
  assert.deepEqual(completed.details.tasks.map((task) => task.status), ["completed"]);
  assert.match(completed.content[0].text, /all 1 tasks are complete/);
});

test("no agent stop reason creates or completes task steps", () => {
  for (const stopReason of ["stop", "aborted", "error", "length"]) {
    const pi = fakePi();
    pi.start("Do some work");
    assert.equal(pi.handlers.has("agent_end"), false);
    assert.equal(pi.appended.length, 0, `no host plan mutation for ${stopReason}`);
    assert.equal(pi.widgets.length, 0);
  }
});

test("an already completed plan receives no redundant completion entry", () => {
  const completed = {
    version: 1,
    title: "Already complete",
    tasks: [{ id: "a", title: "Done", status: "completed" }],
    updatedAt: 1,
  };
  const pi = fakePi([
    { type: "custom", customType: TASK_TRACKER_SESSION_ENTRY_TYPE, data: completed },
  ]);
  pi.handlers.get("session_start")(undefined, pi.ctx);
  assert.equal(pi.handlers.has("agent_end"), false);
  assert.equal(pi.appended.length, 0);
  assert.deepEqual(JSON.parse(pi.widgets.at(-1).lines[0]).tasks.map((task) => task.status), ["completed"]);
});

test("a cleared plan stays empty until the model explicitly creates another plan", () => {
  const cleared = fakePi([
    { type: "custom", customType: TASK_TRACKER_SESSION_ENTRY_TYPE, data: planData },
    { type: "custom", customType: TASK_TRACKER_SESSION_ENTRY_TYPE, data: { clearTaskPlan: true } },
  ]);
  assert.match(cleared.section("Do another task"), /Every new user request must have a model-authored plan/);
  assert.equal(cleared.appended.length, 0);
  assert.equal(cleared.widgets.length, 0);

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

test("update_plan takes a tasks array a client serialized as a JSON string", async () => {
  const pi = fakePi();
  const tool = pi.tools.get("update_plan");
  const validate = compileToolSchema(tool.parameters);

  // The reported failure, reproduced on the wire: a client that serializes a list argument into text
  // arrives as a string, and pi-schema's coercion wraps a single value into a one-item array, so an
  // array-only schema reads `tasks.0: expected object, got string` and the plan tool is unusable.
  const wire = {
    title: "Fix the plan tool",
    tasks: '[{"id":"1","title":"Accept the serialized list","status":"in_progress"},{"id":"2","title":"Pin it with tests","status":"pending"}]',
  };
  const parsed = validate.parse(wire);
  assert.ok(parsed.ok, `the schema must accept the serialized list: ${JSON.stringify(parsed.errors)}`);

  const result = await tool.execute("call-string", parsed.value, undefined, undefined, pi.ctx);
  assert.notEqual(result.isError, true, result.content[0].text);
  assert.deepEqual(result.details.tasks.map((task) => task.id), ["1", "2"]);
  assert.deepEqual(result.details.tasks.map((task) => task.status), ["in_progress", "pending"]);
  assert.match(result.content[0].text, /0\/2 completed/);
});

test("update_plan keeps accepting the real array and refuses a string that is not a task list", async () => {
  const pi = fakePi();
  const tool = pi.tools.get("update_plan");
  const validate = compileToolSchema(tool.parameters);

  const arrayForm = validate.parse({ title: "Array form", tasks: [{ id: "a", title: "Do it", status: "pending" }] });
  assert.ok(arrayForm.ok, JSON.stringify(arrayForm.errors));
  const okResult = await tool.execute("call-array", arrayForm.value, undefined, undefined, pi.ctx);
  assert.notEqual(okResult.isError, true, okResult.content[0].text);
  assert.deepEqual(okResult.details.tasks.map((task) => task.id), ["a"]);

  const stringForm = validate.parse({ title: "Broken form", tasks: "not json at all" });
  assert.ok(stringForm.ok, "a free-form string passes the schema, so the tool itself says what is wrong");
  const badResult = await tool.execute("call-bad", stringForm.value, undefined, undefined, pi.ctx);
  assert.equal(badResult.isError, true);
  assert.match(badResult.content[0].text, /must be a list of tasks/);
});

const fourSteps = [
  { id: "s1", title: "Investigate", status: "in_progress" },
  { id: "s2", title: "Fix the first report", status: "pending" },
  { id: "s3", title: "Fix the second report", status: "pending" },
  { id: "s4", title: "Commit and push", status: "pending" },
];

async function runWithPlan(turns = 0) {
  const pi = fakePi();
  pi.start("Fix the reports");
  await pi.tools.get("update_plan").execute("call-plan", { title: "Four steps", tasks: fourSteps }, undefined, undefined, pi.ctx);
  for (let turn = 0; turn < turns; turn += 1) await pi.handlers.get("turn_end")({ turnIndex: turn }, pi.ctx);
  return pi;
}

test("a plan the run leaves behind is published as stale, and the dot's row is never guessed", async () => {
  const pi = await runWithPlan(PLAN_STALE_TURNS - 1);
  const before = JSON.parse(pi.widgets.at(-1).lines[0]);
  assert.equal(before.stale, undefined, "one turn short of the threshold says nothing");
  assert.equal(before.focus, undefined, "the plan carries no positional guess at all");
  const published = pi.widgets.length;
  await pi.handlers.get("turn_end")({ turnIndex: PLAN_STALE_TURNS - 1 }, pi.ctx);
  const stale = JSON.parse(pi.widgets.at(-1).lines[0]);
  assert.equal(pi.widgets.length, published + 1, "the beat republishes the plan with its staleness");
  assert.deepEqual(stale.stale, { turns: PLAN_STALE_TURNS, asks: 0 });
  // The dot's row is the row the agent marked, and the statuses stay the agent's claim. The card used
  // to walk a dot forward from elapsed turns, and the 10-step session that ran for an hour showed it
  // on the last row beside nine hollow rings: "it just skips 2-9 and jumps from the 1st step to the
  // 10th". A dot never moves on its own now.
  assert.equal(stale.focus, undefined);
  assert.deepEqual(stale.tasks.map((task) => task.status), ["in_progress", "pending", "pending", "pending"]);
  // Staleness is a card note, never a durable plan: the log is what the agent stated.
  assert.deepEqual(pi.appended.at(-1).data.stale, undefined, "no session entry is written for staleness");
  // The strip counts up live: the next beat republishes the same plan with a bigger number, so the
  // reader watches the plan fall behind rather than meeting a figure that froze at the threshold.
  const beats = pi.widgets.length;
  await pi.handlers.get("turn_end")({ turnIndex: PLAN_STALE_TURNS }, pi.ctx);
  assert.equal(pi.widgets.length, beats + 1);
  assert.deepEqual(JSON.parse(pi.widgets.at(-1).lines[0]).stale, { turns: PLAN_STALE_TURNS + 1, asks: 0 });
});

test("the agent moving its own plan is the truth, and it clears the card's staleness", async () => {
  const pi = await runWithPlan(PLAN_STALE_TURNS * 3);
  const stale = JSON.parse(pi.widgets.at(-1).lines[0]);
  assert.deepEqual(stale.stale, { turns: PLAN_STALE_TURNS * 3, asks: 0 });
  const result = await pi.tools.get("advance_task").execute("call-advance", {}, undefined, undefined, pi.ctx);
  const plan = JSON.parse(pi.widgets.at(-1).lines[0]);
  const published = pi.widgets.length;
  assert.equal(plan.stale, undefined, "a plan the run just moved is current: the strip leaves with the beat");
  assert.equal(plan.focus, undefined, "and the dot is the row the run moved itself");
  assert.deepEqual(plan.tasks.map((task) => task.status), ["completed", "in_progress", "pending", "pending"]);
  assert.match(result.content[0].text, /now working on "Fix the first report"/);
  // The clock restarts, so turns the agent already spent are not charged against the new row.
  await pi.handlers.get("turn_end")({ turnIndex: PLAN_STALE_TURNS * 4 }, pi.ctx);
  assert.equal(pi.widgets.length, published, "one turn on the new row republishes nothing");
});

test("a run that leaves its plan behind is asked on an unbounded widening ladder", async () => {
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
  for (let turn = PLAN_NUDGE_TURNS; turn <= 180; turn += 1) {
    await pi.handlers.get("turn_end")({ turnIndex: turn }, pi.ctx);
    if (ask()) {
      asks += 1;
      askedAt.push(turn);
    }
  }
  assert.equal(asks, 7, "reminders continue beyond the former five-ask ceiling");
  // The widening schedule is 6, 18, 36, 60, 90, 126, 168, ...; the loop's index is
  // the turn it is about to finish, so a +1 puts the record on the turn count the rule names.
  assert.deepEqual(askedAt.map((turn) => turn + 1), [18, 36, 60, 90, 126, 168]);
  assert.equal(planNudgeDue(126, 5), true, "there is no hard reminder ceiling");
  assert.equal(planNudgeDue(125, 5), false, "the next interval still widens");
});


test("advance_task completes a one-step final plan explicitly", () => {
  const plan = createTaskPlan({
    title: "One final task",
    tasks: [{ id: "final", title: "Finish the implementation", status: "in_progress" }],
  });
  const advanced = advanceTaskPlan(plan);
  assert.deepEqual(advanced.tasks.map((task) => task.status), ["completed"]);
  assert.equal(advanced.revision, plan.revision + 1);
});

test("transcript recovery recognizes advance_task snapshots and ignores failed results", () => {
  const older = createTaskPlan({
    title: "Recovered",
    tasks: [
      { id: "one", title: "First", status: "in_progress" },
      { id: "two", title: "Second", status: "pending" },
    ],
  }, 100);
  const newer = advanceTaskPlan(older, 100);
  const recovered = taskPlanFromMessages([
    { role: "toolResult", toolName: "update_plan", details: older },
    { role: "toolResult", toolName: "advance_task", details: newer },
    { role: "toolResult", toolName: "advance_task", details: undefined },
  ]);
  assert.deepEqual(recovered.tasks.map((task) => task.status), ["completed", "in_progress"]);
  const fromEntries = taskPlanFromSessionEntries([
    { type: "message", message: { role: "toolResult", toolName: "update_plan", details: older } },
    { type: "message", message: { role: "toolResult", toolName: "advance_task", details: newer } },
  ]);
  assert.deepEqual(fromEntries.tasks.map((task) => task.status), ["completed", "in_progress"]);
});

test("freshest plan uses revision to resolve same-timestamp snapshots", () => {
  const older = createTaskPlan({
    title: "Revision race",
    tasks: [{ id: "one", title: "First", status: "in_progress" }],
    revision: 4,
  }, 100);
  const newer = createTaskPlan({
    title: "Revision race",
    tasks: [{ id: "one", title: "First", status: "completed" }],
    revision: 5,
  }, 100);
  assert.equal(freshestTaskPlan(older, newer), newer);
});


test("a transient widget failure does not discard a durably appended plan", async () => {
  const pi = fakePi();
  pi.start("Persist even if the widget is unavailable");
  pi.ctx.ui.setWidget = () => {
    throw new Error("widget transport unavailable");
  };
  const result = await pi.tools.get("update_plan").execute("call-widget-failure", {
    title: "Durable checkpoint",
    tasks: [{ id: "work", title: "Complete the work", status: "in_progress" }],
  }, undefined, undefined, pi.ctx);
  assert.notEqual(result.isError, true);
  assert.equal(result.details.title, "Durable checkpoint");
  assert.equal(pi.appended.at(-1).data.title, "Durable checkpoint");
});

test("a newer run timestamp wins even when its revision counter restarts", () => {
  const olderRun = createTaskPlan({
    title: "Earlier run",
    tasks: [{ id: "old", title: "Old task", status: "in_progress" }],
    revision: 20,
  }, 100);
  const newRun = createTaskPlan({
    title: "New run",
    tasks: [{ id: "new", title: "New task", status: "in_progress" }],
    revision: 1,
  }, 200);
  assert.equal(freshestTaskPlan(olderRun, newRun), newRun);
});


test("a single-step plan is nudged until its final task is explicitly advanced", async () => {
  const pi = fakePi();
  pi.start("Complete one focused task");
  await pi.tools.get("update_plan").execute("single-step-plan", {
    title: "Single step",
    tasks: [{ id: "only", title: "Complete the focused task", status: "in_progress" }],
  }, undefined, undefined, pi.ctx);
  for (let turn = 0; turn < PLAN_NUDGE_TURNS; turn += 1) {
    await pi.handlers.get("turn_end")({ turnIndex: turn }, pi.ctx);
  }
  const nudged = pi.handlers.get("context")({
    messages: [{ role: "user", content: "continue", timestamp: 1 }],
  }, pi.ctx);
  assert.match(nudged.messages.at(-1).content, /even when it is the final step/);
  const result = await pi.tools.get("advance_task").execute("single-step-final", {}, undefined, undefined, pi.ctx);
  assert.deepEqual(result.details.tasks.map((task) => task.status), ["completed"]);
  await pi.handlers.get("turn_end")({ turnIndex: PLAN_NUDGE_TURNS }, pi.ctx);
  assert.equal(pi.handlers.get("context")({
    messages: [{ role: "user", content: "continue", timestamp: 2 }],
  }, pi.ctx), undefined, "a completed single-step plan no longer needs reminders");
});


test("a user request keeps normal and delegated tools visible but gates execution until update_plan persists", async () => {
  const pi = fakePi();
  pi.registerDynamicTool("agent");
  const initialTools = pi.activeTools;
  pi.start("Inspect and fix the issue");

  // The model must be able to distinguish available tools from tools temporarily blocked by policy.
  assert.deepEqual(pi.activeTools, initialTools);
  assert.ok(pi.activeTools.includes("bash"));
  assert.ok(pi.activeTools.includes("read"));
  assert.ok(pi.activeTools.includes("agent"));
  assert.ok(pi.activeTools.includes("update_plan"));
  assert.deepEqual(
    pi.handlers.get("tool_call")({ toolName: "bash", toolCallId: "bash-1", input: {} }, pi.ctx),
    {
      block: true,
      reason: "Create and persist the model-authored task plan with update_plan before using any other tool.",
    },
  );
  assert.deepEqual(
    pi.handlers.get("tool_call")({ toolName: "agent", toolCallId: "agent-1", input: {} }, pi.ctx),
    {
      block: true,
      reason: "Create and persist the model-authored task plan with update_plan before using any other tool.",
    },
  );
  assert.equal(pi.handlers.get("tool_call")({ toolName: "update_plan", toolCallId: "plan-1", input: {} }, pi.ctx), undefined);
  assert.equal(pi.handlers.get("tool_call")({
    toolName: "update_plan", toolCallId: "nested-plan", parentToolCallId: "codemode-1", input: {},
  }, pi.ctx).block, true);

  const result = await pi.tools.get("update_plan").execute("model-plan", {
    title: "Fix the issue",
    tasks: [{ id: "inspect", title: "Inspect and fix the issue", status: "in_progress" }],
  }, undefined, undefined, pi.ctx);
  assert.notEqual(result.isError, true);
  assert.deepEqual(pi.activeTools, initialTools, "planning release changes permission, not tool visibility");
  assert.equal(pi.handlers.get("tool_call")({
    toolName: "bash", toolCallId: "bash-2", input: {},
  }, pi.ctx), undefined, "the same visible tool becomes executable after persistence");
});

test("queued user messages establish a fresh planning gate without a new agent-start event", async () => {
  const pi = fakePi();
  pi.start("First request");
  await pi.tools.get("update_plan").execute("first-plan", {
    title: "First request",
    tasks: [{ id: "first", title: "Finish the first request", status: "in_progress" }],
  }, undefined, undefined, pi.ctx);
  assert.ok(pi.activeTools.includes("bash"));

  const toolsBeforeQueuedRequest = pi.activeTools;
  pi.deliverUserMessage("Second request");
  assert.deepEqual(pi.activeTools, toolsBeforeQueuedRequest, "queued requests do not hide normal tools");
  assert.ok(pi.activeTools.includes("write"));
  assert.equal(pi.handlers.get("tool_call")({
    toolName: "write", toolCallId: "write-2", input: {},
  }, pi.ctx).block, true);

  await pi.tools.get("update_plan").execute("second-plan", {
    title: "Second request",
    tasks: [{ id: "second", title: "Finish the second request", status: "in_progress" }],
  }, undefined, undefined, pi.ctx);
  assert.ok(pi.activeTools.includes("write"));
});

test("custom trigger turns do not establish a planning gate or mutate the user plan", () => {
  const pi = fakePi();
  const before = pi.activeTools;
  pi.startCustom();
  assert.deepEqual(pi.activeTools, before);
  assert.equal(pi.handlers.get("tool_call")({
    toolName: "bash", toolCallId: "background-bash", input: {},
  }, pi.ctx), undefined);
  assert.equal(pi.handlers.get("tool_call")({
    toolName: "update_plan", toolCallId: "background-plan", input: {},
  }, pi.ctx).block, true);
  assert.equal(pi.handlers.get("tool_call")({
    toolName: "advance_task", toolCallId: "background-advance", input: {},
  }, pi.ctx).block, true);
});

test("dynamic tools registered during planning are preserved when the gate is released", async () => {
  const pi = fakePi();
  pi.start("Connect an MCP server and then work");
  pi.registerDynamicTool("mcp__late_server__search");
  await pi.tools.get("update_plan").execute("dynamic-plan", {
    title: "MCP task",
    tasks: [{ id: "work", title: "Use the connected MCP tool", status: "in_progress" }],
  }, undefined, undefined, pi.ctx);
  assert.ok(pi.activeTools.includes("bash"));
  assert.ok(pi.activeTools.includes("mcp__late_server__search"));
});

test("planning recovery requests a bounded hidden continuation and then fails closed", () => {
  const pi = fakePi();
  pi.start("Do the work");
  const settle = pi.handlers.get("agent_before_settle");
  const event = () => ({ continue: false, context: { canContinue: true } });
  const first = settle(event(), pi.ctx);
  assert.equal(first.continue, true);
  assert.equal(first.entries[0].display, false);
  assert.match(first.entries[0].content, /call update_plan now/i);
  const second = settle(event(), pi.ctx);
  assert.equal(second.continue, true);
  const exhausted = settle(event(), pi.ctx);
  assert.equal(exhausted, undefined);
  pi.handlers.get("agent_settled")({ aborted: false }, pi.ctx);
  assert.equal(pi.notifications.length, 1);
  assert.equal(pi.notifications[0].type, "error");
  assert.ok(pi.activeTools.includes("bash"), "failed planning keeps the normal tool definitions visible");
  assert.equal(pi.handlers.get("tool_call")({
    toolName: "bash", toolCallId: "bash-after-failure", input: {},
  }, pi.ctx).block, true, "failed planning still blocks execution");
});

test("a final reconciliation asks the model to resolve unfinished tasks without changing their statuses", async () => {
  const pi = fakePi();
  pi.start("Finish the implementation");
  await pi.tools.get("update_plan").execute("final-plan", {
    title: "Implementation",
    tasks: [
      { id: "done", title: "Inspect the issue", status: "completed" },
      { id: "work", title: "Implement the fix", status: "in_progress" },
      { id: "later", title: "Verify the fix", status: "pending" },
    ],
  }, undefined, undefined, pi.ctx);
  const settle = pi.handlers.get("agent_before_settle");
  const event = () => ({ continue: false, context: { canContinue: true } });
  const first = settle(event(), pi.ctx);
  assert.equal(first.continue, true);
  assert.equal(first.entries[0].display, false);
  assert.match(first.entries[0].content, /Implement the fix/);
  const second = settle(event(), pi.ctx);
  assert.equal(second.continue, true);
  assert.equal(settle(event(), pi.ctx), undefined);
  assert.deepEqual(pi.appended.at(-1).data.tasks.map((task) => task.status), [
    "completed", "in_progress", "pending",
  ], "the host never changes task statuses during reconciliation");
});

test("persistence failure keeps the planning gate closed", async () => {
  const pi = fakePi();
  pi.start("Persist a plan");
  pi.failAppend = true;
  const result = await pi.tools.get("update_plan").execute("failed-plan", {
    title: "Must not unlock",
    tasks: [{ id: "task", title: "Do the work", status: "in_progress" }],
  }, undefined, undefined, pi.ctx);
  assert.equal(result.isError, true);
  assert.ok(pi.activeTools.includes("bash"), "persistence failure does not hide normal tools");
  assert.equal(pi.handlers.get("tool_call")({
    toolName: "bash", toolCallId: "bash-after-persistence-failure", input: {},
  }, pi.ctx).block, true, "persistence failure keeps the execution gate closed");
  assert.equal(pi.appended.length, 0);
});
