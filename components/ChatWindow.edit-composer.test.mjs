import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// CRLF checkouts must not break the multiline assertions.
const read = async (relative) => (await readFile(new URL(relative, import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const source = await read("./ChatWindow.tsx");
const inputSource = await read("./ChatInput.tsx");
const messageSource = await read("./MessageView.tsx");
const hookSource = await read("../hooks/useAgentSession.ts");
const draftSource = await read("../lib/draft-store.ts");
const css = await read("../app/native-theme.css");

// The ask: clicking "Edit from here" below a previous prompt turns that prompt's own box into
// the composer, carrying the prompt's text and the composer's full functionality, **while the
// conversation's composer stays at the bottom of the panel, untouched**.
//
// That rules out the shape that looks cheapest — moving the dock's composer into the row: the
// bottom box disappears, and anything the reader was typing there is now the rewrite's draft,
// so the sidebar's "Insert into chat", a quote, a restored submission and a `#` mention (all of
// which use the shell's `chatInputRef`) land in a box the reader is not looking at. Rejected
// too: a rewrite that prefills the dock's composer, because the clicked prompt's box never
// becomes the place the reader edits.
//
// So there are two cards with two drafts. They share one prop object, and differ in exactly the
// things that make them separate boxes: the draft key, the send source, the placement.

test("the dock's card is the conversation's, rendered in the dock and never moved", () => {
  assert.match(
    source,
    /<div className="chat-composer-dock">\{chatInputElement\}<\/div>/,
    "the bottom composer is the band's own child: no portal, no move, no moment when it is absent",
  );
  assert.doesNotMatch(source, /composerHost/, "no host node travels between two homes");
  // The dock's draft is the session's key, so a page reload and the sidebar's inserts keep
  // finding the box the reader composes new messages in.
  assert.match(
    source,
    /const chatInputElement = \(\s*<ChatInput\s*ref=\{chatInputRef\}\s*\{\.\.\.composerProps\}\s*placement="dock"[\s\S]*?draftKey=\{session\?\.id \?\? newSessionDraftKey \?\? undefined\}/,
  );
});

test("a prompt's row opens its own card, and the two cards share one prop object", () => {
  assert.match(source, /const composerProps = \{/, "one source keeps both cards complete");
  assert.match(
    source,
    /\{editComposerSlot && editingMessage \? createPortal\(editComposerElement, editComposerSlot\) : null\}/,
    "the row's card is portal-rendered into the box the row publishes",
  );
  assert.match(
    source,
    /const editComposerElement = \(\s*<ChatInput\s*ref=\{editComposerRef\}\s*\{\.\.\.composerProps\}\s*placement="inline"\s*autoFocus\s*draftKey=\{editDraftKey\}\s*onSend=\{\(text, images\) => handleSend\(text, images, "edit"\)\}/,
    "the row's card is the whole composer, and it sends as a rewrite",
  );
  // Its own key, never the session's: the two boxes must not trade text.
  assert.match(hookSource, /const editDraftKey = session\?\.id \? historyEditDraftKey\(session\.id\) : undefined;/);
  assert.match(draftSource, /export function historyEditDraftKey\(sessionId: string\): string/,
    "the key lives with the draft store, beside the other composer keys");
  assert.match(draftSource, /return `\$\{sessionId\}\$\{HISTORY_EDIT_SUFFIX\}`;/);
  // One box per news: the outbox tray, a running turn's steer and follow-up, the side chat, the
  // project and branch chips, the running-task discs and the session's banners stay with the
  // dock's card, so a notice is never shown twice and a queued item never restores into the box
  // the reader is not composing in.
  const rowCard = source.slice(source.indexOf("const editComposerElement = ("));
  for (const prop of [
    "queuedMessages={null}", "onQueuedMessageAction={undefined}", "onRecallQueue={undefined}",
    "onSteer={undefined}", "onFollowUp={undefined}", "onPromptWithStreamingBehavior={undefined}",
    "onSideChat={undefined}", "showProjectChip={false}", "branchChipCwd={null}",
    "modelError={null}", "workspaceUnavailable={null}", "modelScopeWarnings={[]}",
    "compactNotice={null}", "compactResult={null}", "retryInfo={null}", "summarizationRetry={null}",
    "branchSummaryPending={false}", "chatAccess={null}", "subagentsRunning={false}", "backgroundTasksRunning={0}",
  ]) {
    assert.ok(rowCard.includes(prop), `the row's card passes ${prop}`);
  }
  // Every control the dock's card has is in the shared object, so the row's card is not a plain
  // textarea with a Send button.
  for (const prop of [
    "onAttachFiles:", "onModelChange:", "onThinkingLevelChange:", "onToolPresetChange:",
    "slashCommands:", "inputHistory:", "onBuiltinCommand:", "cwd:", "projectPath:", "onCompact:",
  ]) {
    assert.ok(source.includes(`    ${prop}`), `the two cards share ${prop}`);
  }
});

test("the row's card opens with the prompt it rewrites, and a rejected send returns to it", () => {
  assert.match(
    source,
    /const editingMessage = useMemo\(\(\) => \{[\s\S]*?entryIds\.indexOf\(editEntryId\)[\s\S]*?message\.role === "user"/,
    "the row's prompt, read from the same window the row is rendered from",
  );
  assert.match(
    source,
    /editComposerRef\.current\?\.replaceMessage\(editingMessage\);/,
    "prefilled through the composer's own handle, so images and attached files come with it",
  );
  assert.match(source, /if \(!editingMessage \|\| !editComposerSlot\) return;/,
    "a reload mid-rewrite keeps the draft the row's box restored: replaceMessage refuses on a box that already holds text");
  assert.match(hookSource, /editChatInputRef\?: React\.RefObject<ChatInputHandle \| null>;/);
  assert.match(
    hookSource,
    /const input = destinationDraftKey && destinationDraftKey === editKey\s*\? \(opts\.editChatInputRef\?\.current \?\? opts\.chatInputRef\?\.current\)\s*: opts\.chatInputRef\?\.current;/,
    "a rewrite the server refused goes back to the row's box, not into the reader's draft below",
  );
});

test("the bottom composer never carries the branch, and an edit never touches it", () => {
  // Two boxes, two meanings: only a send from the editing row moves the leaf.
  assert.match(hookSource, /source: "dock" \| "edit" = "dock",/, "every send says which box it came from");
  assert.match(hookSource, /const sendDraftKey = source === "edit" \? editDraftKey : composerDraftKey;/);
  assert.match(hookSource, /const editTarget = source === "edit" \? editEntryId : null;/,
    "a send from the dock while a row is being rewritten is an ordinary new message");
  // Opening an edit no longer demands an empty dock composer: the bottom box is not part of it.
  assert.match(
    hookSource,
    /const handleEditContent = useCallback\(\(message: UserMessage, entryId: string\) => \{\s*if \(!session\?\.id\) return;[\s\S]*?setEdit\(entryId\);/,
  );
  assert.doesNotMatch(hookSource, /handleEditContent[\s\S]{0,400}chatInputRef\?\.current/,
    "the edit path must not reach into the dock's composer: a draft there is no reason to refuse an edit");
  // A cancelled rewrite leaves nothing behind, so the next "Edit from here" starts from the prompt.
  assert.match(hookSource, /clearDraft\(historyEditDraftKey\(session\.id\)\);/);
  // Steering and the outbox are the dock's box, so no pending-edit guard is needed on them.
  assert.doesNotMatch(hookSource, /A pending history edit must branch when sent/);
});

test("ChatInput keeps its full controls inline and only gives up the band's box", () => {
  assert.match(inputSource, /placement\?: "dock" \| "inline";/);
  assert.match(inputSource, /placement = "dock",/);
  assert.match(inputSource, /const inlinePlacement = placement === "inline";/);
  assert.match(inputSource, /className=\{inlinePlacement \? "chat-input-column is-inline" : "chat-input-column"\}/);
});

test("the editing row publishes its box and the bubble steps out", () => {
  assert.match(messageSource, /onEditSlot\?: \(el: HTMLDivElement \| null\) => void;/);
  assert.match(messageSource, /const editingRow = isEditing && !!onEditSlot;/);
  assert.match(messageSource, /className="message-edit-composer"/);
  assert.match(messageSource, /prev\.onEditSlot === next\.onEditSlot/,
    "the memo comparator compares the slot: a row that gains its box must re-render to publish it");
  assert.match(
    source,
    /onEditContent=\{handleEditContent\}\n\s*\/\/ [^\n]*\n\s*onEditSlot=\{handleEditComposerSlot\}/,
  );
  // The row the card opened in is the work: centre it, so the card's upward menus get their room.
  assert.match(source, /editComposerSlot\.scrollIntoView\(\{ block: "center" \}\);/);
});

test("the row's Cancel and Edit answer the phone's press, not only its click", () => {
  // The report: on an iPhone, "Edit from here" opens the row's composer and the tap on
  // Cancel does nothing. Two separate causes, both pinned here.
  //
  // 1. The footer's action chips are hover-revealed with `pointer-events: none`, and
  //    iPhone Safari reports `hover: hover` — `hover: none` never reveals them, so the
  //    tap passes straight through the Cancel button. `pointer: coarse` is the touch
  //    device's signal, and an editing row is a standing gesture that must be
  //    interactive without any hover at all.
  assert.match(
    css,
    /@media \(hover: none\), \(pointer: coarse\) \{\s*\.message-copy-actions,\s*\.user-msg-actions,[\s\S]*?\n\}/,
    "the row's actions are revealed and pointer-live on every touch device",
  );
  const block = css.slice(css.indexOf('/* "Edit from here"'));
  assert.match(
    block,
    /\.message-user\.is-editing \.message-copy-actions,\s*\.message-user\.is-editing \.user-msg-actions \{\s*opacity: 1;\s*pointer-events: auto;/,
    "the editing row's Cancel stays reachable the moment the row opens, with no hover to earn it",
  );
  // 2. iOS Safari can consume the tap that dismisses its keyboard and deliver no click;
  //    the buttons act at the touch's lift (the reducer is pinned in lib/touch-press.test.mjs).
  assert.match(messageSource, /const editPress = useTouchPress\(/);
  assert.match(messageSource, /const cancelPress = useTouchPress\(/);
  assert.match(messageSource, /\{\.\.\.editPress\}/, "\"Edit from here\" spreads the press props");
  assert.match(messageSource, /\{\.\.\.cancelPress\}/, "Cancel spreads the press props");
  assert.doesNotMatch(messageSource, /onClick=\{onCancelEdit\}/,
    "Cancel no longer answers only the click iOS can swallow");
});

test("the row lifts its card so the composer's menus stay reachable", () => {
  const block = css.slice(css.indexOf('/* "Edit from here"'));
  assert.match(block, /\.message-user\.is-editing \{\s*position: relative;\s*z-index: 30;/,
    "the row paints above the rows that follow it: a menu that grows upward must not be buried");
  assert.match(block, /\.message-edit-composer \{\s*width: min\(100%, 720px\);/);
  assert.match(block, /\.message-edit-composer \.chat-composer-wrap \{\s*max-width: none;/,
    "the row owns the width: the band's centring is dropped for a card inside a message row");
});
