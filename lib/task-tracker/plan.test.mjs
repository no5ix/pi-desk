import test from "node:test";
import assert from "node:assert/strict";
import { advanceTaskPlan, completeUnfinishedTasks, createStarterTaskPlan, createTaskPlan, freshestTaskPlan, inferTaskPlanFocus, INFERRED_FOCUS_TURNS, inferredFocusTurnsPerRow, parseTaskPlanLines, PLAN_NUDGE_BUDGET, PLAN_NUDGE_TURNS, planNudgeDue, planNudgeTurnThreshold, subagentProgressFromMessages, taskPlanActiveIndex, taskPlanFromMessages, taskPlanFromSessionEntries, taskPlanNudgeText, taskPlanProgress } from "./plan.ts";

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

test("the card's dot walks forward with a run that never calls a plan tool", () => {
  const plan = steps(["in_progress", "pending", "pending", "pending"]);
  const perRow = inferredFocusTurnsPerRow(plan.tasks.length);
  assert.equal(perRow, INFERRED_FOCUS_TURNS * 4, "a plan of four rows costs four cycles per row");
  assert.equal(inferTaskPlanFocus(plan, perRow - 1), null);
  const moved = inferTaskPlanFocus(plan, perRow);
  assert.equal(moved.focus.index, 1);
  assert.equal(moved.focus.inferred, true);
  // The inference moves the dot and nothing else: the statuses and the header's fraction stay the
  // agent's claim, because a long run on row 1 has proven no step finished.
  assert.deepEqual(moved.tasks.map((task) => task.status), ["in_progress", "pending", "pending", "pending"]);
  assert.equal(taskPlanProgress(moved).completed, 0);
  // It stops at the last row, never past it.
  assert.equal(inferTaskPlanFocus(plan, perRow * 40).focus.index, 3);
  // A dot already exactly there is no news: the beat publishes nothing.
  assert.equal(inferTaskPlanFocus(moved, perRow), null);
  // Nothing to follow: a one-row plan, and a plan with every row accounted for.
  assert.equal(inferTaskPlanFocus(createTaskPlan({ title: "Tiny", tasks: [{ id: "a", title: "Do it", status: "in_progress" }] }), 400), null);
  assert.equal(inferTaskPlanFocus(steps(["completed", "completed"]), 40), null);
});
test("the dot's pace is the plan's length: a long run does not camp on the final step", () => {
  // Measured session 01a25f22: a 10-step plan, one `update_plan`, one `advance_task`, 225 assistant
  // turns. The flat four turns per row walked the dot to the last row in ten minutes and froze there
  // for the remaining fifty — a panel that says "the final step is running" for an hour beside a
  // `1/10` meter is not a progress panel.
  const plan = steps(["completed", "in_progress", ...Array.from({ length: 8 }, () => "pending")]);
  const perRow = inferredFocusTurnsPerRow(10);
  assert.equal(perRow, 40);
  assert.equal(inferTaskPlanFocus(plan, 60)?.focus.index, 2, "60 turns is one row on a ten-row plan");
  const walked = inferTaskPlanFocus(plan, 225);
  assert.equal(walked.focus.index, 6, "an hour of a ten-step run is row 7, not the last row");
  assert.equal(walked.focus.inferred, true);
  assert.equal(taskPlanProgress(walked).completed, 1, "the walk marks nothing: the meter stays 1/10");
  // The walk never lands on a row the plan says is finished.
  const gaps = steps(["in_progress", "completed", "completed", "pending", "completed"]);
  assert.equal(inferTaskPlanFocus(gaps, inferredFocusTurnsPerRow(5) * 4)?.focus.index, 3);
  // Every remaining row finished: there is nothing ahead to dot, so the row the plan states stands.
  const done = steps(["in_progress", "completed", "completed"]);
  assert.equal(inferTaskPlanFocus(done, 400), null);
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

test("the focus survives the wire, and an index outside the plan is dropped, not trusted", () => {
  const plan = createTaskPlan({ title: "Focused", tasks: steps(["in_progress", "pending"]).tasks, focus: { index: 1, inferred: true } }, 5);
  assert.deepEqual(parseTaskPlanLines([JSON.stringify(plan)])?.focus, { index: 1, inferred: true });
  const outOfRange = parseTaskPlanLines([JSON.stringify({ ...plan, focus: { index: 9, inferred: true } })]);
  assert.equal(outOfRange?.focus, undefined);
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
