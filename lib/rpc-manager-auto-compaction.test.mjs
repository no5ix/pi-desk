import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalConfigPath = process.env.PI_DESK_CONFIG_PATH;
const testAgentDir = await mkdtemp(join(tmpdir(), "pi-web-auto-compact-agent-"));
process.env.PI_CODING_AGENT_DIR = testAgentDir;
process.env.PI_DESK_CONFIG_PATH = join(testAgentDir, "pi-desk-conf.json");
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false });
const {
  evaluateAutoCompactionEligibility,
  findEarliestForegroundCompactionAnchorIndex,
  validateAutoCompactionContinuation,
} = await jiti.import("./auto-compaction-runtime.ts");
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const {
  DEFAULT_AUTO_COMPACTION_CONFIG,
  resolveAutoCompactionProjectId,
  writeAutoCompactionConfig,
} = await jiti.import("./auto-compaction.ts");
const {
  BG_HOST_REQUEST_CHANNEL,
  BG_HOST_RESPONSE_CHANNEL,
  BG_HOST_RESPONSE_SCHEMA,
} = await jiti.import("./background-tasks/protocol.ts");
const { createLivenessHarness } = await jiti.import("./run-liveness-test-harness.mjs");
const { makeInner, watch } = createLivenessHarness(AgentSessionWrapper);

after(async () => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  if (originalConfigPath === undefined) delete process.env.PI_DESK_CONFIG_PATH;
  else process.env.PI_DESK_CONFIG_PATH = originalConfigPath;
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
  activeMatchingForegroundTasks: 1,
  unanchoredForegroundTasks: 0,
  retryBackoffTasks: 0,
  alreadyCompactedTasks: 0,
  matchingBackgroundTasks: 0,
  isStreaming: true,
  hasStreamingMessage: false,
  ...overrides,
});

test("the 55% to 87% scenario triggers the real checker on its 1.5-second timer", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
  const inner = makeInner();
  let contextPercent = 55;
  inner.getContextUsage = () => ({ percent: contextPercent });
  Object.defineProperty(inner, "isStreaming", { get: () => true, configurable: true });
  inner.agent.state.streamingMessage = undefined;
  const project = resolveAutoCompactionProjectId(process.cwd());
  writeAutoCompactionConfig({
    ...DEFAULT_AUTO_COMPACTION_CONFIG,
    contextThreshold: 80,
    projects: {
      [project.id]: { label: project.label, taskPatterns: [{ value: "build.sh" }] },
    },
  });
  const seen = watch(inner, t);
  const attempts = [];
  seen.wrapper.compactContextWithoutAbortingTask = async (options) => {
    attempts.push(options);
    return { compacted: true };
  };

  inner.emit({
    type: "tool_execution_start",
    toolCallId: "build-call",
    toolName: "bash",
    args: { command: "./build.sh" },
  });
  assert.equal(attempts.length, 0, "55% must remain below the configured 80% threshold");
  assert.ok(
    seen.of("auto_compaction_diagnostic").some((event) => event.reason === "below_threshold"),
    "task start must immediately report the below-threshold decision",
  );

  contextPercent = 87;
  t.mock.timers.tick(1_500);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts.length, 1, "the real checker must notice 87% without another tool event");
  assert.equal(attempts[0].foregroundExecutionIds.has("build-call"), true);
  assert.equal(attempts[0].foregroundToolCallIds.has("build-call"), true);

  inner.emit({
    type: "tool_execution_end",
    toolCallId: "build-call",
    toolName: "bash",
  });
  t.mock.timers.tick(1_500);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts.length, 1, "the timer must stop when the task ends");
});

test("a failed compaction attempt observes a cooldown instead of retrying every 1.5 seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 2_000_000 });
  const inner = makeInner();
  inner.getContextUsage = () => ({ percent: 92 });
  Object.defineProperty(inner, "isStreaming", { get: () => true, configurable: true });
  inner.agent.state.streamingMessage = undefined;
  const project = resolveAutoCompactionProjectId(process.cwd());
  writeAutoCompactionConfig({
    ...DEFAULT_AUTO_COMPACTION_CONFIG,
    contextThreshold: 80,
    projects: {
      [project.id]: { label: project.label, taskPatterns: [{ value: "build.sh" }] },
    },
  });
  const seen = watch(inner, t);
  const attempts = [];
  seen.wrapper.compactContextWithoutAbortingTask = async () => {
    attempts.push(Date.now());
    return { compacted: false, reason: "model_unavailable" };
  };

  inner.emit({
    type: "tool_execution_start",
    toolCallId: "retry-build",
    toolName: "bash",
    args: { command: "./build.sh" },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts.length, 1);

  t.mock.timers.tick(1_500);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts.length, 1, "a transient failure must not cause a 1.5-second retry loop");

  t.mock.timers.tick(28_500);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts.length, 2, "the same active task becomes eligible again after the 30-second cooldown");

  inner.emit({
    type: "tool_execution_end",
    toolCallId: "retry-build",
    toolName: "bash",
  });
});

test("background shell tasks authorize compaction and model generation cancels it", async (t) => {
  const listeners = new Map();
  const task = {
    id: "background-build",
    name: "build",
    command: "./build.sh",
    status: "running",
    outputPath: "/tmp/background-build.log",
    cwd: process.cwd(),
    startTime: Date.now() - 60_000,
    bytesWritten: 0,
    isAgent: false,
    surviveReload: false,
    notified: false,
    notifyOnCompletion: false,
    triggerOnCompletion: false,
  };
  const counts = {
    running: 1, completed: 0, failed: 0, killed: 0,
    unseenCompleted: 0, unseenFailed: 0, unseenKilled: 0, total: 1,
  };
  const bus = {
    on(channel, handler) {
      const handlers = listeners.get(channel) ?? new Set();
      handlers.add(handler);
      listeners.set(channel, handlers);
      return () => handlers.delete(handler);
    },
    emit(channel, frame) {
      if (channel !== BG_HOST_REQUEST_CHANNEL) return;
      const page = typeof frame.payload?.cursor === "string" ? Number(frame.payload.cursor) : 0;
      const result = frame.operation === "subscribe"
        ? {
            leaseId: "lease-background",
            activationId: "activation-background",
            sessionId: "liveness-session",
            revision: 1,
            observedAt: Date.now(),
            counts,
          }
        : {
            activationId: "activation-background",
            sessionId: "liveness-session",
            revision: 1,
            observedAt: Date.now(),
            counts,
            // Put the matching task on page six: the collector must follow every
            // cursor rather than silently truncating the registry after five pages.
            tasks: page === 5
              ? [{ kind: "shell", task, seen: false, canRerun: false, canReadResult: false, truncatedFields: [] }]
              : [],
            nextCursor: page < 5 ? String(page + 1) : null,
          };
      const response = {
        schema_version: BG_HOST_RESPONSE_SCHEMA,
        request_id: frame.request_id,
        operation: frame.operation,
        ok: true,
        result,
      };
      for (const handler of [...(listeners.get(BG_HOST_RESPONSE_CHANNEL) ?? [])]) handler(response);
    },
  };

  const inner = makeInner();
  inner.getContextUsage = () => ({ percent: 92 });
  inner.agent.state.streamingMessage = undefined;
  const project = resolveAutoCompactionProjectId(process.cwd());
  writeAutoCompactionConfig({
    ...DEFAULT_AUTO_COMPACTION_CONFIG,
    contextThreshold: 80,
    projects: {
      [project.id]: { label: project.label, taskPatterns: [{ value: "build.sh" }] },
    },
  });
  const wrapper = new AgentSessionWrapper(inner, { backgroundTasksEventBus: bus });
  t.after(() => wrapper.destroy());
  const attempts = [];
  wrapper.compactContextWithoutAbortingTask = async (options) => {
    attempts.push(options);
    return new Promise((resolve) => {
      options.signal.addEventListener("abort", () => resolve({ compacted: false, reason: "aborted" }), { once: true });
    });
  };
  wrapper.start();

  for (let i = 0; i < 20 && attempts.length === 0; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts.length, 1, "the background registry snapshot should expose the matching shell task");
  assert.equal(attempts[0].backgroundTaskIds.has("background-build"), true);
  assert.equal(attempts[0].backgroundActivationId, "activation-background");

  inner.agent.state.streamingMessage = { role: "assistant", content: [] };
  inner.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "new turn" } });
  assert.equal(attempts[0].signal.aborted, true, "a new assistant generation must cancel background compaction");
  assert.equal(attempts[0].signal.reason, "model_generation_resumed");
});

test("resumed model generation aborts an in-flight automatic compaction", (t) => {
  const inner = makeInner();
  const seen = watch(inner, t);
  const controller = new AbortController();
  seen.wrapper.autoCompactionAbortController = controller;
  inner.agent.state.streamingMessage = { role: "assistant", content: [] };
  let eligibilityChecks = 0;
  seen.wrapper.checkAutomaticIdleCompaction = () => { eligibilityChecks += 1; };

  inner.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "new response" } });

  assert.equal(controller.signal.aborted, true);
  assert.equal(controller.signal.reason, "model_generation_resumed");
  assert.equal(eligibilityChecks, 0, "stream deltas must not trigger repeated eligibility/config reads");

  const manualController = new AbortController();
  seen.wrapper.autoCompactionAbortController = manualController;
  inner.agent.state.streamingMessage = undefined;
  inner.emit({ type: "compaction_start" });
  assert.equal(manualController.signal.aborted, true);
  assert.equal(manualController.signal.reason, "manual_compaction_started");
});

test("the session monitor is cleared on wrapper destruction", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 3_000_000 });
  const inner = makeInner();
  inner.getContextUsage = () => ({ percent: 55 });
  const project = resolveAutoCompactionProjectId(process.cwd());
  writeAutoCompactionConfig({
    ...DEFAULT_AUTO_COMPACTION_CONFIG,
    projects: {
      [project.id]: { label: project.label, taskPatterns: [{ value: "build.sh" }] },
    },
  });
  const seen = watch(inner, t);
  let checks = 0;
  seen.wrapper.checkAutomaticIdleCompaction = () => { checks += 1; };

  inner.emit({
    type: "tool_execution_start",
    toolCallId: "destroy-build",
    toolName: "bash",
    args: { command: "./build.sh" },
  });
  assert.ok(seen.wrapper.autoCompactionTimer);
  assert.equal(checks, 1);

  seen.wrapper.destroy();
  assert.equal(seen.wrapper.autoCompactionTimer, null);
  t.mock.timers.tick(1_500);
  assert.equal(checks, 1, "a queued monitor tick must not run after teardown");
});

test("background compaction preserves active non-matching foreground shell calls", async (t) => {
  const inner = makeInner();
  inner.getContextUsage = () => ({ percent: 92 });
  const project = resolveAutoCompactionProjectId(process.cwd());
  writeAutoCompactionConfig({
    ...DEFAULT_AUTO_COMPACTION_CONFIG,
    contextThreshold: 80,
    projects: {
      [project.id]: { label: project.label, taskPatterns: [{ value: "build.sh" }] },
    },
  });
  const seen = watch(inner, t);
  seen.wrapper.autoCompactionForegroundStarts.set("lint-task", {
    command: "./lint.sh",
    name: "bash",
    anchorToolCallId: "lint-assistant-call",
  });
  seen.wrapper.autoCompactionBackgroundTasks.set("background-build", {
    command: "./build.sh",
    name: "build",
    startTime: Date.now() - 60_000,
  });
  seen.wrapper.autoCompactionBackgroundActivationId = "activation-background";

  let options;
  seen.wrapper.compactContextWithoutAbortingTask = async (value) => {
    options = value;
    return { compacted: false, reason: "test_complete" };
  };
  seen.wrapper.checkAutomaticIdleCompaction();

  assert.equal(options.foregroundExecutionIds.size, 0);
  assert.equal(options.foregroundToolCallIds.has("lint-assistant-call"), true);
  assert.equal(options.backgroundTaskIds.has("background-build"), true);
  await new Promise((resolve) => setImmediate(resolve));
});

test("a new foreground task keeps older compacted foreground calls before the compaction boundary", async (t) => {
  const inner = makeInner();
  inner.getContextUsage = () => ({ percent: 92 });
  const project = resolveAutoCompactionProjectId(process.cwd());
  writeAutoCompactionConfig({
    ...DEFAULT_AUTO_COMPACTION_CONFIG,
    contextThreshold: 80,
    projects: {
      [project.id]: { label: project.label, taskPatterns: [{ value: "build.sh" }] },
    },
  });
  const seen = watch(inner, t);
  seen.wrapper.autoCompactionForegroundStarts.set("old-task", {
    command: "./build.sh",
    name: "bash",
    anchorToolCallId: "old-assistant-call",
  });
  seen.wrapper.autoCompactionForegroundStarts.set("new-task", {
    command: "./build.sh",
    name: "bash",
    anchorToolCallId: "new-assistant-call",
  });
  seen.wrapper.autoCompactionCompactedForegroundIds.add("old-task");

  let options;
  seen.wrapper.compactContextWithoutAbortingTask = async (value) => {
    options = value;
    return { compacted: false, reason: "test_complete" };
  };
  seen.wrapper.checkAutomaticIdleCompaction();

  assert.equal(options.foregroundExecutionIds.has("old-task"), false);
  assert.equal(options.foregroundExecutionIds.has("new-task"), true);
  assert.equal(options.foregroundToolCallIds.has("old-assistant-call"), true);
  assert.equal(options.foregroundToolCallIds.has("new-assistant-call"), true);
  await new Promise((resolve) => setImmediate(resolve));
});

test("only actual shell tools enter foreground compaction tracking", (t) => {
  const inner = makeInner();
  const seen = watch(inner, t);
  seen.wrapper.trackActiveToolEvent({
    type: "tool_execution_start",
    toolCallId: "custom-tool-call",
    toolName: "custom_tool",
    args: { command: "./build.sh" },
  });
  assert.equal(seen.wrapper.autoCompactionForegroundStarts.has("custom-tool-call"), false);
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
      activeMatchingForegroundTasks: 0,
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
  assert.equal(
    evaluateAutoCompactionEligibility(eligibleInput({ contextPercent: 92, hasTaskPatterns: false })).reason,
    "no_task_patterns",
  );
});

test("a nested execution without a transcript anchor cannot authorize compaction", () => {
  assert.deepEqual(
    evaluateAutoCompactionEligibility(eligibleInput({
      matchingForegroundTasks: 0,
      activeMatchingForegroundTasks: 0,
      unanchoredForegroundTasks: 1,
      matchingBackgroundTasks: 0,
      contextPercent: 92,
      isStreaming: false,
    })),
    { eligible: false, reason: "transcript_anchor_missing" },
  );
  assert.equal(
    evaluateAutoCompactionEligibility(eligibleInput({
      matchingForegroundTasks: 1,
      activeMatchingForegroundTasks: 1,
      unanchoredForegroundTasks: 1,
      matchingBackgroundTasks: 1,
      contextPercent: 92,
      isStreaming: false,
    })).reason,
    "transcript_anchor_missing",
    "an anchored task must not authorize compaction across another unanchored matching foreground task",
  );
});

test("failed attempts back off and successful tasks are not compacted repeatedly", () => {
  assert.equal(
    evaluateAutoCompactionEligibility(eligibleInput({
      contextPercent: 92,
      matchingForegroundTasks: 0,
      activeMatchingForegroundTasks: 1,
      retryBackoffTasks: 1,
    })).reason,
    "retry_backoff",
  );
  assert.equal(
    evaluateAutoCompactionEligibility(eligibleInput({
      contextPercent: 92,
      matchingForegroundTasks: 0,
      activeMatchingForegroundTasks: 1,
      alreadyCompactedTasks: 1,
    })).reason,
    "task_already_compacted",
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

test("continuation validation requires at least one originally selected foreground task", () => {
  const base = {
    alive: true,
    isStreaming: false,
    hasStreamingMessage: false,
    selectedForegroundTaskIds: ["foreground-a", "foreground-b"],
    selectedBackgroundTaskIds: [],
    backgroundRegistryReady: false,
    backgroundSnapshotComplete: false,
    activeBackgroundTaskIds: new Set(),
  };
  assert.deepEqual(
    validateAutoCompactionContinuation({ ...base, activeForegroundTaskIds: new Set(["foreground-b"]) }),
    { ok: true, reason: "task_still_running" },
    "one of the exact tasks that authorized the compaction is sufficient",
  );
  assert.deepEqual(
    validateAutoCompactionContinuation({ ...base, activeForegroundTaskIds: new Set(["replacement-task"]) }),
    { ok: false, reason: "foreground_task_finished" },
    "a replacement task with the same pattern must not substitute for the original tasks",
  );
});

test("foreground compaction anchors before the earliest active tool call", () => {
  const entries = [
    { sourceEntry: { type: "message", message: { role: "user", content: "build" } } },
    { sourceEntry: { type: "message", message: { role: "assistant", content: [
      { type: "toolCall", id: "call-a" },
      { type: "toolCall", id: "call-b" },
    ] } } },
    { sourceEntry: { type: "message", message: { role: "toolResult", content: [] } } },
    { sourceEntry: { type: "message", message: { role: "assistant", content: [
      { type: "toolCall", id: "call-c" },
    ] } } },
  ];
  assert.equal(findEarliestForegroundCompactionAnchorIndex(entries, new Set(["call-b", "call-c"])), 1);
  assert.equal(findEarliestForegroundCompactionAnchorIndex(entries, new Set(["missing"])), -1);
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

test("a compacted foreground task cannot authorize background compaction during model generation", (t) => {
  const inner = makeInner();
  inner.getContextUsage = () => ({ percent: 92 });
  Object.defineProperty(inner, "isStreaming", { get: () => true, configurable: true });
  inner.agent.state.streamingMessage = undefined;
  const project = resolveAutoCompactionProjectId(process.cwd());
  writeAutoCompactionConfig({
    ...DEFAULT_AUTO_COMPACTION_CONFIG,
    contextThreshold: 80,
    projects: {
      [project.id]: { label: project.label, taskPatterns: [{ value: "build.sh" }] },
    },
  });
  const seen = watch(inner, t);
  seen.wrapper.autoCompactionForegroundStarts.set("already-compacted-build", {
    command: "./build.sh",
    name: "bash",
    anchorToolCallId: "already-compacted-call",
  });
  seen.wrapper.autoCompactionCompactedForegroundIds.add("already-compacted-build");
  seen.wrapper.autoCompactionBackgroundTasks.set("background-build", {
    command: "./build.sh",
    name: "build",
    startTime: Date.now() - 60_000,
  });
  seen.wrapper.autoCompactionBackgroundActivationId = "activation-background";

  let attempts = 0;
  seen.wrapper.compactContextWithoutAbortingTask = async () => {
    attempts += 1;
    return { compacted: false, reason: "unexpected_attempt" };
  };
  seen.wrapper.checkAutomaticIdleCompaction();
  assert.equal(attempts, 0, "a previously compacted foreground task is not an active authorization");

  // A task still running but inside its retry cooldown is not selected for this attempt either.
  seen.wrapper.autoCompactionCompactedForegroundIds.delete("already-compacted-build");
  seen.wrapper.autoCompactionForegroundAttemptedAt.set("already-compacted-build", Date.now());
  seen.wrapper.checkAutomaticIdleCompaction();

  assert.equal(attempts, 0, "a retry-backed-off foreground task cannot authorize background compaction");
  assert.ok(
    seen.of("auto_compaction_diagnostic").some((event) => event.reason === "model_generating"),
    "background work must not authorize compaction while the model is generating",
  );
});
