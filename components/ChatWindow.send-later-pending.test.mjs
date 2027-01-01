import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const css = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");
const pendingSource = await readFile(new URL("./ComposerSendLater.tsx", import.meta.url), "utf8");

/**
 * A Send Later prompt a running conversation is waiting for stays sticky above the composer.
 *
 * The report: with a run in flight, a prompt scheduled into the conversation was rendered at the
 * end of the transcript - before the live turn's rows. The moment the thinking block streamed out,
 * the live rows appended below the waiting prompt and pushed it up the screen, away from the
 * composer it is supposed to wait above.
 *
 * The waiting card is a composer-band row: the same fold the outbox tray opens on
 * (components/ComposerPrepareRow.tsx), docked above the composer dock, inside the band the tail
 * spacer measures - so joining or leaving moves no transcript pixel, and the streaming thinking
 * block can never stack below it.
 */

test("the waiting Send Later card is not a transcript row", () => {
  const streamingAt = source.indexOf("<StreamingReply");
  assert.notEqual(streamingAt, -1, "StreamingReply is gone");
  const cardAt = source.indexOf("<SendLaterPendingCard");
  assert.notEqual(cardAt, -1, "the waiting card is gone from ChatWindow");
  assert.ok(cardAt > streamingAt,
    "the waiting card must not render before the live turn's rows at the transcript tail");

  // The transcript tail, between the message list and the streaming reply, renders no pending card.
  const tail = source.slice(streamingAt - 1200, streamingAt);
  assert.ok(!tail.includes("pendingSendLater.map"),
    "the transcript tail must not render the waiting Send Later prompts");
});

test("the waiting Send Later card is a band row docked above the composer", () => {
  const dockAt = source.indexOf('<div className="chat-composer-dock">');
  assert.notEqual(dockAt, -1, "the composer dock is gone");
  const bandAt = source.indexOf('className="chat-send-later-dock"');
  assert.notEqual(bandAt, -1, "the send-later dock band is gone");
  assert.ok(bandAt < dockAt, "the waiting prompts dock above the composer card");

  // It opens and closes on the tray's own curve, like the outbox row.
  const prepareAt = source.lastIndexOf("ComposerPrepareRow open={pendingSendLater.length > 0 || sendLaterOptimistic !== null}", bandAt);
  assert.notEqual(prepareAt, -1,
    "the band row must fold with ComposerPrepareRow, not land in one frame");
  const liveFilesAt = source.indexOf('<div className="chat-live-files">');
  assert.ok(prepareAt > liveFilesAt, "the row sits below the live Edited files band");
});

test("the send-later dock band is the composer's own centred column", () => {
  const dock = cssRule(css, ".chat-send-later-dock");
  assert.match(dock, /var\(--composer-band-inline-padding, 16px\)/,
    "the band carries the inset every docked card takes, never a literal");
  const row = cssRule(css, ".chat-send-later-dock-row");
  assert.match(row, /var\(--chat-content-max-width, 820px\)/,
    "the waiting card is one centred column with the composer's card");
  assert.match(row, /justify-content:\s*flex-end/, "the prompt stays on the reader's side");
  assert.match(dock, /pointer-events:\s*none/, "the band's margins scroll the chat");
  assert.match(row, /pointer-events:\s*none/, "the full row must not block the conversation scroller");

  // The transcript-flow margin is gone: the card no longer sits between conversation rows.
  const card = cssRule(css, ".send-later-pending");
  assert.match(card, /pointer-events:\s*none/, "the card and its margins remain transparent outside the prompt");
  const controls = cssRule(css, ".send-later-pending-row > button,\n.send-later-pending-field,\n.send-later-pending-bubble .message-attached-file-head");
  assert.match(controls, /pointer-events:\s*auto/, "the card's actual controls keep the pointer");
  assert.ok(!controls.includes(".send-later-pending-row,"),
    "the row itself must stay pointer-transparent so a wheel over it can reach the transcript");
  assert.ok(!controls.includes(".message-attached-file-body"),
    "the read-only attachment preview must not become a scroll dead zone");
  assert.ok(!/margin:[^;]*auto/.test(card),
    "the card no longer carries the transcript tail's trailing margin");
  const bubble = cssRule(css, ".send-later-pending-bubble");
  assert.match(bubble, /max-height:/, "a long pending prompt must not grow the overlay without bound");
  assert.match(bubble, /pointer-events:\s*auto/, "the prompt can be scrolled directly without expanding it");
  assert.match(bubble, /overflow-y:\s*auto/, "the prompt is always scrollable");
  assert.match(bubble, /overscroll-behavior:\s*contain/, "scrolling the prompt does not chain into the conversation");
  assert.ok(!css.includes(".send-later-pending-bubble.is-expanded"), "the old expanded-only scroll state is gone");
  assert.ok(!pendingSource.includes("send-later-pending-expand"), "the long-prompt arrow control is gone");
  assert.ok(!pendingSource.includes("aria-expanded={expanded}"), "the prompt no longer has an expand state");
});

test("the New Session page keeps its scheduled prompt's card without a remount", () => {
  // The report: open a New Session page, arm Send Later, press Send - the page went back to
  // the blank welcome with no prompt. The optimistic "Creating" row folded, and the real
  // waiting card never landed: pendingSendLaterTasks shows a folder-targeted task only to a
  // page whose dock record claims it, and the page read that record once at mount. Scheduling
  // from THIS page writes the task id into the record (useAgentSession markSendLaterDockPage)
  // without moving newSessionCwd and without a remount - so the record read must follow the
  // task store's news, and the real card takes the optimistic row's slot in the same beat.
  const memoStart = source.indexOf("const folderDockIds = useMemo(");
  assert.notEqual(memoStart, -1, "the folder dock record read is gone from ChatWindow");
  const memo = source.slice(memoStart, source.indexOf(");", memoStart));
  assert.match(memo, /[isNew,s*newSessionCwd,s*scheduledTasks,s*]/,
    "the dock record must re-read when the task store changes, not only on a page remount");
});

test("a folder-targeted row's Send now hands the press to the page's own send flow", () => {
  // The ↑ on a row the New Session page scheduled by folder: the task has no conversation, so
  // running it (the old flow) prompted a conversation the reader could not see - the page stayed
  // empty and the sidebar hid the new row under the Scheduled relation. The page now takes the
  // ordinary send's road in its hook: the card retires at the click, the prompt lands as the
  // conversation's row, the conversation opens, the task is retargeted at it, and the run starts.
  assert.match(source, /onSendNow=\{task\.targetSessionId \? undefined : handleSendNowTask\}/,
    "only a row with no conversation takes the page's flow; a targeted row keeps the card's own run");
  assert.match(source, /promptEntranceTarget, completePromptEntrance, failPromptEntrance, sendLaterOptimistic,\s*handleSendNowTask, sendNowInFlight,/,
    "the press and the dock both answer to the hook's send-now machinery");
  assert.match(source, /messages,\s*isNew \? newSessionCwd : null,\s*sendNowInFlight,/,
    "the dock filter gets the in-flight set: a task this page sent now never reappears as a card mid-run");
  assert.match(pendingSource, /if \(onSendNow\) \{[\s\S]*?await onSendNow\(task\);\s*return;/,
    "the card hands the press to the page and shows the row's own error when the page's flow throws");
});

function cssRule(haystack, selector) {
  const at = haystack.indexOf("\n" + selector + " {");
  assert.notEqual(at, -1, selector + " is gone from app/native-theme.css");
  const end = haystack.indexOf("}", at);
  return haystack.slice(at, end);
}
