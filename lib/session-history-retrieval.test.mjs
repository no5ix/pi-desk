import test from "node:test";
import assert from "node:assert/strict";
import { formatSessionHistoryForReview, retrieveActiveSessionHistory } from "./session-history-retrieval.ts";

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
  assert.notEqual(first.branchVersion, edited.branchVersion);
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
