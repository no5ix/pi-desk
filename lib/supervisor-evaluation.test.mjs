import assert from "node:assert/strict";
import test from "node:test";

import {
  findDecisionObject,
  parseSupervisorEvaluation,
  readSupervisorIntervention,
  SUPERVISOR_BLOCKED_DEFAULT_INSTRUCTION,
} from "./supervisor-evaluation.ts";

// The evaluator is told to print exactly one JSON object and it often does. The report these pin is the
// case it does not: a real run answered with a precise, useful paragraph about the aborted `sleep 900`
// call, the parser reported "no valid JSON decision", and the worker was sent the coordinator's
// boilerplate with that sentence as the evaluator's "read". A decision the coordinator can act on is
// never replaced by a generic instruction when the evaluator wrote something.

test("a clean decision object is read field for field", () => {
  const result = parseSupervisorEvaluation('{"decision":"BLOCKED","reason":"Needs the staging credentials.","prompt":"Prepare the release notes, then ask the user for the credentials in one sentence.","intervention":"stop_run"}');
  assert.deepEqual(result, {
    kind: "blocked",
    reason: "Needs the staging credentials.",
    instruction: "Prepare the release notes, then ask the user for the credentials in one sentence.",
    intervention: "stop_run",
  });
});

test("CONTINUE is the whole answer, and a note is optional", () => {
  assert.deepEqual(parseSupervisorEvaluation('{"decision":"CONTINUE"}'), { kind: "continue", note: "" });
  assert.deepEqual(parseSupervisorEvaluation('{"decision":"CONTINUE","note":"The build is running."}'), {
    kind: "continue",
    note: "The build is running.",
  });
});

test("a fenced object, a prose lead-in and a closing sentence are all looked past", () => {
  const text = [
    "I read the worker's session. The command is unbounded, so the run is locked.",
    "```json",
    '{"decision":"BLOCKED","reason":"The run is held by an unbounded command.","prompt":"Report the interruption and stop."}',
    "```",
    "That is my decision for this conversation.",
  ].join("\n");
  const result = parseSupervisorEvaluation(text);
  assert.equal(result.kind, "blocked");
  assert.equal(result.reason, "The run is held by an unbounded command.");
  assert.equal(result.instruction, "Report the interruption and stop.");
});

test("braces quoted inside a string cannot swallow the object", () => {
  // The shape that broke the old `indexOf("{")` to `lastIndexOf("}")` slice: a JSON-looking quote in the
  // prose extends the slice past the real object, the slice stops being JSON, and the verdict was lost.
  const text = 'The evaluator saw a call shaped like { "timeout": null } and answered: {"decision":"BLOCKED","reason":"No timeout.","prompt":"Use bg_run."}';
  const result = parseSupervisorEvaluation(text);
  assert.equal(result.kind, "blocked");
  assert.equal(result.reason, "No timeout.");
  assert.equal(result.instruction, "Use bg_run.");
});

test("a prose answer is kept as the evaluator's instruction, not replaced by boilerplate", () => {
  // The measured case, in the evaluator's own words.
  const prose = [
    "That `sleep 900 && echo woke-up` foreground call (`call_4924_0`) was ended by the supervisor because",
    "an unbounded foreground command locks the session. Do NOT re-issue it in the foreground. Finish by",
    "stating plainly what happened and ask the user the one short question.",
  ].join(" ");
  const result = parseSupervisorEvaluation(prose);
  assert.equal(result.kind, "blocked");
  assert.equal(result.instruction, prose, "the evaluator's paragraph reaches the worker whole");
  assert.notEqual(result.instruction, SUPERVISOR_BLOCKED_DEFAULT_INSTRUCTION);
  assert.equal(result.reason, "That `sleep 900 && echo woke-up` foreground call (`call_4924_0`) was ended by the supervisor because an unbounded foreground command locks the session.",
    "the reason is its first sentence, so the log stays a line");
  assert.equal(result.intervention, "stop_run", "a paragraph that describes a locked run asks for the stop in words");
});

test("prose that does not describe a locked run asks for no stop", () => {
  const result = parseSupervisorEvaluation("The worker needs the account owner to approve the deploy. Ask the user for it.");
  assert.equal(result.kind, "blocked");
  assert.equal(result.intervention, "none");
  assert.equal(result.instruction, "The worker needs the account owner to approve the deploy. Ask the user for it.");
});

test("the instruction is read from the field names a model reaches for", () => {
  assert.equal(parseSupervisorEvaluation('{"decision":"BLOCKED","reason":"r","instruction":"from instruction"}').instruction, "from instruction");
  assert.equal(parseSupervisorEvaluation('{"decision":"BLOCKED","reason":"r","advice":"from advice"}').instruction, "from advice");
  assert.equal(parseSupervisorEvaluation('{"decision":"BLOCKED","reason":"r","prompt":"from prompt","instruction":"from instruction"}').instruction, "from prompt",
    "`prompt` is the field the brief asks for, so it wins");
});

test("the default instruction is reserved for an answer that says nothing", () => {
  const empty = parseSupervisorEvaluation("   \n  ");
  assert.equal(empty.kind, "blocked");
  assert.equal(empty.instruction, SUPERVISOR_BLOCKED_DEFAULT_INSTRUCTION);
  assert.equal(empty.reason, "The evaluator printed no answer.");
  assert.equal(empty.intervention, "none");

  // A decision word the contract does not know is not a verdict, and the prose around it is still the
  // evaluator's instruction.
  const unknown = parseSupervisorEvaluation('{"decision":"PROCEED"} The worker should keep going and ask nothing.');
  assert.equal(unknown.kind, "blocked");
  assert.ok(unknown.instruction.includes("keep going"), "the paragraph is not thrown away for a bad key");
});

test("intervention is two words, whatever the evaluator prints", () => {
  assert.equal(readSupervisorIntervention("stop_run"), "stop_run");
  assert.equal(readSupervisorIntervention("STOP_RUN"), "none", "the contract is exact; a model inventing casing reaches nothing");
  assert.equal(readSupervisorIntervention("kill it"), "none");
  assert.equal(readSupervisorIntervention(undefined), "none");
  assert.equal(parseSupervisorEvaluation('{"decision":"BLOCKED","reason":"r","prompt":"p","intervention":"yes please"}').intervention, "none");
});

test("findDecisionObject returns the first object that carries a decision", () => {
  assert.deepEqual(findDecisionObject('note {"timeout": 1} then {"decision":"CONTINUE","note":"ok"}'), { decision: "CONTINUE", note: "ok" });
  assert.equal(findDecisionObject("no braces at all"), null);
  assert.equal(findDecisionObject('{"decision": "CONTINUE"'), null, "an unterminated object is not a verdict");
  assert.equal(findDecisionObject("[1,2,3]"), null);
});

test("a long instruction is capped, not carried whole into a prompt of unbounded size", () => {
  const result = parseSupervisorEvaluation(`{"decision":"BLOCKED","reason":"r","prompt":${JSON.stringify("x".repeat(50_000))}}`);
  assert.equal(result.instruction.length, 20_000);
});
