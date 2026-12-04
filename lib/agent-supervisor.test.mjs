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
  noteSupervisorSwitchChanged,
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
    assistantText: "Part of it is done.",
    ...initial,
  };
  const sent = [];
  const host = {
    sessionId,
    supervisorOn: () => flags.supervisorOn,
    backgroundTasksRunning: () => flags.backgroundTasksRunning,
    subagentsRunning: () => flags.subagentsRunning,
    canSend: () => flags.canSend,
    assistantText: () => flags.assistantText,
    send: (prompt) => { sent.push(prompt); },
  };
  return { host, flags, sent };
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
  noteSupervisorSwitchChanged("coord-switch-back", clock.env);
  assert.equal(clock.scheduled[0].cancelled, true, "the scheduled check is cancelled now, not left to fire");
  clock.fire();
  assert.equal(session.sent.length, 0);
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
});
