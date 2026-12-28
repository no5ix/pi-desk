import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const {
  resolveEvaluatorWorkerInheritance,
} = await jiti.import("./evaluator-inheritance.ts");
const {
  writeEffectiveSystemPromptSnapshot,
} = await jiti.import("./effective-system-prompt.ts");

test("live Evaluator inheritance prefers the worker's exact prompt, routed model and thinking level", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-evaluator-live-inheritance-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });

  writeEffectiveSystemPromptSnapshot("live-worker", "durable prompt");
  const worker = {
    getExactSystemPromptOverride: () => "live exact prompt",
    inner: {
      routedModel: {
        model: { provider: "routed-provider", id: "routed-model" },
        thinkingLevel: "high",
      },
      model: { provider: "base-provider", id: "base-model" },
      agent: { state: { systemPrompt: "agent prompt", thinkingLevel: "low" } },
      systemPrompt: "inner prompt",
    },
  };
  const result = resolveEvaluatorWorkerInheritance({
    workerSessionId: "live-worker",
    workerBranch: [],
    worker,
  });

  assert.equal(result.systemPrompt, "live exact prompt");
  assert.deepEqual(result.model, { provider: "routed-provider", modelId: "routed-model" });
  assert.equal(result.thinkingLevel, "high");
});

test("live Evaluator inheritance prefers the provider-captured prompt over stale transcript state", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-evaluator-live-prompt-refresh-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });

  writeEffectiveSystemPromptSnapshot("live-refresh-worker", "latest provider-facing prompt", undefined, {
    branchAnchorId: "live-user-turn",
  });
  const worker = {
    getExactSystemPromptOverride: () => undefined,
    inner: {
      agent: { state: { systemPrompt: "stale structured transcript prompt" } },
      systemPrompt: "older generated prompt",
    },
  };
  const result = resolveEvaluatorWorkerInheritance({
    workerSessionId: "live-refresh-worker",
    workerBranch: [{ id: "live-user-turn", type: "message", message: { role: "user", content: "task" } }],
    worker,
  });

  assert.equal(result.systemPrompt, "latest provider-facing prompt");
});

test("an explicit live exact-prompt override takes precedence over a durable provider snapshot", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-evaluator-exact-prompt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });

  writeEffectiveSystemPromptSnapshot("live-exact-worker", "older provider prompt");
  const worker = {
    getExactSystemPromptOverride: () => "explicit exact prompt",
    inner: {
      agent: { state: { systemPrompt: "transcript prompt" } },
      systemPrompt: "generated prompt",
    },
  };
  const result = resolveEvaluatorWorkerInheritance({
    workerSessionId: "live-exact-worker",
    workerBranch: [],
    worker,
  });
  assert.equal(result.systemPrompt, "explicit exact prompt");
});
test("released Evaluator inheritance uses the durable prompt and latest persisted model events", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-evaluator-released-inheritance-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });

  writeEffectiveSystemPromptSnapshot("released-worker", "durable provider-facing prompt", undefined, {
    branchAnchorId: "released-user-turn",
  });
  const branch = [
    { id: "released-system", type: "message", message: { role: "system", content: "older transcript prompt" } },
    { id: "released-user-turn", type: "message", message: { role: "user", content: "task" } },
    { type: "model_change", provider: "old-provider", modelId: "old-model" },
    { type: "message", message: { role: "assistant", provider: "latest-provider", model: "latest-model" } },
    { type: "thinking_level_change", thinkingLevel: "high" },
  ];
  const result = resolveEvaluatorWorkerInheritance({
    workerSessionId: "released-worker",
    workerBranch: branch,
  });

  assert.equal(result.systemPrompt, "durable provider-facing prompt");
  assert.deepEqual(result.model, { provider: "latest-provider", modelId: "latest-model" });
  assert.equal(result.thinkingLevel, "high");
});

test("released Evaluator inheritance falls back to the branch prompt for legacy workers", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-evaluator-legacy-inheritance-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });

  const result = resolveEvaluatorWorkerInheritance({
    workerSessionId: "legacy-worker-without-snapshot",
    workerBranch: [
      { type: "message", message: { role: "system", content: "legacy branch prompt" } },
    ],
  });
  assert.equal(result.systemPrompt, "legacy branch prompt");
  assert.equal(result.model, null);
  assert.equal(result.thinkingLevel, undefined);
});

test("Evaluator inheritance selects the provider snapshot anchored to its branch, not another branch's latest prompt", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-evaluator-branch-prompt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });

  writeEffectiveSystemPromptSnapshot("branch-worker", "prompt from a different branch");
  writeEffectiveSystemPromptSnapshot(
    "branch-worker",
    "provider prompt for selected branch",
    undefined,
    { advanceLatest: false, branchAnchorId: "selected-user-turn" },
  );
  const workerBranch = [
    { id: "system-entry", type: "message", message: { role: "system", content: "transcript prompt" } },
    { id: "selected-user-turn", type: "message", message: { role: "user", content: "task" } },
    { id: "selected-answer", type: "message", message: { role: "assistant", content: "answer" } },
  ];

  const released = resolveEvaluatorWorkerInheritance({
    workerSessionId: "branch-worker",
    workerBranch,
  });
  assert.equal(released.systemPrompt, "provider prompt for selected branch");

  const live = resolveEvaluatorWorkerInheritance({
    workerSessionId: "branch-worker",
    workerBranch,
    worker: {
      getExactSystemPromptOverride: () => undefined,
      inner: {
        agent: { state: { systemPrompt: "stale live transcript prompt" } },
        systemPrompt: "stale generated prompt",
      },
    },
  });
  assert.equal(live.systemPrompt, "provider prompt for selected branch");
});
