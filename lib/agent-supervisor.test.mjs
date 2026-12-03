import assert from "node:assert/strict";
import test from "node:test";

import {
  buildSupervisorPrompt,
  decideSupervision,
  lastAssistantText,
  SUPERVISOR_BLOCKED_MARKER,
  SUPERVISOR_COMPLETE_MARKER,
} from "./agent-supervisor.ts";

test("supervisor asks the same session to continue until it emits the completion marker", () => {
  const sessionId = "supervisor-test-complete";
  assert.deepEqual(decideSupervision(sessionId, "done", "I implemented part of it.", 3), { kind: "continue", attempt: 1 });
  assert.deepEqual(
    decideSupervision(sessionId, "done", "All requirements are met.\n" + SUPERVISOR_COMPLETE_MARKER, 3),
    { kind: "complete" },
  );
});

test("supervisor stops on a human-blocked marker", () => {
  assert.deepEqual(decideSupervision("supervisor-test-blocked", "done", SUPERVISOR_BLOCKED_MARKER, 3), { kind: "blocked" });
});

test("manual abort clears supervision without resuming the session", () => {
  const sessionId = "supervisor-test-abort";
  assert.deepEqual(decideSupervision(sessionId, "done", "unfinished", 3), { kind: "continue", attempt: 1 });
  assert.deepEqual(decideSupervision(sessionId, "aborted", "Stopped by user", 3), { kind: "skip" });
  assert.deepEqual(decideSupervision(sessionId, "done", "still unfinished", 3), { kind: "continue", attempt: 1 });
});

test("supervisor stops after the configured retry limit", () => {
  const sessionId = "supervisor-test-limit";
  assert.deepEqual(decideSupervision(sessionId, "done", "unfinished", 2), { kind: "continue", attempt: 1 });
  assert.deepEqual(decideSupervision(sessionId, "failed", "provider error", 2), { kind: "continue", attempt: 2 });
  assert.deepEqual(decideSupervision(sessionId, "done", "still unfinished", 2), { kind: "exhausted", attempts: 2 });
});

test("latest assistant text is extracted without copying the whole transcript", () => {
  const entries = [
    { type: "message", message: { role: "user", content: "task" } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "first" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text: "last answer" }] } },
  ];
  assert.equal(lastAssistantText(entries), "last answer");
});

test("continuation prompt includes explicit completion and blocked outcomes", () => {
  const prompt = buildSupervisorPrompt(2, 5);
  assert.ok(prompt.includes(SUPERVISOR_COMPLETE_MARKER));
  assert.ok(prompt.includes(SUPERVISOR_BLOCKED_MARKER));
  assert.ok(prompt.includes("attempt 2 of 5"));
});
