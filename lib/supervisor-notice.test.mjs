import assert from "node:assert/strict";
import test from "node:test";

import {
  readSupervisorNoticeDetails,
  supervisorNoticeFromMessage,
  supervisorNoticeMessage,
  supervisorNoticeText,
  SUPERVISOR_NOTICE_CUSTOM_TYPE,
} from "./supervisor-notice.ts";

/**
 * The coordinator's row is the only place a reader learns that a supervision ran, and it is written into a
 * session file that outlives the process that wrote it. So two things are pinned here: the **shape** (the
 * entry a live session appends and the entry the closed-conversation writer appends must be the same entry,
 * and a row written by an older build must still read), and the **truth of its last sentence** — the row is
 * written before the prompt goes out, so the sentence about what the coordinator did is decided from the
 * delivery, and a row that claims a send the coordinator will not make is the report "the coordinator
 * didn't come out" wearing a lie.
 */

const blocked = {
  trigger: "blocked",
  reason: "The task requires an account-owner authorization.",
  instruction: "Prepare what the authorization does not touch, then ask the user once.",
  refusedStop: false,
  evaluatorSessionId: "evaluator-1",
};

test("the notice is a display-only custom message with its details attached", () => {
  const message = supervisorNoticeMessage({ ...blocked, delivery: "sent" });
  assert.equal(message.customType, SUPERVISOR_NOTICE_CUSTOM_TYPE);
  assert.equal(message.display, true, "the row is shown in the conversation, not hidden as a model-only entry");
  assert.equal(message.details.version, 1);
  assert.equal(message.details.delivery, "sent");
  assert.equal(message.details.evaluatorSessionId, "evaluator-1", "the card can open the evaluator's own session");
  assert.ok(supervisorNoticeFromMessage(message), "and the chat reads the row back out of the message");
});

test("the row's last sentence is the delivery, in all three states", () => {
  const sent = supervisorNoticeText(supervisorNoticeMessage({ ...blocked, delivery: "sent" }).details);
  assert.match(sent, /The coordinator sent the next instruction to the worker as its next prompt/);
  assert.ok(!sent.includes("queued"), "a sent instruction is never described as queued");

  const queued = supervisorNoticeText(supervisorNoticeMessage({ ...blocked, delivery: "queued" }).details);
  assert.match(queued, /armed the next instruction for the conversation's next quiet moment/);
  assert.ok(!/sent the evaluator's instruction to the worker as its next prompt/.test(queued),
    "a worker inside a run is not told an instruction arrived that has not arrived");

  const none = supervisorNoticeText(supervisorNoticeMessage({ ...blocked, instruction: null, delivery: "none" }).details);
  assert.match(none, /No actionable instruction was available, so nothing was sent to the worker/);
  assert.ok(!none.includes("instruction to the worker"), "no instruction means the row claims no delivery");
});

test("the evaluator's words are the row's body, verbatim", () => {
  const message = supervisorNoticeMessage({ ...blocked, delivery: "sent" });
  assert.ok(message.content.includes(blocked.reason), "the evaluator's reason is kept whole");
  assert.ok(message.content.includes(blocked.instruction), "so is its advice");
});

test("a stalled row says what the coordinator did with the run", () => {
  const kept = supervisorNoticeText(supervisorNoticeMessage({
    trigger: "stalled",
    reason: "A `sleep 900` with no timeout is holding the run.",
    instruction: "Run the command in the background.",
    refusedStop: false,
    delivery: "sent",
    evaluatorSessionId: null,
  }).details);
  assert.match(kept, /did not end the run: the evaluator's verdict was not a confirmed blocker carrying a next step of its own/);

  const refused = supervisorNoticeText(supervisorNoticeMessage({
    trigger: "stalled",
    reason: "The model is waiting on a preflight that will not answer.",
    instruction: null,
    refusedStop: true,
    delivery: "none",
    evaluatorSessionId: null,
  }).details);
  assert.match(refused, /asked for the run to be ended and the coordinator kept it: a stop needs the evaluator's confirmed blocker and its own next step/);
});

test("an older row with no delivery reads from the instruction it carries", () => {
  const legacy = readSupervisorNoticeDetails({
    version: 1,
    trigger: "blocked",
    reason: "The evaluator wrote this before the delivery was recorded.",
    instruction: "Ask the user the one question.",
  });
  assert.equal(legacy?.delivery, "sent", "an instruction means the coordinator had one to carry");
  const legacyNone = readSupervisorNoticeDetails({
    version: 1,
    trigger: "blocked",
    reason: "No instruction, no delivery.",
    instruction: null,
  });
  assert.equal(legacyNone?.delivery, "none");
});

test("a foreign or half-written payload reads as no notice, never as a crash", () => {
  assert.equal(readSupervisorNoticeDetails(null), null);
  assert.equal(readSupervisorNoticeDetails("text"), null);
  assert.equal(readSupervisorNoticeDetails({ version: 2, trigger: "blocked", reason: "x" }), null);
  assert.equal(readSupervisorNoticeDetails({ version: 1, trigger: "other", reason: "x" }), null);
  assert.equal(readSupervisorNoticeDetails({ version: 1, trigger: "blocked" }), null);
  assert.equal(supervisorNoticeFromMessage({
    role: "custom", customType: "something-else", content: "", display: true, timestamp: 0, details: {},
  }), null);
});

/**
 * The two work thresholds the reader sets in Settings › Supervisor escalate over a **task** and over a
 * **child**, not over the worker's run. So their row has to name the thing that was watched and say what
 * became of it: a reader who set 300 seconds for "No progress during a Background Task" reads this row asking
 * "what happened to my task?", and a row that talks about a run answers a different question. The two answers
 * are the stop and the refusal, and each has to be true — a row that claims a stop the coordinator did not
 * make is worse than no row, and one that hides a stop leaves the reader hunting for output that is gone.
 */
test("the row for a silent background task names the task and says what became of it", () => {
  const message = supervisorNoticeMessage({
    trigger: "background_task",
    reason: "The task stopped at a prompt nobody is going to answer.",
    instruction: "Read the task's log, stop it, and re-run the build with an explicit timeout.",
    refusedStop: false,
    delivery: "sent",
    evaluatorSessionId: "evaluator-bg",
  });
  const text = supervisorNoticeText(message.details);
  assert.ok(text.includes("background task had stopped making progress"), `the row names the watch: ${text}`);
  assert.ok(text.includes("The coordinator left the background task running"), "and says the work was left running");
  assert.ok(!text.includes("coordinator did not end the run"),
    "the stalled run's sentence is not reused: there was no run in the balance");
  assert.ok(text.includes("the evaluator's instruction went to the worker as its next prompt"),
    `the delivery is the row's last word: ${text}`);
  assert.equal(readSupervisorNoticeDetails(message.details)?.trigger, "background_task",
    "the row survives the session file it is written into");
});

test("the row for a subagent that never reported names the child and the work it left running", () => {
  const message = supervisorNoticeMessage({
    trigger: "subagent_silent",
    reason: "The child finished and the worker never collected its result.",
    instruction: null,
    refusedStop: false,
    delivery: "none",
    evaluatorSessionId: null,
  });
  const text = supervisorNoticeText(message.details);
  assert.ok(text.includes("subagent of this conversation had sent no report back"), `the row names the watch: ${text}`);
  assert.ok(text.includes("The evaluator wrote no advice."), "and it never claims advice the evaluator did not write");
  assert.ok(text.includes("The coordinator left the subagent running"), "with nothing to send, the row says so");
  assert.equal(readSupervisorNoticeDetails(message.details)?.trigger, "subagent_silent");
});

/**
 * A work threshold is the one escalation where the coordinator stops something that is **not** the worker's
 * run: the conversation handed the work away and is waiting, so the task, or the child, is the thing the
 * reader's silence named. The row has to say which happened — a stopped task leaves nothing behind the
 * reader can read — and it must never claim a stop the coordinator did not make.
 */
test("the row for a silent task names the task it stopped, and the instruction that followed", () => {
  const stopped = supervisorNoticeText(supervisorNoticeMessage({
    trigger: "background_task",
    reason: "The task has written nothing for ten minutes and is waiting on a prompt.",
    instruction: "Read the log tail, re-run the build with an explicit timeout.",
    refusedStop: false,
    delivery: "sent",
    stopped: "background_task",
  }).details);
  assert.match(stopped, /The coordinator stopped the background task on the evaluator's verdict/);
  assert.match(stopped, /went to the worker as its next prompt/);
  assert.ok(stopped.includes("Read the log tail, re-run the build with an explicit timeout."), stopped);
  const left = supervisorNoticeText(supervisorNoticeMessage({
    trigger: "background_task",
    reason: "The task is streaming a build.",
    instruction: "Leave it running and report when it lands.",
    refusedStop: false,
    delivery: "sent",
    stopped: null,
  }).details);
  assert.match(left, /The coordinator left the background task running/);
  // The trigger's own sentence says the task "had stopped making progress", so the check is on the claim:
  // a row that says the coordinator stopped something it left running is worse than no row at all.
  assert.ok(!left.includes("The coordinator stopped"), `a row that claims a stop the coordinator never made is worse than no row: ${left}`);
});

test("the row for a child the coordinator stopped says so, and says where the instruction went", () => {
  const entry = supervisorNoticeMessage({
    trigger: "subagent_silent",
    reason: "The child has gone quiet mid-task and the worker is waiting on it.",
    instruction: "Take the partial result and finish the task.",
    refusedStop: false,
    delivery: "queued",
    stopped: "subagent",
  });
  assert.equal(entry.customType, SUPERVISOR_NOTICE_CUSTOM_TYPE);
  assert.equal(entry.details.stopped, "subagent", "the stop is carried in the row, not only in the text");
  const text = supervisorNoticeText(entry.details);
  assert.match(text, /The coordinator stopped the subagent on the evaluator's verdict/);
  assert.match(text, /armed for the conversation's next quiet moment/, "the queue is the truth");
});

test("a row whose trigger the app does not know falls back to the entry's own text", () => {
  const details = {
    version: 1,
    trigger: "something_new",
    reason: "A writer from a newer build.",
    instruction: null,
    delivery: "none",
    refusedStop: false,
    evaluatorSessionId: null,
  };
  assert.equal(readSupervisorNoticeDetails(details), null,
    "an unknown trigger is not guessed at; the card renders the entry's text instead");
});

test("a row the reader's Test Mode produced says so, in the details and in the worker's own sentence", () => {
  const standin = supervisorNoticeMessage({ ...blocked, delivery: "sent", testMode: "standin" });
  assert.equal(standin.details.testMode, "standin", "the card reads the mark back out of the session entry");
  assert.match(standin.content, /^Pi Supervisor, Test Mode \(the app answered in place of the evaluator\):/,
    "the first line is what the worker reads at its next turn: a rehearsal's row must not read as the supervisor's judgement, least of all to the worker told to act on it");
  const judged = supervisorNoticeMessage({ ...blocked, delivery: "sent", testMode: "judge" });
  assert.equal(judged.details.testMode, "judge");
  assert.match(judged.content, /the reader's rehearsal switch/);

  const off = supervisorNoticeMessage({ ...blocked, delivery: "sent", testMode: "off" });
  assert.equal("testMode" in off.details, false, "off stores nothing: a normal row stays a normal row");
  assert.match(off.content, /^Pi Supervisor: an independent read-only evaluator/, "and reads as one");

  assert.equal(readSupervisorNoticeDetails(standin.details).testMode, "standin");
  assert.equal(readSupervisorNoticeDetails({ ...blocked, version: 1, delivery: "sent", testMode: "yes" }).testMode, null,
    "a foreign value is not a mode, and an old row without the field reads as unmarked");
});
