import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");

test("supervisor evaluator starts with the worker's active model", () => {
  const start = source.indexOf("async function runSupervisorEvaluator(");
  const end = source.indexOf("const evaluatorCorePolicy =", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const evaluatorSource = source.slice(start, end);

  assert.match(evaluatorSource, /const workerBranch = worker[\s\S]*?worker\.inner\.sessionManager\.getBranch\(\)/);
  // d8635559 routes the disk-backed branch read through the fingerprinted read-only
  // cache; the pinned fact is that a released worker's file still seeds the model.
  assert.match(evaluatorSource, /openSessionManager\(workerSessionFile\)\.getBranch\(\)/);
  assert.match(evaluatorSource, /worker\?\.inner\.routedModel\?\.model \?\? worker\?\.inner\.model/);
  assert.match(evaluatorSource, /const latestPersistedModelEntry = workerBranch\.findLast/);
  assert.match(evaluatorSource, /const persistedWorkerModel = latestPersistedModelEntry\?\.type === "model_change"/);
  assert.match(evaluatorSource, /\.\.\.\(workerModel \? \{ initialModel: workerModel \} : \{\}\)/);
  assert.match(evaluatorSource, /worker\?\.inner\.routedModel\?\.thinkingLevel/);
  assert.match(evaluatorSource, /storedWorkerThinkingLevel\.thinkingLevel as ThinkingLevel/);
  assert.match(evaluatorSource, /\.\.\.\(workerThinkingLevel \? \{ thinkingLevel: workerThinkingLevel \} : \{\}\)/);
  // Persistent evaluator sessions must follow later worker model/thinking changes too.
  assert.match(evaluatorSource, /evaluator\.inner\.modelRuntime\.getModel\(workerModel\.provider, workerModel\.modelId\)/);
  assert.match(evaluatorSource, /evaluator\.inner\.setModel\(targetModel\)/);
  assert.match(evaluatorSource, /evaluator\.inner\.setThinkingLevel\(workerThinkingLevel\)/);
  assert.match(evaluatorSource, /allowInitialModelFallback: true/);
  // Live wrappers expose the exact prompt getter, including before_agent_start overrides.
  assert.match(evaluatorSource, /worker\.getExactSystemPromptOverride\(\)/);
  // Released workers restore the durable provider-facing snapshot before transcript fallback.
  assert.match(evaluatorSource, /readEffectiveSystemPromptSnapshot\(workerSessionId\)/);
  assert.match(evaluatorSource, /storedWorkerPrompt \|\| extractSystemPromptFromEntries\(workerBranch\)/);
  // A persistent evaluator resolves the latest worker snapshot on every run.
  assert.match(evaluatorSource, /exactSystemPrompt: \(\) => readEffectiveSystemPromptSnapshot\(workerSessionId\) \?\? workerSystemPrompt/);
  assert.match(evaluatorSource, /parentModelRuntime: worker\.inner\.modelRuntime as ModelRuntime/);
  // The same options object is used for both reopened and newly-created evaluator transcripts.
  assert.match(evaluatorSource, /startRpcSession\(record!\.evaluatorSessionId, reopenFile, workerCwd, evaluatorOptions\)/);
  assert.match(evaluatorSource, /workerCwd, evaluatorOptions\)/);
});
