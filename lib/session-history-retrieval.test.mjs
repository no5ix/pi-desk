import test from "node:test";
import assert from "node:assert/strict";
import { formatSessionHistoryForReview, getSessionHistoryDelta, retrieveActiveSessionHistory } from "./session-history-retrieval.ts";

const message = (id, role, content, extra = {}) => ({
  type: "message",
  id,
  timestamp: 100,
  message: { role, content, ...extra },
});

test("retrieves only human-authored user messages from the supplied active branch", () => {
  const entries = [
    message("u1", "user", "Original request"),
    message("a1", "assistant", "assistant analysis"),
    message("t1", "tool", "tool output"),
    message("u2", "user", [{ type: "text", text: "Follow-up" }]),
    { ...message("u3", "user", "host-generated"), customType: "supervisor-note" },
    message("u4", "user", "host custom", { customType: "host-message" }),
  ];
  const snapshot = retrieveActiveSessionHistory(entries);
  assert.deepEqual(snapshot.messages.map((item) => [item.id, item.text]), [
    ["u1", "Original request"],
    ["u2", "Follow-up"],
  ]);
  assert.equal(snapshot.leafId, "u4");
  assert.equal(snapshot.branchVersion.length, 24);
});

test("branch version changes when active branch identity changes", () => {
  const first = retrieveActiveSessionHistory([message("u1", "user", "Task"), message("a1", "assistant", "A")]);
  const edited = retrieveActiveSessionHistory([message("u1", "user", "Task"), message("a2", "assistant", "B")]);
  assert.equal(first.branchVersion, edited.branchVersion, "appending entries keeps the branch lineage stable");
  const rewrittenRoot = retrieveActiveSessionHistory([message("u9", "user", "Task"), message("a2", "assistant", "B")]);
  assert.notEqual(first.branchVersion, rewrittenRoot.branchVersion);
});

test("review context includes original intent and later follow-ups but not assistant/tool text", () => {
  const text = formatSessionHistoryForReview([
    message("u1", "user", "Build the feature"),
    message("a1", "assistant", "secret internal reasoning"),
    message("u2", "user", "Also fix the regression"),
    message("tool1", "tool", "tool output"),
  ]);
  assert.match(text, /Original user request/);
  assert.match(text, /Build the feature/);
  assert.match(text, /User follow-up 1/);
  assert.match(text, /Also fix the regression/);
  assert.doesNotMatch(text, /secret internal reasoning|tool output/);
});

test("review context is bounded", () => {
  const text = formatSessionHistoryForReview([message("u1", "user", "x".repeat(500))], 180);
  assert.ok(text.length <= 180);
  assert.match(text, /history truncated|context budget reached/);
});

test("history delta returns only user messages after a valid cursor", () => {
  const snapshot = retrieveActiveSessionHistory([
    message("u1", "user", "Original"),
    message("a1", "assistant", "Assistant"),
    message("u2", "user", "Follow-up"),
    message("a2", "assistant", "Latest"),
  ]);
  const delta = getSessionHistoryDelta(snapshot, { branchVersion: snapshot.branchVersion, afterEntryId: "a1" });
  assert.equal(delta.reset, false);
  assert.deepEqual(delta.messages.map((item) => item.text), ["Follow-up"]);
});

test("history delta requests a full resync when its cursor is missing or branch lineage changes", () => {
  const snapshot = retrieveActiveSessionHistory([message("u1", "user", "Original"), message("u2", "user", "Follow-up")]);
  const missingCursor = getSessionHistoryDelta(snapshot, { branchVersion: snapshot.branchVersion, afterEntryId: "gone" });
  assert.equal(missingCursor.reset, true);
  assert.equal(missingCursor.messages.length, 2);
  const changedBranch = getSessionHistoryDelta(snapshot, { branchVersion: "different", afterEntryId: "u1" });
  assert.equal(changedBranch.reset, true);
  assert.equal(changedBranch.messages.length, 2);
});

test("history excludes supervisor-generated continuation prompts from user intent", () => {
  const snapshot = retrieveActiveSessionHistory([
    message("u1", "user", "Original user request"),
    message("host1", "user", "Pi Supervisor: inspect the work and continue autonomously."),
    message("u2", "user", "Actual user follow-up"),
  ], { sessionId: "worker-session-1" });
  assert.deepEqual(snapshot.messages.map((item) => item.text), [
    "Original user request",
    "Actual user follow-up",
  ]);
});

test("compaction summaries preserve derived context and participate in incremental deltas", () => {
  const entries = [
    message("u1", "user", "Follow-up after compaction"),
    { type: "compaction", id: "c1", parentId: null, timestamp: "2026-12-27T00:00:00.000Z", summary: "The original task was to implement the history feature." },
    message("a1", "assistant", "Working"),
    message("u2", "user", "Also cover the branch reset case"),
  ];
  const snapshot = retrieveActiveSessionHistory(entries);
  assert.equal(snapshot.summaries[0].text, "The original task was to implement the history feature.");
  const delta = getSessionHistoryDelta(snapshot, { branchVersion: snapshot.branchVersion, afterEntryId: "c1" });
  assert.equal(delta.reset, false);
  assert.deepEqual(delta.messages.map((item) => item.text), ["Also cover the branch reset case"]);
  assert.equal(delta.summaries.length, 0);
});

test("a cursor at the last shared ancestor returns the new active-branch suffix", () => {
  const oldBranch = retrieveActiveSessionHistory([
    message("u1", "user", "Original"),
    message("a1", "assistant", "Shared"),
    message("u2-old", "user", "Old branch follow-up"),
  ]);
  const newBranch = retrieveActiveSessionHistory([
    message("u1", "user", "Original"),
    message("a1", "assistant", "Shared"),
    message("a2-new", "assistant", "New branch"),
    message("u2-new", "user", "New branch follow-up"),
  ]);
  const delta = getSessionHistoryDelta(newBranch, {
    branchVersion: oldBranch.branchVersion,
    afterEntryId: "a1",
  });
  assert.equal(delta.reset, false);
  assert.deepEqual(delta.messages.map((item) => item.text), ["New branch follow-up"]);
  const staleLeaf = getSessionHistoryDelta(newBranch, {
    branchVersion: oldBranch.branchVersion,
    afterEntryId: "u2-old",
  });
  assert.equal(staleLeaf.reset, true);
});

test("an empty active branch accepts its explicit null cursor without repeated resets", () => {
  const snapshot = retrieveActiveSessionHistory([]);
  const first = getSessionHistoryDelta(snapshot);
  assert.equal(first.reset, true);
  const next = getSessionHistoryDelta(snapshot, {
    branchVersion: first.branchVersion,
    afterEntryId: null,
  });
  assert.equal(next.reset, false);
  assert.deepEqual(next.messages, []);
  assert.deepEqual(next.summaries, []);
});

test("a pending cursor at the exact end of an entry is rejected", () => {
  const snapshot = retrieveActiveSessionHistory([message("u1", "user", "short")]);
  const delta = getSessionHistoryDelta(snapshot, {
    branchVersion: snapshot.branchVersion,
    afterEntryId: null,
    pendingEntryId: "u1",
    pendingEntryOffset: "short".length,
  });
  assert.equal(delta.reset, true);
});

test("a pending history cursor with an out-of-range offset forces a full resync", () => {
  const snapshot = retrieveActiveSessionHistory([message("u1", "user", "short")]);
  const delta = getSessionHistoryDelta(snapshot, {
    branchVersion: snapshot.branchVersion,
    afterEntryId: null,
    pendingEntryId: "u1",
    pendingEntryOffset: 999,
  });
  assert.equal(delta.reset, true);
});
