import assert from "node:assert/strict";
import test from "node:test";

import { buildSupervisorEvaluatorPrompt } from "./supervisor-evaluator-prompt.ts";

const triggers = {
  blocked: { kind: "blocked" },
  stalled: {
    kind: "stalled",
    phase: "tool",
    noProgressMs: 120_000,
    waitingForMcp: true,
    runningTool: { name: "mcp__example", bounded: true },
    toolCallIds: ["tool-1"],
    unboundedCommand: false,
    runEnds: 3,
  },
  background_task: {
    kind: "background_task",
    taskId: "task-1",
    taskName: "build",
    command: "pnpm build",
    status: "running",
    isAgent: false,
    timeoutSeconds: 600,
    bytesWritten: 0,
    runningMs: 120_000,
    noProgressMs: 30_000,
    runningTasks: 1,
  },
  subagent_silent: {
    kind: "subagent_silent",
    subagentSessionId: "child-1",
    profile: "explore",
    description: "Inspect parser",
    phase: "report_pending",
    waitingMs: 120_000,
    pendingRuns: 1,
  },
};

test("every evaluator prompt identifies its inherited forked worker context", () => {
  for (const [kind, trigger] of Object.entries(triggers)) {
    const prompt = buildSupervisorEvaluatorPrompt(trigger, "worker-123");
    assert.match(prompt, /forked session of the Pi worker/);
    assert.match(prompt, /already contains the worker's conversation context/);
    assert.match(prompt, /worker-123/);
    assert.match(prompt, new RegExp(`TRIGGER: ${kind}`));
    assert.match(prompt, /get_session_history/);
    assert.match(prompt, /pending_entry_id and pending_entry_offset/);
    assert.match(prompt, /context truncated/);
    assert.match(prompt, /exactly one JSON decision object/);
  }
});

test("each invocation includes only its own trigger-specific policy", () => {
  const blocked = buildSupervisorEvaluatorPrompt(triggers.blocked, "worker");
  const stalled = buildSupervisorEvaluatorPrompt(triggers.stalled, "worker");
  const background = buildSupervisorEvaluatorPrompt(triggers.background_task, "worker");
  const subagent = buildSupervisorEvaluatorPrompt(triggers.subagent_silent, "worker");

  assert.match(blocked, /worker has stopped and is waiting for intervention/);
  assert.doesNotMatch(blocked, /watched background task is not the worker's run/);
  assert.doesNotMatch(blocked, /phase=report_pending/);

  assert.match(stalled, /current execution has genuinely stopped/);
  assert.doesNotMatch(stalled, /taskId, taskName, command/);
  assert.doesNotMatch(stalled, /phase=report_pending/);

  assert.match(background, /watched background task is not the worker's run/);
  assert.doesNotMatch(background, /current execution has genuinely stopped/);
  assert.doesNotMatch(background, /phase=report_pending/);

  assert.match(subagent, /If phase=running/);
  assert.match(subagent, /inspect the child's recent activity/);
  assert.match(subagent, /leave useful active work alone/);
  assert.match(subagent, /If phase=report_pending/);
  assert.match(subagent, /retrieve it once with get_subagent_result/);
  assert.doesNotMatch(subagent, /watched background task is not the worker's run/);
  assert.doesNotMatch(subagent, /current execution has genuinely stopped/);
});

test("test-mode instructions are appended without changing the shared trigger policy", () => {
  const prompt = buildSupervisorEvaluatorPrompt(triggers.blocked, "worker", ["TEST MODE: return CONTINUE"]);
  assert.ok(prompt.endsWith("TEST MODE: return CONTINUE"));
});
