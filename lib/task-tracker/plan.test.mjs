import test from "node:test";
import assert from "node:assert/strict";
import { advanceTaskPlan, completeUnfinishedTasks, createStarterTaskPlan, createTaskPlan, freshestTaskPlan, parseTaskPlanLines, parseTaskPlanTasks, PLAN_NUDGE_BUDGET, PLAN_NUDGE_TURNS, PLAN_STALE_TURNS, planNudgeDue, planNudgeTurnThreshold, subagentProgressFromMessages, taskPlanActiveIndex, taskPlanFromMessages, taskPlanFromSessionEntries, taskPlanNudgeText, taskPlanProgress } from "./plan.ts";

test("creates one-step starters for simple prompts and multi-step starters for complex prompts", () => {
  const tiny = createStarterTaskPlan("Fix the icon alignment", 123);
  assert.equal(tiny.updatedAt, 123);
  assert.equal(tiny.title, "Fix the icon alignment");
  assert.deepEqual(tiny.tasks, [{
    id: "request",
    title: "Implement the requested change",
    status: "in_progress",
  }]);
  const spaced = createStarterTaskPlan("  Fix   the   icon   alignment  ", 234);
  assert.equal(spaced.title, "Fix the icon alignment");
  assert.equal(spaced.tasks[0].title, "Implement the requested change");
  const checklist = createStarterTaskPlan("Fix it ASAP on the current branch. Don't test; commit and push:\n1. On the Task Progress header, change hover styling for the edit button.\n2. On every task row, change the down-arrow hover styling.", 345);
  assert.equal(checklist.title, "Task Progress hover styling");
  assert.equal(checklist.tasks.length, 2);
  assert.match(checklist.tasks[0].title, /edit button/);
  assert.match(checklist.tasks[1].title, /down-arrow/);
  assert.deepEqual(checklist.tasks.map((task) => task.status), ["in_progress", "pending"]);
  assert.notEqual(checklist.title, checklist.tasks[0].title);

  const complex = createStarterTaskPlan("Please inspect the existing implementation, then refactor the runtime lifecycle so background tasks survive a server restart. Also update the UI, add regression coverage, and verify that failures are handled without losing task state.", 346);
  assert.equal(complex.tasks.length, 3);
  assert.deepEqual(complex.tasks.map((task) => task.status), ["in_progress", "pending", "pending"]);
  assert.match(complex.tasks[0].title, /Inspect/);
  assert.match(complex.tasks[1].title, /Implement/);
  assert.match(complex.tasks[2].title, /Review/);
  const empty = createStarterTaskPlan("", 456);
  assert.equal(empty.title, "New task");
  assert.equal(empty.tasks.length, 1);
  assert.equal(empty.tasks[0].status, "in_progress");
});

test("creates a validated task plan and computes progress", () => {
  const plan = createTaskPlan({
    title: "Implement task tracking",
    tasks: [
      { id: "inspect", title: "Inspect code", status: "completed" },
      { id: "ui", title: "Build UI", status: "in_progress" },
      { id: "verify", title: "Verify", status: "pending" },
    ],
  }, 123);
  assert.equal(plan.updatedAt, 123);
  assert.deepEqual(taskPlanProgress(plan), { completed: 1, total: 3, percent: 33 });
  assert.deepEqual(parseTaskPlanLines([JSON.stringify(plan)]), plan);
});

test("advances one completed task and activates the next pending task", () => {
  const plan = createTaskPlan({ title: "Migration", tasks: [
    { id: "inspect", title: "Inspect legacy code", status: "completed" },
    { id: "extract", title: "Extract model logic", status: "in_progress" },
    { id: "view", title: "Build SwiftUI view", status: "pending" },
    { id: "service", title: "Rewrite service", status: "pending" },
    { id: "verify", title: "Build and verify", status: "pending" },
  ] }, 100);

  const next = advanceTaskPlan(plan, 200);
  assert.equal(next.updatedAt, 200);
  assert.deepEqual(next.tasks.map((task) => task.status), [
    "completed", "completed", "in_progress", "pending", "pending",
  ]);
  const afterNext = advanceTaskPlan(next, 300);
  assert.deepEqual(afterNext.tasks.map((task) => task.status), [
    "completed", "completed", "completed", "in_progress", "pending",
  ]);
  assert.equal(advanceTaskPlan(createTaskPlan({
    title: "No active task",
    tasks: [{ id: "done", title: "Done", status: "completed" }],
  })), null);
});

test("successful completion closes pending and in-progress tasks while preserving blocked tasks", () => {
  const plan = createTaskPlan({ title: "Finish work", tasks: [
    { id: "done", title: "Already done", status: "completed" },
    { id: "active", title: "Current task", status: "in_progress" },
    { id: "later", title: "Not started", status: "pending" },
    { id: "blocked", title: "Waiting on input", status: "blocked" },
  ] }, 100);
  const completed = completeUnfinishedTasks(plan, 200);
  assert.equal(completed.updatedAt, 200);
  assert.deepEqual(completed.tasks.map((task) => task.status), ["completed", "completed", "completed", "blocked"]);
  assert.equal(completeUnfinishedTasks(completed), null);
});

test("rejects duplicate ids, empty plans, and multiple active tasks", () => {
  assert.throws(() => createTaskPlan({ title: "x", tasks: [] }));
  assert.throws(() => createTaskPlan({ title: "x", tasks: [
    { id: "a", title: "A", status: "pending" },
    { id: "a", title: "B", status: "completed" },
  ] }));
  assert.throws(() => createTaskPlan({ title: "x", tasks: [
    { id: "a", title: "A", status: "in_progress" },
    { id: "b", title: "B", status: "in_progress" },
  ] }));
});

test("ignores malformed or oversized widget payloads", () => {
  assert.equal(parseTaskPlanLines(undefined), null);
  assert.equal(parseTaskPlanLines(["not json"]), null);
  assert.equal(parseTaskPlanLines(["x".repeat(16_001)]), null);
});

test("recovers the latest plan from transcript tool results and respects clear_plan", () => {
  const plan = createTaskPlan({ title: "Recovery", tasks: [{ id: "a", title: "A", status: "completed" }] }, 456);
  assert.deepEqual(taskPlanFromMessages([
    { role: "toolResult", toolName: "update_plan", details: plan },
  ]), plan);
  assert.equal(taskPlanFromMessages([
    { role: "toolResult", toolName: "update_plan", details: plan },
    { role: "toolResult", toolName: "clear_plan", details: { clearTaskPlan: true } },
  ]), null);
  assert.deepEqual(taskPlanFromMessages([
    { role: "toolResult", toolName: "update_plan", details: plan },
    { role: "toolResult", toolName: "update_plan", details: undefined, isError: true },
  ]), plan);
});


test("recovers the latest durable task plan session entry", () => {
  const first = createTaskPlan({ title: "First", tasks: [{ id: "a", title: "A", status: "completed" }] }, 100);
  const latest = createTaskPlan({ title: "Latest", tasks: [{ id: "b", title: "B", status: "in_progress" }] }, 200);
  const entry = (data) => ({ type: "custom", customType: "pi-desk-task-plan", data });
  assert.deepEqual(taskPlanFromSessionEntries([entry(first), entry(latest)]), latest);
  assert.equal(taskPlanFromSessionEntries([entry(first), entry({ clearTaskPlan: true })]), null);
  assert.deepEqual(taskPlanFromSessionEntries([entry({ clearTaskPlan: true }), entry(latest)]), latest);
  assert.deepEqual(taskPlanFromSessionEntries([
    { type: "message", message: { role: "toolResult", toolName: "update_plan", details: latest } },
  ]), latest);
  assert.equal(taskPlanFromSessionEntries([
    { type: "message", message: { role: "toolResult", toolName: "update_plan", details: latest } },
    { type: "message", message: { role: "toolResult", toolName: "clear_plan", details: { clearTaskPlan: true } } },
  ]), null);
});

test("aggregates subagent runs from transcript and lets live snapshots win", () => {
  const messages = [
    { role: "toolResult", details: { kind: "pi-web-subagent", sessionId: "child-1", profile: "explore", description: "Inspect runtime", status: "completed", createdAt: "2026-01-01" } },
    { role: "custom", details: { kind: "pi-web-subagent", sessionId: "child-2", profile: "general-purpose", description: "Implement UI", status: "running", createdAt: "2026-01-02" } },
  ];
  const live = new Map([["call-2", { details: { kind: "pi-web-subagent", sessionId: "child-2", profile: "general-purpose", description: "Implement UI", status: "completed", createdAt: "2026-01-02" } }]]);
  assert.deepEqual(subagentProgressFromMessages(messages, live).map((item) => [item.sessionId, item.status]), [
    ["child-1", "completed"],
    ["child-2", "completed"],
  ]);
});

const steps = (statuses) => createTaskPlan({
  title: "Fix three reports",
  tasks: statuses.map((status, index) => ({ id: `s${index + 1}`, title: `Step ${index + 1}`, status })),
});

test("the active row is the in-progress task, else the row after the last completed one", () => {
  assert.equal(taskPlanActiveIndex(steps(["in_progress", "pending", "pending"])), 0);
  assert.equal(taskPlanActiveIndex(steps(["completed", "in_progress", "pending"])), 1);
  // A plan whose agent forgot to mark anything in progress still has a row the run is on.
  assert.equal(taskPlanActiveIndex(steps(["completed", "pending", "pending"])), 1);
  assert.equal(taskPlanActiveIndex(steps(["pending", "pending"])), 0);
  assert.equal(taskPlanActiveIndex(steps(["completed", "completed"])), -1);
});

test("the card's dot is the row the plan states, and staleness is the run's own fact", () => {
  // The card once inferred a *row* from elapsed turns. The measured 10-step session (`01a25f22`,
  // 225 assistant turns, one `update_plan`, one `advance_task`) showed a breathing dot on the final
  // row with rows 2 to 9 hollow, and the reader's sentence was "it just skips 2-9 and jumps from the
  // 1st step to the 10th" — a dot downstream of unchecked rows is read as "those rows are done".
  // Nothing in the model moves the dot now: `taskPlanActiveIndex` is the row the plan states.
  const plan = steps(["completed", "in_progress", "pending", "pending"]);
  assert.equal(taskPlanActiveIndex(plan), 1);
  assert.equal(plan.stale, undefined, "a plan the run keeps current carries no staleness");
  assert.equal("focus" in plan, false, "no positional guess rides the plan at all");
});
test("staleness is the card's display field: bounded on the wire, never below the threshold", () => {
  const tasks = steps(["in_progress", "pending"]).tasks;
  // Under the threshold there is nothing to say, and it survives the wire that way.
  assert.equal(createTaskPlan({ title: "Current", tasks, stale: { turns: PLAN_STALE_TURNS - 1, asks: 0 } }).stale, undefined);
  const stale = createTaskPlan({ title: "Behind", tasks, stale: { turns: 45, asks: 3 } });
  assert.deepEqual(stale.stale, { turns: 45, asks: 3 });
  assert.deepEqual(parseTaskPlanLines([JSON.stringify(stale)])?.stale, { turns: 45, asks: 3 });
  // Junk on the wire is dropped, not trusted: a negative turn count is not "stale for -5 turns".
  assert.equal(parseTaskPlanLines([JSON.stringify({ ...stale, stale: { turns: -5, asks: 3 } })])?.stale, undefined);
  // The staleness is a note beside the plan: it never touches a status or the header's fraction.
  assert.deepEqual(stale.tasks.map((task) => task.status), ["in_progress", "pending"]);
  assert.equal(taskPlanProgress(stale).completed, 0);
});
test("the ask's ladder widens, so a long run is asked through the hour", () => {
  // The measured 225-turn run spent three asks inside its first 18 turns, then heard nothing about
  // its plan for the rest of the hour.
  assert.deepEqual([0, 1, 2, 3, 4].map(planNudgeTurnThreshold), [6, 18, 36, 60, 90]);
  assert.equal(planNudgeDue(PLAN_NUDGE_TURNS - 1, 0), false);
  assert.equal(planNudgeDue(PLAN_NUDGE_TURNS, 0), true);
  assert.equal(planNudgeDue(12, 0), true, "the first ask is due from its threshold on, not on a modulo beat");
  assert.equal(planNudgeDue(12, 1), false, "the second ask waits for a wider gap");
  assert.equal(planNudgeDue(18, 1), true);
  assert.equal(planNudgeDue(200, PLAN_NUDGE_BUDGET), false, "the budget closes the asks for this run");
});

test("the plan the card shows is the newer of the live widget and the persisted tool result", () => {
  const starter = steps(["in_progress", "pending"]);
  const stale = createTaskPlan({ title: "Starter", tasks: starter.tasks }, 100);
  const moved = createTaskPlan({
    title: "Real plan",
    tasks: [
      { id: "s1", title: "Step 1", status: "completed" },
      { id: "s2", title: "Step 2", status: "in_progress" },
    ],
  }, 200);
  // Presence is not freshness. The widget published at `before_agent_start` is the oldest view of
  // the plan there is, and preferring it because it exists is the card frozen on step 1.
  assert.equal(freshestTaskPlan(stale, moved).title, "Real plan");
  assert.equal(freshestTaskPlan(moved, stale).title, "Real plan");
  assert.equal(freshestTaskPlan(stale, null).title, "Starter");
  assert.equal(freshestTaskPlan(null, moved).title, "Real plan");
  assert.equal(freshestTaskPlan(null, null), null);
  // A tie keeps the live widget: it is the view the session published last.
  const twin = createTaskPlan({ title: "Twin", tasks: starter.tasks }, 100);
  assert.equal(freshestTaskPlan(stale, twin).title, "Starter");
});

test("the staleness survives the wire, and junk on it is dropped, not trusted", () => {
  const plan = createTaskPlan({ title: "Stale", tasks: steps(["in_progress", "pending"]).tasks, stale: { turns: 40, asks: 2 } }, 5);
  assert.deepEqual(parseTaskPlanLines([JSON.stringify(plan)])?.stale, { turns: 40, asks: 2 });
  const outOfRange = parseTaskPlanLines([JSON.stringify({ ...plan, stale: "yes" })]);
  assert.equal(outOfRange?.stale, undefined);
  assert.deepEqual(outOfRange?.tasks, plan.tasks);
});

test("a plan left behind for PLAN_NUDGE_TURNS turns is asked in the app's own words", () => {
  const plan = steps(["in_progress", "completed", "pending"]);
  assert.equal(taskPlanNudgeText(plan, PLAN_NUDGE_TURNS - 1), null);
  const text = taskPlanNudgeText(plan, PLAN_NUDGE_TURNS);
  assert.match(text, /Step 1/);
  assert.match(text, /1\/3 completed/);
  assert.match(text, /advance_task/);
  // Nothing to ask: a finished plan, and a one-row plan that has nowhere to move.
  assert.equal(taskPlanNudgeText(steps(["completed", "completed", "completed"]), 40), null);
  assert.equal(taskPlanNudgeText(createTaskPlan({ title: "Tiny", tasks: [{ id: "a", title: "Do it", status: "in_progress" }] }), 40), null);
});

test("parseTaskPlanTasks reads the task list in every shape a client sends it", () => {
  const list = [
    { id: "1", title: "Fix the schema", status: "in_progress" },
    { id: "2", title: "Pin it with tests", status: "pending" },
  ];
  const serialized = JSON.stringify(list);

  assert.deepEqual(parseTaskPlanTasks(list), list, "the array is already the answer");
  assert.deepEqual(parseTaskPlanTasks(serialized), list, "a client that serializes a list argument into text");
  assert.deepEqual(parseTaskPlanTasks(JSON.stringify({ tasks: list, title: "Whole arguments as text" })), list,
    "the whole arguments object, serialized");
  assert.deepEqual(parseTaskPlanTasks(`\`\`\`json\n${serialized}\n\`\`\``), list, "a fenced JSON block");
  assert.deepEqual(parseTaskPlanTasks(JSON.stringify(serialized)), list, "a string encoded twice");
  assert.deepEqual(parseTaskPlanTasks(list[0]), [list[0]], "one task object is one task");
  assert.deepEqual(parseTaskPlanTasks({ tasks: list }), list, "an object that names its tasks");

  // A plan the tool accepts is only useful when it reaches createTaskPlan, which keeps its own rules.
  const plan = createTaskPlan({ title: "From text", tasks: parseTaskPlanTasks(serialized) });
  assert.deepEqual(plan.tasks.map((task) => task.id), ["1", "2"]);

  for (const bad of ["not json at all", "\"just a word\"", "42", "null", "{}", 42, null, undefined]) {
    assert.throws(() => parseTaskPlanTasks(bad), /must be a list of tasks/, `${JSON.stringify(bad)} is not a list`);
  }
  assert.deepEqual(parseTaskPlanTasks(serialized), list, "the good case stays good after the sweep");
  // A list of strings is the shape the schema's coercion used to hand over; createTaskPlan still refuses it.
  assert.throws(() => createTaskPlan({ title: "Wrapped", tasks: parseTaskPlanTasks([serialized]) }), /non-empty id and title/);
});
