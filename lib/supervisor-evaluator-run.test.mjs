import assert from "node:assert/strict";
import test from "node:test";

import { runSupervisorEvaluationTurn } from "./supervisor-evaluator-run.ts";

// The report these pin is the coordinator answering a worker before its evaluator had answered: a real
// escalation sent the worker a prompt 0.107s after the evaluator's session was created, describing the
// verdict as "The evaluator printed no answer.", while the evaluator's own BLOCKED verdict with its own
// prompt was written two minutes thirty-two seconds later, unread. `send()` resolves when a prompt is
// *admitted*, so a coordinator that reads the transcript after it is reading a transcript whose answer has
// not happened. These tests say who may read what, and when.

function assistantEntry(text) {
  return { type: "message", message: { role: "assistant", content: [{ type: "text", text }] } };
}

const OLD_VERDICT = '{"decision":"BLOCKED","reason":"An older trigger.","prompt":"THE PREVIOUS ESCALATION\'S INSTRUCTION"}';
const NEW_ANSWER = '{"decision":"BLOCKED","reason":"The run is locked behind an unbounded sleep.","prompt":"Relaunch the wait with bg_run and end your turn."}';

/**
 * An evaluator session whose run ends when the test says it does.
 *
 * `arms` is every settle arm the protocol created, in order; `arm.resolve()` **is** the wrapper's settle
 * report, and it writes the answer into the transcript at that instant, because that is the order the real
 * wrapper has them in — the assistant entry is written by the run, and the report follows the run.
 * `armsOpenAtSend` records how many arms existed when each brief was sent.
 */
function evaluatorSession(initial = {}) {
  const arms = [];
  const armsOpenAtSend = [];
  const prompts = [];
  const state = {
    running: initial.running ?? false,
    entries: initial.entries ? [...initial.entries] : [],
    answer: initial.answer ?? null,
    sendThrows: initial.sendThrows ?? null,
    /** A run that starts inside its own settle report (an auto-retry) stays running. */
    keepRunningAtSettle: initial.keepRunningAtSettle ?? false,
  };
  /** Settle reports the fake fires by itself, for a run the protocol only waits on. */
  const autoSettle = initial.autoSettle ?? false;
  const session = {
    sessionId: "evaluator-1",
    isRunning: () => state.running,
    entries: () => [...state.entries],
    sendPrompt: (brief) => {
      armsOpenAtSend.push(arms.length);
      prompts.push(brief);
      if (state.sendThrows) throw new Error(state.sendThrows);
      state.running = true;
      return Promise.resolve();
    },
  };
  const deps = {
    runSettles: () => {
      let resolve = () => undefined;
      const promise = new Promise((r) => { resolve = r; });
      const arm = {
        promise,
        cancelled: false,
        resolve: () => {
          if (!state.keepRunningAtSettle) state.running = false;
          if (state.answer) {
            state.entries.push(assistantEntry(state.answer));
            state.answer = null;
          }
          resolve();
        },
        cancel: () => { arm.cancelled = true; },
      };
      arms.push(arm);
      if (autoSettle) setImmediate(() => arm.resolve());
      return arm;
    },
  };
  return { session, deps, arms, armsOpenAtSend, prompts, state };
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

test("the answer is read at the settle report, never at the admission", async () => {
  const evaluator = evaluatorSession({ entries: [assistantEntry(OLD_VERDICT)] });
  evaluator.state.answer = NEW_ANSWER;

  let settled = null;
  const run = runSupervisorEvaluationTurn(evaluator.session, "inspect the worker", {
    timeoutMs: 5_000,
    runSettles: evaluator.deps.runSettles,
  }).then((result) => { settled = result; return result; });

  await flush();
  assert.equal(evaluator.prompts.length, 1, "the brief went in");
  assert.deepEqual(evaluator.armsOpenAtSend, [1],
    "and the settle arm already existed when it went in: a run that ends during admission is not missed");
  assert.equal(settled, null,
    "the coordinator is still waiting, because the answer belongs to a run that is in flight");

  evaluator.arms[0].resolve();
  const result = await run;
  assert.equal(result.kind, "blocked");
  assert.equal(result.instruction, "Relaunch the wait with bg_run and end your turn.",
    "the instruction is the answer this turn wrote");
  assert.ok(!JSON.stringify(result).includes("PREVIOUS"),
    "and not the earlier inspection's verdict that was already sitting in the same session");
});

test("an inspection already in flight is finished first, and the brief is never steered into it", async () => {
  const evaluator = evaluatorSession({ running: true, entries: [assistantEntry(OLD_VERDICT)] });
  evaluator.state.answer = OLD_VERDICT;

  let settled = null;
  const run = runSupervisorEvaluationTurn(evaluator.session, "inspect the worker now", {
    timeoutMs: 5_000,
    runSettles: evaluator.deps.runSettles,
  }).then((result) => { settled = result; return result; });

  await flush();
  assert.equal(evaluator.prompts.length, 0, "no brief goes into a run the evaluator is inside");
  assert.equal(evaluator.arms.length, 1, "the protocol waits on that run's own settle report");

  evaluator.arms[0].resolve();
  await flush();
  assert.equal(evaluator.prompts.length, 1, "the brief goes in as a fresh turn of its own, after that run ended");
  assert.equal(settled, null, "and this escalation still waits for the run it just started");

  evaluator.state.answer = NEW_ANSWER;
  evaluator.arms[1].resolve();
  const result = await run;
  assert.equal(result.instruction, "Relaunch the wait with bg_run and end your turn.",
    "a verdict for the trigger in front of the coordinator, not the previous escalation's");
});

test("a run that starts inside its own settle report is left to that run, never crossed", async () => {
  const evaluator = evaluatorSession({ running: true, keepRunningAtSettle: true, autoSettle: true });

  const result = await runSupervisorEvaluationTurn(evaluator.session, "inspect the worker", {
    timeoutMs: 200,
    runSettles: evaluator.deps.runSettles,
  });

  assert.equal(evaluator.prompts.length, 0, "a retry of an inspection is not joined by a second brief");
  assert.equal(result.kind, "none");
  assert.match(result.reason, /inspection of its own/);
  assert.equal(evaluator.arms[0].cancelled, true, "the arm is taken back on the way out");
});

test("an inspection that never ends is no verdict, and the arm is taken back", async () => {
  const evaluator = evaluatorSession();
  const logs = [];
  const result = await runSupervisorEvaluationTurn(evaluator.session, "inspect the worker", {
    timeoutMs: 20,
    runSettles: evaluator.deps.runSettles,
    log: (line) => logs.push(line),
  });

  assert.equal(result.kind, "none", "a bound that runs out is the absence of a verdict, never a verdict");
  assert.match(result.reason, /never ended within 20ms/);
  assert.ok(logs.some((line) => line.includes("did not settle")), "the log answers why no prompt went out");
  assert.equal(evaluator.arms[0].cancelled, true, "the arm is released, so the registry never grows");
});

test("a run that ends with no answer is no verdict", async () => {
  const evaluator = evaluatorSession();
  const run = runSupervisorEvaluationTurn(evaluator.session, "inspect the worker", {
    timeoutMs: 5_000,
    runSettles: evaluator.deps.runSettles,
  });
  await flush();
  evaluator.arms[0].resolve();
  assert.deepEqual(await run, { kind: "none", reason: "The evaluator printed no answer." });
});

test("a brief the session refuses is no verdict, with the refusal named", async () => {
  const evaluator = evaluatorSession({ sendThrows: "Cannot send while the session is closing" });
  const result = await runSupervisorEvaluationTurn(evaluator.session, "inspect the worker", {
    timeoutMs: 200,
    runSettles: evaluator.deps.runSettles,
  });

  assert.equal(result.kind, "none");
  assert.ok(result.reason.includes("Cannot send while the session is closing"), "the log can name the failure");
  assert.equal(evaluator.arms[0].cancelled, true, "and the arm it made is taken back");
});

test("an inspection the evaluator answers with CONTINUE ends as a verdict of its own", async () => {
  const evaluator = evaluatorSession();
  evaluator.state.answer = '{"decision":"CONTINUE","note":"The build is doing useful work."}';
  const run = runSupervisorEvaluationTurn(evaluator.session, "inspect the worker", {
    timeoutMs: 5_000,
    runSettles: evaluator.deps.runSettles,
  });
  await flush();
  evaluator.arms[0].resolve();
  assert.deepEqual(await run, {
    kind: "continue",
    note: "The build is doing useful work.",
    // The instruction slot rides a CONTINUE, and it is the half a reader's work threshold reads: "the child is
    // working; take its partial result" is a next step the idle worker can act on. With no prompt in the
    // verdict the slot is null, never undefined — the coordinator's gate is `result.instruction?.trim()`.
    instruction: null,
  });
});

test("a CONTINUE stays report-only even when the evaluator writes a stray prompt", async () => {
  const evaluator = evaluatorSession();
  evaluator.state.answer = '{"decision":"CONTINUE","note":"The child is working.","prompt":"Take its partial result and finish the task from it."}';
  const run = runSupervisorEvaluationTurn(evaluator.session, "inspect the worker", {
    timeoutMs: 5_000,
    runSettles: evaluator.deps.runSettles,
  });
  await flush();
  evaluator.arms[0].resolve();
  // The brief forbids a prompt on CONTINUE and the coordinator sends nothing on it, so the protocol
  // drops the stray field: an instruction the coordinator will never act on must not ride the verdict
  // toward the worker. The note — the report — is kept verbatim.
  assert.deepEqual(await run, {
    kind: "continue",
    note: "The child is working.",
    instruction: null,
  }, "CONTINUE is report-only: the stray prompt is ignored, the evaluator's note survives verbatim");
});


test("the policy ledger callback runs only after the evaluator accepts the prompt", async () => {
  const evaluator = evaluatorSession();
  evaluator.state.answer = NEW_ANSWER;
  let admitted = 0;
  const run = runSupervisorEvaluationTurn(evaluator.session, "introduce the stalled policy and inspect current evidence", {
    timeoutMs: 5_000,
    runSettles: evaluator.deps.runSettles,
    onPromptSent: () => { admitted += 1; },
  });
  await flush();
  assert.equal(admitted, 1, "the policy is marked only after sendPrompt resolves");
  evaluator.arms[0].resolve();
  await run;

  const refused = evaluatorSession({ sendThrows: "session closing" });
  let refusedAdmission = 0;
  await runSupervisorEvaluationTurn(refused.session, "retry the policy introduction", {
    timeoutMs: 200,
    runSettles: refused.deps.runSettles,
    onPromptSent: () => { refusedAdmission += 1; },
  });
  assert.equal(refusedAdmission, 0, "a rejected prompt must remain eligible for policy delivery on the next evaluation");
});
