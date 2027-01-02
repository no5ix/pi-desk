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

test("a delivered prompt retires its waiting card when the runner reminted the session ID", () => {
  const delivered = sendLaterTask("a", {
    targetSessionId: "original-target",
    deliveredSessionIds: ["opened-session", "original-target"],
  });
  assert.deepEqual(
    pendingSendLaterTasks([delivered], "original-target", undefined, []).map((task) => task.id),
    [],
  );
});

test("a New Session page is served by the folder-targeted tasks for its folder", () => {
  // The runner mints the conversation when the moment arrives; until then the waiting
  // card belongs to the page that scheduled it, so the filter answers the New Session
  // page with tasks naming its cwd.
  const folderTask = sendLaterTask("a", { targetSessionId: undefined });
  const foreignFolder = sendLaterTask("b", { targetSessionId: undefined, cwd: "/elsewhere" });
  const conversationTask = sendLaterTask("c", { targetSessionId: "s1" });
  // The page record (the 7th argument) is the page's claim on the send: the page that
  // scheduled it (and the page the sidebar's row opens) carries the id; a fresh New
  // session's record is empty, so the folder's tasks do not hijack it.
  assert.deepEqual(
    pendingSendLaterTasks([folderTask, foreignFolder, conversationTask], null, undefined, [], "/repo", undefined, new Set(["a"])).map((t) => t.id),
    ["a"],
  );
  assert.deepEqual(pendingSendLaterTasks([folderTask], null, undefined, [], "/repo", undefined, new Set()).map((t) => t.id), []);
  assert.deepEqual(pendingSendLaterTasks([folderTask], null, undefined, [], null, undefined, new Set(["a"])), []);
  assert.deepEqual(pendingSendLaterTasks([folderTask], null, undefined, [], "/repo2", undefined, new Set(["a"])).map((t) => t.id), []);
});

test("a Send-now task is off the dock from the click, while its run is in flight", () => {
  // The press retires the card. Mid-flight the task still names the (new) conversation with
  // its prompt not arrived — the filter must not hand the card back, or the waiting bubble
  // reappears above the composer, lives for seconds, and vanishes again when the entry lands.
  const targeted = sendLaterTask("a", { targetSessionId: "s-new" });
  const untouched = sendLaterTask("b", { targetSessionId: "s-new" });
  const inFlight = new Set(["a"]);
  assert.deepEqual(
    pendingSendLaterTasks([targeted, untouched], "s-new", undefined, [], null, inFlight).map((t) => t.id),
    ["b"],
  );
  // The filter is the click's, not the store's: with the set empty the card is back (a failed
  // send leaves the task scheduled, and the reader must see it waiting again).
  assert.deepEqual(
    pendingSendLaterTasks([targeted], "s-new", undefined, [], null, new Set()).map((t) => t.id),
    ["a"],
  );
});

test("a folder-targeted send is hosted by the page that scheduled it, not by every fresh New session", () => {
  // The dock's per-cwd page record (lib/send-later.ts): the scheduling page's set contains
  // the task, so the card is there; a fresh New session's set is empty, so the page is clean
  // (the report "it would incorrectly open the previous new session"). The sidebar row's
  // click marks a page first, and that page shows the card.
  const folderTask = sendLaterTask("a", { targetSessionId: undefined });
  assert.deepEqual(
    pendingSendLaterTasks([folderTask], null, undefined, [], "/repo", undefined, new Set(["a"])).map((t) => t.id),
    ["a"],
  );
  assert.deepEqual(
    pendingSendLaterTasks([folderTask], null, undefined, [], "/repo", undefined, new Set()).map((t) => t.id),
    [],
  );
  // A task that names a conversation keeps the conversation's rule, record-free.
  const targeted = sendLaterTask("b", { targetSessionId: "s1" });
  assert.deepEqual(
    pendingSendLaterTasks([targeted], "s1", undefined, [], null, undefined, new Set()).map((t) => t.id),
    ["b"],
  );
});
