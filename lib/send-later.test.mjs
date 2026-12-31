import test from "node:test";
import assert from "node:assert/strict";
import { pendingSendLaterTasks } from "./send-later.ts";

/**
 * The dock's question: which Send Later prompts wait on THIS page. The tests use the
 * minimum the filter reads (id, cwd, targetSessionId, name, schedule); the view's other
 * fields belong to the cards, not to the filter.
 */
const sendLaterTask = (id, fields) => ({
  id,
  name: `Send later · ${id}`,
  prompt: `prompt ${id}`,
  cwd: "/repo",
  schedule: { kind: "once", at: "2099-01-01T00:00:00.000Z" },
  ...fields,
});

test("a conversation's dock lists the tasks that name it", () => {
  const mine = sendLaterTask("a", { targetSessionId: "s1" });
  const other = sendLaterTask("b", { targetSessionId: "s2" });
  assert.deepEqual(pendingSendLaterTasks([mine, other], "s1", undefined, []).map((t) => t.id), ["a"]);
});

test("a New Session page is served by the folder-targeted tasks for its folder", () => {
  // The runner mints the conversation when the moment arrives; until then the waiting
  // card belongs to the page that scheduled it, so the filter answers the New Session
  // page with tasks naming its cwd.
  const folderTask = sendLaterTask("a", { targetSessionId: undefined });
  const foreignFolder = sendLaterTask("b", { targetSessionId: undefined, cwd: "/elsewhere" });
  const conversationTask = sendLaterTask("c", { targetSessionId: "s1" });
  assert.deepEqual(
    pendingSendLaterTasks([folderTask, foreignFolder, conversationTask], null, undefined, [], "/repo").map((t) => t.id),
    ["a"],
  );
  assert.deepEqual(pendingSendLaterTasks([folderTask], null, undefined, [], null), []);
  assert.deepEqual(pendingSendLaterTasks([folderTask], null, undefined, [], "/repo2"), []);
});
