import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const testAgentDir = await mkdtemp(join(tmpdir(), "pi-web-auto-compact-agent-"));
process.env.PI_CODING_AGENT_DIR = testAgentDir;
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false });
const {
  evaluateAutoCompactionEligibility,
  validateAutoCompactionContinuation,
} = await jiti.import("./auto-compaction-runtime.ts");
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { createLivenessHarness } = await jiti.import("./run-liveness-test-harness.mjs");
const { makeInner, watch } = createLivenessHarness(AgentSessionWrapper);

after(async () => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  await rm(testAgentDir, { recursive: true, force: true });
});

const eligibleInput = (overrides = {}) => ({
  alive: true,
  compacting: false,
  enabled: true,
  contextPercent: 55,
  contextThreshold: 80,
  hasTaskPatterns: true,
  matchingForegroundTasks: 1,
  unanchoredForegroundTasks: 0,
  matchingBackgroundTasks: 0,
  isStreaming: true,
  hasStreamingMessage: false,
  ...overrides,
});

test("the 55% to 87% scenario becomes eligible without another tool event", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
  const inner = makeInner();
  let contextPercent = 55;
  inner.getContextUsage = () => ({ percent: contextPercent });
  const seen = watch(inner, t);
  const checks = [];
  seen.wrapper.checkAutomaticIdleCompaction = () => {
    checks.push(inner.getContextUsage().percent);
  };

  inner.emit({
    type: "tool_execution_start",
    toolCallId: "build-call",
    toolName: "bash",
    args: { command: "./build.sh" },
  });
  assert.deepEqual(checks, [55], "task start must trigger an immediate eligibility check");

  contextPercent = 87;
  t.mock.timers.tick(1_500);
  assert.deepEqual(checks, [55, 87], "the session monitor must re-check after context usage rises");

  inner.emit({
    type: "tool_execution_end",
    toolCallId: "build-call",
    toolName: "bash",
  });
  assert.deepEqual(checks, [55, 87, 87], "task end must also trigger an immediate check");
  t.mock.timers.tick(1_500);
  assert.equal(checks.length, 3, "the session timer must stop when the task ends");
});

test("nested shell executions inherit the transcript anchor through non-shell parents", (t) => {
  const inner = makeInner();
  const seen = watch(inner, t);
  seen.wrapper.trackActiveToolEvent({
    type: "tool_execution_start",
    toolCallId: "codemode-parent",
    toolName: "codemode",
    args: { code: "await tools.run()" },
  });
  seen.wrapper.trackActiveToolEvent({
    type: "tool_execution_start",
    toolCallId: "codemode-parent/1",
    parentToolCallId: "codemode-parent",
    toolName: "custom_nested_tool",
    args: { payload: true },
  });
  seen.wrapper.trackActiveToolEvent({
    type: "tool_execution_start",
    toolCallId: "codemode-parent/1/1",
    parentToolCallId: "codemode-parent/1",
    toolName: "bash",
    args: { command: "./nested-test.sh" },
  });

  assert.equal(seen.wrapper.autoCompactionNestedAnchors.get("codemode-parent/1"), "codemode-parent");
  assert.equal(
    seen.wrapper.autoCompactionForegroundStarts.get("codemode-parent/1/1").anchorToolCallId,
    "codemode-parent",
    "a nested shell descendant must anchor at the assistant's codemode call, not the synthetic nested ID",
  );

  seen.wrapper.trackActiveToolEvent({
    type: "tool_execution_end",
    toolCallId: "codemode-parent/1",
    parentToolCallId: "codemode-parent",
    toolName: "custom_nested_tool",
  });
  assert.equal(seen.wrapper.autoCompactionNestedAnchors.has("codemode-parent/1"), false);
  assert.equal(seen.wrapper.autoCompactionForegroundStarts.has("codemode-parent/1/1"), false);
  assert.equal(seen.wrapper.autoCompactionNestedAnchors.has("codemode-parent/1/1"), false);

  seen.wrapper.trackActiveToolEvent({
    type: "tool_execution_end",
    toolCallId: "codemode-parent",
    toolName: "codemode",
  });
  seen.wrapper.trackActiveToolEvent({
    type: "tool_execution_start",
    toolCallId: "codemode-parent/2",
    parentToolCallId: "codemode-parent",
    toolName: "bash",
    args: { command: "./late-child.sh" },
  });
  assert.equal(
    seen.wrapper.autoCompactionForegroundStarts.has("codemode-parent/2"),
    false,
    "a late nested start after the parent ended must not resurrect a stale task",
  );
});

test("model generation is never eligible from background work alone", () => {
  assert.deepEqual(
    evaluateAutoCompactionEligibility(eligibleInput({
      matchingForegroundTasks: 0,
      matchingBackgroundTasks: 1,
      isStreaming: true,
      hasStreamingMessage: true,
      contextPercent: 92,
    })),
    { eligible: false, reason: "model_generating" },
  );
  assert.deepEqual(
    evaluateAutoCompactionEligibility(eligibleInput({
      matchingBackgroundTasks: 1,
      isStreaming: true,
      hasStreamingMessage: true,
      contextPercent: 92,
    })),
    { eligible: false, reason: "model_generating" },
    "an active shell task must not override an actual streaming assistant message",
  );
  assert.deepEqual(
    evaluateAutoCompactionEligibility(eligibleInput({
      matchingForegroundTasks: 0,
      matchingBackgroundTasks: 1,
      isStreaming: false,
      contextPercent: 92,
    })),
    { eligible: true, reason: "eligible_background" },
  );
});

test("automatic compaction diagnostics report reason transitions without timer spam", (t) => {
  const inner = makeInner();
  const seen = watch(inner, t);
  seen.wrapper.reportAutoCompactionDiagnostic("eligibility", "below_threshold", { contextPercent: 55 });
  seen.wrapper.reportAutoCompactionDiagnostic("eligibility", "below_threshold", { contextPercent: 56 });
  seen.wrapper.reportAutoCompactionDiagnostic("eligibility", "model_generating", { contextPercent: 87 });
  const diagnostics = seen.of("auto_compaction_diagnostic");
  assert.deepEqual(diagnostics.map((event) => event.reason), ["below_threshold", "model_generating"]);
  assert.equal(diagnostics[0].contextPercent, 55);
  assert.equal(diagnostics[1].contextPercent, 87);
});

test("eligibility diagnostics distinguish disabled, below-threshold and no-pattern gates", () => {
  assert.equal(evaluateAutoCompactionEligibility(eligibleInput({ enabled: false })).reason, "disabled");
  assert.equal(evaluateAutoCompactionEligibility(eligibleInput({ contextPercent: 55 })).reason, "below_threshold");
  assert.equal(evaluateAutoCompactionEligibility(eligibleInput({ hasTaskPatterns: false })).reason, "no_task_patterns");
});

test("a nested execution without a transcript anchor cannot authorize compaction", () => {
  assert.deepEqual(
    evaluateAutoCompactionEligibility(eligibleInput({
      matchingForegroundTasks: 0,
      unanchoredForegroundTasks: 1,
      matchingBackgroundTasks: 0,
      contextPercent: 92,
      isStreaming: false,
    })),
    { eligible: false, reason: "transcript_anchor_missing" },
  );
});

test("continuation validation rejects a replacement task with the same command pattern", () => {
  const result = validateAutoCompactionContinuation({
    alive: true,
    isStreaming: false,
    hasStreamingMessage: false,
    selectedForegroundTaskIds: ["original-task"],
    activeForegroundTaskIds: new Set(["replacement-task"]),
    selectedBackgroundTaskIds: [],
    backgroundRegistryReady: false,
    backgroundSnapshotComplete: false,
    activeBackgroundTaskIds: new Set(),
  });
  assert.deepEqual(result, { ok: false, reason: "foreground_task_finished" });
});

test("continuation validation allows a real foreground wait but rejects a live model message", () => {
  const base = {
    alive: true,
    isStreaming: true,
    hasStreamingMessage: false,
    selectedForegroundTaskIds: ["foreground-1"],
    activeForegroundTaskIds: new Set(["foreground-1"]),
    selectedBackgroundTaskIds: [],
    backgroundRegistryReady: false,
    backgroundSnapshotComplete: false,
    activeBackgroundTaskIds: new Set(),
  };
  assert.deepEqual(
    validateAutoCompactionContinuation(base),
    { ok: true, reason: "task_still_running" },
  );
  assert.deepEqual(
    validateAutoCompactionContinuation({ ...base, hasStreamingMessage: true }),
    { ok: false, reason: "model_generation_resumed" },
  );
});

test("continuation validation fails closed on generation, stale background state and teardown", () => {
  const base = {
    alive: true,
    isStreaming: false,
    hasStreamingMessage: false,
    selectedForegroundTaskIds: [],
    activeForegroundTaskIds: new Set(),
    selectedBackgroundTaskIds: ["background-1"],
    backgroundRegistryReady: true,
    backgroundSnapshotComplete: true,
    activeBackgroundTaskIds: new Set(["background-1"]),
  };
  assert.deepEqual(
    validateAutoCompactionContinuation({ ...base, isStreaming: true }),
    { ok: false, reason: "model_generation_resumed" },
  );
  assert.deepEqual(
    validateAutoCompactionContinuation({ ...base, backgroundSnapshotComplete: false }),
    { ok: false, reason: "background_snapshot_incomplete" },
  );
  assert.deepEqual(
    validateAutoCompactionContinuation({ ...base, backgroundRegistryReady: false }),
    { ok: false, reason: "background_registry_unavailable" },
  );
  assert.deepEqual(
    validateAutoCompactionContinuation({ ...base, alive: false }),
    { ok: false, reason: "session_destroyed" },
  );
  assert.deepEqual(
    validateAutoCompactionContinuation(base),
    { ok: true, reason: "task_still_running" },
  );
  assert.deepEqual(
    validateAutoCompactionContinuation({ ...base, activeBackgroundTaskIds: new Set(["replacement-task"]) }),
    { ok: false, reason: "background_task_finished" },
  );
  assert.deepEqual(
    validateAutoCompactionContinuation({ ...base, activeBackgroundTaskIds: new Set() }),
    { ok: false, reason: "background_task_finished" },
  );
});
