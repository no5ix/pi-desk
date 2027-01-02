import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildStallStopContinuation,
  buildSupervisorPrompt,
  isSupervisorContinuationPrompt,
  isLocalRunFailure,
  clearAllSupervision,
  backgroundTaskProgressSignature,
  clearSupervisedBackgroundTaskWatch,
  decideSupervision,
  DEFAULT_SUPERVISOR_MAX_ABORTS,
  DEFAULT_SUPERVISOR_MAX_ATTEMPTS,
  DEFAULT_SUPERVISOR_MAX_WORK_STOPS,
  lastAssistantText,
  noteSupervisedBackgroundTasks,
  noteSupervisedBackgroundTaskProgress,
  noteSupervisedConversationQuiet,
  noteSupervisedRunEnd,
  noteSupervisedStall,
  isSupervisedStallCurrent,
  noteSupervisedSubagentProgress,
  noteSupervisedUserInput,
  noteSupervisorAttemptDelivery,
  noteSupervisorSwitchChanged,
  registerSupervisedHost,
  releaseSupervisedSession,
  supervisionWorkPending,
  supervisorMaxAborts,
  supervisorMaxAttempts,
  supervisorMaxWorkStops,
  supervisionSnapshot,
  supervisorMarker,
  supervisorPromptInTranscript,
  SUPERVISOR_BLOCKED_MARKER,
  SUPERVISOR_COMPLETE_MARKER,
  STALL_EVALUATION_RETRY_MS,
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


test("supervisor markers must be the exact final non-empty line", () => {
  assert.equal(supervisorMarker("done", `Quoted marker: ${SUPERVISOR_BLOCKED_MARKER}`), null);
  assert.equal(supervisorMarker("done", `${SUPERVISOR_BLOCKED_MARKER}\nMore text`), null);
  assert.equal(supervisorMarker("done", `Work complete.\n${SUPERVISOR_COMPLETE_MARKER}\n`), "complete");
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
  // The budget counts the recovery prompts the conversation has been sent, so each attempt is
  // delivered before the next one is judged. Judgements alone never spend the budget — that was
  // the inflation that put "attempt 4 of 8" on a first delivered prompt.
  assert.deepEqual(decideSupervision(sessionId, "done", "unfinished", 2), { kind: "continue", attempt: 1 });
  assert.deepEqual(decideSupervision(sessionId, "done", "still unfinished", 2), { kind: "continue", attempt: 1 },
    "an undelivered check is judged again at the same number");
  noteSupervisorAttemptDelivery(sessionId, 1);
  assert.deepEqual(decideSupervision(sessionId, "failed", "provider error", 2), { kind: "continue", attempt: 2 });
  noteSupervisorAttemptDelivery(sessionId, 2);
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

// The announcer's seam (lib/task-completion-server.ts). Measured on session 01a29402: the worker's
// run ended, the check went owed, the notification fired, a minute later the coordinator's recovery
// prompt ran and its end fired the notification a second time. The gate is honest in both
// directions: it is true while the coordinator can still start a run of this conversation, and
// false the moment the conversation's supervision is settled — a verified completion is never
// delayed by it.
test("supervisionWorkPending is false for a conversation the coordinator has never seen", () => {
  clearAllSupervision();
  assert.equal(supervisionWorkPending("probe-unregistered"), false);
});

test("supervisionWorkPending is false for a registered conversation at rest", () => {
  clearAllSupervision();
  const session = conversation("probe-at-rest");
  registerSupervisedHost(session.host);
  assert.equal(supervisionWorkPending("probe-at-rest"), false, "no check owed, nothing scheduled, nothing in flight");
});

test("supervisionWorkPending is true while the coordinator owes this conversation a follow-up", () => {
  clearAllSupervision();
  const session = conversation("probe-owed", { assistantText: "unfinished" });
  registerSupervisedHost(session.host);
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.equal(supervisionWorkPending("probe-owed"), true,
    "the run ended without a marker: the coordinator's follow-up will start another run, so a finished-run notice spoken now is early");
  releaseSupervisedSession("probe-owed");
  assert.equal(supervisionWorkPending("probe-owed"), true,
    "a follow-up on its timer survives the wrapper release (the coordinator can revive the conversation): the notice keeps waiting");
  clearAllSupervision();
  assert.equal(supervisionWorkPending("probe-owed"), false, "supervision this process no longer keeps asks the announcer for nothing");
});

test("supervisionWorkPending is false for a run ending on the verified completion marker", () => {
  clearAllSupervision();
  const session = conversation("probe-complete", { assistantText: `All requirements met.\n${SUPERVISOR_COMPLETE_MARKER}` });
  registerSupervisedHost(session.host);
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.equal(supervisionWorkPending("probe-complete"), false,
    "the marker is consumed at the run's end: the ordinary finished-task notice keeps its immediate delivery");
});

// The 404 story the user reported: the model is gone, the run ends on the provider's refusal, and
// the coordinator's recovery prompt - sent at the conversation's own quiet checkpoint - meets the
// SAME 404, prints its own row plus a red error box, and wakes the page all over again. Eight
// attempts over eight minutes is the "stop button still there, looks like it's running" the user
// saw. pi's own retry classifier is the judge: a terminal refusal drops the check at once.
test("a hard provider refusal (404 model_not_found) drops the check: the coordinator prompts the dead model nothing", async () => {
  clearAllSupervision();
  const session = conversation("probe-refusal", { assistantText: "" });
  registerSupervisedHost(session.host);
  const clock = environment();
  noteSupervisedRunEnd({
    host: session.host,
    outcome: "failed",
    providerError: '404: {"message":"model ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF:IQ3_XXS not found","type":"invalid_request_error","code":"model_not_found"}',
    backgroundWorkStarted: false,
  }, clock.env);
  assert.equal(supervisionWorkPending("probe-refusal"), false,
    "the refusal is terminal: no follow-up is owed, so the finished-run notice keeps its immediate delivery");
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.sent.length, 0, "the coordinator sent the broken model no recovery prompt");
  assert.ok(clock.logs.some((line) => line.includes("recovery prompts would meet the same refusal")),
    "the decision is spoken in the log: the reader can audit why no evaluator and no recovery came");
  clearAllSupervision();
});

test("a transient provider failure (429) keeps the recovery budget", async () => {
  clearAllSupervision();
  const session = conversation("probe-transient", { assistantText: "half the work" });
  registerSupervisedHost(session.host);
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "failed", providerError: "429: Too Many Requests: rate limit exceeded", backgroundWorkStarted: false }, clock.env);
  assert.equal(supervisionWorkPending("probe-transient"), true,
    "a transient failure keeps the conversation supervised: the worker may succeed on the next ask");
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.sent.length, 1, "the recovery prompt goes out as it always did");
  clearAllSupervision();
});

test("decideSupervision classifies the provider refusal with pi's own retry rule", () => {
  assert.deepEqual(
    decideSupervision("probe-classify", "failed", "", 8, '404: {"message":"model repro/fake not found","type":"invalid_request_error","code":"model_not_found"}'),
    { kind: "skip", providerRefusal: true },
  );
  assert.deepEqual(
    decideSupervision("probe-classify", "failed", "partial", 8, "502: upstream returned an error"),
    { kind: "continue", attempt: 1 },
  );
  assert.deepEqual(
    decideSupervision("probe-classify", "failed", "partial", 8),
    { kind: "continue", attempt: 1 },
    "the refusal skip cleared the attempt ledger, as every settled episode does",
  );
});

// The 01a29d5a story: the run ended on `EPERM: operation not permitted, open '…/pi-desk-conf.json.lock'`
// - a local sandbox write denial, not a provider refusal. The old gate handed every non-retryable
// string to the API classifier, read the EPERM as a terminal refusal, and dropped the check: no
// row, no evaluator, no recovery prompt (the report: "the supervisor didn't come out").
test("decideSupervision keeps the recovery budget for a local failure (EPERM)", () => {
  assert.deepEqual(
    decideSupervision("probe-local", "failed", "", 8, "EPERM: operation not permitted, open '/repo/pi-desk-conf.json.lock'"),
    { kind: "continue", attempt: 1 },
    "a sandbox write denial is an environment failure the model can be told about, not a provider refusal",
  );
  assert.equal(isLocalRunFailure("EPERM: operation not permitted, open '/x'"), true);
  assert.equal(isLocalRunFailure("ENOSPC: no space left on device, write"), true);
  assert.equal(isLocalRunFailure("EROFS: read-only file system, open '/x'"), true);
  assert.equal(isLocalRunFailure("ERR_MODULE_NOT_FOUND: Cannot find module '/x'"), true);
  assert.equal(isLocalRunFailure('404: {"message":"model repro/fake not found","type":"invalid_request_error","code":"model_not_found"}'), false);
  assert.equal(isLocalRunFailure("ResourceExhausted: 429"), false, "gRPC-style provider codes are mixed case and stay provider-side");
});

test("a run that ended on a local EPERM stays supervised: the recovery prompt goes out", async () => {
  clearAllSupervision();
  const session = conversation("probe-eperm", { assistantText: "" });
  registerSupervisedHost(session.host);
  const clock = environment();
  noteSupervisedRunEnd({
    host: session.host,
    outcome: "failed",
    providerError: "EPERM: operation not permitted, open '/repo/pi-desk-conf.json.lock'",
    backgroundWorkStarted: false,
  }, clock.env);
  assert.equal(supervisionWorkPending("probe-eperm"), true,
    "a local failure keeps the conversation supervised: the check is owed, not dropped");
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.sent.length, 1,
    "the recovery prompt is sent: the model is the party that can route around the environment");
  assert.ok(!clock.logs.some((line) => line.includes("recovery prompts would meet the same refusal")),
    "the refusal sentence is never printed for a local failure");
  clearAllSupervision();
});

test("supervisionWorkPending is true through the blocked window and its evaluator", async () => {
  clearAllSupervision();
  const session = conversation("probe-blocked", { assistantText: SUPERVISOR_BLOCKED_MARKER });
  registerSupervisedHost(session.host);
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.equal(supervisionWorkPending("probe-blocked"), true, "the blocked window is supervision work: an evaluator and a continuation follow");
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.evaluations.length, 1);
  await new Promise((resolve) => setImmediate(resolve));
  // The evaluator answered CONTINUE: nothing is sent to the worker, supervision settles.
  assert.equal(supervisionWorkPending("probe-blocked"), false, "a settled CONTINUE leaves no work that can move the conversation");
});


test("a blocked marker escalates to an evaluator, and CONTINUE leaves the worker transcript untouched", async () => {
  clearAllSupervision();
  const session = conversation("coord-blocked-evaluator", {
    assistantText: SUPERVISOR_BLOCKED_MARKER,
    evaluationResult: { kind: "continue", explanation: "The worker has a clear path.", instruction: "This accidental instruction must be ignored." },
  });
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.equal(session.evaluations.length, 0, "the first blocked marker waits for the user");
  assert.equal(clock.scheduled[0].delayMs, 5 * 60_000, "the default user-resolution window is five minutes");
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.evaluations.length, 1);
  assert.equal(session.evaluations[0].kind, "blocked");
  assert.equal(session.sent.length, 0, "CONTINUE never sends a worker prompt, even when a stray instruction is present");
  assert.equal(session.steered.length, 0, "CONTINUE never steers the worker");
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
});


test("blockedWaitMs=0 disables automatic evaluator assistance", () => {
  clearAllSupervision();
  const session = conversation("blocked-disabled", { assistantText: SUPERVISOR_BLOCKED_MARKER });
  const clock = environment({ blockedWaitMs: 0 });
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.equal(clock.scheduled.length, 0);
  assert.equal(session.evaluations.length, 0);
});

test("leaving the worker page preserves the blocked grace period instead of escalating immediately", async () => {
  clearAllSupervision();
  const session = conversation("blocked-release-grace", { assistantText: SUPERVISOR_BLOCKED_MARKER });
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  const timer = clock.scheduled[0];
  assert.equal(releaseSupervisedSession("blocked-release-grace"), true);
  assert.equal(timer.cancelled, false);
  assert.equal(session.evaluations.length, 0);
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.evaluations.length, 1);
});

test("a user response while the evaluator is running invalidates its stale verdict", async () => {
  clearAllSupervision();
  const session = conversation("blocked-stale-evaluation", { assistantText: SUPERVISOR_BLOCKED_MARKER });
  let resolveEvaluation;
  session.host.evaluate = () => new Promise((resolve) => { resolveEvaluation = resolve; });
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  noteSupervisedUserInput("blocked-stale-evaluation");
  resolveEvaluation({ kind: "blocked", reason: "Still needs approval.", instruction: "Ask the user for approval." });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.postNotices.length, 0);
  assert.equal(session.sent.length, 0);
  assert.ok(clock.logs.some((line) => line.includes("discarded a stale blocked-evaluator verdict")));
});

test("an escalation arriving during an evaluator run is queued and evaluated next", async () => {
  clearAllSupervision();
  const session = conversation("blocked-evaluator-queue", { assistantText: SUPERVISOR_BLOCKED_MARKER });
  const resolvers = [];
  let started = 0;
  session.host.evaluate = () => {
    started += 1;
    return new Promise((resolve) => resolvers.push(resolve));
  };
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("blocked-evaluator-queue", {
    phase: "model", noProgressMs: 60_000, waitingForMcp: false, runningTool: null, toolCallIds: [], unboundedCommand: false,
  }, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  // The run ended: the queued BLOCKED evaluator may now deliver its instruction when it finishes.
  session.flags.isRunning = false;
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  assert.ok(clock.logs.some((line) => line.includes("queued the blocked escalation")));
  resolvers[0]({ kind: "continue", explanation: "The active run is healthy.", instruction: null });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started, 2);
  resolvers[1]({ kind: "blocked", reason: "Needs a human decision.", instruction: "Ask the user for the deployment approval." });
  await new Promise((resolve) => setImmediate(resolve));
  // Neither decision writes a supervisor notice; BLOCKED sends only its prompt.
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
  assert.equal(session.sent.length, 1);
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
  assert.equal(session.sent.length, 0, "a prompt is never sent into a run that is in flight");
  assert.equal(session.steered.length, 0, "and the worker is never steered");
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
  assert.equal(supervisionSnapshot()["coord-blocked-evaluator-not-ready"].pendingContinuation, true,
    "and the evaluator's instruction is armed for the moment the conversation can take a prompt");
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
  session.flags.isRunning = true;
  noteSupervisedStall("blkeval1", {
    phase: "model", noProgressMs: 60_000, waitingForMcp: false, runningTool: null, toolCallIds: [], unboundedCommand: false,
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

test("a prolonged stall evaluates independently, and a confirmed blocker is armed, never steered into the run", async () => {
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
  session.flags.isRunning = true;
  noteSupervisedStall("coord-stalled-evaluator", {
    phase: "tool",
    noProgressMs: 10 * 60_000,
    waitingForMcp: false,
    runningTool: { name: "bash", bounded: true, command: "npm run build" },
    toolCallIds: ["call-bounded-1"],
    unboundedCommand: false,
  }, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.evaluations.length, 1);
  assert.equal(session.evaluations[0].kind, "stalled");
  assert.equal(session.sent.length, 0, "a prompt is never sent into a run that is in flight");
  assert.equal(session.steered.length, 0, "and a steer would only park behind the tool call for its whole life");
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
  assert.equal(supervisionSnapshot()["coord-stalled-evaluator"].pendingContinuation, true,
    "the evaluator's instruction waits, armed, for the conversation's next quiet moment");
  assert.ok(clock.logs.some((line) => line.includes("queued the evaluator prompt for the next quiet moment")),
    "the log confirms the evaluator prompt is queued without changing its verbatim payload");
});

test("a queued evaluator prompt is delivered at the next run-end checkpoint", async () => {
  clearAllSupervision();
  const session = conversation("coord-queued-run-end", {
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
  session.flags.isRunning = true;
  noteSupervisedStall("coord-queued-run-end", {
    phase: "tool",
    noProgressMs: 10 * 60_000,
    waitingForMcp: false,
    runningTool: { name: "bash", bounded: true, command: "npm run build" },
    toolCallIds: ["call-bounded-1"],
    unboundedCommand: false,
  }, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.sent.length, 0, "queued while the worker was running");
  session.flags.isRunning = false;
  session.flags.canSend = true;
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.sent.length, 1, "the run-end checkpoint delivers the queued prompt");
  assert.ok(String(session.sent[0]).includes("When the current tool returns"), "the evaluator's own prompt is sent");
});

test("verbatim evaluator prompts are still recognized as coordinator continuations", async () => {
  clearAllSupervision();
  const session = conversation("coord-verbatim-prompt", {
    isRunning: false,
    canSend: true,
    evaluationResult: { kind: "blocked", instruction: "Inspect the failed deployment and continue." },
  });
  let recognized = false;
  let recognizedInAnotherSession = true;
  const originalSend = session.host.send;
  session.host.send = (prompt) => {
    recognized = isSupervisorContinuationPrompt(session.host.sessionId, prompt);
    recognizedInAnotherSession = isSupervisorContinuationPrompt("another-worker", prompt);
    return originalSend(prompt);
  };
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("coord-verbatim-prompt", {
    phase: "model", noProgressMs: 600_000, waitingForMcp: false,
    runningTool: null, toolCallIds: [], unboundedCommand: false,
  }, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  const prompt = "Inspect the failed deployment and continue.";
  assert.equal(session.sent.length, 0, "the evaluator instruction stays queued while the worker run is active");
  session.flags.isRunning = false;
  noteSupervisedConversationQuiet("coord-verbatim-prompt", clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.sent[0], prompt);
  assert.equal(recognized, true, "the exact queued prompt is recognized without adding a prefix");
  assert.equal(recognizedInAnotherSession, false, "a matching prompt pending in another conversation is not misclassified");
});

test("an evaluator that answers CONTINUE sends the worker nothing", async () => {
  clearAllSupervision();
  const session = conversation("coord-stalled-continue", {
    isRunning: true,
    canSend: false,
    evaluationResult: { kind: "continue", explanation: "The tool is doing real work; leave it alone." },
  });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("coord-stalled-continue", {
    phase: "tool",
    noProgressMs: 10 * 60_000,
    waitingForMcp: false,
    runningTool: { name: "bash", bounded: false, command: "npm run watch" },
    toolCallIds: ["call-unbounded-1"],
    unboundedCommand: false,
  }, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.evaluations.length, 1);
  assert.equal(session.sent.length, 0, "CONTINUE sends no prompt");
  assert.equal(session.steered.length, 0, "CONTINUE steers no instruction into a worker that needs none");
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
  assert.ok(clock.logs.some((line) => line.includes("CONTINUE")),
    "the evaluator's account of a healthy worker is the log's, not the worker's");
});

test("evaluator escalations respect the existing per-session recovery limit", async () => {
  clearAllSupervision();
  const session = conversation("coord-evaluator-limit", {
    evaluationResult: { kind: "continue", explanation: "Nothing to add." },
  });
  const clock = environment({ maxAttempts: () => 1 });
  registerSupervisedHost(session.host);
  const details = {
    phase: "waiting_model",
    noProgressMs: 5 * 60_000,
    waitingForMcp: false,
    runningTool: null,
    toolCallIds: [],
    unboundedCommand: false,
  };
  session.flags.isRunning = true;
  noteSupervisedStall("coord-evaluator-limit", details, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  session.flags.isRunning = true;
  noteSupervisedStall("coord-evaluator-limit", details, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.evaluations.length, 1);
  assert.ok(clock.logs.some((line) => line.includes("evaluator escalation limit")));
});

test("a worker served by a local model server is exempt from the evaluator escalation limit", async () => {
  clearAllSupervision();
  const session = conversation("coord-evaluator-local-exempt", {
    evaluationResult: { kind: "continue", explanation: "Nothing to add." },
  });
  // The wiring grants this from the conversation's model endpoint (lib/rpc-manager.ts). A local server
  // spends minutes on one evaluator inspection of a large transcript (15m26s and 26m measured), so the
  // budget of hosted round-trips would be spent by the clock and the hung worker would be left alone.
  session.host.isLocalModel = () => true;
  const clock = environment({ maxAttempts: () => 1 });
  registerSupervisedHost(session.host);
  const details = {
    phase: "waiting_model",
    noProgressMs: 5 * 60_000,
    waitingForMcp: false,
    runningTool: null,
    toolCallIds: [],
    unboundedCommand: false,
  };
  for (let round = 0; round < 3; round += 1) {
  session.flags.isRunning = true;
    noteSupervisedStall("coord-evaluator-local-exempt", details, clock.env);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(session.evaluations.length, 3, "the evaluation is asked again after the budget is passed");
  assert.ok(clock.logs.some((line) => line.includes("local model server") && line.includes("does not apply")),
    "the runtime log names the exemption, so an escalation past the limit is not read as a broken limit");
  assert.ok(!clock.logs.some((line) => line.includes("reached the evaluator escalation limit")),
    "a local conversation is never refused an evaluation by the budget");
});

test("a host with no local-model capability keeps the escalation budget, and the budget answers its owners", () => {
  clearAllSupervision();
  // The conversation above this one has no isLocalModel on its host and was refused at the limit: no
  // capability is a remote conversation. Read the budget itself with a throwaway config, so a reader's
  // saved number on this machine cannot move the expectation.
  const previousConfig = process.env.PI_DESK_CONFIG_PATH;
  const root = mkdtempSync(join(tmpdir(), "pi-desk-supervisor-attempts-"));
  process.env.PI_DESK_CONFIG_PATH = join(root, "pi-desk-conf.json");
  const previousEnv = process.env.PI_WEB_SUPERVISOR_MAX_ATTEMPTS;
  try {
    assert.equal(DEFAULT_SUPERVISOR_MAX_ATTEMPTS, 38,
      "the shipped budget is 38 escalations; the old 8 were spent by the clock on a local server");
    assert.equal(supervisorMaxAttempts({}), 38, "a machine with no saved number gets the default");
    assert.equal(supervisorMaxAttempts({ PI_WEB_SUPERVISOR_MAX_ATTEMPTS: "400" }), 400,
      "the operator's kill switch is not clamped to the old ceiling of 20");
    assert.equal(supervisorMaxAttempts({ PI_WEB_SUPERVISOR_MAX_ATTEMPTS: "0" }), 38, "a zero is not a budget");
  } finally {
    if (previousConfig === undefined) delete process.env.PI_DESK_CONFIG_PATH;
    else process.env.PI_DESK_CONFIG_PATH = previousConfig;
    if (previousEnv === undefined) delete process.env.PI_WEB_SUPERVISOR_MAX_ATTEMPTS;
    else process.env.PI_WEB_SUPERVISOR_MAX_ATTEMPTS = previousEnv;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a genuine evaluator blocker sends only the evaluator prompt to the worker", async () => {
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
  // The explanation remains in the evaluator's own session; only the actionable prompt reaches the worker.
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
  assert.equal(session.sent.length, 1, "the worker is given the evaluator's instruction");
  assert.equal(session.sent[0], "Prepare everything the authorization does not touch, then ask the user for it in one sentence.",
    "the worker receives the evaluator prompt verbatim, without coordinator framing");
  // The evaluator's explanation is never copied into the worker prompt.
  assert.ok(!session.sent[0].includes("The task requires an account-owner authorization"),
    "the prompt carries no coordinator-written restatement of the reason");
  assert.equal(session.steered.length, 0, "the worker is never steered");
  assert.ok(clock.logs.some((line) => line.includes("sent the evaluator prompt to the worker")),
    "the log says the instruction went out");
});

// The measured outage (worker 01a279d4, 2026-12-15): the evaluator answered the subagent_silent
// escalation with BLOCKED and its full next step; the coordinator stopped the stalled
// children and sent the evaluator's prompt at the same instant the stopped children's report
// notification (`triggerTurn: true`) was starting a run on the worker. The send resolved with the
// run and the session file never carried the prompt — grepping the whole worker transcript for the
// evaluator prompt finds nothing, while the old notice forever claimed `delivery: "sent"` and the
// armed record was spent. These tests pin that an accepted send is measured by the user entry it
// produces, and that the admission window itself reads as running so the race cannot be entered. The
// two transcript answers are pinned as a pair: one that never carries the prompt is answered with a
// re-send (the instruction is not lost), and one that carries it **late** — the append lands after the
// accepted send resolves — is answered by consuming the armed record (the instruction is not duplicated:
// measured on worker 01a27b67, 2026-12-16, the same instruction at 11:08:10.493 and 11:08:20.699,
// byte-identical, 10.2 s apart).

test("the transcript check counts only a user entry carrying the sent prompt", () => {
  const prompt = "Pi Supervisor: an independent read-only evaluator inspected this conversation.\nTake over the integration yourself.";
  assert.equal(supervisorPromptInTranscript([
    { type: "message", message: { role: "user", content: "do the task" } },
    { type: "message", message: { role: "user", content: [{ type: "text", text: prompt }] } },
  ], prompt), true, "a block-content user entry carrying the prompt is the delivery");
  assert.equal(supervisorPromptInTranscript([
    { type: "message", message: { role: "user", content: prompt } },
  ], prompt), true, "a string-content user entry counts too (the wire shape)");
  assert.equal(supervisorPromptInTranscript([
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: prompt }] } },
  ], prompt), false, "an assistant echoing the words is not the prompt landing");
  assert.equal(supervisorPromptInTranscript([
    { type: "message", message: { role: "user", content: "do the task" } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
  ], prompt), false, "and an idle transcript with no such entry says so");
});

test("a send that appends nothing is not a delivery: the instruction is armed again and lands at the next quiet checkpoint", async () => {
  clearAllSupervision();
  const session = conversation("coord-send-swallowed", {
    assistantText: SUPERVISOR_BLOCKED_MARKER,
    evaluationResult: {
      kind: "blocked",
      reason: "Both running subagents hung mid-provider-call; the worker is idle waiting on reports that will never arrive.",
      instruction: "Take over the integration yourself now. Do not relaunch duplicate subagents.",
    },
  });
  // The host's wire accepted the prompt and appended nothing — exactly what the live wrapper
  // did when the send raced the report-woken run's birth.
  session.host.promptAccepted = () => false;
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
  assert.equal(session.sent.length, 1, "the instruction was sent once");
  assert.equal(supervisionSnapshot()["coord-send-swallowed"].pendingContinuation, true,
    "the armed record survives: a send that appended nothing spent nothing");
  assert.ok(clock.logs.some((line) => line.includes("not in the conversation") && line.includes("armed again")),
    `the log names the swallow: ${JSON.stringify(clock.logs)}`);
  // The next quiet moment, with the transcript still answering honestly: the prompt is not there.
  // The instruction is re-sent — the 01a279d4 fix is kept: nothing is lost.
  noteSupervisedConversationQuiet("coord-send-swallowed", clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.sent.length, 2, "the instruction is delivered at the next checkpoint, not lost");
  assert.ok(session.sent[1].includes("Take over the integration yourself now"), "the same evaluator words, verbatim");
  assert.equal(supervisionSnapshot()["coord-send-swallowed"].pendingContinuation, true,
    "the record is spent only by a send the transcript confirms; a second unconfirmed send leaves it armed");
});

test("an accepted send whose prompt lands late is not sent a second time at the next quiet checkpoint", async () => {
  clearAllSupervision();
  const session = conversation("coord-send-late-append", {
    assistantText: SUPERVISOR_BLOCKED_MARKER,
    evaluationResult: {
      kind: "blocked",
      reason: "The watched subagent hung on its final report call; the worker is idle waiting on nothing.",
      instruction: "Read the sibling subagent's completed result and proceed with the integration.",
    },
  });
  // The send resolves at admission, before the user entry it creates is visible: the accepted-not-appended
  // check answers false and re-arms, exactly as at 11:08:10 on worker 01a27b67.
  session.host.promptAccepted = () => false;
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.sent.length, 1, "the instruction was sent once");
  assert.equal(supervisionSnapshot()["coord-send-late-append"].pendingContinuation, true,
    "the late append re-armed the record");
  // The append lands: the transcript now carries the user entry the accepted send produced.
  session.host.promptAccepted = () => true;
  noteSupervisedConversationQuiet("coord-send-late-append", clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.sent.length, 1, "the late append is not answered with a second send");
  assert.equal(supervisionSnapshot()["coord-send-late-append"].pendingContinuation, false,
    "the record is consumed by the transcript that confirms the delivery");
  assert.ok(clock.logs.some((line) => line.includes("already in the conversation") && line.includes("not sent again")),
    `the log names the consumption: ${JSON.stringify(clock.logs)}`);
});

test("a prompt admitted and not yet settled reads as running, so a continuation is never aimed into a run being born", () => {
  const source = readFileSync(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const runningStart = source.indexOf("  isRunning(): boolean {");
  assert.ok(runningStart > 0, "the wrapper's running answer is in the file");
  const runningBody = source.slice(runningStart, source.indexOf("isAwaitingInput()", runningStart));
  assert.ok(runningBody.includes("this.promptAdmissionInFlight > 0"),
    "isRunning() counts a prompt admission that has not settled — canSend answers 'cannot take a prompt' through preflight, MCP waiting and the stream handover");
  const sendStart = source.indexOf("async send(command: Record<string, unknown>)");
  assert.ok(sendStart > 0);
  const sendEnd = source.indexOf("this.promptAdmissionInFlight = Math.max(0, this.promptAdmissionInFlight - 1);");
  assert.ok(sendEnd > sendStart, "the finally's mark sits inside the send");
  const mark = source.indexOf("this.promptAdmissionInFlight += 1;", sendStart);
  assert.ok(mark > 0 && mark < sendEnd, "the prompt path marks the admission when the send starts");
  const admission = source.indexOf("const releaseAdmission = await this.acquirePromptAdmission();", mark);
  assert.ok(admission > 0, "the prompt case awaits its admission");
  assert.ok(mark < admission,
    "the mark is set before the admission is awaited — the race lives inside that await");
  const handoff = source.indexOf("admissionHandedOff = true;", sendStart);
  const count = source.indexOf("this.pendingPromptCount += 1;", sendStart);
  assert.ok(count > 0 && handoff > count && handoff < count + 300,
    "the mark hands the coverage to the prompt count the moment the count starts — no later, or the final running frame still reads running (lib/rpc-manager-running-state.test.mjs)");
  const finallyMark = source.indexOf("if (tracksAdmission && !admissionHandedOff) this.promptAdmissionInFlight = Math.max(0, this.promptAdmissionInFlight - 1);");
  assert.ok(finallyMark > 0, "the send's finally takes the mark back only on the early-exit paths");
  const mutationDecrement = source.indexOf("this.activeMutatingCommands = Math.max(0, this.activeMutatingCommands - 1);");
  assert.ok(mutationDecrement > 0 && Math.abs(mutationDecrement - finallyMark) < 200,
    "and it sits beside the mutation count in the same finally, on every settle path");
});

test("a BLOCKED verdict without a prompt sends nothing and invents no fallback", async () => {
  clearAllSupervision();
  const session = conversation("coord-blocker-no-instruction", {
    assistantText: SUPERVISOR_BLOCKED_MARKER,
    evaluationResult: { kind: "blocked", instruction: null, intervention: "none" },
  });
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.sent.length, 0, "the coordinator never invents a prompt");
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
  assert.equal(supervisionSnapshot()["coord-blocker-no-instruction"].pendingContinuation, false);
});

test("a verdict that lands after the conversation closed is written to it, not dropped", async () => {
  clearAllSupervision();
  const session = conversation("coord-closed-verdict", { assistantText: SUPERVISOR_BLOCKED_MARKER });
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  // The evaluator response remains available in its own session; no explanation is copied into the worker.
  assert.equal(releaseSupervisedSession("coord-closed-verdict"), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
  assert.equal(supervisionSnapshot()["coord-closed-verdict"], undefined,
    "and the entry the released wrapper kept for its verdict leaves with the verdict, not before it");
});

test("a released conversation is revived once and does not retry every five seconds", async () => {
  clearAllSupervision();
  const session = conversation("coord-revive-once", { canSend: false });
  let revives = 0;
  session.host.revive = async () => { revives += 1; return false; };
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.equal(releaseSupervisedSession("coord-revive-once"), true);
  clock.fire();
  await tick();
  assert.equal(revives, 1);
  const pending = clock.scheduled.filter((timer) => !timer.cancelled);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].delayMs, clock.env.maxWaitMs);
  assert.ok(clock.logs.some((line) => line.includes("(wrapper-unavailable)")));
});

test("a conversation reopened during an evaluation is answered by its live host, not the released wrapper", async () => {
  clearAllSupervision();
  const closed = conversation("coord-reopened-verdict", { assistantText: SUPERVISOR_BLOCKED_MARKER });
  const clock = environment();
  noteSupervisedRunEnd({ host: closed.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  releaseSupervisedSession("coord-reopened-verdict");
  // The reader comes back: a new wrapper, a new host, the same conversation. The evaluator prompt is
  // delivered to the live host, without adding a notice to either worker transcript.
  const reopened = conversation("coord-reopened-verdict", { assistantText: SUPERVISOR_BLOCKED_MARKER });
  registerSupervisedHost(reopened.host);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reopened.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
  assert.equal(closed.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
  assert.equal(reopened.sent.length, 1, "and the evaluator's instruction reaches the worker that is open now");
  assert.ok(reopened.sent[0].includes("Continue the next useful step."), "verbatim, as the evaluator wrote it");
});

// The coordinator's **stop**: a run a shell command with no bound is holding.
//
// The report this pins is the worker told to run `sleep 900 && echo woke-up` in the foreground: the
// evaluator confirms it is stuck, and the supervisor's instruction sits in the composer's queue for the
// whole length of the command, because pi consumes steering only between tool calls. The wire protocol
// offers no per-tool-call cancel for a model's tool call (`abort_bash` is the composer's `!` command),
// so the only primitive is a run-level abort: the coordinator ends the run and the instruction follows it
// as a fresh prompt. The tests below are the gates that make that safe — the liveness layer's own
// `unboundedCommand` fact, the budget, the host's granted stop, the run's own classification, and the
// rule that a kill never ships a prompt into the run it is killing.

/** The stalled trigger for a foreground `sleep 900` — the case in the report. */
const unboundedSleepCall = {
  phase: "tool",
  noProgressMs: 40_000,
  waitingForMcp: false,
  runningTool: { name: "bash", bounded: false, command: "sleep 900 && echo woke-up" },
  toolCallIds: ["call-sleep-900"],
  unboundedCommand: true,
};

const stuckEvaluatorWantsTheRunEnded = {
  kind: "blocked",
  reason: "The worker is inside a command with no timeout, and nothing will end it.",
  instruction: "Report the interruption in one short sentence, note that no files were changed, and stop.",
  intervention: "stop_run",
};

test("the coordinator ends a run a command with no bound is holding, and the instruction follows the run", async () => {
  clearAllSupervision();
  const session = conversation("stop-unbounded", {
    isRunning: true,
    canSend: false,
    abortable: true,
    evaluationResult: stuckEvaluatorWantsTheRunEnded,
  });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("stop-unbounded", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.aborts.length, 1, "the run is ended");
  assert.equal(session.steered.length, 0, "nothing is steered before the stop: abort recalls parked prompts into the reader's composer");
  assert.equal(session.sent.length, 0, "and nothing is sent into a run that has not unwound");
  assert.equal(supervisionSnapshot(1_000)["stop-unbounded"].pendingContinuation, true, "the instruction is armed, not sent");

  // The wrapper reports the killed run as aborted. The conversation can take a prompt only once that
  // report has landed, which is the whole reason the instruction is armed at the kill.
  session.flags.canSend = true;
  noteSupervisedRunEnd({ host: session.host, outcome: "aborted", backgroundWorkStarted: false }, clock.env);
  assert.equal(session.sent.length, 1, "the instruction goes out on the killed run's own end report");
  const prompt = session.sent[0];
  assert.equal(prompt, stuckEvaluatorWantsTheRunEnded.instruction,
    "only the evaluator-authored prompt reaches the worker; the instruction is the payload, not a template suffix");
  assert.equal(clock.logs.filter((line) => line.includes("the run was stopped")).length, 0,
    `the coordinator's stop is never read as the reader's Stop: ${JSON.stringify(clock.logs)}`);
  assert.equal(session.postNotices.length, 0,
    "the conversation carries the record of a run that no longer exists — the stop is invisible any other way");
  // The send is awaited inside `deliverPendingContinuation` before the arming is spent, so the release is one
  // microtask behind the prompt landing in the conversation. Reading the arming in the same tick as the send
  // reads it mid-delivery, which is a clock the test has to cross, not a state the coordinator owes.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(supervisionSnapshot(1_000)["stop-unbounded"].pendingContinuation, false, "the arming is spent, not left to fire twice");
});

test("a quiet checkpoint is enough on its own; the run's end report is not required", async () => {
  clearAllSupervision();
  const session = conversation("stop-quiet", { isRunning: true, canSend: false, abortable: true, evaluationResult: stuckEvaluatorWantsTheRunEnded });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("stop-quiet", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.aborts.length, 1);
  // The wrapper's `noteConversationQuiet` (a prompt admitted with nothing parked) is the checkpoint the
  // coordinator already uses for every other continuation.
  session.flags.canSend = true;
  noteSupervisedConversationQuiet("stop-quiet", clock.env);
  assert.equal(session.sent.length, 1, "the armed instruction rides the checkpoint the supervisor already has");
});

// The gate used to be the app's own proof that a command is boundless, read out of the call's arguments.
// That proof is exactly what a hung script, a dead request, or a tool waiting on input that will never
// arrive does not give — all of them look bounded — so the narrow gate left the confirmed-blocked worker
// unreachable forever. **The judge's confirmed blocker, carrying its own next step, is the authority.**
// What protects a quiet build is not the app's guess about the command: it is the evaluator's `CONTINUE`,
// and the requirement that a stop carries words the evaluator wrote.
test("a bounded command is ended on the evaluator's confirmed blocker with its own next step", async () => {
  clearAllSupervision();
  const session = conversation("stop-bounded", { isRunning: true, canSend: false, abortable: true, evaluationResult: stuckEvaluatorWantsTheRunEnded });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("stop-bounded", {
    ...unboundedSleepCall,
    runningTool: { name: "bash", bounded: true, command: "npm run build" },
    toolCallIds: ["call-build"],
    unboundedCommand: false,
  }, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.aborts.length, 1,
    "the verdict is the authority: nothing that reads a command's arguments can tell a hung build from a hung script");
  assert.equal(session.sent.length, 0, "and the instruction is armed, never pushed into the run being ended");
  assert.equal(supervisionSnapshot(1_000)["stop-bounded"].pendingContinuation, true, "the instruction is armed for the killed run's checkpoint");
  assert.ok(clock.logs.some((line) => line.includes("ending the run") && line.includes("npm run build") && line.includes("call-build")),
    `the log names the bounded call it ended: ${JSON.stringify(clock.logs)}`);
});

test("the evaluator's CONTINUE is the veto: a quiet bounded build keeps running", async () => {
  clearAllSupervision();
  const session = conversation("keep-build", {
    isRunning: true,
    canSend: false,
    abortable: true,
    evaluationResult: { kind: "continue", explanation: "The build is doing real work, its output is only quiet.", instruction: null },
  });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("keep-build", {
    phase: "tool",
    noProgressMs: 600_000,
    waitingForMcp: false,
    runningTool: { name: "bash", bounded: true, command: "npm run build" },
    toolCallIds: ["call-build"],
    unboundedCommand: false,
  }, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.aborts.length, 0, "the veto ends nothing: this is the whole protection of healthy work");
  assert.equal(session.sent.length, 0, "and nothing is armed");
  assert.ok(clock.logs.some((line) => line.includes("CONTINUE — no worker message or intervention was sent")),
    `the veto is named in the log: ${JSON.stringify(clock.logs)}`);
});

test("the evaluator's instruction is delivered verbatim as the complete payload", () => {
  clearAllSupervision();
  // The report: the worker received a long fixed template and a line saying "The evaluator returned no valid
  // JSON decision", while the evaluator's real paragraph stayed in its own session. The instruction is the
  // payload now, and the coordinator's bounded-re-issue rule is added only when the instruction did not
  // already state it - a rule the worker was just given, repeated by a second authority.
  const session = conversation("stop-payload", {
    isRunning: true,
    canSend: false,
    abortable: true,
    evaluationResult: {
      kind: "blocked",
      reason: "The command has no bound and the repo needs no shell work.",
      instruction: "Do not re-issue that sleep in the foreground; report what was interrupted and stop.",
    },
  });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("stop-payload", unboundedSleepCall, clock.env);
  return new Promise((resolve) => setImmediate(resolve)).then(() => {
    assert.equal(session.sent.length, 0, "the instruction waits for the killed run's end report");
    session.flags.canSend = true;
    noteSupervisedRunEnd({ host: session.host, outcome: "aborted", backgroundWorkStarted: false }, clock.env);
    assert.equal(session.sent.length, 1);
    const prompt = session.sent[0];
    assert.equal(prompt, "Do not re-issue that sleep in the foreground; report what was interrupted and stop.",
      "the evaluator's instruction is the entire worker-facing prompt, without coordinator framing");
  });
});


test("the coordinator ends one run per conversation, and names the budget when it refuses the next", async () => {
  clearAllSupervision();
  const session = conversation("stop-budget", { isRunning: true, canSend: false, abortable: true, evaluationResult: stuckEvaluatorWantsTheRunEnded });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("stop-budget", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.aborts.length, 1);
  // The worker re-issued the same command into a new run: the second hang is the reader's to judge, not a
  // second kill, because a kill that keeps re-ending a re-issued call is worse than the hang it began with.
  // Let the first armed instruction reach the worker before simulating its re-issued command.
  // A pending instruction owns the next checkpoint and intentionally defers another evaluation.
  session.flags.canSend = true;
  noteSupervisedConversationQuiet("stop-budget", clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.sent.length, 1, "the first evaluator instruction was delivered");
  session.flags.isRunning = true;
  session.flags.canSend = false;
  session.flags.isRunning = true;
  noteSupervisedStall("stop-budget", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.aborts.length, 1, "the budget is one ended run");
  assert.ok(clock.logs.some((line) => line.includes("stop budget is used") && line.includes(`1/${String(DEFAULT_SUPERVISOR_MAX_ABORTS)}`)),
    `the refusal says why: ${JSON.stringify(clock.logs)}`);
});

test("a conversation whose host grants no stop is never ended, and the log says so", async () => {
  clearAllSupervision();
  // A host built without `canAbort` — a chat, a side chat, a subagent run, any wiring the app has not
  // armed. The ability is granted in lib/rpc-manager.ts and never assumed here.
  const session = conversation("stop-no-host", { isRunning: true, evaluationResult: stuckEvaluatorWantsTheRunEnded });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("stop-no-host", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.aborts.length, 0);
  assert.equal(supervisionSnapshot(1_000)["stop-no-host"].supervisorAborts, 0, "a refused stop costs no budget");
  assert.ok(clock.logs.some((line) => line.includes("grants no stop")),
    `the missing ability is named, not swallowed: ${JSON.stringify(clock.logs)}`);
});

test("a host that grants canAbort but ships no abort is refused loudly, never quietly", async () => {
  clearAllSupervision();
  // The wiring bug this pins: `canAbort` answers yes and there is no `abort` to call. The coordinator used
  // to optional-chain the call, so it logged a stop it had not made, armed an instruction for a run that
  // was never released, and the reader watched a command that ran forever.
  const session = conversation("stop-half-host", { isRunning: true, abortable: true, evaluationResult: stuckEvaluatorWantsTheRunEnded });
  delete session.host.abort;
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("stop-half-host", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.sent.length, 0, "no instruction is shipped for a run that is still running");
  assert.equal(supervisionSnapshot(1_000)["stop-half-host"].pendingContinuation, true,
    "the stop is refused, and the verdict is still owed: the evaluator's instruction is armed for the next quiet moment");
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
  assert.equal(supervisionSnapshot(1_000)["stop-half-host"].supervisorAborts, 0, "a stop that never ran costs no budget");
  assert.ok(clock.logs.some((line) => line.includes("grants no stop") && line.includes("abordable=false")),
    `the refusal names the gate that closed: ${JSON.stringify(clock.logs)}`);
});

test("a confirmed blocker on a locked run is a stop, even when the evaluator names no intervention", async () => {
  clearAllSupervision();
  // The test the real run produced: the evaluator answered
  // `{"decision":"BLOCKED","reason":…, "prompt":…}` — a valid verdict, written for a locked command, with
  // no `intervention` field at all. Requiring the model to volunteer that word made the coordinator end
  // nothing, which is the report "the coordinator didn't come out". The gate is the coordinator's own
  // liveness fact: a locked run plus a confirmed blocker is a stop.
  const session = conversation("stop-no-field", { isRunning: true, canSend: false, abortable: true, evaluationResult: { kind: "blocked", reason: "The run is held by a command nothing will end.", instruction: "Report the interruption and stop." } });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("stop-no-field", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.aborts.length, 1, "the run is ended on the coordinator's own facts");
  assert.equal(supervisionSnapshot(1_000)["stop-no-field"].pendingContinuation, true, "and the evaluator's instruction is armed behind it");
});

test("CONTINUE on a locked run ends nothing: the evaluator's verdict is what protects a long command", async () => {
  clearAllSupervision();
  const session = conversation("stop-continue-locked", { isRunning: true, abortable: true, evaluationResult: { kind: "continue", explanation: "The watch mode the task asked for is doing real work." } });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("stop-continue-locked", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.aborts.length, 0, "an unbounded command the evaluator finds productive is left running");
  assert.equal(session.sent.length, 0);
  assert.ok(clock.logs.some((line) => line.includes("CONTINUE — no worker message or intervention was sent")),
    "the veto is logged; its explanation remains in the evaluator session, not the worker or coordinator log");
});

test("an evaluation that produced no verdict ends nothing, sends nothing, and says why", async () => {
  clearAllSupervision();
  // The report these two tests pin: the worker was sent a prompt the evaluator never wrote, 0.1s after its
  // evaluator session was created, because the coordinator read an empty transcript and reported
  // "The evaluator printed no answer." as a *blocker* — which on a locked run is a stop and an instruction.
  // No answer is the absence of evidence, so it acts on nothing.
  const session = conversation("stop-no-verdict", {
    isRunning: true,
    canSend: false,
    abortable: true,
    evaluationResult: { kind: "none", reason: "The evaluator's inspection never ended within 600s, so its answer was not read." },
  });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("stop-no-verdict", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.aborts.length, 0, "a missing verdict never ends a run");
  assert.equal(session.sent.length, 0, "and never sends a prompt");
  assert.equal(session.steered.length, 0);
  assert.equal(supervisionSnapshot(1_000)["stop-no-verdict"].pendingContinuation, false, "nothing is armed for a later checkpoint");
  assert.ok(clock.logs.some((line) => line.includes("no verdict") && line.includes("never ended within 600s")),
    `the log names the absence: ${JSON.stringify(clock.logs)}`);
});

test("the worker is sent the evaluator's words, verbatim, with no advice of the coordinator's in their place", async () => {
  clearAllSupervision();
  const instruction = "The foreground `sleep 900` call was ended by the supervisor; do not re-issue it. "
    + "Relaunch the wait with bg_run (isAgent: false, timeoutSeconds 1000), then end your turn and wait for its notification.";
  const session = conversation("stop-evaluator-words", {
    isRunning: true,
    canSend: false,
    abortable: true,
    evaluationResult: {
      kind: "blocked",
      reason: "The run is locked behind an unbounded wait with no side effects.",
      instruction,
      intervention: "stop_run",
    },
  });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("stop-evaluator-words", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  session.flags.canSend = true;
  noteSupervisedRunEnd({ host: session.host, outcome: "aborted", backgroundWorkStarted: false }, clock.env);

  assert.equal(session.sent.length, 1);
  const prompt = session.sent[0];
  assert.equal(prompt, instruction,
    "the worker receives the evaluator's exact instruction, without coordinator-authored framing");
  for (const standIn of [
    "Do the work that does not depend on the blocker",
    "The evaluator returned no valid JSON decision",
    "The evaluator printed no answer",
    "Follow the evaluator's instruction below",
  ]) {
    assert.ok(!prompt.includes(standIn), `no boilerplate stands in for the evaluator: ${standIn}`);
  }
});

// A stop exists to carry the evaluator's instruction into a worker the wire cannot reach. A verdict with
// no instruction carries nothing, so it ends nothing: the coordinator has no sentence of its own to put in
// the judge's mouth, and killing a run to deliver advice nobody wrote is the report this forbids.
test("a confirmed blocker that wrote no next step ends nothing, and the refusal is named", async () => {
  clearAllSupervision();
  const session = conversation("stop-no-instruction", {
    isRunning: true,
    canSend: false,
    abortable: true,
    evaluationResult: {
      kind: "blocked",
      reason: "The run is locked behind a command with no bound.",
      instruction: null,
      intervention: "stop_run",
    },
  });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("stop-no-instruction", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.aborts.length, 0, "the stop needs the evaluator's own next step");
  assert.equal(session.sent.length, 0, "and the worker is sent nothing");
  assert.equal(supervisionSnapshot(1_000)["stop-no-instruction"].pendingContinuation, false,
    "nothing is armed for a stop that did not happen");
  assert.ok(clock.logs.some((line) => line.includes("the coordinator keeps it") && line.includes("wrote no prompt")),
    `the reason the run was kept reaches the log: ${JSON.stringify(clock.logs)}`);
});

test("the stopped-run continuation is exactly the evaluator prompt", () => {
  const quietBounded = buildStallStopContinuation(
    { kind: "blocked", reason: "It has produced nothing for ten minutes.", instruction: "Stop the build and report." },
    { phase: "tool", noProgressMs: 600_000, waitingForMcp: false, runningTool: { name: "bash", bounded: true, command: "npm run build" }, toolCallIds: ["call-build"], unboundedCommand: false },
  );
  assert.equal(quietBounded, "Stop the build and report.");
  const quietOpen = buildStallStopContinuation(
    { kind: "blocked", reason: "It will never finish.", instruction: "Stop and report." },
    unboundedSleepCall,
  );
  assert.equal(quietOpen, "Stop and report.");
});

test("a stop asked for a run that is not in flight is answered, not swallowed", async () => {
  clearAllSupervision();
  // A host whose `canAbort` says yes a moment before its run ends: the wrapper's narrow abort rejects, and
  // the armed instruction is taken back with the wrapper's own words in the log.
  const session = conversation("stop-race", { isRunning: true, canSend: false, abortable: true, evaluationResult: stuckEvaluatorWantsTheRunEnded });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.host.abort = () => { throw new Error("the run is not in flight"); };
  session.flags.isRunning = true;
  noteSupervisedStall("stop-race", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.sent.length, 0, "nothing is shipped into a run");
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
  assert.equal(supervisionSnapshot(1_000)["stop-race"].pendingContinuation, true,
    "the refused stop's own arming is taken back, and the verdict path arms the evaluator's instruction");
  assert.ok(clock.logs.some((line) => line.includes("the coordinator's stop failed") && line.includes("the run is not in flight")),
    `the wrapper's rejection reaches the log: ${JSON.stringify(clock.logs)}`);
});

test("a failed abort does not consume the successful-stop budget", async () => {
  clearAllSupervision();
  const session = conversation("stop-budget-failed", { isRunning: true, abortable: true, abortThrows: "the session is closing", evaluationResult: stuckEvaluatorWantsTheRunEnded });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("stop-budget-failed", unboundedSleepCall, clock.env);
  await tick();
  assert.equal(supervisionSnapshot(1_000)["stop-budget-failed"].supervisorAborts, 0);
});

test("the stop is a stalled-run ability only: a blocked marker never ends a run", async () => {
  clearAllSupervision();
  const session = conversation("stop-blocked-trigger", {
    assistantText: SUPERVISOR_BLOCKED_MARKER,
    isRunning: true,
    abortable: true,
    evaluationResult: stuckEvaluatorWantsTheRunEnded,
  });
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.evaluations.length, 1);
  assert.equal(session.evaluations[0].kind, "blocked");
  assert.equal(session.aborts.length, 0, "a worker waiting on the user is not a run to end");
  assert.equal(session.sent.length, 0, "and its blocked reply is not restated to it");
  assert.ok(clock.logs.some((line) => line.includes("the coordinator keeps it") && line.includes("no run in flight to end")),
    `the recommendation is answered in the log: ${JSON.stringify(clock.logs)}`);
});

// A prose-only evaluator answer is not a machine-readable verdict. It cannot stop the worker or
// be forwarded as an accidental instruction.
test("a prose-only evaluator response produces no verdict and cannot stop the worker", async () => {
  clearAllSupervision();
  const session = conversation("prose-verdict-no-stop", {
    isRunning: true, canSend: false, abortable: true,
    evaluationResult: { kind: "none", reason: "The evaluator response did not contain a valid JSON decision." },
  });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("prose-verdict-no-stop", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.aborts.length, 0);
  assert.equal(session.sent.length, 0);
  assert.equal(supervisionSnapshot(1_000)["prose-verdict-no-stop"].supervisorAborts, 0);
});

test("a refused stop still queues the evaluator prompt without writing a worker notice", async () => {
  clearAllSupervision();
  const session = conversation("stop-refused-verdict", {
    isRunning: true, canSend: false, evaluationResult: stuckEvaluatorWantsTheRunEnded,
  });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("stop-refused-verdict", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.aborts.length, 0, "this host grants no stop");
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
  assert.equal(supervisionSnapshot(1_000)["stop-refused-verdict"].pendingContinuation, true);
  assert.ok(clock.logs.some((line) => line.includes("grants no stop")),
    `the refusal names its reason: ${JSON.stringify(clock.logs)}`);
});

test("a run that ends while its evaluator is reading discards the stale verdict", async () => {
  clearAllSupervision();
  const session = conversation("stop-already-over", { isRunning: true, abortable: true });
  let resolveEvaluation;
  session.host.evaluate = () => new Promise((resolve) => { resolveEvaluation = resolve; });
  const clock = environment();
  registerSupervisedHost(session.host);
  noteSupervisedStall("stop-already-over", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof resolveEvaluation, "function", "the evaluator started for the live run");

  session.flags.isRunning = false;
  noteSupervisedRunEnd({ host: session.host, outcome: "aborted", backgroundWorkStarted: false }, clock.env);
  resolveEvaluation(stuckEvaluatorWantsTheRunEnded);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.aborts.length, 0, "the evaluator cannot end a run the reader already stopped");
  assert.equal(session.sent.length, 0, "and its stale instruction is not delivered to the worker");
  assert.ok(clock.logs.some((line) => line.includes("expired supervision window") || line.includes("stale stalled evaluator verdict")),
    `the stale result is explicitly discarded: ${JSON.stringify(clock.logs)}`);
});

test("a stop the wrapper refuses takes its own arming back, and the verdict still reaches the reader", async () => {
  clearAllSupervision();
  const session = conversation("stop-failed", { isRunning: true, abortable: true, abortThrows: "the session is closing", evaluationResult: stuckEvaluatorWantsTheRunEnded });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("stop-failed", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.sent.length, 0);
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
  assert.equal(supervisionSnapshot(1_000)["stop-failed"].pendingContinuation, true,
    "the stop's own arming is taken back with the failed stop; the evaluator's instruction is armed by the verdict path");
  assert.ok(clock.logs.some((line) => line.includes("the coordinator's stop failed") && line.includes("the session is closing")),
    `the failure is the wrapper's own words: ${JSON.stringify(clock.logs)}`);
});

test("the killed run's end report is the coordinator's; the reader's next Stop takes the instruction back", async () => {
  clearAllSupervision();
  const session = conversation("stop-then-user", { isRunning: true, canSend: false, abortable: true, evaluationResult: stuckEvaluatorWantsTheRunEnded });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("stop-then-user", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.aborts.length, 1);
  // The killed run ends and the conversation still cannot take a prompt: the instruction stays armed.
  noteSupervisedRunEnd({ host: session.host, outcome: "aborted", backgroundWorkStarted: false }, clock.env);
  assert.equal(session.sent.length, 0);
  assert.equal(supervisionSnapshot(1_000)["stop-then-user"].pendingContinuation, true, "still owed, and claimed as the coordinator's run");
  // A later aborted run end is the reader pressing Stop. They took the conversation back, so the
  // coordinator's instruction is no longer its to send.
  noteSupervisedRunEnd({ host: session.host, outcome: "aborted", backgroundWorkStarted: false }, clock.env);
  assert.equal(session.sent.length, 0, "the reader's Stop sends the worker nothing");
  assert.equal(supervisionSnapshot(1_000)["stop-then-user"].pendingContinuation, false, "the instruction is taken back");
  assert.ok(clock.logs.some((line) => line.includes("taken back") && line.includes("the run was stopped")),
    `and the log names both halves: ${JSON.stringify(clock.logs)}`);
});

test("switching the conversation off drops an armed instruction, and the installation's switch does too", async () => {
  clearAllSupervision();
  const session = conversation("stop-switch-off", { isRunning: true, canSend: false, abortable: true, evaluationResult: stuckEvaluatorWantsTheRunEnded });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("stop-switch-off", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  session.flags.supervisorOn = false;
  session.flags.canSend = true;
  noteSupervisedConversationQuiet("stop-switch-off", clock.env);
  assert.equal(session.sent.length, 0, "a conversation switched off is supervised no more, including by its own stop");
  assert.equal(supervisionSnapshot(1_000)["stop-switch-off"].pendingContinuation, false);
  assert.ok(clock.logs.some((line) => line.includes("switch is off") && line.includes("armed by the coordinator's stop")),
    `the dropped instruction is named: ${JSON.stringify(clock.logs)}`);

  clearAllSupervision();
  const off = conversation("stop-env-off", { isRunning: true, canSend: false, abortable: true, evaluationResult: stuckEvaluatorWantsTheRunEnded });
  const offClock = environment({ maxAborts: () => 0 });
  registerSupervisedHost(off.host);
  off.flags.isRunning = true;
  noteSupervisedStall("stop-env-off", unboundedSleepCall, offClock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(off.aborts.length, 0, "PI_WEB_SUPERVISOR_MAX_ABORTS=0 takes the ability away");
  assert.ok(offClock.logs.some((line) => line.includes("switched off") && line.includes("PI_WEB_SUPERVISOR_MAX_ABORTS")),
    `and the log names the setting: ${JSON.stringify(offClock.logs)}`);
});

test("the stop budget is read from the environment the way the attempt budget is", () => {
  assert.equal(supervisorMaxAborts({}), DEFAULT_SUPERVISOR_MAX_ABORTS);
  assert.equal(supervisorMaxAborts({ PI_WEB_SUPERVISOR_MAX_ABORTS: "0" }), 0);
  assert.equal(supervisorMaxAborts({ PI_WEB_SUPERVISOR_MAX_ABORTS: "3" }), 3);
  assert.equal(supervisorMaxAborts({ PI_WEB_SUPERVISOR_MAX_ABORTS: "99" }), DEFAULT_SUPERVISOR_MAX_ABORTS, "a runaway value falls back");
  assert.equal(supervisorMaxAborts({ PI_WEB_SUPERVISOR_MAX_ABORTS: "-1" }), DEFAULT_SUPERVISOR_MAX_ABORTS);
  assert.equal(supervisorMaxAborts({ PI_WEB_SUPERVISOR_MAX_ABORTS: "nonsense" }), DEFAULT_SUPERVISOR_MAX_ABORTS);
});

test("the stopped-run prompt contains no coordinator-authored framing", () => {
  const prompt = buildStallStopContinuation(
    { kind: "blocked", reason: "Nothing will stop it.", instruction: "Use the background.", intervention: "stop_run" },
    { ...unboundedSleepCall, toolCallIds: ["older-call", "newest-call"] },
  );
  assert.equal(prompt, "Use the background.");
  const noCommand = buildStallStopContinuation(
    { kind: "blocked", reason: "Nothing will stop it.", instruction: "Use the background.", intervention: "stop_run" },
    { ...unboundedSleepCall, runningTool: { name: "bash", bounded: false }, toolCallIds: [] },
  );
  assert.equal(noCommand, "Use the background.");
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
    sendReject: null,
    sendAttempts: 0,
    evaluationResult: { kind: "blocked", reason: "No evaluator decision configured.", instruction: "Continue the next useful step." },
    // The host's granted stop. A test that wants the coordinator to be able to end a run sets
    // `abortable: true`; the default is a host with no `canAbort` at all, which is every host the
    // wiring has not armed (a chat, a side chat, a subagent run).
    abortable: false,
    abortThrows: null,
    // The two work-threshold stops belong to the wiring, exactly as the run stop does: a task's registry is
    // the extension's, a child's run table is the subagent controller's. A test grants them by name, so a
    // host the wiring has not armed is a host whose watched work the coordinator leaves running.
    stoppableWork: false,
    taskStopRefusal: null,
    childStopRefusal: null,
    // The two work watches read the conversation's own facts: the task manager's report of what is running,
    // and the subagent runs outstanding. Null means "this host grants no read" (a chat, a subagent run, a
    // bridge that is gone) — a conversation with no watch, not a conversation whose work settled.
    backgroundTaskFacts: null,
    subagentFacts: null,
    ...initial,
  };
  const sent = [];
  const steered = [];
  const evaluations = [];
  const aborts = [];
  const workStopped = [];
  const postNotices = [];
  const host = {
    sessionId,
    supervisorOn: () => flags.supervisorOn,
    backgroundTasksRunning: () => flags.backgroundTasksRunning,
    subagentsRunning: () => flags.subagentsRunning,
    canSend: () => flags.canSend,
    sendBlockReason: () => flags.sendBlockReason ?? (flags.canSend ? "ready" : flags.isRunning ? "run-active" : "wrapper-unavailable"),
    isRunning: () => flags.isRunning,
    assistantText: () => flags.assistantText,
    send: (prompt) => {
      flags.sendAttempts += 1;
      if (flags.sendReject) return Promise.reject(new Error(flags.sendReject));
      sent.push(prompt);
    },
    steer: (prompt) => { steered.push(prompt); },
    // A test spy proving that production no longer writes a worker-visible supervisor notice.
    postNotice: (notice) => { postNotices.push(notice); },
    evaluate: async (trigger) => {
      evaluations.push(trigger);
      return flags.evaluationResult;
    },
    // The reader's two work thresholds are fed by the host, so a test moves the work by moving these two
    // reads. They are the wiring's shape: a background read may answer asynchronously, a run-table read is
    // synchronous (`lib/subagent-runtime.ts` keeps its tables in this process).
    backgroundTaskProgress: () => flags.backgroundTaskFacts,
    subagentProgress: () => flags.subagentFacts,
    ...(flags.stoppableWork ? {
      stopBackgroundTask: (taskId) => {
        workStopped.push(["task", taskId]);
        return flags.taskStopRefusal;
      },
      stopSubagent: (subagentSessionId) => {
        workStopped.push(["subagent", subagentSessionId]);
        return flags.childStopRefusal;
      },
    } : {}),
    ...(flags.abortable ? {
      canAbort: () => flags.isRunning,
      abort: (reason) => {
        aborts.push(reason);
        if (flags.abortThrows) throw new Error(flags.abortThrows);
        // A stop that worked ends the run: the conversation is idle, and can take a prompt again only
        // when the test says so (the real wrapper reports its run end and its quiet moment separately).
        flags.isRunning = false;
      },
    } : {}),
  };
  return { host, flags, sent, steered, evaluations, aborts, workStopped, postNotices };
}
test("Test Mode does not append its explanation to the worker transcript", async () => {
  clearAllSupervision();
  const verdict = {
    kind: "blocked",
    reason: "The rehearsal's blocker: the worker asked the reader to choose and nobody answers a test.",
    instruction: "Choose the option that best fits the request and carry on.",
  };
  const rehearsal = conversation("coord-test-standin", { assistantText: SUPERVISOR_BLOCKED_MARKER, evaluationResult: verdict });
  // The stand-in and normal evaluator paths must both leave the worker transcript free of notices.
  const on = environment({ testMode: () => "standin" });
  noteSupervisedRunEnd({ host: rehearsal.host, outcome: "done", backgroundWorkStarted: false }, on.env);
  on.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rehearsal.postNotices.length, 0, "Test Mode does not create a worker-visible explanation");

  const plain = conversation("coord-test-off", { assistantText: SUPERVISOR_BLOCKED_MARKER, evaluationResult: verdict });
  const off = environment();
  noteSupervisedRunEnd({ host: plain.host, outcome: "done", backgroundWorkStarted: false }, off.env);
  off.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(plain.postNotices.length, 0);
});


/** A clock and a log: `fire()` runs the checks the coordinator has scheduled. */
function environment(initial = {}) {
  const scheduled = [];
  const logs = [];
  const env = {
    now: () => 1_000,
    enabled: () => true,
    maxAttempts: () => 3,
    // The coordinator's stop budget is a threshold of its own: a test that never names it gets the
    // shipped default of one ended run per conversation, so the budget is asserted, never assumed.
    maxAborts: () => 1,
    // The watched-work budget is a threshold of its own (a silent task, a child that will not report): the
    // shipped default is two stops per conversation, and a test that wants a refusal names a smaller number.
    maxWorkStops: () => 2,
    // Test Mode is a settings overlay the coordinator reads live, so the fake clock names it too: left out,
    // a test reads this machine's Settings file, and a reader who left Test Mode on would find every
    // work-watch test running on five-second thresholds.
    workWatchMinTickMs: 15_000,
    testMode: () => "off",
    testIntervention: () => "stop",
    testOverrideRefusals: () => false,
    followUpDelayMs: 1_000,
    maxWaitMs: 60_000,
    // The blocked window is the one threshold a reader sets by hand, so the fake clock names it too:
    // left out, the coordinator would read the machine's real Settings file inside a test. The two work
    // thresholds are named for the same reason, and default to off, because a test that is not about them
    // must not arm a watch it never fires.
    blockedWaitMs: 5 * 60_000,
    backgroundTaskNoProgressMs: 0,
    subagentNoReportMs: 0,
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

test("a run that ends with the conversation idle is checked on its own delay", async () => {
  clearAllSupervision();
  const session = conversation("coord-idle");
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.equal(session.sent.length, 0, "the run's end is not the prompt itself: the check waits its delay");
  clock.fire();
  assert.equal(session.sent.length, 1, "the conversation is idle, so it is asked to audit its own work");
  assert.ok(session.sent[0].includes(SUPERVISOR_COMPLETE_MARKER));
  // The owed check is taken back when the send resolves — a send the host refuses leaves it owed,
  // so the clearing is not synchronous with `send` and the test has to wait the settle out.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(supervisionSnapshot()["coord-idle"].owed, false, "nothing is owed once the check lands");
});

test("an unrelated quiet checkpoint does not restart the configured follow-up delay", () => {
  clearAllSupervision();
  const session = conversation("coord-delay-stable");
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  const originalTimer = clock.scheduled[0];
  noteSupervisedConversationQuiet("coord-delay-stable", clock.env);
  assert.equal(clock.scheduled.length, 1, "the quiet checkpoint leaves the original timer in place");
  assert.equal(originalTimer.cancelled, false, "the 200-second delay is not restarted by a redundant quiet event");
  clock.fire();
  assert.equal(session.sent.length, 1);
});

test("a due check waits for the active run's quiet event instead of polling every five seconds", () => {
  clearAllSupervision();
  const session = conversation("coord-wait-running", { canSend: false, isRunning: true });
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 0);
  assert.equal(clock.scheduled.filter((timer) => !timer.cancelled).length, 1);
  const fallback = clock.scheduled.find((timer) => !timer.cancelled);
  assert.equal(fallback.delayMs, clock.env.maxWaitMs, "one max-wait safety timer replaces the five-second retry loop");
  assert.ok(clock.logs.some((line) => line.includes("(run-active)")));
  session.flags.isRunning = false;
  session.flags.canSend = true;
  noteSupervisedConversationQuiet("coord-wait-running", clock.env);
  assert.equal(session.sent.length, 1, "the quiet lifecycle event delivers immediately");
  assert.ok(fallback.cancelled);
});

test("an awaiting-input dialog is named and waits for its resolution checkpoint", () => {
  clearAllSupervision();
  const session = conversation("coord-wait-input", { canSend: false, isRunning: true, sendBlockReason: "awaiting-input" });
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 0);
  assert.ok(clock.logs.some((line) => line.includes("(awaiting-input)")));
  assert.equal(clock.scheduled.filter((timer) => !timer.cancelled).length, 1);
  session.flags.isRunning = false;
  session.flags.canSend = true;
  session.flags.sendBlockReason = "ready";
  noteSupervisedConversationQuiet("coord-wait-input", clock.env);
  assert.equal(session.sent.length, 1, "the run settlement is the delivery checkpoint");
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
  assert.equal(clock.scheduled.filter((timer) => !timer.cancelled).length, 1, "the extension's frame cancels the work deadline and schedules the owed check");
  clock.fire();
  assert.equal(session.sent.length, 1, "with every task settled, the conversation is supervised");
});

test("a run that started background work is supervised when the tasks settle, not at its own end", () => {
  clearAllSupervision();
  const session = conversation("coord-bg-started");
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: true }, clock.env);
  assert.ok(clock.logs.some((line) => line.includes("coord-bg") && line.includes("started background work, the check waits for it")),
    `the deferral is auditable: the log says the work is what the check waits for: ${JSON.stringify(clock.logs)}`);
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

test("active background work keeps one maximum-wait deadline and does not poll every five seconds", () => {
  clearAllSupervision();
  const session = conversation("coord-bg-no-poll", { backgroundTasksRunning: 1 });
  let now = 1_000;
  const clock = environment({ now: () => now, maxWaitMs: 60_000 });
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);

  const deadline = clock.scheduled.find((timer) => !timer.cancelled);
  assert.ok(deadline, "the owed check has one safety deadline while the task is active");
  assert.equal(deadline.delayMs, 60_000, "the deadline is the remaining maximum wait, not a five-second retry");

  for (let i = 0; i < 4; i += 1) {
    now += 5_000;
    noteSupervisedConversationQuiet("coord-bg-no-poll", clock.env);
  }
  assert.equal(deadline.cancelled, false, "quiet checkpoints do not replace the one deadline");
  assert.equal(clock.scheduled.filter((timer) => !timer.cancelled).length, 1,
    "repeated observations of the same active task do not create retry timers");
  assert.equal(session.sent.length, 0);

  session.flags.backgroundTasksRunning = 0;
  noteSupervisedBackgroundTasks("coord-bg-no-poll", 0, clock.env);
  assert.equal(deadline.cancelled, true, "task settlement cancels the maximum-wait deadline");
  assert.equal(clock.scheduled.filter((timer) => !timer.cancelled).length, 1,
    "the ordinary configured follow-up delay now owns the next decision");
  assert.equal(clock.scheduled.find((timer) => !timer.cancelled).delayMs, clock.env.followUpDelayMs);
});

test("a ready check waiting on a background task expires once at maxWaitMs", () => {
  clearAllSupervision();
  const session = conversation("coord-bg-expiry");
  let now = 1_000;
  const clock = environment({ now: () => now, maxWaitMs: 60_000 });
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);

  session.flags.backgroundTasksRunning = 1;
  clock.fire(); // the configured follow-up delay expires; the task still owns the conversation.
  assert.equal(session.sent.length, 0);
  const deadline = clock.scheduled.find((timer) => !timer.cancelled);
  assert.ok(deadline);
  assert.equal(deadline.delayMs, 60_000, "a ready check waits on the remaining maximum-wait deadline");

  for (let i = 0; i < 3; i += 1) {
    now += 5_000;
    noteSupervisedConversationQuiet("coord-bg-expiry", clock.env);
  }
  assert.equal(deadline.cancelled, false);
  assert.equal(clock.scheduled.filter((timer) => !timer.cancelled).length, 1);

  now = 61_000;
  deadline.cancelled = true;
  deadline.run();
  assert.equal(session.sent.length, 0, "an active task is never prompted merely because the deadline fired");
  assert.equal(supervisionSnapshot()["coord-bg-expiry"].owed, false,
    "the owed check is expired at maxWaitMs instead of being retried indefinitely");
  assert.equal(clock.scheduled.filter((timer) => !timer.cancelled).length, 0);
  assert.equal(clock.logs.filter((line) => line.includes("wait for the conversation to finish ran out")).length, 1);
});

test("active subagents also wait on one deadline and settle through their lifecycle event", () => {
  clearAllSupervision();
  const session = conversation("coord-subagent-no-poll", { subagentsRunning: true });
  let now = 1_000;
  const clock = environment({ now: () => now, maxWaitMs: 60_000 });
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);

  const deadline = clock.scheduled.find((timer) => !timer.cancelled);
  assert.ok(deadline);
  assert.equal(deadline.delayMs, 60_000);
  now += 10_000;
  noteSupervisedConversationQuiet("coord-subagent-no-poll", clock.env);
  assert.equal(deadline.cancelled, false);
  assert.equal(clock.scheduled.filter((timer) => !timer.cancelled).length, 1);

  session.flags.subagentsRunning = false;
  noteSupervisedConversationQuiet("coord-subagent-no-poll", clock.env);
  assert.equal(deadline.cancelled, true, "the quiet event that observes no remaining subagents cancels the deadline");
  assert.equal(clock.scheduled.filter((timer) => !timer.cancelled).length, 1);
  assert.equal(clock.scheduled.find((timer) => !timer.cancelled).delayMs, clock.env.followUpDelayMs);
});

test("a check that finds the conversation busy is delivered at the next quiet event without restarting its delay", () => {
  clearAllSupervision();
  const session = conversation("coord-busy");
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  // A new prompt arrives in the pause before the check.
  session.flags.canSend = false;
  clock.fire();
  assert.equal(session.sent.length, 0);
  assert.equal(supervisionSnapshot(1_000)["coord-busy"].owed, true, "the due check remains owed while the worker is busy");
  assert.ok(clock.scheduled.some((timer) => !timer.cancelled && timer.delayMs === clock.env.maxWaitMs),
    "one max-wait fallback is armed in case the quiet event is missed");
  session.flags.canSend = true;
  noteSupervisedConversationQuiet("coord-busy", clock.env);
  assert.equal(session.sent.length, 1, "the already-due check is delivered immediately without another full follow-up delay");
  return new Promise((resolve) => setImmediate(resolve)).then(() => {
    assert.equal(session.sent.length, 1, "the next quiet moment delivers the already-due check");
    assert.equal(supervisionSnapshot(1_000)["coord-busy"].owed, false);
  });
});

test("a due follow-up uses the replacement host after a session wrapper is reopened", async () => {
  clearAllSupervision();
  const original = conversation("coord-rebound");
  const replacement = conversation("coord-rebound");
  const clock = environment();
  noteSupervisedRunEnd({ host: original.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  registerSupervisedHost(replacement.host, clock.env);
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(original.sent.length, 0, "the timer does not send through the stale wrapper it captured");
  assert.equal(replacement.sent.length, 1, "the currently registered wrapper receives the check");
});

test("a rejected asynchronous follow-up send stays owed and retries", async () => {
  clearAllSupervision();
  const session = conversation("coord-send-retry", { sendReject: "wrapper is temporarily unavailable" });
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.flags.sendAttempts, 1, "the first asynchronous send was attempted");
  assert.equal(session.sent.length, 0, "a rejected send is not reported as delivered");
  assert.equal(supervisionSnapshot(1_000)["coord-send-retry"].owed, true, "the check remains owed");
  assert.ok(clock.scheduled.some((timer) => !timer.cancelled && timer.delayMs === 5_000),
    "a bounded retry is scheduled after the rejection");
  session.flags.sendReject = null;
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.flags.sendAttempts, 2);
  assert.equal(session.sent.length, 1, "the retry delivers the original check");
  assert.match(session.sent[0], /This is automatic recovery attempt 1 of 3\./,
    "the retry re-sends the number the rejected send handed back");
  assert.equal(supervisionSnapshot(1_000)["coord-send-retry"].owed, false);
});

test("the first delivered recovery prompt is attempt 1, after any number of judged run-ends", () => {
  clearAllSupervision();
  const session = conversation("coord-first-attempt");
  const clock = environment();
  // Three worker runs end without a marker, each superseding the previous not-yet-due check — what
  // a subagent's report runs and a background task's wake do in a real worker session. The old
  // counter burned an attempt per judged run-end and per supersede, so the first prompt the
  // conversation ever received read "attempt 4 of 8".
  for (let i = 0; i < 3; i += 1) {
    noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  }
  clock.fire();
  assert.equal(session.sent.length, 1);
  assert.match(session.sent[0], /This is automatic recovery attempt 1 of 3\./,
    "the first prompt the conversation receives is numbered 1, not the count of judged run-ends");
});

test("delivered recoveries count up: the second delivered prompt is attempt 2", async () => {
  clearAllSupervision();
  const session = conversation("coord-attempt-count");
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 1);
  assert.match(session.sent[0], /This is automatic recovery attempt 1 of 3\./);
  // The send's settlement runs on a microtask; let it close before the recovery turn ends.
  await new Promise((resolve) => setImmediate(resolve));
  // The recovery turn ends with no marker: the next check owes, and its prompt is number 2.
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 2);
  assert.match(session.sent[1], /This is automatic recovery attempt 2 of 3\./);
  await new Promise((resolve) => setImmediate(resolve));
});

test("the worker's follow-up turn can create the next scheduled supervision check", async () => {
  clearAllSupervision();
  const session = conversation("coord-follow-up-turn");
  const clock = environment();
  let finishSend;
  session.host.send = (prompt) => {
    session.sent.push(prompt);
    return new Promise((resolve) => { finishSend = resolve; });
  };
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 1, "the first follow-up is sent");
  // The worker's follow-up itself finishes another turn while host.send() is still pending.
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  noteSupervisedConversationQuiet("coord-follow-up-turn", clock.env);
  assert.equal(clock.scheduled.filter((timer) => !timer.cancelled).length, 0,
    "the run-end callbacks do not race the pending delivery");
  finishSend();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(clock.scheduled.filter((timer) => !timer.cancelled).length, 1,
    "once the host's send promise settles, the new turn's owed check is scheduled");
});

test("a due follow-up has one max-wait fallback rather than a recurring retry loop", async () => {
  clearAllSupervision();
  let now = 1_000;
  const session = conversation("coord-no-quiet", { canSend: false });
  const clock = environment({ now: () => now });
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  // The first delay expires while the session cannot accept a prompt.
  clock.fire();
  assert.equal(session.sent.length, 0);
  assert.equal(supervisionSnapshot(now)["coord-no-quiet"].owed, true);
  const fallback = clock.scheduled.find((timer) => !timer.cancelled);
  assert.equal(fallback.delayMs, clock.env.maxWaitMs,
    "the fallback is bounded by the episode's remaining max-wait, not a five-second polling cadence");
  // If the wrapper becomes sendable but its lifecycle notification is missed, the single fallback
  // gets one last chance before the owed episode expires.
  session.flags.canSend = true;
  now += clock.env.maxWaitMs - 1;
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.sent.length, 1, "the fallback can recover a missed quiet notification");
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

test("a closed conversation is asked for nothing, and its scheduled check outlives the wrapper until reopened", () => {
  clearAllSupervision();
  const session = conversation("coord-released");
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.ok("coord-released" in supervisionSnapshot());
  // The reader leaves the page mid-delay: the wrapper is gone, so the conversation cannot take a prompt.
  session.flags.canSend = false;
  assert.equal(releaseSupervisedSession("coord-released"), true);
  assert.equal(clock.scheduled[0].cancelled, false, "the scheduled check outlives the release: it re-arms the owed check when it fires");
  clock.fire();
  assert.equal(session.sent.length, 0, "a closed conversation is asked for nothing");
  // A conversation with nothing owed and nothing scheduled is released outright: no entry outlives the wrapper.
  const idle = conversation("coord-released-idle");
  registerSupervisedHost(idle.host, clock.env);
  assert.equal(releaseSupervisedSession("coord-released-idle"), true);
  assert.equal("coord-released-idle" in supervisionSnapshot(), false);
});

test("a finished run's owed check outlives the released wrapper, and the reopened conversation reclaims it", () => {
  clearAllSupervision();
  // The report this pins: a session finished while the reader was away from its page; the release took
  // the entry with it; the reader came back and the supervisor never came out — the reopened conversation
  // owed nothing and no checkpoint would ever ask again.
  const session = conversation("coord-released-owed", { assistantText: "Done, with no marker." });
  const clock = environment();
  session.flags.canSend = false; // the conversation is running: the run's end owes the check and keeps it
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  session.flags.canSend = true;
  noteSupervisedConversationQuiet(session.host.sessionId, clock.env);
  assert.equal(clock.scheduled.length, 1, "the run's end owes a check on its delay");
  // The reader leaves the page before the delay ends: the release keeps the owed check and its timer.
  session.flags.canSend = false;
  assert.equal(releaseSupervisedSession("coord-released-owed"), true);
  assert.ok("coord-released-owed" in supervisionSnapshot(), "the owed check outlives the released wrapper");
  clock.fire();
  assert.equal(session.sent.length, 0, "nothing reaches a conversation whose wrapper is gone");
  // The reader comes back: the reopened conversation is the checkpoint that reclaims what remains owed.
  session.flags.canSend = true;
  registerSupervisedHost(session.host, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 1, "the reopened conversation is asked — the supervisor came out");
  assert.ok(session.sent[0].includes(SUPERVISOR_COMPLETE_MARKER));
});

test("a due run-end check revives the closed conversation and sends the follow-up on schedule", async () => {
  clearAllSupervision();
  // The report this pins: a run ended at 20:29 with the 60-second "Worker finishes a turn" delay; the
  // reader left the page, the release took the wrapper, and the follow-up was delivered at 20:44 — the
  // instant of their click, fifteen minutes late and tied to the gesture. A due check now re-opens the
  // conversation in the runtime process and sends on the tick, with no page open.
  const session = conversation("coord-revive-on-time", { assistantText: "Done, with no marker." });
  const clock = environment({ followUpDelayMs: 60_000 });
  let reviveCalls = 0;
  session.host.revive = async () => {
    reviveCalls += 1;
    // Mirror the real start's side effect: the wrapper is alive, and the start registers its host, and
    // that registration is the checkpoint that delivers (startRpcSession in lib/rpc-manager.ts).
    session.flags.canSend = true;
    registerSupervisedHost(session.host, clock.env);
    return true;
  };
  session.flags.canSend = false; // the conversation is running: the run's end owes the check and keeps it
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.equal(clock.scheduled[0].delayMs, 60_000, "the check is armed on the reader's 60s threshold");
  assert.equal(reviveCalls, 0, "the run's end does not revive: the check is not due yet");
  // The reader leaves the page mid-delay: the wrapper is gone, the owed check and its 60s timer survive.
  assert.equal(releaseSupervisedSession("coord-revive-on-time"), true);
  assert.ok("coord-revive-on-time" in supervisionSnapshot(), "the owed check outlives the released wrapper");
  // The 60s tick falls due at 20:30, with no page open.
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reviveCalls, 1, "the due check finds the conversation closed and re-opens it");
  assert.equal(session.sent.length, 1, "the follow-up went out on schedule — the reader's click is not the checkpoint");
  assert.ok(session.sent[0].includes(SUPERVISOR_COMPLETE_MARKER));
  assert.ok(clock.logs.some((line) => line.includes("the conversation was re-opened to send the follow-up")),
    `the wake is named in the log: ${JSON.stringify(clock.logs)}`);
});

test("a refused revive keeps the reopen-reclaim rule without a recurring retry", async () => {
  clearAllSupervision();
  const session = conversation("coord-revive-refused", { assistantText: "Done, with no marker." });
  const clock = environment({ followUpDelayMs: 60_000 });
  let reviveCalls = 0;
  session.host.revive = async () => {
    reviveCalls += 1;
    return false; // the wiring refuses the start — no file, no project, a start that will not run
  };
  session.flags.canSend = false;
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.equal(releaseSupervisedSession("coord-revive-refused"), true);
  clock.fire(); // the 60s tick: revive attempted and refused; only the max-wait fallback remains
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.sent.length, 0, "nothing is sent to a conversation that stayed closed");
  assert.ok("coord-revive-refused" in supervisionSnapshot(), "the owed check survives the refusal");
  assert.ok(clock.logs.some((line) => line.includes("re-opening it was refused")),
    `the refusal is named: ${JSON.stringify(clock.logs)}`);
  assert.ok(clock.scheduled.some((timer) => !timer.cancelled && timer.delayMs === clock.env.maxWaitMs),
    "the refused start is not polled every five seconds; the owed check has one bounded fallback");
  clock.fire(); // the fallback cannot re-attempt a refused revive
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reviveCalls, 1, "one revive attempt per owed episode: the retry never hammers a refused start");
  // The reader opens the conversation: the reopen is the checkpoint that reclaims what remains owed.
  session.flags.canSend = true;
  registerSupervisedHost(session.host, clock.env);
  assert.equal(session.sent.length, 1, "the reopened conversation is asked, refusal and all");
  assert.ok(session.sent[0].includes(SUPERVISOR_COMPLETE_MARKER));
});

test("revive is not attempted before the check is due, with the switch off, or by an evaluator", async () => {
  clearAllSupervision();
  const clock = environment({ followUpDelayMs: 60_000 });

  // Not due: the run's end arms the delay; the closed conversation is not woken for a check the reader's
  // threshold has not made due.
  const early = conversation("coord-revive-not-due", { assistantText: "Done, with no marker." });
  let earlyCalls = 0;
  early.host.revive = async () => { earlyCalls += 1; return true; };
  early.flags.canSend = false;
  noteSupervisedRunEnd({ host: early.host, outcome: "done", backgroundWorkStarted: false }, clock.env);
  assert.equal(earlyCalls, 0, "a not-yet-due check never revives");

  // Switch off: the existing cancel path runs; the coordinator does not wake a conversation the reader
  // switched off.
  const off = conversation("coord-revive-off", { supervisorOn: false });
  let offCalls = 0;
  off.host.revive = async () => { offCalls += 1; return true; };
  off.flags.canSend = false;
  const offClock = environment();
  noteSupervisedRunEnd({ host: off.host, outcome: "done", backgroundWorkStarted: false }, offClock.env);
  offClock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(offCalls, 0, "the switch off takes the check back; it does not wake the conversation");

  // Evaluator: a worker's due check must never re-open the judge that inspects it.
  const evaluator = conversation("coord-revive-evaluator", { assistantText: "Done, with no marker." });
  evaluator.host.internalRole = "supervisor-evaluator";
  let evaluatorCalls = 0;
  evaluator.host.revive = async () => { evaluatorCalls += 1; return true; };
  evaluator.flags.canSend = false;
  const evalClock = environment();
  noteSupervisedRunEnd({ host: evaluator.host, outcome: "done", backgroundWorkStarted: false }, evalClock.env);
  evalClock.fire(); // due, closed, revive-capable host — the role is what refuses
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(evaluatorCalls, 0, "the coordinator never re-opens an evaluator conversation");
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

  // The stop. The authority to end a run is the evaluator's confirmed blocker carrying its own next step
  // (gated in `lib/agent-supervisor.ts` `stopStalledRun`); what the wiring grants is the **ability**, which
  // is a live run in a wrapper that is not closing. What the wiring must never acquire is the reader's Stop
  // side effects: those pause the composer queue, recall parked prompts into the reader's composer and
  // force the wrapper's teardown, which is a supervisor acting as the user. Pinning the shape here is the
  // whole defence against the narrow method quietly growing back into the Stop path.
  assert.match(rpcManager, /isSupervisorAbortable\(\): boolean[\s\S]*?this\._alive && !this\.closing && this\.isRunning\(\)/,
    "the stop is offered for every run in flight, not only for a call the app can prove is boundless");
  assert.ok(!/isSupervisorAbortable\(\): boolean[\s\S]{0,200}stallUnboundedCommand/.test(rpcManager),
    "and the app's own guess about the command is no longer the gate on the judge's verdict");
  assert.match(rpcManager, /this\.stallUnboundedCommand = watch\.unboundedCommand === true/,
    "the liveness watchdog keeps its own unbounded-command fact, recorded at the notice it justified");
  assert.match(rpcManager, /async abortRunForSupervisor\(reason: string\)[\s\S]*?if \(!this\.isRunning\(\)\) throw new Error\("the run is not in flight"\)/,
    "a stop asked for a finished run is rejected, so the coordinator never reports a stop it did not make");
  assert.match(rpcManager, /canAbort: \(\) => supervisorWrapper !== null[\s\S]*?isSupervisorAbortable\(\)/,
    "the host grants the stop from the wrapper's live state");
  assert.match(rpcManager, /abort: \(reason\) => supervisorWrapper\?\.abortRunForSupervisor\(reason\)/,
    "and the host's abort is the narrow method, never the reader's Stop command");
  assert.match(rpcManager, /async abortRunForSupervisor\(reason: string\)[\s\S]*?await this\.withFinalIdleReset\(\(\) => this\.inner\.abort\(\)\)/,
    "the run is ended through the SDK's own abort, so its agent_end and agent_settled close it");
  const narrowAbort = rpcManager.slice(rpcManager.indexOf("async abortRunForSupervisor"), rpcManager.indexOf("async abortRunForSupervisor") + 2_400);
  assert.ok(!narrowAbort.includes("forceShutdownOnIdle"), "a supervisor stop never arms the wrapper's forced teardown");
  assert.ok(!narrowAbort.includes("recallParkedPrompts"), "and never recalls the reader's queued prompts to their composer");
  assert.ok(!narrowAbort.includes("composerQueue.pause"), "nor pauses the composer's queue");
  assert.match(rpcManager, /toolCallIds: watch\.toolCallIds/, "the stall report carries the call ids a stop names");
  const evaluatorPrompt = readFileSync(new URL("./supervisor-evaluator-prompt.ts", import.meta.url), "utf8");
  assert.match(evaluatorPrompt, /Use intervention=\\"stop_run\\" only when a stalled worker execution must be ended before the instruction can be delivered\./,
    "the evaluator is told the recommendation exists, and that it is only a recommendation");
  assert.match(readFileSync(new URL("./agent-supervisor.ts", import.meta.url), "utf8"), /is a recommendation the coordinator may refuse/,
    "and the coordinator, not the judge, owns the stop");

  // The evaluator's answer is read at the end of the evaluator's run, and the wiring is what makes that
  // true: `send()` resolves at admission, so the protocol that reads the transcript is armed on the
  // wrapper's own settle report, and the brief is a prompt — a steer into an inspection in flight would
  // hand the coordinator that inspection's verdict, written for a trigger that is not the one in front of it.
  const evaluation = rpcManager.slice(rpcManager.indexOf("return await runSupervisorEvaluationTurn("));
  assert.match(evaluation, /sendPrompt: \(message: string\) => judge\.send\(\{ type: "prompt", message \}\)/,
    "the brief goes in as a fresh turn of the evaluator's own session");
  assert.match(evaluation, /runSettles: \(\) => armSupervisorEvaluatorSettle\(judge\.sessionId, workerSessionId\)/,
    "and the coordinator waits on that turn's settle report");
  assert.ok(!/type: evaluator\.isRunning\(\) \? "steer" : "prompt"/.test(rpcManager),
    "the brief is never steered into an inspection the evaluator is inside");
  assert.match(rpcManager, /closeEvaluatorWrapper\(evaluator, workerSessionId\)/,
    "the one-shot evaluator fork is closed in its finally block");
  assert.match(rpcManager, /closeEvaluatorWrapper[\s\S]*?noteSupervisorEvaluatorSettleArms\(session\.sessionId\)/,
    "a closed evaluator answers nothing, so no protocol is left waiting on it");
  assert.ok(!/SUPERVISOR_BLOCKED_DEFAULT_INSTRUCTION/.test(rpcManager),
    "a failed evaluation is no verdict: the coordinator keeps no sentence of its own to send in the evaluator's place");

  // The evaluator's explanation is visible in its own session. The coordinator must not copy it
  // into the worker's transcript, either as a custom message or as a file-level notice.
  assert.ok(!/supervisorNoticeMessage|appendSupervisorNoticeToFile|postNotice:/.test(rpcManager),
    "the worker-notice write path is removed entirely");
});

// ---------------------------------------------------------------------------
// The reader's two work thresholds (Settings › Supervisor):
//
//   - "No progress during a Background Task": the conversation is waiting on work the extension's task
//     manager runs, and the only progress evidence is that state changing — which tasks run, and how many
//     bytes of output they have written. A task that keeps publishing is working, however long it takes.
//   - "No report from a Subagent": the clock runs from the child's dispatch to the report reaching the
//     worker, and past the child's own end when the worker never took its result.
//
// Both open the evaluator, and neither ends anything: a task and a child belong to the worker.
// ---------------------------------------------------------------------------

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A running background task, aged `ageMs` with `bytes` of output, as the task manager reports it. */
function bgFacts(overrides = {}) {
  const observedAt = Date.now();
  return {
    running: 1,
    observedAt,
    oldestStartAt: observedAt - 400_000,
    bytesWritten: 120,
    taskIds: ["task-1"],
    task: {
      id: "task-1",
      name: "build",
      command: "npm run build",
      status: "running",
      isAgent: false,
      timeoutSeconds: null,
    },
    ...overrides,
  };
}

/** The runs outstanding under a conversation, as `lib/subagent-runtime.ts` reports them. */
function subagentFacts(overrides = {}) {
  const observedAt = Date.now();
  return {
    pending: 1,
    observedAt,
    oldestStartAt: observedAt - 400_000,
    reportPending: false,
    signature: "child-1:running:" + String(observedAt - 400_000),
    subagentSessionId: "child-1",
    profile: "explore",
    description: "read the repository",
    ...overrides,
  };
}

test("a stale async background-task observation cannot overwrite a newer sequence", async () => {
  clearAllSupervision();
  const session = conversation("bg-stale-observation");
  let resolveRead;
  session.host.backgroundTaskProgress = () => new Promise((resolve) => { resolveRead = resolve; });
  const clock = environment({ backgroundTaskNoProgressMs: 300_000, workWatchMinTickMs: 1_000 });
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  const first = bgFacts({ bytesWritten: 120 });
  noteSupervisedBackgroundTaskProgress("bg-stale-observation", first, clock.env);
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof resolveRead, "function");
  const newer = bgFacts({ bytesWritten: 240 });
  noteSupervisedBackgroundTaskProgress("bg-stale-observation", newer, clock.env);
  const activeTimer = clock.scheduled.find((timer) => !timer.cancelled);
  resolveRead(first);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(clock.scheduled.filter((timer) => !timer.cancelled).length, 1);
  assert.equal(activeTimer.cancelled, false);
  assert.equal(session.evaluations.length, 0);
});

test("a background task silent past the reader's threshold opens the evaluator and names the task", async () => {
  clearAllSupervision();
  const session = conversation("bg-stall");
  let now = 1_000;
  const clock = environment({ backgroundTaskNoProgressMs: 300_000, now: () => now });
  // Registration arms no watch of its own: on a machine whose Settings set a background-task threshold,
  // the default env would arm a second watch on the real clock and answer the escalation with its own
  // arithmetic. The test owns the window, so the test arms it.
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  session.flags.backgroundTaskFacts = bgFacts();
  noteSupervisedBackgroundTaskProgress("bg-stall", session.flags.backgroundTaskFacts, clock.env);
  assert.equal(clock.scheduled.length, 1, "the threshold is armed as a timer, not polled");
  assert.equal(clock.scheduled[0].delayMs, 300_000, "the timer is the whole window, since the task has said nothing since the observation");
  assert.equal(session.evaluations.length, 0, "a task inside the window is nobody's business");
  now = 1_000 + 300_001;
  clock.fire();
  await tick();
  assert.equal(session.evaluations.length, 1, "the window ran out over the same silence, so the evaluator is opened");
  const trigger = session.evaluations[0];
  assert.equal(trigger.kind, "background_task");
  assert.equal(trigger.taskId, "task-1");
  assert.equal(trigger.taskName, "build");
  assert.equal(trigger.runningTasks, 1);
  assert.ok(trigger.noProgressMs >= 300_000, `the silence the trigger names: ${String(trigger.noProgressMs)}`);
  assert.ok(trigger.runningMs >= 400_000, `the task's own age is the larger clock: ${String(trigger.runningMs)}`);
  assert.ok(clock.logs.some((line) => line.includes("bg-stall") && line.includes("no progress from the background task `build`")),
    `the log names what the threshold saw: ${JSON.stringify(clock.logs)}`);
});

test("a background task that keeps writing is working, and the clock restarts under it", async () => {
  clearAllSupervision();
  const session = conversation("bg-progress");
  let now = 1_000;
  const clock = environment({ backgroundTaskNoProgressMs: 300_000, now: () => now });
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  session.flags.backgroundTaskFacts = bgFacts();
  noteSupervisedBackgroundTaskProgress("bg-progress", session.flags.backgroundTaskFacts, clock.env);
  // The task is past the reader's window in age, and the tick reads more output in it: length is not a hang.
  session.flags.backgroundTaskFacts = bgFacts({ bytesWritten: 900_000 });
  now = 1_000 + 300_001;
  clock.fire();
  await tick();
  assert.equal(session.evaluations.length, 0, "a task that published is not a stalled task");
  const snapshot = supervisionSnapshot(now)["bg-progress"];
  assert.equal(snapshot.backgroundTaskSilenceMs, 0, "the silence is measured from the last evidence of movement");
  assert.equal(snapshot.backgroundTaskEscalated, false);
});

test("unchanged work is monitored again after each evaluator cycle", async () => {
  clearAllSupervision();
  const session = conversation("bg-recurring");
  let now = 1_000;
  const clock = environment({ backgroundTaskNoProgressMs: 300_000, now: () => now });
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  session.flags.backgroundTaskFacts = bgFacts();
  noteSupervisedBackgroundTaskProgress("bg-recurring", session.flags.backgroundTaskFacts, clock.env);
  now = 1_000 + 300_001;
  clock.fire();
  await tick();
  assert.equal(session.evaluations.length, 1);
  assert.equal(supervisionSnapshot(now)["bg-recurring"].backgroundTaskEscalated, false,
    "CONTINUE/BLOCKED completion starts a fresh monitoring window");
  now += 300_001;
  clock.fire();
  await tick();
  assert.equal(session.evaluations.length, 2,
    "unchanged work is evaluated again after another full silence interval, not forgotten after its first escalation");
});

test("the threshold at 0 arms no background-task watch at all", () => {
  clearAllSupervision();
  const session = conversation("bg-off");
  const clock = environment({ backgroundTaskNoProgressMs: 0 });
  registerSupervisedHost(session.host);
  noteSupervisedBackgroundTaskProgress("bg-off", bgFacts(), clock.env);
  assert.equal(clock.scheduled.length, 0);
  assert.equal(supervisionSnapshot(1_000)["bg-off"].backgroundTaskSilenceMs, null);
});

test("the background tasks settling takes the watch back, timer and all", async () => {
  clearAllSupervision();
  const session = conversation("bg-settled");
  let now = 1_000;
  const clock = environment({ backgroundTaskNoProgressMs: 300_000, now: () => now });
  // Registration arms no watch of its own: on a machine whose Settings set a background-task
  // threshold, the default env would arm a second watch on the real clock. The test owns the window.
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  noteSupervisedBackgroundTaskProgress("bg-settled", bgFacts(), clock.env);
  const timer = clock.scheduled[0];
  // The extension says nothing of this conversation is running. A timer left armed for work that ended is an
  // evaluator opened over a conversation waiting on nothing.
  session.flags.backgroundTaskFacts = null;
  noteSupervisedBackgroundTaskProgress("bg-settled", bgFacts({ running: 0, taskIds: [], task: null }), clock.env);
  assert.equal(timer.cancelled, true, "the frame that says nothing is running takes the timer back");
  assert.equal(supervisionSnapshot(now)["bg-settled"].backgroundTaskSilenceMs, null);
  now = 1_000 + 400_000;
  clock.fire();
  await tick();
  assert.equal(session.evaluations.length, 0);
});

test("a parent waiting inside an Agent call stays silent while the subagent clock escalates the silent child", async () => {
  clearAllSupervision();
  const session = conversation("subagent-parent-stall-silent");
  let now = 1_000;
  const clock = environment({ subagentNoReportMs: 300_000, now: () => now });
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });

  session.flags.subagentFacts = subagentFacts({ reportPending: false });
  noteSupervisedSubagentProgress("subagent-parent-stall-silent", clock.env);
  assert.equal(clock.scheduled.length, 1, "the child owns its independent no-report clock");

  session.flags.isRunning = true;
  noteSupervisedStall("subagent-parent-stall-silent", {
    phase: "tool",
    noProgressMs: 300_001,
    waitingForMcp: false,
    runningTool: { name: "Agent", bounded: undefined },
    toolCallIds: ["agent-call-1"],
    unboundedCommand: false,
  }, clock.env);
  await tick();
  assert.equal(session.evaluations.length, 0, "the parent Agent call never opens a competing stalled evaluator");

  now = 1_000 + 300_001;
  clock.fire();
  await tick();
  assert.equal(session.evaluations.length, 1, "the child's own threshold still opens the evaluator");
  assert.equal(session.evaluations[0].kind, "subagent_silent");
  assert.equal(session.evaluations[0].phase, "running", "a still-running child is escalated as the silent-child case");
});

test("a subagent that sends no report back opens the evaluator, and its phase names the wait", async () => {
  clearAllSupervision();
  const session = conversation("sub-silent");
  let now = 1_000;
  const clock = environment({ subagentNoReportMs: 300_000, now: () => now });
  registerSupervisedHost(session.host);
  // The child finished and the worker never took its result: a report that exists and a worker that is not
  // coming to get it, which is the case the threshold is most useful for.
  session.flags.subagentFacts = subagentFacts({ reportPending: true, signature: "child-1:123:1" });
  noteSupervisedSubagentProgress("sub-silent", clock.env);
  assert.equal(clock.scheduled.length, 1);
  now = 1_000 + 300_001;
  clock.fire();
  await tick();
  assert.equal(session.evaluations.length, 1);
  const trigger = session.evaluations[0];
  assert.equal(trigger.kind, "subagent_silent");
  assert.equal(trigger.phase, "report_pending");
  assert.equal(trigger.profile, "explore");
  assert.equal(trigger.subagentSessionId, "child-1");
  assert.ok(trigger.waitingMs >= 400_000, `the clock is the run's age: ${String(trigger.waitingMs)}`);
  assert.ok(clock.logs.some((line) => line.includes("no report from subagent `explore`")),
    `the log names the child: ${JSON.stringify(clock.logs)}`);
});

test("concurrent subagents keep independent no-report clocks", async () => {
  clearAllSupervision();
  const session = conversation("subagent-independent-clocks");
  let now = 1_000;
  const clock = environment({ subagentNoReportMs: 300_000, now: () => now });
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  const run = (subagentSessionId, startAt) => ({
    subagentSessionId,
    startAt,
    waitingMs: Math.max(0, now - startAt),
    reportPending: false,
    profile: subagentSessionId,
    description: null,
  });
  const facts = (runs) => ({
    runs,
    pending: runs.length,
    observedAt: now,
    oldestStartAt: Math.min(...runs.map((row) => row.startAt)),
    reportPending: false,
    signature: runs.map((row) => row.subagentSessionId).sort().join("|"),
    subagentSessionId: runs[0].subagentSessionId,
    profile: runs[0].profile,
    description: null,
  });
  session.flags.subagentFacts = facts([run("child-a", now)]);
  noteSupervisedSubagentProgress("subagent-independent-clocks", clock.env);
  now = 6_000;
  session.flags.subagentFacts = facts([run("child-a", 1_000), run("child-b", now)]);
  noteSupervisedSubagentProgress("subagent-independent-clocks", clock.env);
  const active = clock.scheduled.filter((timer) => !timer.cancelled);
  assert.deepEqual(active.map((timer) => timer.delayMs).sort((a, b) => a - b), [295_000, 300_000],
    "the second child starts a fresh clock instead of inheriting the oldest child's elapsed time");

  now = 301_000;
  const firstChildTimer = clock.scheduled.find((timer) => !timer.cancelled && timer.delayMs === 295_000);
  assert.ok(firstChildTimer);
  firstChildTimer.run();
  await tick();
  assert.equal(session.evaluations.length, 1);
  assert.equal(session.evaluations[0].subagentSessionId, "child-a",
    "only the child whose own ten-minute window elapsed is escalated");

  now = 306_000;
  clock.fire();
  await tick();
  assert.equal(session.evaluations.length, 2);
  assert.equal(session.evaluations[1].subagentSessionId, "child-b",
    "the later child escalates on its own deadline, independently of the first evaluator cycle");
});

test("a report that lands takes the subagent watch back before its window runs out", async () => {
  clearAllSupervision();
  const session = conversation("sub-landed");
  let now = 1_000;
  const clock = environment({ subagentNoReportMs: 300_000, now: () => now });
  registerSupervisedHost(session.host);
  session.flags.subagentFacts = subagentFacts();
  noteSupervisedSubagentProgress("sub-landed", clock.env);
  const timer = clock.scheduled[0];
  session.flags.subagentFacts = null;
  // The checkpoint the report lands at is the checkpoint that must clear the watch: the run it starts, and the
  // quiet moment after it, both re-read the run tables.
  noteSupervisedSubagentProgress("sub-landed", clock.env);
  assert.equal(timer.cancelled, true);
  assert.equal(supervisionSnapshot(now)["sub-landed"].subagentSilenceMs, null);
  now = 1_000 + 400_000;
  clock.fire();
  await tick();
  assert.equal(session.evaluations.length, 0, "no evaluator for a child that delivered");
});

test("a conversation switched off arms no work watch", () => {
  clearAllSupervision();
  const session = conversation("work-switch-off", { supervisorOn: false });
  const clock = environment({ backgroundTaskNoProgressMs: 300_000, subagentNoReportMs: 300_000 });
  // Registration arms no watch of its own: on a machine whose Settings set a background-task
  // threshold, the default env would arm a second watch on the real clock. The test owns the window.
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  noteSupervisedBackgroundTaskProgress("work-switch-off", bgFacts(), clock.env);
  noteSupervisedSubagentProgress("work-switch-off", clock.env);
  assert.equal(clock.scheduled.length, 0, "a conversation switched off is supervised no more, work included");
});

test("a work threshold's BLOCKED verdict reaches the idle worker and ends no run, even asked for one", async () => {
  clearAllSupervision();
  const session = conversation("bg-verdict", {
    evaluationResult: {
      kind: "blocked",
      reason: "The task is waiting on a prompt nobody will answer.",
      instruction: "Read the task's log, stop it, and re-run the build with an explicit timeout.",
      intervention: "stop_run",
    },
  });
  let now = 1_000;
  const clock = environment({ backgroundTaskNoProgressMs: 300_000, now: () => now });
  // Registration arms no watch of its own: on a machine whose Settings set a background-task
  // threshold, the default env would arm a second watch on the real clock. The test owns the window.
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  session.flags.backgroundTaskFacts = bgFacts();
  noteSupervisedBackgroundTaskProgress("bg-verdict", session.flags.backgroundTaskFacts, clock.env);
  now = 1_000 + 300_001;
  clock.fire();
  await tick();
  assert.equal(session.evaluations.length, 1);
  assert.equal(session.aborts.length, 0, "a background task is not the worker's run: the coordinator ends neither");
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
  assert.equal(session.sent.length, 1);
  assert.ok(session.sent[0].includes("Read the task's log, stop it, and re-run the build with an explicit timeout."),
    "the evaluator's own words are the payload");
});

// The two work thresholds, and the coordinator's hands on the watched work.
//
// A work threshold is the one escalation whose subject is not the worker's own run: the conversation handed
// the work away and is waiting, so there is **no run to end** — ending the worker would be surgery on the
// wrong organ. The thing the reader's threshold called silent is the task, or the child, and that is what a
// confirmed blocker acts on. The authority and the veto are the run stop's, and a refusal never swallows the
// verdict: the explanation stays in the evaluator's session and only its prompt goes to the worker.
test("a silent background task's confirmed blocker stops the task the trigger named", async () => {
  clearAllSupervision();
  const session = conversation("bg-work-stop", {
    stoppableWork: true,
    evaluationResult: {
      kind: "blocked",
      reason: "The task is waiting on a prompt nobody will answer.",
      instruction: "Read the log tail, re-run the build with an explicit timeout.",
    },
  });
  let now = 1_000;
  const clock = environment({ backgroundTaskNoProgressMs: 300_000, now: () => now });
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  session.flags.backgroundTaskFacts = bgFacts();
  noteSupervisedBackgroundTaskProgress("bg-work-stop", session.flags.backgroundTaskFacts, clock.env);
  now = 1_000 + 300_001;
  clock.fire();
  await tick();
  assert.deepEqual(session.workStopped, [["task", "task-1"]], "the exact id the trigger named is the id stopped");
  assert.equal(session.aborts.length, 0, "the worker's run is never what a work threshold ends — it has none");
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
  assert.ok(String(session.sent[0] ?? "").includes("Read the log tail, re-run the build with an explicit timeout."),
    "the evaluator's own words are the worker's next prompt");
  assert.ok(clock.logs.some((line) => line.includes("stopped the background task") && line.includes("1/2")),
    `the work-stop budget is named: ${JSON.stringify(clock.logs)}`);
});

test("a verdict stops every still-running task from fresh facts, not the stale trigger id", async () => {
  clearAllSupervision();
  const session = conversation("bg-work-stop-fresh", {
    stoppableWork: true,
    evaluationResult: {
      kind: "blocked",
      reason: "The task is waiting on a prompt nobody will answer.",
      instruction: "Read the log tail, re-run the build with an explicit timeout.",
    },
  });
  let now = 1_000;
  const clock = environment({ backgroundTaskNoProgressMs: 300_000, now: () => now });
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  session.flags.backgroundTaskFacts = bgFacts();
  noteSupervisedBackgroundTaskProgress("bg-work-stop-fresh", session.flags.backgroundTaskFacts, clock.env);
  // By verdict time the trigger's task has ended on its own and two newer tasks run: the stop must
  // re-read the facts and stop those ids, never the stale oldest id. The recheck at fire time still
  // sees the original facts (so the watch escalates); only the verdict-time re-read sees the fresh set.
  const original = session.flags.backgroundTaskFacts;
  let reads = 0;
  session.host.backgroundTaskProgress = () => { reads += 1; return reads <= 1 ? original : bgFacts({ taskIds: ["task-2", "task-3"], task: { id: "task-2", name: "full-test-1", command: "npm test", status: "running", isAgent: false, timeoutSeconds: 3600 } }); };
  now = 1_000 + 300_001;
  clock.fire();
  await tick();
  assert.deepEqual(session.workStopped, [["task", "task-2"], ["task", "task-3"]], "every still-running id from the fresh facts is stopped, not the stale trigger id");
});

test("a subagent that never reports is stopped by the child's own id", async () => {
  clearAllSupervision();
  const session = conversation("sub-work-stop", {
    stoppableWork: true,
    evaluationResult: { kind: "blocked", reason: "The child has gone quiet mid-task.", instruction: "Take the partial result and finish the task." },
  });
  let now = 1_000;
  const clock = environment({ subagentNoReportMs: 300_000, now: () => now });
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  session.flags.subagentFacts = subagentFacts();
  noteSupervisedSubagentProgress("sub-work-stop", clock.env);
  now = 1_000 + 300_001;
  clock.fire();
  await tick();
  assert.deepEqual(session.workStopped, [["subagent", "child-1"]],
    "the child's session id is the id the panel's Stop takes, and the coordinator asks for the same one");
  assert.equal(session.aborts.length, 0, "the worker's run is left alone");
});

test("a child that already finished is never stopped: its report is the thing to read", async () => {
  clearAllSupervision();
  const session = conversation("sub-report-pending", {
    stoppableWork: true,
    evaluationResult: { kind: "blocked", reason: "The result exists and the worker has not taken it.", instruction: "Call get_subagent_result and finish." },
  });
  let now = 1_000;
  const clock = environment({ subagentNoReportMs: 300_000, now: () => now });
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  session.flags.subagentFacts = subagentFacts({ reportPending: true, signature: "child-1:123:1" });
  noteSupervisedSubagentProgress("sub-report-pending", clock.env);
  now = 1_000 + 300_001;
  clock.fire();
  await tick();
  assert.equal(session.evaluations[0].phase, "report_pending");
  assert.deepEqual(session.workStopped, [], "there is nothing left to stop — the child finished");
  assert.ok(String(session.sent[0] ?? "").includes("Call get_subagent_result and finish."), "the verdict still reaches the worker");
});

test("the evaluator's CONTINUE is the veto on the watched work too", async () => {
  clearAllSupervision();
  const session = conversation("bg-veto", {
    stoppableWork: true,
    evaluationResult: { kind: "continue", explanation: "The task is streaming a build.", instruction: null },
  });
  let now = 1_000;
  const clock = environment({ backgroundTaskNoProgressMs: 300_000, now: () => now });
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  session.flags.backgroundTaskFacts = bgFacts();
  noteSupervisedBackgroundTaskProgress("bg-veto", session.flags.backgroundTaskFacts, clock.env);
  now = 1_000 + 300_001;
  clock.fire();
  await tick();
  assert.deepEqual(session.workStopped, [], "the judge said the task is working: nothing is stopped");
  assert.equal(supervisionSnapshot(1_000)["bg-veto"].workStops, 0, "and it costs no budget");
  assert.equal(session.sent.length, 0, "CONTINUE sends no prompt even when the host can stop watched work");
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
});

test("the watched-work stop is asked of the grant that matches the trigger, and the refusal is named", async () => {
  clearAllSupervision();
  // A host that can stop a child but not a task, judged on a silent task: the coordinator asks nobody else
  // for the stop, says in the log that the ability is not granted, and still gives the reader the verdict.
  const session = conversation("bg-half-grant", { stoppableWork: true });
  delete session.host.stopBackgroundTask;
  let now = 1_000;
  const clock = environment({ backgroundTaskNoProgressMs: 300_000, now: () => now });
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  session.flags.backgroundTaskFacts = bgFacts();
  noteSupervisedBackgroundTaskProgress("bg-half-grant", session.flags.backgroundTaskFacts, clock.env);
  now = 1_000 + 300_001;
  clock.fire();
  await tick();
  assert.deepEqual(session.workStopped, [], "no stop is asked of the wrong owner");
  assert.equal(supervisionSnapshot(1_000)["bg-half-grant"].workStops, 0, "a stop never asked costs no budget");
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
  assert.ok(clock.logs.some((line) => line.includes("grants no stop of it")),
    `the missing grant is named: ${JSON.stringify(clock.logs)}`);
});

test("the watched-work budget is its own, and the environment takes it away", () => {
  assert.equal(supervisorMaxWorkStops({}), DEFAULT_SUPERVISOR_MAX_WORK_STOPS);
  assert.equal(supervisorMaxWorkStops({ PI_WEB_SUPERVISOR_MAX_WORK_STOPS: "0" }), 0, "the ability is off");
  assert.equal(supervisorMaxWorkStops({ PI_WEB_SUPERVISOR_MAX_WORK_STOPS: "4" }), 4);
  assert.equal(supervisorMaxWorkStops({ PI_WEB_SUPERVISOR_MAX_WORK_STOPS: "11" }), DEFAULT_SUPERVISOR_MAX_WORK_STOPS, "one stop over the cap is not the cap");
  assert.equal(supervisorMaxWorkStops({ PI_WEB_SUPERVISOR_MAX_WORK_STOPS: "banana" }), DEFAULT_SUPERVISOR_MAX_WORK_STOPS);
});

test("the work-stop budget is spent per conversation, and names itself when it refuses", async () => {
  clearAllSupervision();
  const session = conversation("bg-budget", {
    stoppableWork: true,
    evaluationResult: { kind: "blocked", reason: "Silent again.", instruction: "Re-run it bounded." },
  });
  let now = 1_000;
  const clock = environment({ backgroundTaskNoProgressMs: 300_000, now: () => now, maxWorkStops: () => 1 });
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  session.flags.backgroundTaskFacts = bgFacts();
  noteSupervisedBackgroundTaskProgress("bg-budget", session.flags.backgroundTaskFacts, clock.env);
  now = 1_000 + 300_001;
  clock.fire();
  await tick();
  assert.equal(session.workStopped.length, 1, "the first silence is the reader's threshold answered");
  // The same silence again, with new evidence of the same shape: a second stop is the reader's to press.
  session.flags.backgroundTaskFacts = bgFacts({ bytesWritten: 240 });
  noteSupervisedBackgroundTaskProgress("bg-budget", session.flags.backgroundTaskFacts, clock.env);
  now += 300_001;
  clock.fire();
  await tick();
  assert.equal(session.workStopped.length, 1, "the budget refuses the second");
  assert.ok(clock.logs.some((line) => line.includes("work-stop budget is used") && line.includes("1/1")),
    `the refusal says why: ${JSON.stringify(clock.logs)}`);
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
});

test("a queued subagent escalation is discarded when the child settles before the evaluator is free", async () => {
  clearAllSupervision();
  const session = conversation("queued-child-settles", { isRunning: true });
  const resolvers = [];
  session.host.evaluate = () => new Promise((resolve) => resolvers.push(resolve));
  let now = 1_000;
  const clock = environment({ subagentNoReportMs: 300_000, now: () => now });
  registerSupervisedHost(session.host, { subagentNoReportMs: 0, backgroundTaskNoProgressMs: 0 });
  session.flags.isRunning = true;
  noteSupervisedStall("queued-child-settles", unboundedSleepCall, clock.env);
  await tick();
  assert.equal(resolvers.length, 1);
  session.flags.subagentFacts = subagentFacts();
  noteSupervisedSubagentProgress("queued-child-settles", clock.env);
  now += 300_001;
  clock.fire();
  await tick();
  assert.ok(clock.logs.some((line) => line.includes("queued the subagent_silent escalation")));
  session.flags.subagentFacts = null;
  noteSupervisedSubagentProgress("queued-child-settles", clock.env);
  resolvers[0]({ kind: "continue", explanation: "The run is healthy.", instruction: null });
  await tick();
  await tick();
  assert.equal(resolvers.length, 1);
});

test("a work threshold never arms an instruction into a run in flight", async () => {
  clearAllSupervision();
  const session = conversation("bg-mid-run", {
    isRunning: true,
    evaluationResult: { kind: "continue", explanation: "The task is streaming a build.", instruction: "Read the log tail before you touch it." },
  });
  let now = 1_000;
  const clock = environment({ backgroundTaskNoProgressMs: 300_000, now: () => now });
  // Registration arms no watch of its own: on a machine whose Settings set a background-task
  // threshold, the default env would arm a second watch on the real clock. The test owns the window.
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  session.flags.backgroundTaskFacts = bgFacts();
  noteSupervisedBackgroundTaskProgress("bg-mid-run", session.flags.backgroundTaskFacts, clock.env);
  now = 1_000 + 300_001;
  clock.fire();
  await tick();
  assert.equal(session.evaluations.length, 1);
  assert.equal(session.sent.length, 0, "nothing is sent into a run");
  assert.equal(session.steered.length, 0, "and nothing is armed for it: the watched work is not what holds the run");
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
});

test("CONTINUE on a silent-subagent threshold leaves the worker transcript untouched", async () => {
  clearAllSupervision();
  const session = conversation("bg-continue", {
    evaluationResult: { kind: "continue", explanation: "The child is working; leave it alone.", instruction: "Ignore this stray instruction." },
  });
  let now = 1_000;
  const clock = environment({ subagentNoReportMs: 300_000, now: () => now });
  registerSupervisedHost(session.host);
  session.flags.subagentFacts = subagentFacts();
  noteSupervisedSubagentProgress("bg-continue", clock.env);
  now = 1_000 + 300_001;
  clock.fire();
  await tick();
  assert.equal(session.sent.length, 0, "CONTINUE never sends a prompt to the worker");
  assert.equal(session.steered.length, 0, "CONTINUE never queues a steer");
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
});

test("repeated identical work observations retain exactly one live watchdog timer", () => {
  clearAllSupervision();
  const session = conversation("bg-one-timer");
  const clock = environment({ backgroundTaskNoProgressMs: 300_000 });
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  const facts = bgFacts();
  noteSupervisedBackgroundTaskProgress("bg-one-timer", facts, clock.env);
  noteSupervisedBackgroundTaskProgress("bg-one-timer", facts, clock.env);
  assert.equal(clock.scheduled.filter((timer) => !timer.cancelled).length, 1);
  assert.equal(clock.scheduled.filter((timer) => timer.cancelled).length, 1);
});

test("the bridge going away clears the background-task watch", () => {
  clearAllSupervision();
  const session = conversation("bg-bridge-gone");
  const clock = environment({ backgroundTaskNoProgressMs: 300_000 });
  // Registration arms no watch of its own: on a machine whose Settings set a background-task
  // threshold, the default env would arm a second watch on the real clock. The test owns the window.
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  noteSupervisedBackgroundTaskProgress("bg-bridge-gone", bgFacts(), clock.env);
  const timer = clock.scheduled[0];
  clearSupervisedBackgroundTaskWatch("bg-bridge-gone");
  assert.equal(timer.cancelled, true, "a task manager this process cannot see is a watch it must not keep");
  assert.equal(supervisionSnapshot(1_000)["bg-bridge-gone"].backgroundTaskSilenceMs, null);
});

test("the progress signature moves on output and on the task set, never on their order", () => {
  const base = bgFacts();
  assert.equal(backgroundTaskProgressSignature(base), backgroundTaskProgressSignature(bgFacts()));
  assert.notEqual(backgroundTaskProgressSignature(base), backgroundTaskProgressSignature(bgFacts({ bytesWritten: 121 })));
  assert.notEqual(backgroundTaskProgressSignature(base), backgroundTaskProgressSignature(bgFacts({ taskIds: ["task-2"] })));
  assert.equal(
    backgroundTaskProgressSignature(bgFacts({ taskIds: ["task-1", "task-2"] })),
    backgroundTaskProgressSignature(bgFacts({ taskIds: ["task-2", "task-1"] })),
    "the same two tasks are the same progress in any order",
  );
});

test("the work watches are wired: the host reads the task manager and the run tables", () => {
  const repoRoot = new URL("..", import.meta.url).pathname;
  const read = (relative) => readFileSync(repoRoot + relative, "utf8");
  const rpcManager = read("lib/rpc-manager.ts");
  const bridges = read("lib/background-tasks/bridges.ts");
  const subagentRuntime = read("lib/subagent-runtime.ts");
  assert.match(rpcManager, /subagentProgress: \(\) => subagentWatchFacts\(supervisedSessionId\)/,
    "the subagent threshold reads the run tables the supervision deferral already reads");
  assert.match(rpcManager, /if \(result\.alreadyTerminal\) return/, "a task that already finished is not reported as stopped");
  assert.match(rpcManager, /backgroundTaskProgress: \(\) => readBackgroundTaskWatchFacts\(/,
    "the background-task threshold reads the task manager over the bridge's own lease");
  assert.match(bridges, /noteSupervisedBackgroundTaskProgress\(sessionId, facts\)/,
    "and the bridge is what feeds it, because the extension is the only source of task state");
  assert.match(bridges, /isSupervisedSession\(sessionId\)/,
    "a conversation the coordinator does not supervise never pays for a task-registry read");
  assert.match(bridges, /clearSupervisedBackgroundTaskWatch\(sessionId\)/,
    "a bridge that goes away takes its watch with it");
  assert.match(subagentRuntime, /export function subagentWatchFacts\(/,
    "the ages come from the run tables, so no second registry of runs can drift from the first");
  const evaluatorPrompt = read("lib/supervisor-evaluator-prompt.ts");
  assert.ok(evaluatorPrompt.includes("background_task: ["),
    "the evaluator brief carries a section for a silent task, so it does not answer a long build as a hang");
  assert.ok(evaluatorPrompt.includes("subagent_silent: ["),
    "and one for a silent subagent, including a report the worker never took");
});

// Test Mode: the reader's five-second rehearsal of the whole supervisor.
//
// The mode is a settings overlay, so the coordinator sees it the way it sees every threshold: read live, and
// one value for the whole of one intervention. Two things are pinned here. The work-watch floor is what makes
// a five-second window measurable at all — the shipped floor is the task card's own 15-second poll, longer
// than the test threshold, so a silent task on the shipped cadence is never seen. And the budget override is
// asked for by name, while the machine-wide kill switch stays the operator's, never a setting's.
test("the work watch re-arms at the shipped floor, which is longer than Test Mode's threshold", () => {
  clearAllSupervision();
  const session = conversation("bg-floor-shipped", { stoppableWork: true });
  let now = 1_000;
  const clock = environment({ backgroundTaskNoProgressMs: 5_000, now: () => now, workWatchMinTickMs: 15_000 });
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  session.flags.backgroundTaskFacts = bgFacts();
  noteSupervisedBackgroundTaskProgress("bg-floor-shipped", session.flags.backgroundTaskFacts, clock.env);
  assert.equal(clock.scheduled[0].delayMs, 15_000,
    "a five-second window on the shipped cadence is armed at the floor: the watch would never see it");
  now = 5_400;
  noteSupervisedBackgroundTaskProgress("bg-floor-shipped", session.flags.backgroundTaskFacts, clock.env);
  assert.equal(clock.scheduled[1].delayMs, 15_000,
    "the rest of a five-second window is watched on the task card's cadence: no spin of registry reads");
});

test("Test Mode's floor lets the watch re-arm inside its own five-second window", async () => {
  clearAllSupervision();
  const session = conversation("bg-floor-test", { stoppableWork: true });
  let now = 1_000;
  const clock = environment({
    backgroundTaskNoProgressMs: 5_000,
    now: () => now,
    workWatchMinTickMs: 1_000,
    testMode: () => "standin",
  });
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  session.flags.backgroundTaskFacts = bgFacts();
  noteSupervisedBackgroundTaskProgress("bg-floor-test", session.flags.backgroundTaskFacts, clock.env);
  now = 5_400;
  noteSupervisedBackgroundTaskProgress("bg-floor-test", session.flags.backgroundTaskFacts, clock.env);
  assert.equal(clock.scheduled[1].delayMs, 1_000,
    "the floor moved with the mode: a 5s threshold watched on a 15s clock is a test that never runs");
  now = 6_500;
  clock.fire();
  await tick();
  assert.equal(session.evaluations.length, 1, "and the silence is seen, so the evaluator opens");
  assert.equal(session.evaluations[0].kind, "background_task");
});

test("Test Mode lets a stop past the budget when the reader asked for it, and stamps the log", async () => {
  clearAllSupervision();
  const session = conversation("bg-budget-override", {
    stoppableWork: true,
    evaluationResult: { kind: "blocked", reason: "Silent again.", instruction: "Re-run it bounded." },
  });
  let now = 1_000;
  const clock = environment({
    backgroundTaskNoProgressMs: 300_000,
    now: () => now,
    maxWorkStops: () => 1,
    testMode: () => "standin",
    testOverrideRefusals: () => true,
  });
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  for (const bytes of [120, 240]) {
    session.flags.backgroundTaskFacts = bgFacts({ bytesWritten: bytes });
    noteSupervisedBackgroundTaskProgress("bg-budget-override", session.flags.backgroundTaskFacts, clock.env);
    now += 300_001;
    clock.fire();
    await tick();
  }
  assert.equal(session.workStopped.length, 2, "a run of scenarios is not ended by the budget, on the reader's request");
  assert.ok(clock.logs.some((line) => line.includes("past the budget, allowed by Test Mode")),
    `the log says the budget was passed: ${JSON.stringify(clock.logs)}`);
  assert.ok(clock.logs.some((line) => line.includes("[test mode: stand-in judge]")),
    "and stamps it Test: a stop that reads as the supervisor's own decision is a fact carried away wrong");
});

test("the machine-wide kill switch is never lifted by Test Mode", async () => {
  clearAllSupervision();
  const session = conversation("bg-kill-switch", {
    stoppableWork: true,
    evaluationResult: { kind: "blocked", reason: "Silent.", instruction: "Stop it and re-run bounded." },
  });
  let now = 1_000;
  const clock = environment({
    backgroundTaskNoProgressMs: 300_000,
    now: () => now,
    maxWorkStops: () => 0,
    testMode: () => "standin",
    testOverrideRefusals: () => true,
  });
  registerSupervisedHost(session.host, { backgroundTaskNoProgressMs: 0, subagentNoReportMs: 0 });
  session.flags.backgroundTaskFacts = bgFacts();
  noteSupervisedBackgroundTaskProgress("bg-kill-switch", session.flags.backgroundTaskFacts, clock.env);
  now = 1_000 + 300_001;
  clock.fire();
  await tick();
  assert.deepEqual(session.workStopped, [], "the operator's switch is the operator's");
  assert.ok(clock.logs.some((line) => line.includes("PI_WEB_SUPERVISOR_MAX_WORK_STOPS=0")),
    `the log names the switch that refused: ${JSON.stringify(clock.logs)}`);
  assert.equal(session.postNotices.length, 0, "no supervisor notice is appended to the worker transcript");
});

test("the runtime reads the effective thresholds, Test Mode's overlay included, at every watchdog", () => {
  const supervisorSource = readFileSync(new URL("./agent-supervisor.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const rpcManager = readFileSync(new URL("./rpc-manager.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const bridges = readFileSync(new URL("./background-tasks/bridges.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(supervisorSource, /const timeouts = getSupervisorTimeoutsForTestSync\(\);/,
    "the coordinator's env carries the overlaid thresholds, read once per decision");
  assert.ok(!/getSupervisorTimeoutsSync\(\)/.test(supervisorSource),
    "and never the saved numbers alone: those are the reader's patience, not what the app acts on");
  assert.match(rpcManager, /const timeouts = getSupervisorTimeoutsForTestSync\(\);/,
    "the liveness watchdog that opens a stalled run's evaluation reads the effective numbers");
  assert.match(rpcManager, /const supervisorTimeouts = getSupervisorTimeoutsForTestSync\(\);/,
    "and so does the decision whether the watch is armed at all, for a conversation whose saved numbers are all 0");
  assert.match(bridges, /getSupervisorTimeoutsForTestSync\(\)\.backgroundTaskNoProgressMs > 0/,
    "the task-registry read is armed by the effective threshold, so Test Mode can watch a task at all");
});

// ---------------------------------------------------------------------------
// The supervisor audit batch. Each test below pins one defect the full-subsystem
// audit named, in the shape that made it real: a coordinator prompt read as the
// reader's response, a stop aimed at a run that replaced the stalled one, two
// prompts sent at one checkpoint, an eviction that leaked the blocked timer, an
// old verdict's teardown clearing a new evaluation's slot, a module-level
// attempt ledger, a marker read from the wrong run, an armed continuation that
// pinned its entry forever, a parser that read the judged transcript's quoted
// decision as the judge's verdict, an off-signal that tore down only one clock,
// and a switch-on that rewrote a failed outcome as success.

test("the wrapper tells the coordinator's prompts from the reader's before the blocked episode takes them", () => {
  const rpcManager = readFileSync(new URL("./rpc-manager.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.ok(rpcManager.includes("isSupervisorContinuationPrompt,"),
    "the wrapper imports the one predicate that names a coordinator prompt");
  assert.ok(rpcManager.includes("const supervisorContinuation = type === \"prompt\"")
    && rpcManager.includes("&& isSupervisorContinuationPrompt(this.sessionId, command.message);")
    && rpcManager.includes("if (!supervisorContinuation) {"),
    "the run-starter gate consults it: a coordinator follow-up is not the reader's response");
  assert.ok(rpcManager.includes("this.runIsSupervisorContinuation = supervisorContinuation;")
    && rpcManager.includes("|| this.runIsSupervisorContinuation"),
    "and the same latch routes the continuation's run to the wake branch: it announces nothing on its own");
  assert.ok(rpcManager.includes("noteSupervisedUserInput(this.sessionId);"),
    "and the reader's commands keep taking the blocked escalation back, exactly as before");
  assert.ok(rpcManager.includes("assistantText: supervisorHost.assistantText(),"),
    "and the run's marker text is pinned at the run's end, where the reply's identity is not a question");
});

test("a stop never ends a run that started after the stall it judges", async () => {
  clearAllSupervision();
  const session = conversation("coord-stop-replacement", {
    isRunning: true,
    canSend: false,
    abortable: true,
    evaluationResult: {
      kind: "blocked",
      reason: "The sleep will never return; end it.",
      instruction: "Re-run the build with a timeout.",
      intervention: "stop_run",
    },
  });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("coord-stop-replacement", unboundedSleepCall, clock.env);
  // The stalled run ends on its own, and the reader's next prompt starts a fresh one —
  // all while the evaluator reads. The verdict lands minutes later on a running
  // conversation that has nothing to do with the silence it judged.
  session.flags.isRunning = false;
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false, assistantText: "moved on" }, clock.env);
  session.flags.isRunning = true;
  await tick();
  assert.deepEqual(session.aborts, [], "the replacement run is not the trigger's to end");
  assert.ok(clock.logs.some((line) => line.includes("replacement run") && line.includes("nothing is ended")),
    `the refusal names the run that moved past the stall: ${JSON.stringify(clock.logs)}`);
});

test("one checkpoint sends one prompt: the armed continuation owns the checkpoint", async () => {
  clearAllSupervision();
  const session = conversation("coord-one-send", {
    isRunning: true,
    canSend: false,
    evaluationResult: {
      kind: "blocked",
      reason: "The deploy needs the production approvals the reader holds.",
      instruction: "Ask the reader for the approval, then carry on.",
      intervention: "stop_run",
    },
  });
  const timers = [];
  const clock = environment({
    schedule: (delayMs, run) => {
      const t = { delayMs, run, cancelled: false };
      timers.push(t);
      return { cancel: () => { t.cancelled = true; } };
    },
  });
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("coord-one-send", unboundedSleepCall, clock.env);
  await tick();
  assert.equal(supervisionSnapshot()["coord-one-send"].pendingContinuation, true, "the instruction is armed for a quiet moment");
  session.flags.isRunning = false;
  session.flags.sendReject = "the wrapper cannot take a prompt right now";
  noteSupervisedRunEnd({ host: session.host, outcome: "failed", backgroundWorkStarted: false, assistantText: "provider error" }, clock.env);
  // Fire only the follow-up delay: its send is refused, the check stays owed and ready.
  for (const t of timers.filter((row) => row.delayMs === clock.env.followUpDelayMs && !row.cancelled)) {
    t.cancelled = true;
    t.run();
  }
  await tick();
  assert.equal(session.sent.length, 0, "the refused delivery sent nothing");
  session.flags.sendReject = null;
  session.flags.canSend = true;
  // One quiet checkpoint, holding BOTH the armed evaluator instruction and the due check.
  noteSupervisedConversationQuiet("coord-one-send", clock.env);
  assert.equal(session.sent.length, 1, "the checkpoint sends ONE prompt, not two");
  assert.ok(session.sent[0].includes("Ask the reader for the approval"), "the armed evaluator instruction is what the checkpoint delivers");
  await tick();
  assert.equal(supervisionSnapshot()["coord-one-send"].pendingContinuation, false, "the instruction went");
  assert.equal(supervisionSnapshot()["coord-one-send"].owed, true, "the owed check survives to the next checkpoint, unburned");
});

test("store eviction takes the blocked window with the entry it drops", () => {
  clearAllSupervision();
  const clock = environment();
  const first = conversation("evict-blocked-first", { assistantText: SUPERVISOR_BLOCKED_MARKER });
  registerSupervisedHost(first.host, clock.env);
  noteSupervisedRunEnd({ host: first.host, outcome: "done", backgroundWorkStarted: false, assistantText: SUPERVISOR_BLOCKED_MARKER }, clock.env);
  const blockedTimer = clock.scheduled.find((t) => t.delayMs === clock.env.blockedWaitMs);
  assert.ok(blockedTimer, "the reader's blocked window is armed");
  // Fill the store past the cap: the first entry is the oldest and goes.
  for (let i = 0; i < 201; i += 1) {
    registerSupervisedHost(conversation(`evict-filler-${String(i)}`).host, clock.env);
  }
  assert.equal(supervisionSnapshot()["evict-blocked-first"], undefined, "the entry was evicted");
  assert.ok(blockedTimer.cancelled,
    "and its blocked timer went with it: a timer kept on an evicted entry opens an evaluator whose verdict re-lands on a fresh entry it does not own");
});

test("an old verdict's teardown leaves a new evaluation's running slot alone", async () => {
  clearAllSupervision();
  let resolveFirst = null;
  const firstVerdict = new Promise((resolve) => { resolveFirst = resolve; });
  const secondVerdict = new Promise(() => {}); // the new evaluation stays in flight
  const session = conversation("coord-stale-verdict-slot", { isRunning: true, canSend: false });
  let calls = 0;
  session.host.evaluate = (trigger) => {
    calls += 1;
    session.evaluations.push(trigger);
    return calls === 1 ? firstVerdict : secondVerdict;
  };
  const clock = environment();
  registerSupervisedHost(session.host, clock.env);
  session.flags.isRunning = true;
  noteSupervisedStall("coord-stale-verdict-slot", unboundedSleepCall, clock.env);
  await tick();
  assert.equal(calls, 1);
  // The entry that owns the in-flight evaluation is evicted; the conversation returns
  // and its own stall opens a NEW evaluation on a NEW entry.
  for (let i = 0; i < 201; i += 1) {
    registerSupervisedHost(conversation(`evict2-filler-${String(i)}`).host, clock.env);
  }
  registerSupervisedHost(session.host, clock.env);
  session.flags.isRunning = true;
  noteSupervisedStall("coord-stale-verdict-slot", unboundedSleepCall, clock.env);
  await tick();
  assert.equal(calls, 2, "the reopened conversation's evaluation is in flight");
  // The first verdict lands now and re-resolves to the live entry.
  resolveFirst({ kind: "blocked", reason: "Old verdict.", instruction: "Stale.", intervention: "none" });
  await tick();
  await tick();
  // The new evaluation is STILL in flight, so a third stall must queue behind it.
  session.flags.isRunning = true;
  noteSupervisedStall("coord-stale-verdict-slot", unboundedSleepCall, clock.env);
  await tick();
  assert.equal(calls, 2, "the old verdict's finally cleared only its own slot: the one-at-a-time rule survives the hand-off");
  assert.ok(clock.logs.some((line) => line.includes("queued the stalled escalation")),
    `the third escalation queues, as the running slot demands: ${JSON.stringify(clock.logs.filter((line) => line.includes("evaluator")))}`);
});

test("the attempt ledger lives on globalThis, like every other store in the subsystem", () => {
  noteSupervisorAttemptDelivery("attempts-globalthis-shape", 1);
  const ledger = globalThis.__piWebSupervisorAttempts;
  assert.ok(ledger instanceof Map,
    "a module-level Map is replaced by a hot reload: the supervision entries survive it while \"attempt N of M\" silently zeroes, letting a conversation pass maxAttempts");
  assert.equal(ledger.get("attempts-globalthis-shape"), 1);
});

test("a run is judged on its own final text, never the newest reply in the session", async () => {
  clearAllSupervision();
  const session = conversation("coord-stale-marker", { assistantText: `All verified.\n${SUPERVISOR_COMPLETE_MARKER}` });
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "failed", backgroundWorkStarted: false, assistantText: "provider error: upstream refused" }, clock.env);
  clock.fire();
  assert.equal(session.sent.length, 1, "the failed run is asked to audit itself");
  assert.ok(!clock.logs.some((line) => line.includes("verified completion")),
    "the PREVIOUS run's completion marker is not this run's fact: skipping recovery for a request nobody finished is the whole defect");
  // The control: a run that carries its OWN completion marker is honoured.
  clearAllSupervision();
  const done = conversation("coord-pinned-marker", { assistantText: "irrelevant to the pinned text" });
  const clock2 = environment();
  noteSupervisedRunEnd({ host: done.host, outcome: "done", backgroundWorkStarted: false, assistantText: `All verified.\n${SUPERVISOR_COMPLETE_MARKER}` }, clock2.env);
  clock2.fire();
  assert.equal(done.sent.length, 0, "its own marker is honoured");
  assert.ok(clock2.logs.some((line) => line.includes("reported verified completion")));
});

test("an armed continuation on a closed conversation expires; it does not pin the entry forever", async () => {
  clearAllSupervision();
  const session = conversation("coord-continuation-expiry", {
    isRunning: true,
    canSend: false,
    evaluationResult: {
      kind: "blocked",
      reason: "The deploy needs the production approvals the reader holds.",
      instruction: "Ask the reader for the approval, then carry on.",
      intervention: "none",
    },
  });
  const clock = environment();
  registerSupervisedHost(session.host, clock.env);
  session.flags.isRunning = true;
  noteSupervisedStall("coord-continuation-expiry", unboundedSleepCall, clock.env);
  await tick();
  assert.equal(supervisionSnapshot()["coord-continuation-expiry"].pendingContinuation, true, "the instruction is armed");
  assert.equal(releaseSupervisedSession("coord-continuation-expiry"), true, "the wrapper goes; the entry is kept for the armed instruction");
  clock.fire(); // the reader's max wait, the continuation's one and only expiry
  assert.ok(clock.logs.some((line) => line.includes("reached its expiry")),
    "the armed instruction is named when it is taken back");
  assert.equal(supervisionSnapshot()["coord-continuation-expiry"], undefined,
    "and the entry the kept instruction pinned can finally close: it is the reader's conversation now");
});

test("the switch moved off at a run's end tears the whole episode down, window included", () => {
  clearAllSupervision();
  const session = conversation("coord-off-run-end", { assistantText: SUPERVISOR_BLOCKED_MARKER });
  const clock = environment();
  registerSupervisedHost(session.host, clock.env);
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false, assistantText: SUPERVISOR_BLOCKED_MARKER }, clock.env);
  const blockedTimer = clock.scheduled.find((t) => t.delayMs === clock.env.blockedWaitMs);
  assert.ok(blockedTimer, "the reader's blocked window is armed");
  session.flags.supervisorOn = false;
  noteSupervisedRunEnd({ host: session.host, outcome: "done", backgroundWorkStarted: false, assistantText: "moved on" }, clock.env);
  assert.ok(blockedTimer.cancelled,
    "the run-end off-signal is the same teardown every other off-signal is: a window left armed on a switched-off conversation self-heals through later gates with a log sentence each, which is the inconsistency this pins");
  assert.ok(clock.logs.some((line) => line.includes("the switch is off, a finished run asks for nothing")),
    "and the sentence is the same, owed or not");
});

test("switching the supervisor on keeps the finished run's outcome, not a manufactured success", async () => {
  clearAllSupervision();
  const session = conversation("coord-switchon-outcome", { assistantText: `All verified.\n${SUPERVISOR_COMPLETE_MARKER}` });
  const clock = environment();
  noteSupervisedRunEnd({ host: session.host, outcome: "failed", backgroundWorkStarted: false, assistantText: "" }, clock.env);
  noteSupervisorSwitchChanged("coord-switchon-outcome", true, clock.env);
  assert.ok(!clock.logs.some((line) => line.includes("verified completion")),
    "the switch moving is a new checkpoint, not a fresh verdict: overwriting the outcome AND judging the session's newest reply turns a failed run into a completed one");
  assert.ok(supervisionSnapshot()["coord-switchon-outcome"].scheduled, "the failed run's check is re-armed for the moment the switch opens");
  clock.fire();
  assert.equal(session.sent.length, 1, "the check falls due and asks the worker to audit itself");
  assert.ok(!clock.logs.some((line) => line.includes("verified completion")),
    "and the pinned text survives the timer's rebuild: the older reply's marker never silences the check");
});

test("a stalled run whose evaluation produced no verdict is asked again, and the re-ask is bounded", async () => {
  clearAllSupervision();
  // The report these pin: a worker sat in a model request for 3h12m. The liveness notice fires once per run,
  // and the evaluator's inspection ran out its bound, so the single no-verdict ended supervision of a run
  // that was still hung: the runtime log's last word was "the evaluation produced no verdict ... nothing is
  // sent to the worker and nothing is ended", and nothing was ever asked again.
  const session = conversation("stall-retry", {
    isRunning: true,
    canSend: false,
    abortable: true,
    evaluationResult: { kind: "none", reason: "The evaluator's inspection never ended within 60m, so its answer was not read." },
  });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("stall-retry", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.evaluations.length, 1, "the stall opens one evaluation");
  const retry = clock.scheduled.filter((timer) => !timer.cancelled);
  assert.equal(retry.length, 1, "the no-verdict leaves exactly one thing scheduled");
  assert.equal(retry[0].delayMs, STALL_EVALUATION_RETRY_MS, "the evaluator is re-asked on the retry clock");

  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.evaluations.length, 2, "the same hung silence is escalated a second time");
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.evaluations.length, 3, "the re-ask is bounded by the evaluator escalation limit");
  assert.ok(clock.logs.some((line) => line.includes("escalation limit")), "and the limit says so in the log");
  assert.equal(session.aborts.length, 0, "no verdict ends nothing");
  assert.equal(session.sent.length, 0, "and sends nothing");
});

test("the armed evaluator instruction that expires on a still-hung run goes back to the evaluator", async () => {
  clearAllSupervision();
  // Measured on worker 01a2acd0: the evaluator's BLOCKED verdict was read and its prompt armed, the send
  // resolved without the prompt landing, and the 30-minute expiry took the instruction back while the
  // worker sat in a model request - supervision of the hung run ended with the armed record.
  const session = conversation("stall-expiry", {
    isRunning: true,
    canSend: true,
    evaluationResult: stuckEvaluatorWantsTheRunEnded,
  });
  const clock = environment();
  registerSupervisedHost(session.host);
  session.flags.isRunning = true;
  noteSupervisedStall("stall-expiry", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(supervisionSnapshot(1_000)["stall-expiry"].pendingContinuation, true,
    "the evaluator's instruction is armed for the hung conversation");

  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(supervisionSnapshot(1_000)["stall-expiry"].pendingContinuation, false, "the expiry takes it back");
  assert.equal(session.sent.length, 0, "and never sends it into a run");
  const retry = clock.scheduled.filter((timer) => !timer.cancelled);
  assert.equal(retry.length, 1, "the expiry leaves the hung run watched, not abandoned");
  assert.equal(retry[0].delayMs, STALL_EVALUATION_RETRY_MS);

  clock.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.evaluations.length, 2, "the evaluator is asked about the same hang again");
  assert.equal(session.aborts.length, 0, "a host that never granted the stop is never killed");
});

test("a stalled evaluation is invalidated when its run ends or is replaced", () => {
  clearAllSupervision();
  const session = conversation("stall-run-generation", { isRunning: true });
  const clock = environment();
  registerSupervisedHost(session.host, clock.env);
  assert.equal(isSupervisedStallCurrent("stall-run-generation", 0), true);

  session.flags.isRunning = false;
  noteSupervisedRunEnd({ host: session.host, outcome: "aborted", backgroundWorkStarted: false }, clock.env);
  assert.equal(isSupervisedStallCurrent("stall-run-generation", 0), false,
    "the run-end generation changes and the stopped worker is no longer eligible");

  session.flags.isRunning = true;
  assert.equal(isSupervisedStallCurrent("stall-run-generation", 0), false,
    "a replacement run cannot make the old stalled trigger current again");
  assert.equal(isSupervisedStallCurrent("stall-run-generation", 1), true,
    "the replacement run is current only under its new generation");
  clearAllSupervision();
});

test("a stale stalled callback on an idle conversation never opens an evaluator", async () => {
  clearAllSupervision();
  const session = conversation("stall-expiry-idle", { isRunning: false });
  const clock = environment();
  registerSupervisedHost(session.host, clock.env);
  noteSupervisedStall("stall-expiry-idle", unboundedSleepCall, clock.env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.evaluations.length, 0, "an idle worker cannot create an evaluator session");
  assert.ok(clock.logs.some((line) => line.includes("ignored a stale stalled-run notification")));
  assert.equal(supervisionSnapshot(1_000)["stall-expiry-idle"].scheduled, false);
});
