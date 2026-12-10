import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  buildSupervisorPrompt,
  clearAllSupervision,
  decideSupervision,
  lastAssistantText,
  noteSupervisedBackgroundTasks,
  noteSupervisedConversationQuiet,
  noteSupervisedRunEnd,
  noteSupervisedStall,
  noteSupervisedUserInput,
  noteSupervisorSwitchChanged,
  registerSupervisedHost,
  releaseSupervisedSession,
  supervisionSnapshot,
  SUPERVISOR_BLOCKED_MARKER,
  SUPERVISOR_COMPLETE_MARKER,
} from "./agent-supervisor.ts";
import { backgroundTasksRunningCount, clearBackgroundTasksRunning, recordBackgroundTasksRunning } from "./background-tasks/running-index.ts";

test("supervisor asks the same session to continue until it emits the completion marker", () => {
  const sessionId = "supervisor-test-complete";
  assert.deepEqual(decideSupervision(sessionId, "done", "I implemented part of it.", 3), { kind: "continue", attempt: 1 });
  assert.deepEqual(
    decideSupervision(sessionId, "done", "All requirements are met.\n" + SUPERVISOR_COMPLETE_MARKER, 3),
    { kind: "complete" },
  );
});

test("supervisor stops on a human-blocked marker", () => {
  assert.deepEqual(decideSupervision("supervisor-test-blocked", "done", SUPERVISOR_BLOCKED_MARKER, 3), { kind: "blocked" });
});

test("manual abort clears supervision without resuming the session", () => {
  const sessionId = "supervisor-test-abort";
  assert.deepEqual(decideSupervision(sessionId, "done", "unfinished", 3), { kind: "continue", attempt: 1 });
  assert.deepEqual(decideSupervision(sessionId, "aborted", "Stopped by user", 3), { kind: "skip" });
  assert.deepEqual(decideSupervision(sessionId, "done", "still unfinished", 3), { kind: "continue", attempt: 1 });
});

test("supervisor stops after the configured retry limit", () => {
  const sessionId = "supervisor-test-limit";
  assert.deepEqual(decideSupervision(sessionId, "done", "unfinished", 2), { kind: "continue", attempt: 1 });
  assert.deepEqual(decideSupervision(sessionId, "failed", "provider error", 2), { kind: "continue", attempt: 2 });
  assert.deepEqual(decideSupervision(sessionId, "done", "still unfinished", 2), { kind: "exhausted", attempts: 2 });
});

test("latest assistant text is extracted without copying the whole transcript", () => {
  const entries = [
    { type: "message", message: { role: "user", content: "task" } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "first" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text: "last answer" }] } },
  ];
  assert.equal(lastAssistantText(entries), "last answer");
});

test("continuation prompt includes explicit completion and blocked outcomes", () => {
  const prompt = buildSupervisorPrompt(2, 5);
  assert.ok(prompt.includes(SUPERVISOR_COMPLETE_MARKER));
  assert.ok(prompt.includes(SUPERVISOR_BLOCKED_MARKER));
  assert.ok(prompt.includes("attempt 2 of 5"));
});


test("a blocked marker escalates to an evaluator, and CONTINUE sends the worker nothing", async () => {
  clearAllSupervision();
  const session = conversation("coord-blocked-evaluator", {
    assistantText: SUPERVISOR_BLOCKED_MARKER,
    evaluationResult: { kind: "continue", note: "The worker has a clear path and needs no direction." },
  });
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.equal(session.evaluations.length, 0, "the first blocked marker waits for the user");
  assert.equal(clock.scheduled[0].delayMs, 5 * 60_000, "the default user-resolution window is five minutes");
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.evaluations.length, 1);
  assert.equal(session.evaluations[0].kind, "blocked");
  // The report this pins: CONTINUE means the worker needs nothing, and the coordinator used to build
  // a prompt from the evaluator's note and push it into a conversation that was not blocked.
  assert.equal(session.sent.length, 0, "CONTINUE builds no prompt and sends none");
  assert.equal(session.steered.length, 0, "CONTINUE steers nothing");
  assert.ok(clock.logs.some((line) => line.includes("no blocker") && line.includes("clear path")),
    "the evaluator's own account reaches the log, since nothing reaches the worker");
});

test("a blocked marker starts the evaluator even while the worker cannot accept a prompt", async () => {
  clearAllSupervision();
  const session = conversation("coord-blocked-evaluator-not-ready", {
    assistantText: SUPERVISOR_BLOCKED_MARKER,
    canSend: false,
    isRunning: true,
    evaluationResult: {
      kind: "blocked",
      reason: "The deploy step needs the staging credentials.",
      instruction: "Make the reasonable engineering decision and continue the rest of the task.",
    },
  });
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.equal(session.evaluations.length, 0, "the user gets the blocked-resolution window first");
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.evaluations.length, 1, "the blocked marker is evaluated without canSend after the delay");
  assert.equal(session.evaluations[0].kind, "blocked");
  assert.equal(session.sent.length, 0, "the evaluator's confirmed blocker sends the worker no prompt");
  assert.equal(session.steered.length, 0, "and steers it no instruction");
});

test("user input cancels the pending blocked-marker evaluator escalation", () => {
  clearAllSupervision();
  const session = conversation("coord-blocked-user-solves", { assistantText: SUPERVISOR_BLOCKED_MARKER });
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.equal(clock.scheduled.length, 1);
  noteSupervisedUserInput("coord-blocked-user-solves");
  assert.equal(clock.scheduled[0].cancelled, true);
  clock.fire();
  assert.equal(session.evaluations.length, 0, "the evaluator must not race a user who is resolving the blocker");
});
// The report these pin: the reader set "Blocked marker: wait for user" to 300 seconds, forced a worker
// to answer the supervisor's own prompt with [PI_SUPERVISOR_BLOCKED] on its final line, and no evaluator
// session ever opened. The blocked marker is a fact about the run that just ended — the worker stopped and
// asked for help — so it is decided at that run's end. It is never gated behind "the conversation is at
// work": the extension publishes a task's frames only while a lease is live, so a conversation's task
// count can stay non-zero for the rest of the process's life, and a blocked worker whose escalation is
// deferred to a frame that will never arrive is a blocked worker nobody ever evaluates.

test("a blocked marker gets its user window even while the conversation's task counts never settle", async () => {
  clearAllSupervision();
  const session = conversation("blocked-at-work", {
    assistantText: `Checked the git state. Nothing was modified.\n\n${SUPERVISOR_BLOCKED_MARKER}`,
    evaluationResult: { kind: "continue", prompt: "Make the ordinary engineering call and continue the task." },
  });
  const clock = environment({ blockedWaitMs: 300_000 });
  // The run that ends is the reply to the supervisor's continuation, and the running index still
  // counts a task for this conversation — a count no frame will ever take back.
  session.flags.backgroundTasksRunning = 1;
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.equal(clock.scheduled.length, 1, "the blocked marker is decided at its own run's end, not deferred to a frame");
  assert.equal(clock.scheduled[0].delayMs, 300_000, "the window is the reader's saved Blocked marker threshold");
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.evaluations.length, 1, "the evaluator opens when the window runs out");
  assert.equal(session.evaluations[0].kind, "blocked");
});

test("a blocked marker needs no quiet moment, only its own threshold", () => {
  clearAllSupervision();
  const session = conversation("blocked-mid-run", {
    assistantText: SUPERVISOR_BLOCKED_MARKER,
    canSend: false,
    isRunning: true,
    subagentsRunning: true,
  });
  const clock = environment({ blockedWaitMs: 300_000 });
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: true }, clock.env);
  assert.equal(clock.scheduled.length, 1, "a run that started background work still arms the blocked window");
  assert.equal(supervisionSnapshot(1_000)["blocked-mid-run"].owed, false, "the check is taken, not left owed");
});

test("a blocked window says in the log what it decided", () => {
  clearAllSupervision();
  const session = conversation("blkoff01", { assistantText: SUPERVISOR_BLOCKED_MARKER });
  const clock = environment({ blockedWaitMs: 1_000 });
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  session.flags.supervisorOn = false;
  clock.fire();
  assert.equal(session.evaluations.length, 0, "a conversation switched off gets no evaluator");
  assert.ok(clock.logs.some((line) => line.includes("blkoff01") && line.includes("switch is off")),
    `the window names the reason it opened nothing: ${JSON.stringify(clock.logs)}`);
});

test("a blocked window that finds the marker gone says so and opens nothing", () => {
  clearAllSupervision();
  const session = conversation("blkmkr01", { assistantText: SUPERVISOR_BLOCKED_MARKER });
  const clock = environment({ blockedWaitMs: 1_000 });
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  // The reader resolved the blocker inside the window: the latest reply is no longer a blocked one.
  session.flags.assistantText = "The user answered the question; the work continues.";
  clock.fire();
  assert.equal(session.evaluations.length, 0);
  assert.ok(clock.logs.some((line) => line.includes("blkmkr01") && line.includes("marker")),
    `the window says the marker is what ended it: ${JSON.stringify(clock.logs)}`);
});

test("an evaluator already running refuses a blocked escalation, and the log says so", async () => {
  clearAllSupervision();
  const session = conversation("blkeval1");
  let resolveEvaluation;
  session.host.evaluate = () => new Promise((resolve) => { resolveEvaluation = resolve; });
  const clock = environment({ blockedWaitMs: 1_000 });
  registerSupervisedHost(session.host);
  noteSupervisedStall("blkeval1", {
    phase: "model", noProgressMs: 60_000, waitingForMcp: false, runningTool: null, unboundedCommand: false,
  }, clock.env);
  // The evaluator's own call is queued on a microtask, so give it the turn: from here the evaluator is
  // in flight and never resolves.
  await new Promise((resolve) => setImmediate(resolve));
  // One evaluator is in flight; the run ends on a blocked marker, so the coordinator escalates at once.
  session.flags.assistantText = `A human has to choose.\n\n${SUPERVISOR_BLOCKED_MARKER}`;
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.ok(clock.logs.some((line) => line.includes("blkeval1") && line.includes("evaluator")),
    `the refused escalation is named: ${JSON.stringify(clock.logs)}`);
  resolveEvaluation({ kind: "blocked", reason: "Needs the account owner." });
  await new Promise((resolve) => setImmediate(resolve));
});

test("the existing completion marker does not invoke an evaluator", async () => {
  clearAllSupervision();
  const session = conversation("coord-complete-no-evaluator", {
    assistantText: SUPERVISOR_COMPLETE_MARKER,
  });
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.evaluations.length, 0);
  assert.equal(session.sent.length, 0);
});

test("a prolonged stall evaluates independently and a confirmed blocker reaches no prompt", async () => {
  clearAllSupervision();
  const session = conversation("coord-stalled-evaluator", {
    isRunning: true,
    canSend: false,
    evaluationResult: {
      kind: "blocked",
      reason: "The current tool is not going to answer; the wait itself is the blocker.",
      instruction: "When the current tool returns, inspect its result and continue the implementation.",
    },
  });
  const clock = environment();
  registerSupervisedHost(session.host);
  noteSupervisedStall("coord-stalled-evaluator", {
    phase: "tool",
    noProgressMs: 10 * 60_000,
    waitingForMcp: false,
    runningTool: { name: "bash", bounded: true },
    unboundedCommand: false,
  }, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.evaluations.length, 1);
  assert.equal(session.evaluations[0].kind, "stalled");
  assert.equal(session.sent.length, 0, "a confirmed blocker is never sent as a prompt");
  assert.equal(session.steered.length, 0, "and never steered into the still-running worker");
  assert.ok(clock.logs.some((line) => line.includes("genuine blocker") && line.includes("When the current tool returns")),
    "the evaluator's decision and its advice are the log's, not the worker's");
});

test("an evaluator that answers CONTINUE sends the worker nothing", async () => {
  clearAllSupervision();
  const session = conversation("coord-stalled-continue", {
    isRunning: true,
    canSend: false,
    evaluationResult: { kind: "continue", note: "The tool is doing real work; leave it alone." },
  });
  const clock = environment();
  registerSupervisedHost(session.host);
  noteSupervisedStall("coord-stalled-continue", {
    phase: "tool",
    noProgressMs: 10 * 60_000,
    waitingForMcp: false,
    runningTool: { name: "bash", bounded: false },
    unboundedCommand: false,
  }, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.evaluations.length, 1);
  assert.equal(session.sent.length, 0, "CONTINUE sends no prompt");
  assert.equal(session.steered.length, 0, "CONTINUE steers no instruction into a worker that needs none");
  assert.ok(clock.logs.some((line) => line.includes("no blocker") && line.includes("doing real work")),
    "the evaluator's account of a healthy worker is the log's, not the worker's");
});

test("evaluator escalations respect the existing per-session recovery limit", async () => {
  clearAllSupervision();
  const session = conversation("coord-evaluator-limit", {
    evaluationResult: { kind: "continue", note: "Nothing to add." },
  });
  const clock = environment({ maxAttempts: () => 1 });
  registerSupervisedHost(session.host);
  const details = {
    phase: "waiting_model",
    noProgressMs: 5 * 60_000,
    waitingForMcp: false,
    runningTool: null,
    unboundedCommand: false,
  };
  noteSupervisedStall("coord-evaluator-limit", details, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  noteSupervisedStall("coord-evaluator-limit", details, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.evaluations.length, 1);
  assert.ok(clock.logs.some((line) => line.includes("evaluator escalation limit")));
});

test("a genuine evaluator blocker is named in the log and reaches no prompt", async () => {
  clearAllSupervision();
  const session = conversation("coord-genuine-blocker", {
    assistantText: SUPERVISOR_BLOCKED_MARKER,
    evaluationResult: {
      kind: "blocked",
      reason: "The task requires an account-owner authorization.",
      instruction: "Prepare everything the authorization does not touch, then ask the user for it in one sentence.",
    },
  });
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.evaluations.length, 1);
  // The report this pins: the coordinator built a "you are blocked, do the rest and ask one question"
  // prompt out of the evaluator's answer and pushed it into a conversation whose blocked reply had
  // already asked the user for exactly that. The evaluator's decision is the coordinator's information;
  // the worker is sent nothing.
  assert.equal(session.sent.length, 0, "a confirmed blocker sends the worker no prompt");
  assert.equal(session.steered.length, 0, "and no steer");
  assert.ok(clock.logs.some((line) => line.includes("genuine blocker") && line.includes("account-owner authorization")),
    "the evaluator's reason reaches the log");
  assert.ok(clock.logs.some((line) => line.includes("ask the user for it in one sentence")), "and so does its advice");
});

// The coordinator: which conversation is supervised, what a finished run owes, and the moment the
// check is taken. The two rules these tests pin are the two the user reported as broken:
//
//   - the header's **switch is read live**, so flipping it on or off during a running conversation
//     changes what happens at that conversation's next decision, and cancels a check already
//     scheduled for it;
//   - the supervisor **never comes out while the conversation is at work**: a run that ends with
//     subagents running, with background tasks running, or that started background tasks of its own,
//     owes the check, and the check is taken when that work has settled.

/** A conversation the coordinator acts on, with the flags a test moves. */
function conversation(sessionId, initial = {}) {
  const flags = {
    supervisorOn: true,
    backgroundTasksRunning: 0,
    subagentsRunning: false,
    canSend: true,
    isRunning: false,
    assistantText: "Part of it is done.",
    evaluationResult: { kind: "blocked", reason: "No evaluator decision configured.", instruction: "Continue the next useful step." },
    ...initial,
  };
  const sent = [];
  const steered = [];
  const evaluations = [];
  const host = {
    sessionId,
    supervisorOn: () => flags.supervisorOn,
    backgroundTasksRunning: () => flags.backgroundTasksRunning,
    subagentsRunning: () => flags.subagentsRunning,
    canSend: () => flags.canSend,
    isRunning: () => flags.isRunning,
    assistantText: () => flags.assistantText,
    send: (prompt) => { sent.push(prompt); },
    steer: (prompt) => { steered.push(prompt); },
    evaluate: async (trigger) => {
      evaluations.push(trigger);
      return flags.evaluationResult;
    },
  };
  return { host, flags, sent, steered, evaluations };
}

/** A clock and a log: `fire()` runs the checks the coordinator has scheduled. */
function environment(initial = {}) {
  const scheduled = [];
  const logs = [];
  const env = {
    now: () => 1_000,
    enabled: () => true,
    maxAttempts: () => 3,
    followUpDelayMs: 1_000,
    maxWaitMs: 60_000,
    // The blocked window is the one threshold a reader sets by hand, so the fake clock names it too:
    // left out, the coordinator would read the machine's real Settings file inside a test.
    blockedWaitMs: 5 * 60_000,
    schedule: (delayMs, run) => {
      const timer = { delayMs, run, cancelled: false };
      scheduled.push(timer);
      return { cancel: () => { timer.cancelled = true; } };
    },
    log: (line) => { logs.push(line); },
    ...initial,
  };
  return {
    env,
    logs,
    scheduled,
    fire() {
      for (const timer of scheduled.filter((row) => !row.cancelled)) {
        timer.cancelled = true;
        timer.run();
      }
    },
  };
}

test("a run that ends with the conversation idle is checked on its own delay", () => {
  clearAllSupervision();
  const session = conversation("coord-idle");
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.equal(session.sent.length, 0, "the run's end is not the prompt itself: the check waits its delay");
  clock.fire();
  assert.equal(session.sent.length, 1, "the conversation is idle, so it is asked to audit its own work");
  assert.ok(session.sent[0].includes(SUPERVISOR_COMPLETE_MARKER));
  assert.equal(supervisionSnapshot()["coord-idle"].owed, false, "nothing is owed once the check is taken");
});

test("the switch is read live: off during the delay cancels the check for a conversation that is running", () => {
  clearAllSupervision();
  const session = conversation("coord-switch-off");
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.equal(clock.scheduled.length, 1);
  // The reader clicks the dot while the conversation is still running, before the check fires.
  session.flags.supervisorOn = false;
  clock.fire();
  assert.equal(session.sent.length, 0, "a conversation switched off is supervised no more, not for the run already in flight");
});

test("a conversation switched off at its run's end is not supervised at all, and the log says so", () => {
  clearAllSupervision();
  const session = conversation("off-end", { supervisorOn: false });
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 0);
  assert.equal(clock.scheduled.length, 0, "no check is even scheduled");
  // The silence must be explainable. The reader sees a dot and asks why nothing came out; the runtime
  // log is where that is answered, and a run end that decided nothing used to print nothing at all.
  assert.equal(clock.logs.filter((line) => line.includes("off-end") && line.includes("the switch is off")).length, 1,
    `the skipped check is named: ${JSON.stringify(clock.logs)}`);
});

test("a run that ends mid-work says in the log what it is waiting for, and the frames stay quiet", () => {
  clearAllSupervision();
  const session = conversation("deferred");
  const clock = environment();
  session.flags.backgroundTasksRunning = 2;
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.equal(supervisionSnapshot(1_000)["deferred"].owed, true);
  assert.equal(clock.logs.filter((line) => line.includes("deferred") && line.includes("at work")).length, 1,
    `the deferral is named once, with the reason: ${JSON.stringify(clock.logs)}`);
  assert.ok(clock.logs.some((line) => line.includes("2 background task(s)")), "the log names the counts the decision read");

  // The extension's frames arrive continuously; they keep the check owed and print nothing, so the log
  // stays the size of the conversation's runs, not of its frames.
  const before = clock.logs.length;
  noteSupervisedBackgroundTasks("deferred", 2, clock.env);
  noteSupervisedConversationQuiet("deferred", clock.env);
  assert.equal(clock.logs.length, before, "the checkpoints that only keep the check owed stay quiet");
});

test("a conversation that cannot take a prompt at its run's end is named in the log", () => {
  clearAllSupervision();
  const session = conversation("busy-log", { canSend: false });
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.equal(supervisionSnapshot(1_000)["busy-log"].owed, true, "the check is owed, not dropped");
  assert.ok(clock.logs.some((line) => line.includes("busy-log") && line.includes("cannot take a prompt")),
    `the log says the conversation was mid-run: ${JSON.stringify(clock.logs)}`);
  session.flags.canSend = true;
  noteSupervisedConversationQuiet("busy-log", clock.env);
  clock.fire();
  assert.equal(session.sent.length, 1, "and the next quiet moment supervises it");
});

test("switching the conversation off takes back a check scheduled for it", () => {
  clearAllSupervision();
  const session = conversation("coord-switch-back");
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  session.flags.supervisorOn = false;
  noteSupervisorSwitchChanged("coord-switch-back", false, clock.env);
  assert.equal(clock.scheduled[0].cancelled, true, "the scheduled check is cancelled now, not left to fire");
  clock.fire();
  assert.equal(session.sent.length, 0);
});

// The report this block pins: "I turned the supervisor on, but the supervisor didn't come out." The dot
// went green, the record was right, and nothing happened — because the coordinator only ever acted at a
// checkpoint another event made, and a conversation that has already finished has made none. Reading the
// switch live is what makes a flip change the *next* decision; it cannot make the decision the reader is
// waiting for.

test("turning the switch on arms the check a conversation that has already finished owes", () => {
  clearAllSupervision();
  const session = conversation("switch-on-arms");
  const clock = environment();
  // No run end: the conversation finished before this process ever saw it, which is the whole case.
  registerSupervisedHost(session.host);
  assert.equal(session.sent.length, 0, "registering a conversation asks nothing of it");
  noteSupervisorSwitchChanged("switch-on-arms", true, clock.env);
  assert.equal(clock.scheduled.length, 1, "the flip is the decision that arms the check");
  clock.fire();
  assert.equal(session.sent.length, 1, "and the conversation is asked to audit its own work");
  assert.ok(session.sent[0].includes(SUPERVISOR_COMPLETE_MARKER));
});

test("turning the switch on for a conversation this process does not hold says so", () => {
  clearAllSupervision();
  const clock = environment();
  noteSupervisorSwitchChanged("switch-on-nowhere", true, clock.env);
  assert.equal(clock.scheduled.length, 0);
  assert.equal(
    clock.logs.filter((line) => line.includes("switch-on-nowhere".slice(0, 8)) && line.includes("holds no conversation")).length,
    1,
    `a flip that reached no conversation is named, not silent: ${JSON.stringify(clock.logs)}`,
  );
});

test("turning the switch on for a conversation with no reply to audit yet asks nothing", () => {
  clearAllSupervision();
  const session = conversation("switch-on-empty", { assistantText: "   " });
  const clock = environment();
  registerSupervisedHost(session.host);
  noteSupervisorSwitchChanged("switch-on-empty", true, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 0, "an empty conversation is not told its previous turn ended");
  assert.equal(clock.scheduled.length, 0);
  assert.ok(clock.logs.some((line) => line.includes("no reply to audit")), `and the reason is named: ${JSON.stringify(clock.logs)}`);
});

test("turning the switch on for a conversation at work keeps the check owed until the work settles", () => {
  clearAllSupervision();
  const session = conversation("switch-on-busy", { backgroundTasksRunning: 2 });
  const clock = environment();
  registerSupervisedHost(session.host);
  noteSupervisorSwitchChanged("switch-on-busy", true, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 0, "the supervisor never comes out in the middle of work, whichever event armed it");
  assert.equal(supervisionSnapshot(1_000)["switch-on-busy"].owed, true, "the check is owed, not dropped");
  assert.ok(clock.logs.some((line) => line.includes("at work") && line.includes("2 background task(s)")),
    `the deferral is named with its counts: ${JSON.stringify(clock.logs)}`);
  session.flags.backgroundTasksRunning = 0;
  noteSupervisedBackgroundTasks("switch-on-busy", 0, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 1, "the frame that says the tasks settled takes the check");
});

test("turning the switch on while the conversation is running keeps the check owed for its next quiet moment", () => {
  clearAllSupervision();
  const session = conversation("switch-on-running", { canSend: false });
  const clock = environment();
  registerSupervisedHost(session.host);
  noteSupervisorSwitchChanged("switch-on-running", true, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 0, "a prompt is not sent into a run in flight");
  assert.equal(supervisionSnapshot(1_000)["switch-on-running"].owed, true);
  session.flags.canSend = true;
  noteSupervisedConversationQuiet("switch-on-running", clock.env);
  clock.fire();
  assert.equal(session.sent.length, 1);
});

test("turning the switch on for a conversation that already reported completion asks nothing", () => {
  clearAllSupervision();
  const session = conversation("switch-on-done", { assistantText: "Every requirement is met.\n" + SUPERVISOR_COMPLETE_MARKER });
  const clock = environment();
  registerSupervisedHost(session.host);
  noteSupervisorSwitchChanged("switch-on-done", true, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 0, "a conversation that verified its own completion is not asked again");
});

test("background tasks of this conversation keep the check, and the frame that says they are done takes it", () => {
  clearAllSupervision();
  const session = conversation("coord-bg");
  const clock = environment();
  session.flags.backgroundTasksRunning = 2;
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 0, "the supervisor never comes out while background tasks run");
  assert.equal(supervisionSnapshot(1_000)["coord-bg"].owed, true, "the check is owed, not dropped");
  session.flags.backgroundTasksRunning = 0;
  noteSupervisedBackgroundTasks("coord-bg", 0, clock.env);
  assert.equal(clock.scheduled.length, 1, "the extension's frame is the checkpoint that takes the owed check");
  clock.fire();
  assert.equal(session.sent.length, 1, "with every task settled, the conversation is supervised");
});

test("a run that started background work is supervised when the tasks settle, not at its own end", () => {
  clearAllSupervision();
  const session = conversation("coord-bg-started");
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: true }, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 0, "the run that started the tasks has not finished the job");
  noteSupervisedBackgroundTasks("coord-bg-started", 3, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 0, "the frame with tasks running keeps it owed");
  noteSupervisedBackgroundTasks("coord-bg-started", 0, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 1);
});

test("a subagent of this conversation keeps the check until it settles", () => {
  clearAllSupervision();
  const session = conversation("coord-subagent");
  const clock = environment();
  session.flags.subagentsRunning = true;
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 0, "the supervisor waits for the subagents as it waits for tasks");
  session.flags.subagentsRunning = false;
  noteSupervisedConversationQuiet("coord-subagent", clock.env);
  clock.fire();
  assert.equal(session.sent.length, 1);
});

test("a check that finds the conversation busy keeps what it owes and asks again later", () => {
  clearAllSupervision();
  const session = conversation("coord-busy");
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  // A new prompt arrives in the pause before the check.
  session.flags.canSend = false;
  clock.fire();
  assert.equal(session.sent.length, 0);
  assert.equal(supervisionSnapshot(1_000)["coord-busy"].owed, true, "the owed check survives a run in flight");
  session.flags.canSend = true;
  noteSupervisedConversationQuiet("coord-busy", clock.env);
  clock.fire();
  assert.equal(session.sent.length, 1, "the next quiet moment takes the check that is still owed");
});

test("a stopped run owes nothing", () => {
  clearAllSupervision();
  const session = conversation("coord-aborted");
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  noteSupervisedRunEnd({ host: session.host, outcome: "aborted", backgroundWorkStarted: false }, clock.env);
  assert.equal(clock.scheduled[0].cancelled, true, "Stop takes the scheduled check back");
  clock.fire();
  assert.equal(session.sent.length, 0);
});

test("a conversation the installation switched off globally is not supervised", () => {
  clearAllSupervision();
  const session = conversation("coord-env-off");
  const clock = environment({ enabled: () => false });
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 0);
});

test("a closed conversation releases its entry, and its scheduled check with it", () => {
  clearAllSupervision();
  const session = conversation("coord-released");
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.ok("coord-released" in supervisionSnapshot());
  assert.equal(releaseSupervisedSession("coord-released"), true);
  assert.equal(clock.scheduled[0].cancelled, true);
  assert.equal("coord-released" in supervisionSnapshot(), false, "no entry outlives the wrapper");
  noteSupervisedConversationQuiet("coord-released", clock.env);
  clock.fire();
  assert.equal(session.sent.length, 0, "a closed conversation is asked for nothing");
});

test("the deferral reads the running index the app's own controls read", () => {
  clearAllSupervision();
  const sessionId = "coord-running-index";
  const session = conversation(sessionId);
  // The host asks the app's own per-conversation counts, the numbers the composer's stop control and
  // the sidebar's running mark read — not a count the supervisor keeps for itself.
  session.host.backgroundTasksRunning = () => backgroundTasksRunningCount(sessionId);
  const clock = environment();
  recordBackgroundTasksRunning(sessionId, { running: 2, cwd: "/project" });
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 0);
  recordBackgroundTasksRunning(sessionId, { running: 0 });
  assert.equal(backgroundTasksRunningCount(sessionId), 0, "the index drops a conversation with nothing running and nothing unseen");
  noteSupervisedBackgroundTasks(sessionId, 0, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 1);
  clearBackgroundTasksRunning(sessionId);
});

test("the conversation's switch reaches the supervisor in the running process, and its frames reach the coordinator", () => {
  const rpcManager = readFileSync(new URL("./rpc-manager.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const bridges = readFileSync(new URL("./background-tasks/bridges.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const host = readFileSync(new URL("../runtime/host.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const route = readFileSync(new URL("../app/api/sessions/ui-state/route.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const client = readFileSync(new URL("./runtime-client.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");

  // The switch is a live read, never a captured value: the dot is written by the web process into
  // the server's state file, and the runtime process reads it at the moment of each decision.
  assert.match(rpcManager, /supervisorOn: \(\) => conversationSupervisorEnabled\(readSessionUiState\(\), supervisedSessionId\)/,
    "the host asks the server's state for the switch, each time");
  assert.match(rpcManager, /canSend: \(\) => supervisorWrapper !== null[\s\S]*?isRunning\(\)[\s\S]*?isAwaitingInput\(\)/,
    "the host answers for the wrapper's live state, so a check never interrupts a run");
  assert.match(rpcManager, /noteSupervisedRunEnd\(\{[\s\S]*?outcome: outcome\.status,[\s\S]*?backgroundWorkStarted,/, 
    "the run's end is handed to the coordinator, with the run's background work");
  assert.match(rpcManager, /noteSupervisedConversationQuiet\(supervisedSessionId\)/,
    "the turn a finished task woke is the quiet checkpoint");
  assert.match(rpcManager, /releaseSupervisedSession\(this\.sessionId\)/, "a closed wrapper releases its supervision");
  assert.ok(!/decideSupervision\(/.test(rpcManager), "the session's run-complete listener no longer decides for itself");

  // The extension's own frame is what says a task stopped, so it is the checkpoint.
  assert.match(bridges, /noteSupervisedBackgroundTasks\(sessionId, counts\.running\)/);

  // The flip itself has to travel. The state file is written by the web process and read live by the
  // runtime, but a conversation that has already finished makes no event that would carry a flip to the
  // process that supervises — so the writer says so, over the wire, and the runtime arms the check.
  assert.match(rpcManager, /registerSupervisedHost\(supervisorHost\)/,
    "a live conversation is registered with the coordinator, not only at a run's end");
  assert.match(route, /noteSupervisorSwitch\(sessionId, supervisor\)/,
    "the route that stores the flip tells the runtime about it");
  assert.match(client, /"session\.supervisorChanged"/,
    "and carries it to the runtime as a named method");
  assert.match(host, /case "session\.supervisorChanged"/, "the runtime answers that method");
  assert.match(host, /noteSupervisorSwitchChanged\(sessionId, supervisor\)/,
    "with the value the reader asked for, so an on-flip arms and an off-flip drops");
});
