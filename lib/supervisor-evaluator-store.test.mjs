// The evaluator lifecycle is now one-shot: each escalation owns a branch fork and releases
// only its in-memory wrapper. The durable per-worker record parser remains for legacy sessions;
// these tests keep that compatibility while guarding against restoring the old persistent map.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  evaluatorInspectingFromTail,
  markSupervisorEvaluatorPolicyInitialized,
  parseSupervisorEvaluatorRecords,
  readSupervisorEvaluatorRecord,
  writeSupervisorEvaluatorRecord,
} from "./supervisor-evaluator-store.ts";

const SOURCE = readFileSync(new URL("./rpc-manager.ts", import.meta.url), "utf8").split("\n");

test("the evaluator lifecycle has no persistent worker-to-evaluator session map", () => {
  assert.ok(!SOURCE.some((line) => /\bsupervisorEvaluatorSessions\b/.test(line)));
  assert.ok(!SOURCE.some((line) => /\breleaseSupervisorEvaluator\b/.test(line)));
  assert.ok(SOURCE.some((line) => line.includes("createEvaluatorSessionBranch(")));
  assert.ok(SOURCE.some((line) => line.includes("closeEvaluatorWrapper(")));
});

test("evaluator failures return no verdict and release the temporary wrapper", () => {
  const start = SOURCE.findIndex((line) => line.startsWith("async function runSupervisorEvaluator("));
  const end = SOURCE.findIndex((line) => line.startsWith("export async function startRpcSession("), start);
  assert.ok(start >= 0 && end > start);
  const body = SOURCE.slice(start, end).join("\n");
  const catchBlock = body.slice(body.indexOf("} catch (error) {"));
  assert.match(catchBlock, /return \{\s*kind: "none",/);
  assert.doesNotMatch(catchBlock, /kind: "blocked"/);
  assert.match(body, /await closeEvaluatorWrapper\(evaluator, workerSessionId\)/);
  assert.match(body, /startPromise\.then\(\(\{ session \}\) =>[\s\S]{0,400}?closeEvaluatorWrapper\(session, workerSessionId\)/);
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

test("legacy evaluator policy fields survive compatibility record rewrites", () => {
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

function jsonlEntry(type, extra) {
  return JSON.stringify({ type, id: Math.random().toString(16).slice(2), parentId: null, timestamp: "2027-01-01T00:00:00.000Z", ...extra });
}

test("the evaluator transcript answers whether its inspection is in flight", () => {
  // The sidebar row's refresh mark is answered by this: the brief (a user entry) is the last
  // whole message, so the model has not answered — the fact the chat prints `Waiting for
  // model…` over. The verdict answer (an assistant entry) flips it back. A bounded tail read
  // cuts a large answer mid-JSON; only whole lines count, so the mark stays true until the
  // next whole entry lands.
  assert.equal(evaluatorInspectingFromTail(null), false, "no file is no inspection");
  assert.equal(evaluatorInspectingFromTail(""), false, "an empty tail is no inspection");
  assert.equal(evaluatorInspectingFromTail([
    jsonlEntry("session", { version: 3, cwd: "/p" }),
    jsonlEntry("message", { message: { role: "user", content: "the inspection brief" } }),
  ].join("\n")), true, "the brief is delivered and the verdict is not written");
  assert.equal(evaluatorInspectingFromTail([
    jsonlEntry("message", { message: { role: "user", content: "the inspection brief" } }),
    jsonlEntry("message", { message: { role: "assistant", content: [{ type: "text", text: "BLOCKED" }] } }),
  ].join("\n")), false, "the verdict answer ends the mark");
  assert.equal(evaluatorInspectingFromTail([
    jsonlEntry("message", { message: { role: "user", content: "the inspection brief" } }),
    jsonlEntry("message", { message: { role: "toolResult", toolCallId: "t1", content: [] } }),
  ].join("\n")), true, "a tool result mid-inspection: the model has not spoken yet");
  const partial = jsonlEntry("message", { message: { role: "assistant", content: [{ type: "text", text: "a verdict longer than the tail window" }] } });
  assert.equal(evaluatorInspectingFromTail([
    jsonlEntry("message", { message: { role: "user", content: "the inspection brief" } }),
    partial.slice(0, 40),
  ].join("\n")), true, "a window cut mid-answer keeps the last whole message the brief");
  assert.equal(evaluatorInspectingFromTail(jsonlEntry("session", { version: 3, cwd: "/p" })), false, "a header is no message");
  assert.equal(evaluatorInspectingFromTail([
    jsonlEntry("message", { message: { role: "user", content: "the inspection brief" } }),
    jsonlEntry("compaction", { summary: "s", firstKeptEntryId: "x", tokensBefore: 1 }),
  ].join("\n")), true, "non-message entries do not speak for the verdict");
});
