import test from "node:test";
import assert from "node:assert/strict";
import { advanceTaskPlan, completeUnfinishedTasks, createStarterTaskPlan, createTaskPlan, parseTaskPlanLines, subagentProgressFromMessages, taskPlanFromMessages, taskPlanFromSessionEntries, taskPlanProgress } from "./plan.ts";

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
