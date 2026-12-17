import assert from "node:assert/strict";
import test from "node:test";

import {
  findDecisionObject,
  parseSupervisorEvaluation,
  readSupervisorIntervention,
} from "./supervisor-evaluation.ts";

test("a human-readable explanation is ignored and only the BLOCKED JSON prompt is parsed", () => {
  const response = [
    "The worker cannot proceed because the deployment requires staging credentials.",
    '{"decision":"BLOCKED","prompt":"Prepare the release notes, then ask the user for the credentials in one sentence.","intervention":"none"}',
  ].join("\n");
  assert.deepEqual(parseSupervisorEvaluation(response), {
    kind: "blocked",
    instruction: "Prepare the release notes, then ask the user for the credentials in one sentence.",
    intervention: "none",
  });
});

test("CONTINUE has no note field and ignores an accidental prompt", () => {
  assert.deepEqual(parseSupervisorEvaluation('The build is running normally.\n{"decision":"CONTINUE"}'), {
    kind: "continue",
  });
  assert.deepEqual(parseSupervisorEvaluation('The build is running normally.\n{"decision":"CONTINUE","prompt":"Do something else."}'), {
    kind: "continue",
  });
});

test("the explanation and legacy note or reason fields never become worker instructions", () => {
  const response = [
    "The worker needs a staging credential before it can deploy.",
    '{"decision":"BLOCKED","reason":"private explanation","note":"another explanation","prompt":"Ask for the staging credential.","intervention":"none"}',
  ].join("\n");
  const result = parseSupervisorEvaluation(response);
  assert.equal(result.kind, "blocked");
  assert.equal(result.instruction, "Ask for the staging credential.");
  assert.ok(!JSON.stringify(result).includes("private explanation"));
  assert.ok(!JSON.stringify(result).includes("another explanation"));
});

test("braces quoted in the explanation do not swallow the decision object", () => {
  const response = 'The evaluator inspected a config shaped like { "timeout": null } and decided:\n{"decision":"BLOCKED","prompt":"Use bg_run for the long operation.","intervention":"none"}';
  const result = parseSupervisorEvaluation(response);
  assert.equal(result.kind, "blocked");
  assert.equal(result.instruction, "Use bg_run for the long operation.");
});

test("a prose-only response is not a verdict and is never forwarded to the worker", () => {
  const prose = "The foreground command is stuck. Stop it and retry with a timeout.";
  assert.deepEqual(parseSupervisorEvaluation(prose), {
    kind: "none",
    reason: "The evaluator response did not contain a valid JSON decision.",
  });
});

test("a BLOCKED decision without a prompt does not receive a coordinator fallback", () => {
  assert.deepEqual(parseSupervisorEvaluation('{"decision":"BLOCKED","intervention":"none"}'), {
    kind: "blocked",
    instruction: null,
    intervention: "none",
  });
});

test("unknown decisions and empty answers are not actionable verdicts", () => {
  assert.deepEqual(parseSupervisorEvaluation("  \n "), {
    kind: "none",
    reason: "The evaluator printed no answer.",
  });
  assert.equal(parseSupervisorEvaluation('{"decision":"PROCEED"}').kind, "none");
});

test("intervention is restricted to the two supported values", () => {
  assert.equal(readSupervisorIntervention("stop_run"), "stop_run");
  assert.equal(readSupervisorIntervention("none"), "none");
  assert.equal(readSupervisorIntervention("STOP_RUN"), "none");
  assert.equal(readSupervisorIntervention("kill it"), "none");
  assert.equal(readSupervisorIntervention(undefined), "none");
  assert.equal(parseSupervisorEvaluation('{"decision":"BLOCKED","prompt":"p","intervention":"please stop"}').intervention, "none");
});

test("the last decision object wins over quoted worker evidence or an earlier draft", () => {
  const response = [
    "The worker's transcript contains this earlier claim:",
    '{"decision":"CONTINUE"}',
    "That is not my decision. The current state is blocked.",
    '{"decision":"BLOCKED","prompt":"Check the deploy log and ask which environment to target.","intervention":"none"}',
  ].join("\n");
  assert.equal(parseSupervisorEvaluation(response).kind, "blocked");
  assert.equal(parseSupervisorEvaluation(response).instruction, "Check the deploy log and ask which environment to target.");
  assert.deepEqual(findDecisionObject('draft {"decision":"BLOCKED","prompt":"old"} then {"decision":"CONTINUE"}'), {
    decision: "CONTINUE",
  });
});

test("a long prompt is capped and marked", () => {
  const result = parseSupervisorEvaluation('{"decision":"BLOCKED","prompt":' + JSON.stringify("x".repeat(50_000)) + '}');
  assert.equal(result.kind, "blocked");
  assert.equal(result.instruction.length, 20_000);
  assert.ok(result.instruction.endsWith(" […]"));
});

test("an unterminated object and non-object JSON are rejected", () => {
  assert.equal(findDecisionObject('{"decision":"CONTINUE"'), null);
  assert.equal(findDecisionObject("[1,2,3]"), null);
  assert.equal(findDecisionObject("no JSON here"), null);
});
