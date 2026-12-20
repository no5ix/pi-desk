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
  assert.match(evaluatorSource, /SessionManager\.open\(workerSessionFile, undefined\)\.getBranch\(\)/);
  assert.match(evaluatorSource, /getLatestModelChange\(workerBranch\) \?\? getLatestResponseModel\(workerBranch\)/);
  assert.match(evaluatorSource, /\.\.\.\(workerModel \? \{ initialModel: workerModel \} : \{\}\)/);
  assert.match(evaluatorSource, /allowInitialModelFallback: true/);
});
