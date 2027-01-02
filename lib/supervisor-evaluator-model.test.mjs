import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const rpc = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
const fork = await readFile(new URL("./session-fork.ts", import.meta.url), "utf8");
const store = await readFile(new URL("./supervisor-evaluator-store.ts", import.meta.url), "utf8");
const { buildSupervisorEvaluatorPrompt } = await createJiti(import.meta.url).import("./supervisor-evaluator-prompt.ts");
const builtPrompt = buildSupervisorEvaluatorPrompt({ kind: "blocked" }, "worker-session-id", ["test-brief-line"]);

test("supervisor evaluation creates a fresh Branch-in-New-Chat fork for every trigger", () => {
  const start = rpc.indexOf("async function runSupervisorEvaluator(");
  const end = rpc.indexOf("const SESSION_RESERVATION_SETTINGS_TYPE", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const evaluatorSource = rpc.slice(start, end);

  assert.match(evaluatorSource, /createEvaluatorSessionBranch\(workerSessionFile, workerLeafId, workerSessionId, evaluatorName\)/);
  assert.match(evaluatorSource, /startRpcSession\(fork\.sessionId, fork\.path, workerCwd\)/);
  assert.match(evaluatorSource, /runSupervisorEvaluationTurn\(/);
  assert.match(evaluatorSource, /closeEvaluatorWrapper\(evaluator, workerSessionId\)/);
  // The prompt is built by lib/supervisor-evaluator-prompt.ts (294ab0dac); the fork wiring above
  // hands it the trigger, and these are the answer shapes the protocol parses.
  assert.match(evaluatorSource, /buildSupervisorEvaluatorPrompt\(/);
  // Assert the prompt the evaluator is actually built with, not the module's source text.
  assert.match(builtPrompt, /CONTINUE: \{"decision":"CONTINUE"\}/);
  assert.match(builtPrompt, /BLOCKED: \{"decision":"BLOCKED"/);
  assert.match(builtPrompt, /test-brief-line/, "the test-mode lines are appended to the real brief");

  // The branch is a normal Pi session. It receives no evaluator-specific model, thinking,
  // system-prompt, tool allow-list, sandbox-owner, or parent-runtime overrides.
  for (const forbidden of [
    "initialModel:",
    "thinkingLevel:",
    "exactSystemPrompt:",
    "toolNames:",
    "sandboxOwnerSessionId:",
    "parentModelRuntime:",
    "resolveEvaluatorWorkerInheritance",
  ]) {
    assert.ok(!evaluatorSource.includes(forbidden), `unexpected evaluator override: ${forbidden}`);
  }
});

test("evaluator forks use the normal branch-copy primitive and persist their parent relation", () => {
  assert.match(fork, /createEvaluatorSessionBranch[\s\S]*?copySessionBranch\(sourcePath, liveLeafId/);
  assert.match(fork, /manager\.appendCustomEntry\(EVALUATOR_SESSION_META_TYPE/);
  assert.match(fork, /export const EVALUATOR_SESSION_META_TYPE = "pi-web:evaluator"/);
  assert.match(fork, /copySessionBranch\(sourcePath, undefined/);
  assert.match(store, /readFileTailSync/);
  assert.match(store, /parentSessionId/);
  assert.match(store, /EVALUATOR_PARENT_NEGATIVE_CACHE_MS/);
});

test("evaluator forks keep their worker family and stay outside recursive supervision", () => {
  assert.match(rpc, /const isEvaluatorMarker =/);
  assert.match(rpc, /sessionEntries\.some\(isEvaluatorMarker\)/);
  assert.match(rpc, /!isEvaluatorFork/);
  assert.match(rpc, /suppressCompletionNotifications:[^\n]*isEvaluatorFork/);

  // The former persistent evaluator implementation and its restrictive session role are gone.
  for (const obsolete of [
    "supervisorEvaluatorSessions",
    "readSupervisorEvaluatorRecord",
    "resolveSupervisorEvaluatorFile",
    "writeSupervisorEvaluatorRecord",
    "SUPERVISOR_EVALUATOR_TOOL_NAMES",
    "isSupervisorEvaluator",
    "internalRole?: \"supervisor-evaluator\"",
  ]) {
    assert.ok(!rpc.includes(obsolete), `obsolete evaluator lifecycle remains: ${obsolete}`);
  }
});
