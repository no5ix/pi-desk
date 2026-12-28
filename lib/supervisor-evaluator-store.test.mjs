// The evaluator lifecycle is now one-shot: each escalation owns a branch fork and releases
// only its in-memory wrapper. The durable per-worker record parser remains for legacy sessions;
// these tests keep that compatibility while guarding against restoring the old persistent map.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  markSupervisorEvaluatorPolicyInitialized,
  parseSupervisorEvaluatorRecords,
  readSupervisorEvaluatorRecord,
  writeSupervisorEvaluatorRecord,
} from "./supervisor-evaluator-store.ts";

const SOURCE = readFileSync(new URL("./rpc-manager.ts", import.meta.url), "utf8").split("\n");

test("the evaluator lifecycle has no persistent worker-to-evaluator session map", () => {
  assert.ok(!SOURCE.some((line) => /\\bsupervisorEvaluatorSessions\\b/.test(line)));
  assert.ok(!SOURCE.some((line) => /\\breleaseSupervisorEvaluator\\b/.test(line)));
  assert.ok(SOURCE.some((line) => line.includes("createEvaluatorSessionBranch(")));
  assert.ok(SOURCE.some((line) => line.includes("closeEvaluatorWrapper(")));
});

test("evaluator failures return no verdict and release the temporary wrapper", () => {
  const start = SOURCE.findIndex((line) => line.startsWith("async function runSupervisorEvaluator("));
  const end = SOURCE.findIndex((line) => line.startsWith("export async function startRpcSession("), start);
  assert.ok(start >= 0 && end > start);
  const body = SOURCE.slice(start, end).join("\\n");
  const catchBlock = body.slice(body.indexOf("} catch (error) {"));
  assert.match(catchBlock, /return \\{\\s*kind: "none",/);
  assert.doesNotMatch(catchBlock, /kind: "blocked"/);
  assert.match(body, /await closeEvaluatorWrapper\\(evaluator, workerSessionId\\)/);
  assert.match(body, /startPromise\\.then\\(\\(\\{ session \\}\\) => closeEvaluatorWrapper\\(session, workerSessionId\\)/);
});

test("legacy evaluator records retain their previously delivered shared and trigger policies", () => {
  const legacy = parseSupervisorEvaluatorRecords(JSON.stringify({
    version: 1,
    evaluators: {
      worker: { evaluatorSessionId: "judge", sessionFile: null, updatedAt: 1 },
    },
  })).get("worker");
  assert.equal(legacy.sharedPolicyInitialized, true);
  assert.deepEqual(legacy.initializedPolicies, ["blocked", "stalled", "background_task", "subagent_silent"]);
});

test("new evaluator policy state accumulates only after prompt admission and survives record rewrites", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-supervisor-evaluator-"));
  const file = join(directory, "evaluators.json");
  try {
    writeSupervisorEvaluatorRecord("worker", {
      evaluatorSessionId: "judge",
      sharedPolicyInitialized: false,
      initializedPolicies: [],
      updatedAt: 1,
    }, file);
    markSupervisorEvaluatorPolicyInitialized("worker", { sharedPolicy: true, triggerKind: "blocked" }, file);
    markSupervisorEvaluatorPolicyInitialized("worker", { sharedPolicy: false, triggerKind: "stalled" }, file);
    const record = readSupervisorEvaluatorRecord("worker", file);
    assert.equal(record.sharedPolicyInitialized, true);
    assert.deepEqual(record.initializedPolicies, ["blocked", "stalled"]);
    assert.match(readFileSync(file, "utf8"), /"initializedPolicies": \[/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
