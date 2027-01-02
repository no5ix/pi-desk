import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const css = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");
const pendingSource = await readFile(new URL("./ComposerSendLater.tsx", import.meta.url), "utf8");
const hookSource = await readFile(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8");
const shellSource = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const sidebarSource = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");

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
  // The bubble is the queued steering panel's surface: a waiting prompt and the queued rows are
  // one set of not-yet-sent messages above the composer's solid card, so the bubble wears the
  // panel's `--surface` plate and the panel's own dashed edge (the token names the shorthand).
  const queuePanel = cssRule(css, ".composer-queue-panel");
  assert.match(bubble, /background:\s*var\(--surface\)/, "the bubble takes the queue panel's surface");
  assert.match(queuePanel, /background:\s*var\(--surface\)/, "the queue panel keeps that surface");
  assert.match(bubble, /border:\s*var\(--send-later-edge\)/, "the bubble's edge is the shared token");
  assert.match(queuePanel, /border:\s*1px dashed var\(--border\)/, "the queue panel's edge is the neutral dash");
  assert.match(css, /--send-later-edge:\s*1px dashed var\(--border\);/,
    "the token IS the queue panel's shorthand: the two edges cannot drift");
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

test("a Send now press hands the click to the page's own send flow", () => {
  // The ↑ on a row the New Session page scheduled by folder: the task has no conversation, so
  // running it (the old flow) prompted a conversation the reader could not see - the page stayed
  // empty and the sidebar hid the new row under the Scheduled relation. The page now takes the
  // ordinary send's road in its hook: the card retires at the click, the prompt lands as the
  // conversation's row, the conversation opens, the task is retargeted at it, and the run starts.
  // The same road now also carries a row naming THIS conversation: the report was the card
  // vanishing in one frame and the prompt landing in the transcript with no entrance, the
  // scheduler's plain run arriving minutes late to a page that never marked the send.
  assert.match(source, /onSendNow=\{task\.targetSessionId && task\.targetSessionId !== session\?\.id \? undefined : handleSendNowTask\}/,
    "a row with no conversation AND a row naming this conversation take the page's flow; only a row naming another conversation keeps the card's own run");
  assert.match(source, /promptEntranceTarget, completePromptEntrance, failPromptEntrance, sendLaterOptimistic,\s*handleSendNowTask, sendNowInFlight,/,
    "the press and the dock both answer to the hook's send-now machinery");
  assert.match(source, /messages,\s*isNew \? newSessionCwd : null,\s*sendNowInFlight,/,
    "the dock filter gets the in-flight set: a task this page sent now never reappears as a card mid-run");
  assert.match(pendingSource, /if \(onSendNow\) \{[\s\S]*?await onSendNow\(task\);\s*return;/,
    "the card hands the press to the page and shows the row's own error when the page's flow throws");
});

test("send now plays the ordinary send's animations and marks the sidebar at the click", () => {
  // The click's three beats, pinned in the hook: the in-flight filter retires the card at the
  // click (the dock folds closed on the same curve the card's × closes on - ComposerPrepareRow,
  // never a one-frame vanish); the prompt enters the transcript as the ordinary send's user row
  // with the entrance gate armed on its committed node (lib/prompt-entrance.ts, the same
  // 420ms movement a prompt sent from the New Session page plays); and the sidebar's running
  // mark is asked for at the click, because the scheduler's own agent_start lands seconds
  // later and the row's refreshing icon is expected beside "Waiting for model...".
  assert.match(hookSource, /const handleSendNowTask = useCallback[\s\S]*?sendNowInFlightRef\.current = new Set\(\[\.\.\.sendNowInFlightRef\.current, task\.id\]\);/,
    "the card retires at the click: the in-flight filter is set before anything is sent");
  assert.match(hookSource, /const handleSendNowTask = useCallback[\s\S]*?const entranceDone = armPromptEntrance\(submissionId\);/,
    "the send-now row carries the ordinary send's prompt entrance");
  assert.match(hookSource, /const handleSendNowTask = useCallback[\s\S]*?await entranceDone\.catch\(\(\) => null\);[\s\S]*?beginRunTiming\(\);[\s\S]*?setAgentPhase\(\{ kind: "waiting_model" \}\);/,
    "the run's timing and 'Waiting for model...' begin after the entrance settles, while a switch cancellation is handled explicitly");
  assert.match(hookSource, /const localTarget = targetSessionId != null[\s\S]*?if \(localTarget\) onSendNowRunningChange\?\.\(targetSessionId\);/,
    "the sidebar's optimistic running mark is asked for at the click on a row targeting this conversation");

  // The mark's route through the shell: AppShell owns it, the sidebar overlays it onto the
  // running set its rows read, and the server's running feed clears the overlay the frame it
  // covers the id - the feed alone keeps the mark after that.
  assert.match(shellSource, /onSendNowRunningChange=\{setSendNowRunningId\}/,
    "the shell receives the send-now running mark from the chat page");
  assert.match(shellSource, /optimisticRunningSessionId=\{sendNowRunningId\}/,
    "the sidebar is handed the send-now running mark");
  assert.match(shellSource, /if \(sendNowRunningId && runningSessionIds\.has\(sendNowRunningId\)\) setSendNowRunningId\(null\)/,
    "the server's running feed takes the mark over: the overlay retires when the set covers it");
  assert.match(sidebarSource, /const displayRunningSessionIds = useMemo\(/,
    "the rows read the server set plus the send-now overlay");
  assert.match(sidebarSource, /runningConversationIds\(displayRunningSessionIds, backgroundTasksRunningBySession\)/,
    "the running mark and the live tier follow the overlay");
});

test("the waiting row's pill and its send-now, edit and × appear at the same time", () => {
  // The asked rule, twice over: the pill, send-now, edit and × "should appear at the same
  // time", with "a proper and smooth appearance animation". So the whole row - the pill capsule
  // and all three round plates - fades, rises and settles as ONE object in one beat: one
  // animation on the row, no per-button delays (a stagger read as the buttons trailing the pill
  // and is what the reader rejected the first time).
  const appear = cssRule(css, ".composer-prepare-row.is-open .send-later-pending-row");
  assert.match(appear, /animation: send-later-row-in calc\(var\(--dur-prepare-row\) \* 1\.5\) /,
    "the entrance is 1.5 of the band's curve (330ms): the reader asked for it slower by 50%");
  assert.match(appear, /backwards/, "the row is held at its from state for the animation's first frame");
  assert.ok(!css.includes("send-later-action-in"), "the per-button stagger is gone: the controls do not arrive one by one");
  assert.ok(!/\.send-later-pending-row[^\n]*\{[^}]*animation-delay/.test(css),
    "no button trails the pill: the pill and the three actions share one beat");
  const keyframes = cssRule(css, "@keyframes send-later-row-in");
  assert.match(keyframes, /opacity: 0/, "the row fades in");
  assert.match(keyframes, /transform: translateY\([^)]+\) scale\(/, "the row rises and settles into its measure");
  assert.ok(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.composer-prepare-row\.is-open \.send-later-pending-row \{\s*animation: none;/.test(css),
    "the reduced-motion reader gets the row at rest, no flight");
});

test("the Send click shows the pill, the time and the three actions in one beat; the swap rides in place", () => {
  // The flow as told: click Send, the message and the time show up - and ONE SECOND LATER the
  // send-now, edit and x show up "using a different animation". Expected: all of it on the
  // click, on the same animation. Two halves:
  // (a) the optimistic Creating row carries the task's FULL shape - the pill AND the three
  //     round plates - from the first beat, the plates disabled until the task exists;
  // (b) the row the create's answer swaps in is marked quiet and does not fly in again, so the
  //     plates only lift their disable when the task lands.
  const creatingAt = pendingSource.indexOf("export function SendLaterCreatingCard");
  assert.notEqual(creatingAt, -1, "the optimistic Creating card is gone");
  const nextExport = pendingSource.indexOf("export function", creatingAt + 10);
  const creating = pendingSource.slice(creatingAt, nextExport === -1 ? undefined : nextExport);
  assert.match(creating, /<SendLaterIconButton[\s\S]*?<SendNowIcon\s*\//, "the Creating row carries send-now from the first beat");
  assert.match(creating, /<EditPromptIcon\s*\//, "the Creating row carries the pencil from the first beat");
  assert.match(creating, /<SendLaterClearButton/, "the Creating row carries the x from the first beat");
  assert.match(creating, /disabled/, "the plates are inert until the task exists");
  assert.match(pendingSource, /suppressEntrance = false/, "the real card can suppress its own entrance");
  assert.match(pendingSource, /"composer-send-later-row send-later-pending-row send-later-pending-row--quiet"/,
    "the suppressed row takes the quiet class");
  const quiet = cssRule(css, ".composer-prepare-row.is-open .send-later-pending-row--quiet");
  assert.match(quiet, /animation: none/, "the swapped-in row rides in place: no second flight");
  assert.match(source, /const sendLaterSwapBeat = sendLaterOptimistic === null && sendLaterPrevOptimisticRef\.current !== null;/,
    "the swap beat is detected when the optimistic row leaves");
  assert.match(source, /if \(sendLaterSwapBeat\) sendLaterQuietIdsRef\.current\.add\(task\.id\);/,
    "a task that first joins on the swap beat is quiet for the life of this dock");
  assert.match(source, /suppressEntrance=\{sendLaterQuietIdsRef\.current\.has\(task\.id\)\}/,
    "the quiet mark reaches the card that replaces the Creating row");
  // And no colour story: the Creating row's disabled plates keep the FINAL ink (the plain
  // disabled fade to 0.5 made them shallow at the click and deep when the answer enabled
  // them - the shallow-to-deep change a second later is the report).
  const ink = cssRule(css, ".send-later-pending-creating .composer-send-later-action:disabled");
  assert.match(ink, /opacity: 1/, "the plates appear at their final ink");
  assert.match(ink, /cursor: default/, "the disable rides the attribute and the cursor, not the ink");
  // No dot: the breathing dot on the pill after "in 1 h" read as a stray bullet and the
  // reader asked it gone - the plate shape is the whole in-flight sign.
  assert.ok(!creating.includes("send-later-pending-creating-dot"), "the Creating pill carries no dot");
  assert.ok(!css.includes("send-later-pending-creating-dot"), "the dot rule is gone from the sheet");
});

function cssRule(haystack, selector) {
  const at = haystack.indexOf("\n" + selector + " {");
  assert.notEqual(at, -1, selector + " is gone from app/native-theme.css");
  const end = haystack.indexOf("}", at);
  return haystack.slice(at, end);
}
