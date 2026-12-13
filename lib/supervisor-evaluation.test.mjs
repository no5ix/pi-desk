import assert from "node:assert/strict";
import test from "node:test";

import {
  findDecisionObject,
  parseSupervisorEvaluation,
  readSupervisorIntervention,
} from "./supervisor-evaluation.ts";

// The evaluator is told to print exactly one JSON object and it often does. The report these pin is the
// case it does not: a real run answered with a precise, useful paragraph about the aborted `sleep 900`
// call, the parser reported "no valid JSON decision", and the worker was sent the coordinator's
// boilerplate with that sentence as the evaluator's "read". A decision the coordinator can act on is
// never replaced by a generic instruction when the evaluator wrote something — and an answer that is not
// there is no decision at all, so it produces no instruction and no stop.

test("a clean decision object is read field for field", () => {
  const result = parseSupervisorEvaluation('{"decision":"BLOCKED","prompt":"Prepare the release notes, then ask the user for the credentials in one sentence.","note":"Needs the staging credentials.","intervention":"stop_run"}');
  assert.deepEqual(result, {
    kind: "blocked",
    reason: "Needs the staging credentials.",
    instruction: "Prepare the release notes, then ask the user for the credentials in one sentence.",
    intervention: "stop_run",
  });
});

test("CONTINUE carries only its note and ignores any accidental prompt", () => {
  assert.deepEqual(parseSupervisorEvaluation('{"decision":"CONTINUE"}'), { kind: "continue", note: "", instruction: null });
  assert.deepEqual(parseSupervisorEvaluation('{"decision":"CONTINUE","note":"The build is running."}'), {
    kind: "continue",
    note: "The build is running.",
    instruction: null,
  });
  assert.deepEqual(parseSupervisorEvaluation('{"decision":"CONTINUE","prompt":"Do something else.","note":"The build is running."}'), {
    kind: "continue",
    note: "The build is running.",
    instruction: null,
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
  assert.ok(!/^Do the work that does not depend on the blocker/.test(result.instruction),
    "and no generic sentence is ever substituted for it");
  assert.equal(result.reason, "That `sleep 900 && echo woke-up` foreground call (`call_4924_0`) was ended by the supervisor because an unbounded foreground command locks the session.",
    "the reason is its first sentence, so the log stays a line");
  assert.equal(result.intervention, "stop_run", "a paragraph that describes a locked run asks for the stop in words");
  assert.equal(result.structured, false);
});

test("prose that does not describe a locked run asks for no stop", () => {
  const result = parseSupervisorEvaluation("The worker needs the account owner to approve the deploy. Ask the user for it.");
  assert.equal(result.kind, "blocked");
  assert.equal(result.intervention, "none");
  assert.equal(result.instruction, "The worker needs the account owner to approve the deploy. Ask the user for it.");
  assert.equal(result.structured, false);
});

test("the instruction is read from the field names a model reaches for", () => {
  assert.equal(parseSupervisorEvaluation('{"decision":"BLOCKED","reason":"r","instruction":"from instruction"}').instruction, "from instruction");
  assert.equal(parseSupervisorEvaluation('{"decision":"BLOCKED","reason":"r","advice":"from advice"}').instruction, "from advice");
  assert.equal(parseSupervisorEvaluation('{"decision":"BLOCKED","reason":"r","prompt":"from prompt","instruction":"from instruction"}').instruction, "from prompt",
    "`prompt` is the field the brief asks for, so it wins");
});

test("a verdict that names no next step carries no instruction, and an empty answer is no verdict", () => {
  // The evaluator confirmed the blockage and said nothing about what comes next. That is a verdict about
  // the run and an absence of advice: the coordinator stops a locked run on the verdict and sends the
  // worker no advice, because the advice it would send has no author.
  assert.deepEqual(parseSupervisorEvaluation('{"decision":"BLOCKED","reason":"The run is locked behind a call with no bound."}'), {
    kind: "blocked",
    reason: "The run is locked behind a call with no bound.",
    instruction: null,
    intervention: "none",
  });

  // An answer that is not there is not a blocker. Reported as `blocked` it ended a locked run and pushed
  // boilerplate at a worker whose evaluator had written nothing yet.
  const empty = parseSupervisorEvaluation("   \n  ");
  assert.deepEqual(empty, { kind: "none", reason: "The evaluator printed no answer." });

  // A decision word the contract does not know is not a verdict, and the prose around it is still the
  // evaluator's instruction.
  const unknown = parseSupervisorEvaluation('{"decision":"PROCEED","reason":"bad"}');
  assert.equal(unknown.kind, "none", "unknown structured decisions are not reinterpreted as prose blockers");
});

test("intervention is two words, whatever the evaluator prints", () => {
  assert.equal(readSupervisorIntervention("stop_run"), "stop_run");
  assert.equal(readSupervisorIntervention("STOP_RUN"), "none", "the contract is exact; a model inventing casing reaches nothing");
  assert.equal(readSupervisorIntervention("kill it"), "none");
  assert.equal(readSupervisorIntervention(undefined), "none");
  assert.equal(parseSupervisorEvaluation('{"decision":"BLOCKED","note":"r","prompt":"p","intervention":"yes please"}').intervention, "none");
  assert.equal(parseSupervisorEvaluation('{"decision":"BLOCKED","reason":"legacy reason","prompt":"p"}').reason, "legacy reason",
    "older evaluator records using reason remain readable");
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

test("the judge's verdict is the LAST decision object, not a quoted worker transcript's", () => {
  const text = [
    "I read the worker's transcript. Its final line is:",
    '{"decision":"CONTINUE","note":"The build is running and the task is nearly done."}',
    "That quote is the worker's own claim, not my judgement. The build died at 14:02 and the worker printed the completion marker while the deploy never ran.",
    '{"decision":"BLOCKED","reason":"The worker claims a deploy that never ran and cannot resume from its own transcript.","prompt":"Stop repeating the build. Check the deploy log, then ask the reader which environment the deploy targets, in one sentence.","note":"The completion claim is false; the worker needs the deploy target.","intervention":"none"}',
  ].join("\n");
  const result = parseSupervisorEvaluation(text);
  assert.equal(result.kind, "blocked",
    "the first-object scan parsed the worker's quoted CONTINUE as the verdict: a worker that prints the decision JSON the supervisor teaches suppresses its own supervision, and the log records a judgement nobody made");
  assert.equal(result.instruction, "Stop repeating the build. Check the deploy log, then ask the reader which environment the deploy targets, in one sentence.");
});

test("a fenced draft followed by the clean answer lands on the clean answer", () => {
  const text = 'a fenced draft: {"decision":"BLOCKED","reason":"draft","prompt":"stale draft"} on reflection: {"decision":"CONTINUE","note":"The build is running."}';
  assert.deepEqual(parseSupervisorEvaluation(text), { kind: "continue", note: "The build is running.", instruction: null });
});
