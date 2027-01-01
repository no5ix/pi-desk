import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import ts from "typescript";
import { createJiti } from "jiti";

/**
 * Send Later's press, pinned at the one place the reader meets it: the composer's Send.
 *
 * The armed moment is picked once and read for as long as the draft lives, so it goes stale —
 * arm 15:00, write, press Send at 15:20. The composer used to answer that press by disabling
 * the button and carrying the reason as a tooltip, which under a finger is nothing at all
 * ("I set the time, clicked Send, and nothing happened"). So the press must be taken, must
 * create no task, must keep the words and the armed moment, and must raise the notice.
 *
 * `handleSend` is lifted out of the component and run in a bare VM context, the way
 * components/ChatInput.test.mjs does for the send paths: what the sandbox provides is exactly
 * what the closure reads. There is no `sendLaterExpired` name in the sandbox, so a closure that
 * still leaned on the pill's 5s tick would throw here — which is the point.
 */

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { sendLaterTimeIsValid } = await jiti.import("@/lib/send-later.ts");

function chatInputCallback(name, context) {
  const sourceText = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  const source = ts.createSourceFile("ChatInput.tsx", sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function findCallback(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) {
      return node.initializer.arguments[0];
    }
    return ts.forEachChild(node, findCallback);
  }
  return new Script(ts.transpileModule(findCallback(source).getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText).runInNewContext(context);
}

const MINUTE = 60_000;

function composer({ at, armed = true, value = "the prompt", streaming = false, onSendLater } = {}) {
  const calls = { builtin: [], sends: [], later: [], clears: [], notices: [], sentDrafts: [], drafts: [], deviceCopies: [] };
  const context = {
    value,
    // handleSend reads the current draft owner to clean up a temporary draft when
    // ensureNewSession promotes the composer to its newly created session.
    draftKeyRef: { current: "existing-session-draft" },
    clearSentDraft: (key) => calls.sentDrafts.push(key),
    clearDraft: (key) => calls.drafts.push(key),
    clearDeviceCopy: (key) => calls.deviceCopies.push(key),
    attachedImages: [],
    attachedFilesRef: { current: [] },
    canSendBlankPrompt: false,
    onAudioUnlock() {},
    sendLaterArmed: armed,
    sendLaterAt: at,
    sendLaterTimeIsValid,
    setSendLaterAt: (next) => calls.clears.push(next),
    setSendLaterPastNotice: (next) => calls.notices.push(next),
    workspaceUnavailable: null,
    isStreaming: streaming,
    // The pill's fold is a CSS animation; in the sandbox the press takes the reduced-motion
    // path (no timer), and the real 220ms fold is pinned by the ordering assertions below.
    prefersReducedMotion: () => true,
    PREPARE_ROW_ANIM_MS: 220,
    runBuiltinCommand: async (prompt) => { calls.builtin.push(prompt); return true; },
    onSend: (text) => calls.sends.push(text),
    // The user's stand-in is handed `calls` as a 4th argument so a test can observe the
    // pill's state at the very moment the schedule is asked for (the ordering tests).
    onSendLater: onSendLater
      ? (text, images, at) => onSendLater(text, images, at, calls)
      : (text, images, at) => { calls.later.push([text, at]); },
    async submitResolvedMessage(text, images, submit) {
      calls.sends.push(text);
      // Match the real helper: only an explicit false means rejection. A void
      // callback is a successful synchronous submission.
      const accepted = await submit(text, images);
      return accepted !== false;
    },
  };
  return { calls, send: chatInputCallback("handleSend", context) };
}

test("an expired Send Later moment creates no task, keeps the draft, and raises the notice", async () => {
  const armed = Date.now() - MINUTE;
  const f = composer({ at: armed });
  await f.send();
  assert.deepEqual(f.calls.later, [], "a moment in the past schedules nothing: the scheduler would run the prompt at once");
  assert.deepEqual(f.calls.sends, [], "the press does not fall back to sending the prompt now");
  assert.deepEqual(f.calls.clears, [], "the armed moment survives the refusal, so the same gesture can fix it");
  assert.deepEqual(f.calls.notices, [true], "the press is refused in words, not by a disabled button answering nothing");
});

test("a future Send Later moment creates the task once and drops the moment", async () => {
  const armed = Date.now() + 10 * MINUTE;
  const f = composer({ at: armed });
  await f.send();
  assert.equal(f.calls.later.length, 1, "one accepted schedule per press");
  assert.equal(f.calls.later[0][0], "the prompt");
  assert.equal(new Date(f.calls.later[0][1]).getTime(), armed, "the wire carries the moment the reader armed");
  assert.deepEqual(f.calls.clears, [null], "one-shot: an accepted schedule clears the pill, so one pill never schedules two runs");
  assert.deepEqual(f.calls.notices, [], "a moment that is good says nothing");
});

test("the pill folds with the composer, before the prompt pops out as the waiting row", async () => {
  // The expected press: the card folds, the armed moment folds, and only then does the
  // prompt pop out into the send-later dock. So by the time the schedule is asked for the
  // waiting row, the pill is already gone; acceptance never touches it again.
  const armed = Date.now() + 10 * MINUTE;
  let accept;
  const clearsAtSchedule = [];
  const f = composer({
    at: armed,
    onSendLater: (text, images, at, calls) => {
      clearsAtSchedule.push([...calls.clears]);
      return new Promise((resolve) => { accept = resolve; });
    },
  });
  const sending = f.send();
  await Promise.resolve();
  assert.deepEqual(clearsAtSchedule, [[null]], "the pill is folded before the schedule is asked to put the prompt on screen");
  assert.deepEqual(f.calls.clears, [null], "the moment folds with the composer, not after the scheduler answers");
  accept(true);
  await sending;
  assert.deepEqual(f.calls.clears, [null], "one fold per press: acceptance touches the pill no further");
});

test("an accepted Send Later clears the temporary draft parked during new-session promotion", async () => {
  const armed = Date.now() + 10 * MINUTE;
  const cleared = { sent: [], drafts: [], copies: [] };
  const context = {
    value: "the prompt",
    attachedImages: [],
    attachedFilesRef: { current: [] },
    canSendBlankPrompt: false,
    onAudioUnlock() {},
    sendLaterArmed: true,
    sendLaterAt: armed,
    sendLaterTimeIsValid,
    setSendLaterAt() {},
    setSendLaterPastNotice() {},
    workspaceUnavailable: null,
    isStreaming: false,
    prefersReducedMotion: () => true,
    PREPARE_ROW_ANIM_MS: 220,
    runBuiltinCommand: async () => false,
    draftKeyRef: { current: "new-session-draft" },
    clearSentDraft: (key) => cleared.sent.push(key),
    clearDraft: (key) => cleared.drafts.push(key),
    clearDeviceCopy: (key) => cleared.copies.push(key),
    async submitResolvedMessage(text, images, submit) {
      const accepted = await submit(text, images);
      return accepted !== false;
    },
    onSendLater: async () => {
      // ensureNewSession promotes the composer while the schedule request is pending.
      context.draftKeyRef.current = "created-session-id";
      return true;
    },
  };
  const send = chatInputCallback("handleSend", context);
  await send();
  assert.deepEqual(cleared.sent, ["new-session-draft"]);
  assert.deepEqual(cleared.drafts, ["new-session-draft"]);
  assert.deepEqual(cleared.copies, ["new-session-draft"]);
});

test("a rejected async Send Later hands the scheduled moment back with the words", async () => {
  // The pill folds on the accepted press; the refusal restores the prompt, and the hook's
  // restoreSubmission re-arms the moment with it (armSendLaterAt). Here the stand-in calls
  // setSendLaterAt(armed) the way that restore does, so the pill's record reads as the
  // reader sees it: folded by the press, reopened by the refusal.
  const armed = Date.now() + 10 * MINUTE;
  const f = composer({
    at: armed,
    onSendLater: async (text, images, at, calls) => {
      calls.clears.push(armed); // restoreSubmission's armSendLaterAt(restoredMoment)
      return false;
    },
  });
  await f.send();
  assert.deepEqual(f.calls.clears, [null, armed], "the pill folds on the press and opens again when the schedule is refused");
});

test("an armed Send Later schedules while a run is live, instead of queueing into it", async () => {
  const armed = Date.now() + 10 * MINUTE;
  const f = composer({ at: armed, streaming: true });
  await f.send();
  assert.equal(f.calls.later.length, 1, "the press schedules even while the session runs");
  assert.deepEqual(f.calls.clears, [null]);
});

test("a blank card's Send Later schedules a Continue while a run is live", async () => {
  const armed = Date.now() + 10 * MINUTE;
  const f = composer({ at: armed, streaming: true, value: "" });
  await f.send();
  assert.equal(f.calls.later.length, 1);
  assert.equal(f.calls.later[0][0], "Continue", "the blank arrow's prompt is the one scheduled");
});

test("async submission completion is awaited before the composer draft is cleared", () => {
  const source = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  const start = source.indexOf("const submitResolvedMessage = useCallback");
  const end = source.indexOf("}, [draftKey, clearInput, sessionMentionTargetsRef, waitForSubmissionFold, onSubmissionPendingChange]);", start);
  assert.notEqual(start, -1, "submitResolvedMessage is missing");
  assert.notEqual(end, -1, "submitResolvedMessage boundary is missing");
  const submit = source.slice(start, end);
  const awaitAt = submit.indexOf("const accepted = await (submissionResult");
  const clearAt = submit.indexOf("if (!clearBeforeSubmit && unchanged()) clearInput()");
  assert.ok(awaitAt !== -1 && clearAt > awaitAt,
    "the composer must retain its prompt until the async send callback settles");
  assert.match(submit, /if \(accepted === false\) \{[\s\S]*?setValue\(retryDraft\.value\);[\s\S]*?return false;/,
    "a refused schedule must restore the draft and report the refusal");
});

test("the Send button and Enter route an armed press to handleSend, not sendQueued", () => {
  const source = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
  assert.match(source, /onClick=\{showStop \? stopRuns : sendLaterPress \? handleSend : isStreaming/, "the button schedules an armed press while streaming");
  assert.match(source, /isStreaming && \(onSteer \|\| onFollowUp\) && !sendLaterTakesPress/, "Enter queues only when no Send Later moment is armed");
  assert.match(source, /const sendLaterPress = !showStop && sendLaterTakesPress/, "the Stop disc keeps its meaning when no arrow is up");
});

test("a slash command is a command to run now, never a schedule, even with a moment armed", async () => {
  const f = composer({ at: Date.now() + 10 * MINUTE, value: "/status" });
  await f.send();
  assert.deepEqual(f.calls.builtin, ["/status"]);
  assert.deepEqual(f.calls.later, [], "the pill does not turn a command into a scheduled run");
  assert.deepEqual(f.calls.notices, []);
});
