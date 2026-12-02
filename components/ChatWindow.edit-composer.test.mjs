import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// CRLF checkouts must not break the multiline assertions.
const read = async (relative) => (await readFile(new URL(relative, import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const source = await read("./ChatWindow.tsx");
const inputSource = await read("./ChatInput.tsx");
const messageSource = await read("./MessageView.tsx");
const css = await read("../app/native-theme.css");

// The ask: clicking "Edit from here" below a previous prompt turns that prompt's own box into
// the composer, carrying the prompt's text, with the composer's full functionality. Two shapes
// could do that and both are wrong here:
//
//  - a SECOND composer instance in the row: two drafts, two device-copy keys, two sets of
//    banners, and every handle the app holds (the sidebar's "Insert into chat", a quote, a
//    restored submission, a `#` mention) pointed at the box the reader is not looking at;
//  - a moved React element (the dock's composer re-rendered under the row): the click's own
//    commit is the one that moves it, so the instance unmounts in the commit whose draft has
//    not been written yet — the text the click just restored into the box is thrown away.
//
// So the app keeps ONE instance, portaled into a host node, and moves only that node in the
// DOM. The row publishes its box; the dock keeps its band, its fade and its widgets.

test("the composer is one instance portaled into a host node the shell moves", () => {
  assert.match(source, /const \[composerHost, setComposerHost\] = useState<HTMLDivElement \| null>\(null\);/);
  assert.match(source, /host\.className = "chat-composer-host";/);
  assert.match(
    source,
    /\{composerHost \? createPortal\(chatInputElement, composerHost\) : null\}/,
    "the card renders once, into the host — never twice into two boxes",
  );
  assert.doesNotMatch(
    source,
    /^\s*\{chatInputElement\}$/m,
    "the dock must not render the card directly: a second mount point is a second composer",
  );
  // Only the host node moves, so the draft, the attachments, the caret, the measured textarea
  // and any open menu survive the trip.
  assert.match(source, /const target = editComposerSlot \?\? dockComposerRef\.current;/);
  assert.match(source, /if \(!target \|\| composerHost\.parentElement === target\) return;/);
  assert.match(source, /target\.appendChild\(composerHost\);/);
  assert.match(source, /const dockComposerRef = useRef<HTMLDivElement \| null>\(null\);/);
  assert.match(source, /<div ref=\{dockComposerRef\} className="chat-composer-dock" \/>/);
  // The editing row's box wins while it exists; taking it away (cancel, send, a session switch,
  // a row evicted from the rendered window) puts the card back in the dock.
  assert.match(source, /const \[editComposerSlot, setEditComposerSlot\] = useState<HTMLDivElement \| null>\(null\);/);
  assert.match(source, /const handleEditComposerSlot = useCallback\(\(el: HTMLDivElement \| null\) => \{\s*setEditComposerSlot\(el\);/);
  // The row being rewritten is the work: centre it so the card's upward menus get their room.
  assert.match(source, /editComposerSlot\.scrollIntoView\(\{ block: "center" \}\);/);
});

test("the editing row is the composer's placement, and the card is told so", () => {
  assert.match(
    source,
    /const composerPlacement = editComposerSlot \? "inline" as const : "dock" as const;/,
    "the row owns the width and the alignment, so the card must drop the band's gutters",
  );
  assert.match(source, /placement=\{composerPlacement\}/);
  assert.match(
    source,
    /onEditContent=\{handleEditContent\}\n\s*\/\/ [^\n]*\n\s*onEditSlot=\{handleEditComposerSlot\}/,
    "the row that owns the prompt publishes the box its composer moves into",
  );
});

test("ChatInput keeps its full controls inline and only gives up the band's box", () => {
  assert.match(inputSource, /placement\?: "dock" \| "inline";/);
  assert.match(inputSource, /placement = "dock",/);
  assert.match(inputSource, /const inlinePlacement = placement === "inline";/);
  assert.match(
    inputSource,
    /className=\{compact \? undefined : `chat-input-shell\$\{inlinePlacement \? " is-inline" : ""\}`\}/,
  );
  // The band's gutter and the column's centring are the dock's; the row already chose both.
  assert.match(inputSource, /padding: compact \|\| inlinePlacement \? 0 : "0 16px 8px",/);
  assert.match(inputSource, /className=\{inlinePlacement \? "chat-input-column is-inline" : "chat-input-column"\}/);
  assert.match(
    inputSource,
    /style=\{inlinePlacement \? undefined : \{ maxWidth: "var\(--chat-content-max-width, 820px\)", margin: "0 auto" \}\}/,
  );
});

test("the prompt's own box becomes the composer, and the bubble steps out of the way", () => {
  assert.match(messageSource, /const editingRow = isEditing && !!onEditSlot;/);
  assert.match(messageSource, /className=\{`message-user\$\{editingRow \? " is-editing" : ""\}`\}/);
  assert.match(messageSource, /className="message-edit-composer"/);
  assert.match(messageSource, /ref=\{onEditSlot\}/);
  assert.match(messageSource, /role="group"/);
  assert.match(messageSource, /aria-label=\{t\("i18n\.editFromHere"\)\}/);
  // The bubble is drawn only while the row is not the editing one: the reader sees the prompt
  // in the composer, not the same words twice.
  assert.match(messageSource, /\{!editingRow && \(/);
  assert.match(messageSource, /maxWidth: "min\(78%, 660px\)"/);
  // MessageView's memo comparator is hand-written: a prop it does not compare never lands.
  assert.match(messageSource, /&& prev\.onEditSlot === next\.onEditSlot/);
  // The row keeps the Cancel control that returns the card to the dock.
  assert.match(messageSource, /\{t\("i18n\.editFromHere"\)\}/);
});

test("the sheet styles the card's second home", () => {
  const rule = (selector) => {
    const at = css.indexOf(selector);
    assert.ok(at >= 0, `${selector} is missing from app/native-theme.css`);
    return css.slice(at, css.indexOf("}", at) + 1);
  };
  // The host takes the pointer because the dock's band rule is not above it in a message row.
  assert.match(rule(".chat-composer-host {"), /pointer-events: auto;/);
  // A composer needs a wider box than a prose bubble: the row carries the `+`, the prompt, Send.
  assert.match(rule(".message-edit-composer {"), /width: min\(100%, 720px\);/);
  // The row lifts the card so its upward menus paint over the rows below it.
  assert.match(rule(".message-user.is-editing {"), /z-index: 30;/);
  // The band's centring and bottom gap are dropped inside the row.
  assert.match(rule(".message-edit-composer .chat-composer-wrap {"), /max-width: none;/);
  assert.match(rule(".message-edit-composer .chat-composer-wrap {"), /padding-bottom: 0;/);
  // The composer's column stretches into the row — and only there: the dock keeps its centring.
  assert.match(rule(".message-edit-composer .chat-input-column.is-inline {"), /width: 100%;/);
  assert.doesNotMatch(css.slice(css.indexOf(".chat-input-column.is-inline {")).slice(0, 200), /margin: 0 auto;/);
});
