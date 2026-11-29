import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { projectCounts, runningBySession, runningCountsFromSessions } = await jiti.import("./running-view.ts");

/**
 * The numbers the app's controls wear, from the running feed.
 *
 * The failure this pins is the title row's chip hiding while background tasks run. The feed is
 * per conversation; the chip is a control of the project, and it is on screen in a fresh composer
 * (no conversation selected), in a conversation whose work runs in a sibling, and on a page reload
 * that never opened the card. Keyed on the selected conversation, all three read `0`.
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

test("the chip's gate holds in the three cases a per-conversation number loses", () => {
  const counts = runningCountsFromSessions({ "s-1": { running: 1, unseenFailed: 0, cwd: PROJECT } });
  const shows = (pair) => pair.running > 0 || pair.unseenFailed > 0;

  // 1. A fresh composer: the page shows a folder, no conversation.
  assert.equal(shows(projectCounts(counts, PROJECT)), true, "a task running in the project shows the chip with no conversation selected");
  // 2. A sibling conversation selected: the reader's own conversation is idle.
  assert.equal(shows(projectCounts(counts, PROJECT)), true, "work in one conversation is the project's news in another");
  // 3. A page reload: the seed and the replayed frame carry the same map the stream pushed.
  const reloaded = runningCountsFromSessions({ "s-1": { running: 1, unseenFailed: 0, cwd: PROJECT } });
  assert.equal(shows(projectCounts(reloaded, PROJECT)), true, "a mount that never opened the card sees the running task");

  // A conversation of no project (a bridge that never learned one) belongs to no chip.
  const orphan = runningCountsFromSessions({ "s-9": { running: 2, unseenFailed: 0 } });
  assert.deepEqual(projectCounts(orphan, PROJECT), { running: 0, unseenFailed: 0 }, "a conversation with no folder is in no project");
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
