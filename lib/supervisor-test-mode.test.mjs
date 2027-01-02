import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import {
  evaluatorTitleTestSuffix,
  isSupervisorTestVerdict,
  standInEvaluation,
  standInTranscriptRows,
  SUPERVISOR_TEST_VERDICT_CUSTOM_TYPE,
  testJudgeBriefLines,
  testModeLabel,
} from "./supervisor-test-mode.ts";

const FIVE_SECONDS = 5_000;

const stalled = {
  kind: "stalled",
  phase: "tool_execution",
  noProgressMs: 5_000,
  waitingForMcp: false,
  runningTool: { name: "bash", bounded: false, command: "sleep 900 && echo done" },
  toolCallIds: ["call-1"],
  unboundedCommand: true,
};

const blocked = { kind: "blocked" };

const silentTask = {
  kind: "background_task",
  taskId: "task-77",
  taskName: "npm run long-build",
  command: "npm run long-build",
  status: "running",
  isAgent: false,
  timeoutSeconds: null,
  bytesWritten: 1_024,
  runningMs: 41_000,
  noProgressMs: 5_000,
  runningTasks: 1,
};

function silentChild(phase) {
  return {
    kind: "subagent_silent",
    subagentSessionId: "child-9",
    profile: "explore",
    phase,
    waitingMs: 5_000,
  };
}

test("every stand-in verdict is a confirmed blocker whose first line says the app answered", () => {
  for (const trigger of [blocked, stalled, silentTask, silentChild("running")]) {
    const result = standInEvaluation(trigger, { intervention: "stop", testTimeoutMs: FIVE_SECONDS });
    assert.equal(result.kind, "blocked", `${trigger.kind}: the mode exists to show what a confirmed blocker does`);
    assert.ok(result.instruction?.trim(), `${trigger.kind}: a blocker with no next step stops nothing, so the exercise would stop at the row`);
    assert.match(result.explanation.split("\n")[0], /Test Mode, stand-in judge: the app answered this inspection in place of the evaluator model/,
      `${trigger.kind}: a verdict that reads as a model's considered judgement is a fact the reader carries away wrong`);
    assert.match(result.explanation, /5s/, "the silence the reader set is named, so the evaluator explanation says when this happened");
  }
});

test("the stalled verdict names the held call, so the worker knows which step disappeared", () => {
  const result = standInEvaluation(stalled, { intervention: "stop", testTimeoutMs: FIVE_SECONDS });
  assert.match(result.explanation, /`bash` call `sleep 900 && echo done`/, "the call the coordinator ends is the call the explanation names");
  assert.match(result.instruction, /Your run was ended by Test Mode/, "the prompt says what ended the run, in the first words");
  assert.match(result.instruction, /explicit timeout/, "the next step is the bounded re-run, not the same foreground call");
  assert.doesNotMatch(result.instruction, /as the user requested/, "a coordinator stop is never reported to the worker as the reader's order");
});

test("the blocked verdict tells the worker to choose, because in a rehearsal nobody answers", () => {
  const result = standInEvaluation(blocked, { intervention: "stop", testTimeoutMs: FIVE_SECONDS });
  assert.match(result.instruction, /Choose the option that best fits the original request/);
  assert.match(result.instruction, /without asking again/);
});

test("the silent task is named, and the next step reads its log and re-runs bounded", () => {
  const result = standInEvaluation(silentTask, { intervention: "stop", testTimeoutMs: FIVE_SECONDS });
  assert.match(result.explanation, /background task `npm run long-build` has written nothing for 5s/);
  assert.match(result.explanation, /1024 bytes out/, "the app's only progress evidence is in the sentence");
  assert.match(result.explanation, /no timeout set/, "a task with no timeout is the fact the reader needs");
  assert.match(result.instruction, /read the tail of its log/);
});

test("a child that is running is given up on, and a child that finished is read", () => {
  const running = standInEvaluation(silentChild("running"), { intervention: "stop", testTimeoutMs: FIVE_SECONDS });
  assert.match(running.explanation, /subagent `explore` has sent no report back for 5s/);
  assert.match(running.instruction, /finish the step yourself/);
  assert.doesNotMatch(running.instruction, /get_subagent_result/, "a running child has no result to read");

  const pending = standInEvaluation(silentChild("report_pending"), { intervention: "stop", testTimeoutMs: FIVE_SECONDS });
  assert.match(pending.explanation, /finished 5s ago and its report has not reached you/);
  assert.match(pending.instruction, /Call get_subagent_result for the child that finished/,
    "a finished child is nothing to stop: the useful instruction uses the report that exists");
});

test("the reader's picker is the verdict's intervention, and CONTINUE stays out of the mode", () => {
  const stop = standInEvaluation(stalled, { intervention: "stop", testTimeoutMs: FIVE_SECONDS });
  const steer = standInEvaluation(stalled, { intervention: "steer", testTimeoutMs: FIVE_SECONDS });
  assert.equal(stop.intervention, "stop_run", "the picker asks the coordinator to end the stalled thing");
  assert.equal(steer.intervention, "none", "steer asks for nothing to be ended; the prompt still goes");
  assert.equal(steer.instruction, stop.instruction, "the instruction does not change with the picker, only the ask about the run");
  assert.notEqual(stop.kind, "continue", "a stand-in never returns CONTINUE: the reader switched the mode on to watch an intervention");
});

test("only the real judge gets the test brief, and it says the rules are the normal ones", () => {
  assert.deepEqual(testJudgeBriefLines("off", FIVE_SECONDS), []);
  assert.deepEqual(testJudgeBriefLines("standin", FIVE_SECONDS), []);
  const lines = testJudgeBriefLines("judge", FIVE_SECONDS);
  assert.equal(lines.length, 4, "the brief gains a heading and three sentences, not a second contract");
  const joined = lines.join("\n");
  assert.match(joined, /This inspection runs under Test Mode/);
  assert.match(joined, /5s/);
  assert.match(joined, /answer `BLOCKED`/, "the judge is told the exercise wants a verdict");
  assert.match(joined, /not a licence to invent a blocker/, "a rehearsal is not permission to fabricate evidence");
  assert.match(joined, /end a stalled run, stop a silent background task, or stop a child that will not report/,
    "the judge must know its verdict is what lets the coordinator act");
  assert.match(joined, /`CONTINUE` ends nothing and sends nothing/, "the veto is named, so the judge can end the exercise");
});

test("the stand-in writes what was asked and what it answered into the evaluator's own session", () => {
  const result = standInEvaluation(silentTask, { intervention: "stop", testTimeoutMs: FIVE_SECONDS });
  const rows = standInTranscriptRows({ trigger: silentTask, result, testTimeoutMs: FIVE_SECONDS });
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.customType, SUPERVISOR_TEST_VERDICT_CUSTOM_TYPE);
    assert.equal(row.display, true, "the reader opens the evaluator's row to read the exercise, so the rows are shown");
    assert.ok(isSupervisorTestVerdict(row.customType));
  }
  assert.match(rows[0].content, /Test Mode \(stand-in judge\) opened this inspection 5s after: the background task `npm run long-build` wrote nothing/);
  assert.match(rows[0].content, /The evaluator model was not asked/, "the transcript says plainly that no model was consulted");
  assert.deepEqual(rows[0].details.trigger, silentTask, "the facts the inspection watched are data, not a formatted sentence");
  assert.match(rows[1].content, /Verdict: BLOCKED\./);
  assert.match(rows[1].content, /Instruction for the worker: Stop treating that task as live/);
  assert.equal(rows[1].details.instruction, result.instruction, "the worker's prompt is recorded as the exact text it received");
  assert.equal(rows[1].details.intervention, "stop_run");
});

test("the evaluator's brief states the coordinator's powers as they are", async () => {
  // The brief is the judge's manual for what its own verdict does. A judge told its verdict is inert answers
  // CONTINUE out of caution, so the sentences that described the coordinator before it had hands are the
  // sentences that silently switched the supervisor off — and Test Mode exists to be watched, so the same
  // sentences would make the rehearsal answer "nothing to do".
  const brief = await readFile("lib/supervisor-evaluator-prompt.ts", "utf8");
  const wiring = await readFile("lib/rpc-manager.ts", "utf8");
  assert.doesNotMatch(brief, /the coordinator ends NOTHING/,
    "a background task and a child are things the coordinator can now stop");
  assert.doesNotMatch(brief, /On a stalled, locked run (trigger.unboundedCommand is true)/,
    "the release of a worker is no longer gated on the app's proof that a command is boundless");
  assert.match(brief, /the stuck execution must end before the instruction can be delivered\. In that case, begin the worker prompt by saying the supervisor ended the previous execution/,
    "the rule the judge is told is the rule the coordinator runs: a confirmed stalled blocker ends the run, then the instruction lands");
  assert.match(brief, /unboundedCommand, and runEnds as evidence, not as automatic stop conditions/, "unboundedCommand stays a fact, and stops being the key");
  assert.match(brief, /return BLOCKED only if the child is genuinely stuck or failed, and give the parent a concrete recovery instruction/,
    "the subagent trigger tells the judge the child itself is stoppable: a judge told its verdict only speaks to a run answers CONTINUE for a silent child");
  assert.match(wiring, /testJudgeBriefLines\(test\.mode, test\.testTimeoutMs\)/,
    "the test lines are handed to the builder beside the real trigger");
  assert.match(brief, /SHARED_EVALUATOR_POLICY,\s*TRIGGER_POLICIES\[trigger\.kind\],[\s\S]*\.\.\.testBriefs,?\s*\]/,
    "and appended to the same brief, not swapped for it");
});

test("the stand-in sits exactly where the model call is, in the evaluator's own session", async () => {
  const wiring = await readFile("lib/rpc-manager.ts", "utf8");
  const evaluatorFn = wiring.slice(wiring.indexOf("async function runSupervisorEvaluator("));
  const scope = evaluatorFn.slice(0, evaluatorFn.indexOf("\n  } catch (error) {"));
  assert.ok(scope.indexOf("const test = getSupervisorTestSettingsSync();") > scope.indexOf("setSessionName"),
    "the mode is read once, after the evaluator's row exists: the pair is real, and its row is born titled");
  assert.ok(scope.indexOf("if (test.mode === \"standin\")") < scope.indexOf("runSupervisorEvaluationTurn("),
    "the stand-in answers in place of the round-trip — never after it, never beside it");
  assert.match(scope, /evaluator\.inner\.sendCustomMessage\(row, \{ triggerTurn: false \}\)/,
    "the rows land in the evaluator's session without starting a run: a stand-in inspection is not a model turn");
  assert.match(scope, /return result;/, "the verdict travels the normal path, so every coordinator gate stays in the way");
  assert.match(scope, /evaluatorTitleTestSuffix\(test\.mode\)/,
    "a row born under the switch says so for the life of the pair");
});

test("the mode's name is in the evaluator's title and the log, and off stamps nothing", () => {
  assert.equal(evaluatorTitleTestSuffix("off"), "");
  assert.equal(evaluatorTitleTestSuffix("standin"), " · Test");
  assert.equal(evaluatorTitleTestSuffix("judge"), " · Test");
  assert.equal(testModeLabel("off"), null);
  assert.match(testModeLabel("standin"), /stand-in judge/);
  assert.match(testModeLabel("judge"), /real judge, forced brief/);
});

test("the coordinator's card carries the Test flag, and the stand-in rows are named in the chat", async () => {
  const view = await readFile("components/MessageView.tsx", "utf8");
  assert.match(view, /notice\?\.testMode && \(/, "the card's head wears the mark only on a row the switch produced");
  assert.match(view, /<span className="supervisor-notice-test-flag" title=\{t\("chat\.supervisorNoticeTestTip"\)\}>/,
    "the explanation of the mark rides on the mark itself");
  assert.match(view, /\{t\("chat\.supervisorNoticeTestFlag"\)\}/);
  assert.match(view, /isSupervisorTestVerdict\(message\.customType\)/,
    "the stand-in's rows are named, not printed as a protocol string in the middle of a transcript");
  assert.match(view, /t\("chat\.supervisorTestVerdictTitle"\)/);
  const css = await readFile("app/native-theme.css", "utf8");
  assert.match(css, /\.supervisor-test-mode-flag,\n\.supervisor-notice-test-flag \{/, "one plate, written once: the switch and the row it produced");
});
