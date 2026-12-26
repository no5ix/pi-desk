import assert from "node:assert/strict";
import test from "node:test";
import { hasSuccessfulSessionHistoryRead } from "./session-history-tool-validation.mjs";

function call(id = "call-1", input = {}) {
  return {
    type: "message",
    message: {
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: id, toolName: "get_session_history", input }],
    },
  };
}

function result({
  id = "call-1",
  sessionId = "worker-1",
  reset = true,
  messages = [{ id: "u1", text: "Build the requested feature." }],
  summaries = [],
  isError = false,
} = {}) {
  return {
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: id,
      toolName: "get_session_history",
      isError,
      content: [{ type: "text", text: JSON.stringify({
        session_id: sessionId,
        branch_version: "branch-v1",
        reset,
        messages,
        summaries,
        next_cursor: { known_branch_version: "branch-v1", after_entry_id: "u1" },
      }) }],
    },
  };
}

test("requires a successful history tool call in the current turn", () => {
  const entries = [call(), result()];
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 0), true);
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 2), false);
  assert.equal(hasSuccessfulSessionHistoryRead([], "worker-1", 0), false);
});

test("rejects failed, mismatched, malformed, or unpaired history results", () => {
  assert.equal(hasSuccessfulSessionHistoryRead([call(), result({ isError: true })], "worker-1"), false);
  assert.equal(hasSuccessfulSessionHistoryRead([call(), result({ sessionId: "other-worker" })], "worker-1"), false);
  assert.equal(hasSuccessfulSessionHistoryRead([result()], "worker-1"), false);
  const malformed = result();
  malformed.message.content = [{ type: "text", text: "not JSON" }];
  assert.equal(hasSuccessfulSessionHistoryRead([call(), malformed], "worker-1"), false);
});

test("an unchanged delta is valid only when earlier history in the transcript established context", () => {
  const entries = [
    call("initial"),
    result({ id: "initial" }),
    call("delta", { known_branch_version: "branch-v1", after_entry_id: "u1" }),
    result({ id: "delta", reset: false, messages: [], summaries: [] }),
  ];
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 2), true);
  assert.equal(hasSuccessfulSessionHistoryRead(entries.slice(2), "worker-1", 0), false);
});

test("rejects a forged cursor that skips unseen messages on the active branch", () => {
  const entries = [
    call("initial"),
    result({ id: "initial" }),
    call("forged", { known_branch_version: "branch-v1", after_entry_id: "later-unread-entry" }),
    result({ id: "forged", reset: false, messages: [], summaries: [] }),
  ];
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 2), false);
});

test("a subsequent page must use the exact cursor returned by the previous page", () => {
  const entries = [
    call("initial"),
    result({ id: "initial" }),
    call("wrong", { known_branch_version: "branch-v1", after_entry_id: null }),
    result({ id: "wrong", reset: false, messages: [], summaries: [] }),
  ];
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 2), false);
});

test("a reset to an empty branch invalidates previously cached history", () => {
  const entries = [
    call("initial"),
    result({ id: "initial" }),
    call("reset", { known_branch_version: "branch-v1", after_entry_id: "u1" }),
    result({ id: "reset", reset: true, messages: [], summaries: [] }),
  ];
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 2), false);
});

test("a successful reset with current user context establishes the new history", () => {
  const entries = [
    call("initial"),
    result({ id: "initial" }),
    call("reset", { known_branch_version: "branch-v1", after_entry_id: "u1" }),
    result({ id: "reset", reset: true, messages: [{ id: "u2", text: "New branch request" }] }),
  ];
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 2), true);
});
