import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { projectCounts, runningBySession, runningConversationIds, runningCountsFromSessions } = await jiti.import("./running-view.ts");

/**
 * The numbers the app's controls wear, from the running feed.
 *
 * The feed is per conversation, and the app's controls are per conversation: the sidebar's row
 * asks about its own, and so does the title row's chip, because the card it opens lists one
 * conversation (`app/api/background-tasks` takes a session id). `projectCounts` is the folder-wide
 * answer, kept for a control that asks the folder-wide question; worn by the chip it was the
 * regression — a breathing `1` above a card that said "No background tasks".
 */

const PROJECT = "/repo/project";
const OTHER = "/repo/other";

test("the project's number is the sum of the project's conversations", () => {
  const counts = runningCountsFromSessions({
    "s-1": { running: 2, unseenFailed: 0, cwd: PROJECT },
    "s-2": { running: 1, unseenFailed: 1, cwd: PROJECT },
    "s-3": { running: 4, unseenFailed: 0, cwd: OTHER },
  });
  assert.deepEqual(projectCounts(counts, PROJECT), { running: 3, unseenFailed: 1 }, "both of the project's conversations count, the sibling's failure with them");
  assert.deepEqual(projectCounts(counts, OTHER), { running: 4, unseenFailed: 0 }, "another project's work is not this project's news");
});

test("the folder's sum answers the folder-wide question", () => {
  const counts = runningCountsFromSessions({ "s-1": { running: 1, unseenFailed: 0, cwd: PROJECT } });
  const shows = (pair) => pair.running > 0 || pair.unseenFailed > 0;

  // A task running in one conversation of the folder is the folder's news, summed across it.
  assert.equal(shows(projectCounts(counts, PROJECT)), true, "the folder sees its conversation's running task");
  // A page reload: the seed and the replayed frame carry the same map the stream pushed.
  const reloaded = runningCountsFromSessions({ "s-1": { running: 1, unseenFailed: 0, cwd: PROJECT } });
  assert.equal(shows(projectCounts(reloaded, PROJECT)), true, "a mount that never opened the card sees the running task");

  // A conversation of no project (a bridge that never learned one) joins no folder's sum.
  const orphan = runningCountsFromSessions({ "s-9": { running: 2, unseenFailed: 0 } });
  assert.deepEqual(projectCounts(orphan, PROJECT), { running: 0, unseenFailed: 0 }, "a conversation with no folder is in no project");
});

test("a sibling's task is not news for the conversation on screen", () => {
  // The chip's gate is the selected conversation's pair, and the card it opens lists that
  // conversation: a sibling's running task moves the sidebar's row mark, not this page's chip.
  const counts = runningCountsFromSessions({ sibling: { running: 1, unseenFailed: 0, cwd: PROJECT } });
  const shows = (pair) => pair.running > 0 || pair.unseenFailed > 0;

  assert.equal(shows(counts.selected ?? { running: 0, unseenFailed: 0 }), false, "a conversation with no tasks of its own wears no chip");
  assert.deepEqual(runningBySession(counts), { sibling: 1 }, "the sibling's row carries the mark");
  assert.deepEqual(projectCounts(counts, PROJECT), { running: 1, unseenFailed: 0 }, "the folder's sum stays a separate answer");
});

test("a conversation with nothing to report is no news", () => {
  const counts = runningCountsFromSessions({
    "s-1": { running: 0, unseenFailed: 0, cwd: PROJECT },
    "s-2": { running: 1, unseenFailed: 0, cwd: PROJECT },
  });
  assert.deepEqual(Object.keys(counts), ["s-2"], "an entry that means nothing is dropped, not kept at zero");
  assert.deepEqual(runningBySession(counts), { "s-2": 1 }, "the sidebar's rows follow the same set");
  assert.deepEqual(projectCounts(counts, null), { running: 0, unseenFailed: 0 }, "no folder, no number");
});

test("a count that is not a number reads as zero, never as NaN", () => {
  // The chip's number goes into the DOM; `NaN` there is a control that says nothing.
  const counts = runningCountsFromSessions({
    "s-1": { running: "two", unseenFailed: undefined, cwd: PROJECT },
    "s-2": { running: 3, unseenFailed: null, cwd: PROJECT },
  });
  assert.equal(counts["s-1"], undefined, "a conversation whose only count is unusable is not news");
  assert.deepEqual(projectCounts(counts, PROJECT), { running: 3, unseenFailed: 0 });
});

test("an unacknowledged failure is news after the work stops", () => {
  const counts = runningCountsFromSessions({ "s-1": { running: 0, unseenFailed: 2, cwd: PROJECT } });
  assert.deepEqual(projectCounts(counts, PROJECT), { running: 0, unseenFailed: 2 }, "the chip keeps its warning");
  assert.deepEqual(runningBySession(counts), { "s-1": 0 }, "and the row's running mark leaves");
});

test("a conversation a background task runs in is a running conversation", () => {
  // The sidebar's tiers ask: is this conversation live work, or finished? An agent that is idle
  // between a task's start and the run its completion wakes is not in `/api/agent/running`, and
  // counting only that list buried the row in the recency band under its finished neighbours.
  assert.deepEqual(
    runningConversationIds(new Set(["agent-turn"]), { "bg-task": 2, idle: 0 }),
    new Set(["agent-turn", "bg-task"]),
    "a live agent turn and a conversation with a task in flight are one tier",
  );
  assert.deepEqual(
    runningConversationIds(new Set(["agent-turn"]), { "bg-task": 0, settled: 0 }),
    new Set(["agent-turn"]),
    "a task that has stopped moves its row back down the list",
  );
  assert.deepEqual(runningConversationIds(undefined, undefined), new Set(), "no feed at all means nothing is running");
});
