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
  const cardAt = source.indexOf("<SendLaterPendingCard task=");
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
  const prepareAt = source.lastIndexOf("ComposerPrepareRow open={pendingSendLater.length > 0}", bandAt);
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
  assert.match(card, /pointer-events:\s*none/, "the prompt bubble must scroll through the overlay");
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
  assert.match(bubble, /overflow:\s*hidden/, "the collapsed prompt clips instead of creating a giant band");
  const expanded = cssRule(css, ".send-later-pending-bubble.is-expanded");
  assert.match(expanded, /pointer-events:\s*auto/, "the expanded prompt can be scrolled directly");
  assert.match(expanded, /overflow-y:\s*auto/, "the expanded prompt keeps the full text readable");
  assert.match(expanded, /max-height:/, "even the expanded prompt has a bounded height");
  assert.match(pendingSource, /aria-expanded={expanded}/, "the long-prompt expand control exposes its state");
  assert.match(pendingSource, /text.length > 240/, "only prompts that need expansion get the extra control");
});

function cssRule(haystack, selector) {
  const at = haystack.indexOf("\n" + selector + " {");
  assert.notEqual(at, -1, selector + " is gone from app/native-theme.css");
  const end = haystack.indexOf("}", at);
  return haystack.slice(at, end);
}
