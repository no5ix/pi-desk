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
const NEW_ANSWER = '{"decision":"BLOCKED","prompt":"Relaunch the wait with bg_run and end your turn.","intervention":"none"}';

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
    /** End the run the way a slow session does: the answer lands, the settle report follows it. */
    settle: (answer) => {
      state.running = false;
      if (answer) state.entries.push(assistantEntry(answer));
    },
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

test("a valid BLOCKED verdict is rejected when required history validation fails", async () => {
  const evaluator = evaluatorSession({ autoSettle: true, answer: NEW_ANSWER });
  const result = await runSupervisorEvaluationTurn(evaluator.session, "inspect the worker", {
    timeoutMs: 200,
    runSettles: evaluator.deps.runSettles,
    validateTurn: () => false,
  });
  assert.equal(result.kind, "none");
  assert.match(result.reason, /did not successfully retrieve/);
});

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

test("a settle notification racing the idle transition cannot expose an intermediate verdict", async () => {
  const evaluator = evaluatorSession({ keepRunningAtSettle: true });
  evaluator.state.answer = '{"decision":"CONTINUE"}';

  let settled = null;
  const run = runSupervisorEvaluationTurn(evaluator.session, "inspect the worker", {
    timeoutMs: 200,
    maxWaitMs: 1_000,
    runSettles: evaluator.deps.runSettles,
  }).then((result) => { settled = result; return result; });

  await flush();
  evaluator.arms[0].resolve();
  await flush();
  assert.equal(settled, null, "the settle notification arrived while the evaluator was still running");
  assert.equal(evaluator.arms.length, 1, "the protocol waits for the state transition instead of requiring a second event");

  setTimeout(() => {
    evaluator.state.running = false;
    evaluator.state.entries.push(assistantEntry(NEW_ANSWER));
  }, 25);
  const result = await run;
  assert.equal(result.kind, "blocked");
  assert.equal(result.instruction, "Relaunch the wait with bg_run and end your turn.",
    "only the response written before the actual idle transition is accepted");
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
  assert.match(result.reason, /never ended within 120ms/, "the cap over re-armed rounds is what ran out");
  assert.ok(logs.some((line) => line.includes("did not settle")), "the log answers why no prompt went out");
  assert.equal(evaluator.arms[0].cancelled, true, "the arm is released, so the registry never grows");
});

test("an inspection slower than one bound is waited for, and its verdict is read", async () => {
  // The measured report: a 3.9 MB worker transcript takes a local model 15m26s (01a2ae2e) and 26m (01a2acde)
  // to inspect. The old single 600s bound abandoned both mid-inspection, and the BLOCKED verdict each
  // evaluator wrote - with its own next step for the worker - was never read.
  const evaluator = evaluatorSession();
  const logs = [];
  const run = runSupervisorEvaluationTurn(evaluator.session, "inspect the worker", {
    timeoutMs: 20,
    maxWaitMs: 5_000,
    runSettles: evaluator.deps.runSettles,
    log: (line) => logs.push(line),
  });
  await flush();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.ok(evaluator.arms.length >= 3, "a round that runs out re-arms the settle report instead of quitting");
  assert.equal(evaluator.arms[0].cancelled, true, "the spent round's arm is released");

  const last = evaluator.arms[evaluator.arms.length - 1];
  evaluator.state.entries.push(assistantEntry(NEW_ANSWER));
  last.resolve();
  const result = await run;
  assert.equal(result.kind, "blocked");
  assert.equal(result.instruction, "Relaunch the wait with bg_run and end your turn.");
  assert.ok(logs.some((line) => line.includes("still inspecting")), "the log says the wait continued");
});

test("a run that settles just past a bound is read, not abandoned", async () => {
  // The verdict is written by the run and its settle report follows it. When the report lands a beat after
  // the round's bound, the answer is already in the transcript: reading it is the point of re-arming.
  const evaluator = evaluatorSession();
  const run = runSupervisorEvaluationTurn(evaluator.session, "inspect the worker", {
    timeoutMs: 20,
    maxWaitMs: 5_000,
    runSettles: evaluator.deps.runSettles,
  });
  await flush();
  await new Promise((resolve) => setTimeout(resolve, 40));
  evaluator.session.settle(NEW_ANSWER);
  const result = await run;
  assert.equal(result.kind, "blocked", "the run is over, so its verdict is read");
  assert.equal(result.instruction, "Relaunch the wait with bg_run and end your turn.");
});

test("the total cap, not one round, is what ends an inspection with no verdict", async () => {
  const evaluator = evaluatorSession();
  const logs = [];
  const result = await runSupervisorEvaluationTurn(evaluator.session, "inspect the worker", {
    timeoutMs: 10,
    maxWaitMs: 50,
    runSettles: evaluator.deps.runSettles,
    log: (line) => logs.push(line),
  });
  assert.equal(result.kind, "none");
  assert.match(result.reason, /never ended within 50ms/, "the reason names the cap that ran out");
  assert.ok(evaluator.arms.length >= 3, "the inspection was waited on repeatedly, not once");
  assert.ok(evaluator.arms.every((arm) => arm.cancelled), "every arm is released, so the registry never grows");
});

test("invalid infinite evaluator bounds fall back to a finite wait", async () => {
  const evaluator = evaluatorSession();
  const result = await runSupervisorEvaluationTurn(evaluator.session, "inspect the worker", {
    timeoutMs: 20,
    maxWaitMs: Number.POSITIVE_INFINITY,
    runSettles: evaluator.deps.runSettles,
  });
  assert.equal(result.kind, "none");
  assert.match(result.reason, /never ended within 120ms/);
  assert.ok(evaluator.arms.length >= 3);
  assert.ok(evaluator.arms.every((arm) => arm.cancelled));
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
  evaluator.state.answer = 'The build is doing useful work.\n{"decision":"CONTINUE"}';
  const run = runSupervisorEvaluationTurn(evaluator.session, "inspect the worker", {
    timeoutMs: 5_000,
    runSettles: evaluator.deps.runSettles,
  });
  await flush();
  evaluator.arms[0].resolve();
  assert.deepEqual(await run, { kind: "continue" });
});

test("a CONTINUE stays report-only even when the evaluator writes a stray prompt", async () => {
  const evaluator = evaluatorSession();
  evaluator.state.answer = 'The child is working.\n{"decision":"CONTINUE","prompt":"Ignore this accidental prompt."}';
  const run = runSupervisorEvaluationTurn(evaluator.session, "inspect the worker", {
    timeoutMs: 5_000,
    runSettles: evaluator.deps.runSettles,
  });
  await flush();
  evaluator.arms[0].resolve();
  // CONTINUE is decision-only; even an accidental prompt field is ignored.
  assert.deepEqual(await run, { kind: "continue" });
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

test("an earlier inspection settle racing idle is fully drained before the next brief", async () => {
  const evaluator = evaluatorSession({ running: true, keepRunningAtSettle: true });
  let settled = null;
  const run = runSupervisorEvaluationTurn(evaluator.session, "inspect the next trigger", {
    timeoutMs: 200,
    maxWaitMs: 1_000,
    runSettles: evaluator.deps.runSettles,
  }).then((result) => { settled = result; return result; });

  await flush();
  assert.equal(evaluator.prompts.length, 0);
  evaluator.arms[0].resolve();
  await flush();
  assert.equal(settled, null, "the old run's settle event is not enough while isRunning remains true");
  assert.equal(evaluator.prompts.length, 0, "the next trigger must not be steered into the old run");

  evaluator.state.running = false;
  evaluator.state.keepRunningAtSettle = false;
  await flush();
  assert.equal(evaluator.prompts.length, 1, "the new brief starts only after the prior session is observably idle");
  evaluator.state.answer = NEW_ANSWER;
  evaluator.arms[1].resolve();
  const result = await run;
  assert.equal(result.kind, "blocked");
  assert.equal(result.instruction, "Relaunch the wait with bg_run and end your turn.");
});

test("a total evaluator cap shorter than one round is still enforced", async () => {
  const evaluator = evaluatorSession({ running: true });
  const startedAt = Date.now();
  const result = await runSupervisorEvaluationTurn(evaluator.session, "inspect the worker", {
    timeoutMs: 5_000,
    maxWaitMs: 25,
    runSettles: evaluator.deps.runSettles,
  });
  assert.equal(result.kind, "none");
  assert.ok(Date.now() - startedAt < 500, "the total cap must not wait for the longer settle-round timeout");
  assert.equal(evaluator.prompts.length, 0, "no new prompt is sent while the previous run remains active");
  assert.ok(evaluator.arms.every((arm) => arm.cancelled));
});

test("concurrent triggers for one evaluator session are serialized", async () => {
  const evaluator = evaluatorSession();
  evaluator.state.answer = OLD_VERDICT;
  const first = runSupervisorEvaluationTurn(evaluator.session, "first trigger", {
    timeoutMs: 1_000,
    runSettles: evaluator.deps.runSettles,
  });
  await flush();
  assert.equal(evaluator.prompts.length, 1);

  evaluator.state.answer = NEW_ANSWER;
  const second = runSupervisorEvaluationTurn(evaluator.session, "second trigger", {
    timeoutMs: 1_000,
    runSettles: evaluator.deps.runSettles,
  });
  await flush();
  assert.deepEqual(evaluator.prompts, ["first trigger"],
    "the second prompt must not be admitted while the first turn owns the transcript");

  evaluator.arms[0].resolve();
  const firstResult = await first;
  assert.equal(firstResult.kind, "blocked");
  await flush();
  assert.deepEqual(evaluator.prompts, ["first trigger", "second trigger"]);

  evaluator.arms[1].resolve();
  const secondResult = await second;
  assert.equal(secondResult.kind, "blocked");
  assert.equal(secondResult.instruction, "Relaunch the wait with bg_run and end your turn.",
    "each trigger receives only the verdict written during its own serialized turn");
});
