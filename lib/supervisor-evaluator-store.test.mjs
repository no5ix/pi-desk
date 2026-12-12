// The supervisor's evaluator sessions live on `globalThis` behind a **function**, because Next's hot
// reload replaces the module and not the process. Read as if it were the Map, the store answers
// `supervisorEvaluatorSessions.has is not a function`, and the throw lands in the two places that must
// never throw:
//
//   - the evaluator's own failure path, which reaps a start that timed out — so a timed-out evaluator
//     is never shut down, its caches are never dropped, and the escalation dies as
//     "evaluator failed: …", which is the report "I set the blocked threshold and no evaluator came";
//   - the worker wrapper's release, which hands the evaluator back with the conversation.
//
// `node_modules/.bin/tsc --noEmit` is the real gate (it named all three sites). This pins the shape so
// a merge cannot put the member access back inside a `catch` where no test reaches it.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const SOURCE = readFileSync(new URL("./rpc-manager.ts", import.meta.url), "utf8").split("\n");

test("the supervisor evaluator session store is reached by calling it, never as a Map", () => {
  const memberAccess = SOURCE.filter((line) => /\bsupervisorEvaluatorSessions\.(get|set|has|delete|size|clear|keys|values|entries)\b/.test(line));
  assert.deepEqual(memberAccess, [], "the store is a function; every use must call it: " + JSON.stringify(memberAccess));

  const calls = SOURCE.filter((line) => /\bsupervisorEvaluatorSessions\(\)/.test(line));
  assert.ok(calls.length >= 4,
    `every site that takes the map calls the function (found ${String(calls.length)}): ${JSON.stringify(calls)}`);
});

test("an evaluator failure is answered, never rethrown, and the worker's release hands the evaluator back", () => {
  const start = SOURCE.findIndex((line) => line.startsWith("async function runSupervisorEvaluator("));
  assert.ok(start >= 0, "runSupervisorEvaluator is where an evaluator session is started");
  const release = SOURCE.findIndex((line) => line.startsWith("function releaseSupervisorEvaluator("));
  assert.ok(release > start, "the evaluator has an explicit release beside its start");

  const body = SOURCE.slice(start, release).join("\n");
  const catchBlock = body.slice(body.indexOf("} catch (error) {"));
  assert.ok(/return \{\s*kind: "none",/.test(catchBlock),
    "the failure path answers with **no verdict** instead of throwing through the catch");
  assert.ok(!/kind: "blocked"/.test(catchBlock),
    "and never a blocked result: an evaluation that failed is the absence of evidence, not a blocker that ends a run");
  assert.ok(SOURCE.some((line) => line.includes("releaseSupervisorEvaluator(this.sessionId)")),
    "the worker's release takes its evaluator session with it");
});


import { mkdtempSync, readFileSync as readTextFile, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  markSupervisorEvaluatorPolicyInitialized,
  parseSupervisorEvaluatorRecords,
  readSupervisorEvaluatorRecord,
  writeSupervisorEvaluatorRecord,
} from "./supervisor-evaluator-store.ts";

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
    assert.match(readTextFile(file, "utf8"), /"initializedPolicies": \[/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
