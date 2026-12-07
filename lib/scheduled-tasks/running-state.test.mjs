import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { reconcileRunningTaskIds, runningTaskIdsFromList } = await createJiti(import.meta.url).import("./running-state.ts");

const view = (id, lastRun) => ({ id, lastRun });

test("the list is the authority on which tasks are running", () => {
  const tasks = [
    view("running", { runId: "a", status: "running" }),
    view("done", { runId: "b", status: "succeeded" }),
    view("skipped", { runId: "c", status: "skipped" }),
    view("never", null),
  ];
  assert.deepEqual([...runningTaskIdsFromList(tasks)], ["running"]);
});

test("a lost run_finished frame stops leaving a finished task badged Running", () => {
  // The frame that opened the run arrived; the one that closed it never did (reconnect, slept tab,
  // a frame the stream's backlog dropped, a web process restarted mid-run). The list answer lands.
  const next = reconcileRunningTaskIds({
    askedRunning: new Set(["task"]),
    liveRunning: new Set(["task"]),
    serverRunning: runningTaskIdsFromList([view("task", { runId: "r", status: "succeeded" })]),
  });
  assert.equal(next.has("task"), false);
});

test("a run the page never heard about is badged from the list", () => {
  // The page opened mid-run, or `run_started` itself was the frame that was lost.
  const next = reconcileRunningTaskIds({
    askedRunning: new Set(),
    liveRunning: new Set(),
    serverRunning: runningTaskIdsFromList([view("task", { runId: "r", status: "running" })]),
  });
  assert.deepEqual([...next], ["task"]);
});

test("an answer read before a run started does not take the run's badge away", () => {
  // `run_started` landed while a `GET` was already in flight, so this response cannot know the run.
  const next = reconcileRunningTaskIds({
    askedRunning: new Set(),
    liveRunning: new Set(["task"]),
    serverRunning: runningTaskIdsFromList([view("task", { runId: "r", status: "succeeded" })]),
  });
  assert.deepEqual([...next], ["task"]);
});

test("running tasks the list no longer knows are dropped", () => {
  const next = reconcileRunningTaskIds({
    askedRunning: new Set(["deleted"]),
    liveRunning: new Set(["deleted"]),
    serverRunning: runningTaskIdsFromList([]),
  });
  assert.equal(next.size, 0);
});
