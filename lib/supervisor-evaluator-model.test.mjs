import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
const inheritanceSource = await readFile(new URL("./evaluator-inheritance.ts", import.meta.url), "utf8");

test("supervisor evaluator restores worker inheritance and keeps persistent sessions synchronized", () => {
  const start = source.indexOf("async function runSupervisorEvaluator(");
  const end = source.indexOf("const evaluatorCorePolicy =", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const evaluatorSource = source.slice(start, end);

  assert.match(evaluatorSource, /const workerBranch = worker[\s\S]*?worker\.inner\.sessionManager\.getBranch\(\)/);
  // Released workers are read through the fingerprinted read-only session cache.
  assert.match(evaluatorSource, /openSessionManager\(workerSessionFile\)\.getBranch\(\)/);
  assert.match(evaluatorSource, /resolveEvaluatorWorkerInheritance\(\{ workerSessionId, workerBranch, worker \}\)/);
  assert.match(evaluatorSource, /const workerSystemPrompt = workerInheritance\.systemPrompt/);
  assert.match(evaluatorSource, /const workerModel = workerInheritance\.model/);
  assert.match(evaluatorSource, /const workerThinkingLevel = workerInheritance\.thinkingLevel/);

  // The shared resolver is exercised by evaluator-inheritance.test.mjs for both live and
  // released workers, including durable prompt snapshots and persisted model/thinking events.
  assert.match(inheritanceSource, /readEffectiveSystemPromptSnapshot\(workerSessionId\)/);
  assert.match(inheritanceSource, /worker\.getExactSystemPromptOverride\(\)/);
  assert.match(inheritanceSource, /const latestPersistedModelEntry = workerBranch\.findLast/);
  assert.match(inheritanceSource, /const storedWorkerThinkingLevel = workerBranch\.findLast/);

  // Persistent evaluator sessions must follow later worker model/thinking changes too.
  assert.match(evaluatorSource, /evaluator\.inner\.modelRuntime\.getModel\(workerModel\.provider, workerModel\.modelId\)/);
  assert.match(evaluatorSource, /evaluator\.inner\.setModel\(targetModel\)/);
  assert.match(evaluatorSource, /evaluator\.inner\.setThinkingLevel\(workerThinkingLevel\)/);
  assert.match(evaluatorSource, /allowInitialModelFallback: true/);
  // A persistent evaluator resolves the latest worker snapshot on every run.
  assert.match(evaluatorSource, /exactSystemPrompt: \(\) => readEffectiveSystemPromptSnapshot\(workerSessionId\) \?\? workerSystemPrompt/);
  assert.match(evaluatorSource, /parentModelRuntime: worker\.inner\.modelRuntime as ModelRuntime/);
  // The same options object is used for both reopened and newly-created evaluator transcripts.
  assert.match(evaluatorSource, /startRpcSession\(record!\.evaluatorSessionId, reopenFile, workerCwd, evaluatorOptions\)/);
  assert.match(evaluatorSource, /workerCwd, evaluatorOptions\)/);
});
