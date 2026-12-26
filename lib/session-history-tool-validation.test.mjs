import assert from "node:assert/strict";
import test from "node:test";
import { hasSuccessfulSessionHistoryRead } from "./session-history-tool-validation.mjs";

function call(id = "call-1", input = {}) {
  return {
    type: "message",
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id, name: "get_session_history", arguments: input }],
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
  truncated = false,
  afterEntryId = "u1",
  pendingEntryId,
  pendingEntryOffset,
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
        truncated,
        messages,
        summaries,
        next_cursor: {
          known_branch_version: "branch-v1",
          after_entry_id: afterEntryId,
          ...(truncated ? { pending_entry_id: pendingEntryId, pending_entry_offset: pendingEntryOffset } : {}),
        },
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

test("does not accept a verdict while a history page is still truncated", () => {
  const entries = [
    call("initial"),
    result({
      id: "initial",
      messages: [{ id: "u1", text: "First page" }],
      truncated: true,
      afterEntryId: null,
      pendingEntryId: "u1",
      pendingEntryOffset: 10,
    }),
    call("page-2", {
      known_branch_version: "branch-v1",
      after_entry_id: null,
      pending_entry_id: "u1",
      pending_entry_offset: 10,
    }),
    result({
      id: "page-2",
      reset: false,
      messages: [{ id: "u1", text: "Still partial" }],
      truncated: true,
      afterEntryId: null,
      pendingEntryId: "u1",
      pendingEntryOffset: 22,
    }),
  ];
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 2), false);
});

test("accepts complete pagination only after the exact pending cursor is resumed", () => {
  const entries = [
    call("initial"),
    result({
      id: "initial",
      messages: [{ id: "u1", text: "First chunk" }],
      truncated: true,
      afterEntryId: null,
      pendingEntryId: "u1",
      pendingEntryOffset: 10,
    }),
    call("page-2", {
      known_branch_version: "branch-v1",
      after_entry_id: null,
      pending_entry_id: "u1",
      pending_entry_offset: 10,
    }),
    result({
      id: "page-2",
      reset: false,
      messages: [{ id: "u1", text: "Remaining chunk" }],
      truncated: false,
      afterEntryId: "u2",
    }),
  ];
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 2), true);
});

test("accepts the completed final page after exact cursor continuation", () => {
  const entries = [
    call("initial"),
    result({ id: "initial", messages: [{ id: "u1", text: "First page" }] }),
    call("page-2", { known_branch_version: "branch-v1", after_entry_id: "u1" }),
    result({ id: "page-2", reset: false, messages: [{ id: "u2", text: "Final page" }] }),
  ];
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 2), true);
});

test("rejects a history lookup that happens only after the reviewer has already answered", () => {
  const entries = [
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: '{"decision":"approve","reason":"Safe."}' }] } },
    call("late"),
    result({ id: "late" }),
  ];
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 0), false);
});

test("a later failed history request invalidates an earlier successful read in the same turn", () => {
  const entries = [
    call("initial"),
    result({ id: "initial" }),
    call("latest", { known_branch_version: "branch-v1", after_entry_id: "u1" }),
    result({ id: "latest", isError: true, reset: false, messages: [], summaries: [] }),
  ];
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 0), false);
});

test("a failed history request may be recovered by a later successful exact-cursor retry", () => {
  const entries = [
    call("initial"),
    result({ id: "initial" }),
    call("failed-page", { known_branch_version: "branch-v1", after_entry_id: "u1" }),
    result({ id: "failed-page", isError: true, reset: false, messages: [], summaries: [] }),
    call("retry-page", { known_branch_version: "branch-v1", after_entry_id: "u1" }),
    result({ id: "retry-page", reset: false, messages: [{ id: "u2", text: "Recovered page" }] }),
  ];
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 2), true);
});

test("a mismatched tool name on the latest history result cannot be ignored", () => {
  const entries = [
    call("initial"),
    result({ id: "initial" }),
    call("latest", { known_branch_version: "branch-v1", after_entry_id: "u1" }),
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "latest",
        toolName: "other_tool",
        content: [{ type: "text", text: "not a history result" }],
      },
    },
  ];
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 0), false);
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

test("assistant commentary accompanying a history tool call is not mistaken for the final answer", () => {
  const entries = [
    {
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "I will inspect the worker's task history first." },
          { type: "toolCall", id: "commentary-call", name: "get_session_history", arguments: {} },
        ],
      },
    },
    result({ id: "commentary-call" }),
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: '{"decision":"approve","reason":"The requested operation is justified."}' }],
      },
    },
  ];
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 0), true);
});

test("accepts native Pi tool-call entries in the real Sentinel transcript shape", () => {
  const entries = [
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "I need to call get_session_history first." }],
      },
    },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "native-history-call", name: "get_session_history", arguments: {} }],
      },
    },
    result({ id: "native-history-call" }),
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: '{"decision":"approve","reason":"The command writes "344" to the requested file."}' }],
      },
    },
  ];
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 0), true);
});

test("rejects history payloads whose message entries contain no usable text", () => {
  const invalid = result({ messages: [{ id: "u1", text: "   " }] });
  assert.equal(hasSuccessfulSessionHistoryRead([call(), invalid], "worker-1"), false);
});

test("rejects an incremental result that changes branch lineage without reset", () => {
  const entries = [
    call("initial"),
    result({ id: "initial" }),
    call("delta", { known_branch_version: "branch-v1", after_entry_id: "u1" }),
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "delta",
        toolName: "get_session_history",
        content: [{ type: "text", text: JSON.stringify({
          session_id: "worker-1",
          branch_version: "unexpected-branch",
          reset: false,
          truncated: false,
          messages: [{ id: "u2", text: "This should require a reset." }],
          summaries: [],
          next_cursor: { known_branch_version: "unexpected-branch", after_entry_id: "u2" },
        }) }],
      },
    },
  ];
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 2), false);
});


test("standalone reviewer commentary before history retrieval is not treated as a final verdict", () => {
  const entries = [
    {
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "I need to inspect the worker's task history first." }] },
    },
    call("history-after-commentary"),
    result({ id: "history-after-commentary" }),
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: '{"decision":"approve","reason":"The exact write was requested."}' }],
      },
    },
  ];
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 0), true);
});

test("a persistent Sentinel accepts an unchanged incremental history result after standalone commentary", () => {
  const entries = [
    call("first-review"),
    result({ id: "first-review" }),
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: '{"decision":"approve","reason":"First request reviewed."}' }],
      },
    },
    {
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "I will refresh the worker history for this independent request." }] },
    },
    call("second-review", { known_branch_version: "branch-v1", after_entry_id: "u1" }),
    result({ id: "second-review", reset: false, messages: [], summaries: [] }),
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: '{"decision":"approve","reason":"The same requested operation is still justified."}' }],
      },
    },
  ];
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 3), true);
});

function verdict(reason) {
  return {
    type: "message",
    message: {
      role: "assistant",
      content: [{ type: "text", text: JSON.stringify({ decision: "approve", reason }) }],
    },
  };
}

test("a persistent Sentinel re-anchors with a fresh full snapshot in a later review turn", () => {
  // The measured production transcript: review one read the history, review two
  // started a fresh full snapshot (the review brief tells every reviewer to
  // retrieve the worker history before deciding), and review three continued
  // from review two's cursor. Refusing the fresh snapshot denied a reviewer that
  // had just read the history with "did not successfully retrieve the owning
  // worker's task history", and the approved command never ran.
  const entries = [
    call("review-one"),
    result({ id: "review-one", afterEntryId: "u1" }),
    verdict("First request reviewed."),
    call("review-two"),
    result({
      id: "review-two",
      afterEntryId: "u2",
      messages: [
        { id: "u1", text: "Build the requested feature." },
        { id: "u2", text: "Run the follow-up command." },
      ],
    }),
    verdict("Second request reviewed."),
    call("review-three", { known_branch_version: "branch-v1", after_entry_id: "u2" }),
    result({ id: "review-three", reset: false, messages: [], summaries: [], afterEntryId: "u2" }),
    verdict("Third request reviewed."),
  ];
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 0), true);
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 3), true, "the second review's fresh snapshot is a valid read");
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 6), true, "the third review continues from the second review's cursor");
});

test("a fresh full-snapshot request answered without reset does not re-anchor the cursor chain", () => {
  const entries = [
    call("review-one"),
    result({ id: "review-one", afterEntryId: "u1" }),
    call("review-two"),
    result({ id: "review-two", reset: false, messages: [{ id: "u1", text: "Build the requested feature." }], afterEntryId: "u1" }),
  ];
  assert.equal(hasSuccessfulSessionHistoryRead(entries, "worker-1", 2), false, "only the tool's own reset=true snapshot re-anchors");
});
