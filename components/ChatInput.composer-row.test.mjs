import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
// The composer's card row: the `+`, the prompt, Send — one row while the prompt is
// one line, the prompt on its own line above the `+` and Send once it wraps. Every
// session control (model, reasoning level, tool preset, session switches, side
// chat, a running compaction's Stop) lives behind the `+` in one menu, on every
// tier, so the row never runs out of width. Only the quote dialog keeps a column.
// `data-inline` marks every non-compact card for the row layout; the row's shape
// is the stylesheet's, not a JSX fork of it.
const chatInput = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
const plusSource = await readFile(new URL("./ComposerPlusMenu.tsx", import.meta.url), "utf8");
const css = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");

/** One CSS block, by selector. The fork indents whole sections, so the selector only has
    to open its own line; the block runs to the `}` that closes its line. */
function cssRule(source, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const at = new RegExp(`\\n\\s*${escaped}\\s*\\{`).exec(source);
  if (!at) return null;
  return source.slice(at.index, source.indexOf("\n}", at.index));
}

const editorCard = chatInput.match(/className="chat-composer-editor"[\s\S]*?transition: "border-color/);
const textareaBlock = chatInput.match(/className="chat-input-textarea"[\s\S]*?\n\s*\{\/\* The \/ @ # triggers/);

test("the card is ONE row while the prompt is one line, and only the quote box is a column", () => {
  assert.match(chatInput, /data-inline=\{compact \? undefined : "true"\}/,
    "every tier's card is marked for the row layout, and only the quote dialog is not");
  assert.ok(editorCard, "the editor's box is one style object");
  assert.doesNotMatch(editorCard[0], /display:|flexDirection:|alignItems:/,
    "the row's shape is the stylesheet's, not the JSX's: an inline `display: flex` beats the sheet");
  assert.ok(textareaBlock, "the text area renders before the hint");
  assert.doesNotMatch(textareaBlock[0], /flex:/,
    "no inline flex on the prompt: it buys its width from the row (`1 1 auto`), and an inline flex would fight the sheet");
  const inline = cssRule(css, ".chat-composer-editor[data-inline]");
  assert.ok(inline, "the row layout lives in the stylesheet");
  assert.match(inline, /display: flex;[\s\S]*flex-direction: row;/, "the card's row is declared, not inherited");
  assert.match(inline, /align-items: flex-end;/, "the one-row card's controls sit at the bottom edge of the growing text");
  assert.match(inline, /gap: 0;/, "the row's spacing is the text's own margins, not a gap that widens with the card");
  const folded = cssRule(css, ".chat-composer-editor[data-inline] > .chat-composer-actions");
  assert.ok(folded, "the action row is folded into the card's row");
  assert.match(folded, /display: contents;/, "its children become the row's, on one line with the prompt");
  const text = cssRule(css, ".chat-composer-editor[data-inline] > .chat-input-textarea");
  assert.match(text, /flex: 1 1 auto;/, "the text takes the width the `+` and Send leave");
  assert.match(text, /margin: 0 6px;/, "the row's own gaps, not the column's insets");
  assert.match(text, /align-self: center;/, "the prompt's line rides the row's middle");
  assert.doesNotMatch(text, /width: 100%;/, "and buys it from the row, never from a full width + margin");
  const actions = cssRule(css, ".chat-composer-actions");
  assert.match(actions, /display: flex;/, "the folded box is a flex row of controls");
  assert.match(actions, /min-width: 0;/, "and it shrinks, which is what keeps a squeezed window honest");
});

test("the row's order: the `+`, the prompt, Send", () => {
  const plusAt = chatInput.indexOf("<ComposerPlusMenu");
  const textAt = chatInput.indexOf('className="chat-input-textarea"');
  const actionsAt = chatInput.indexOf('className="chat-composer-actions"');
  assert.ok(plusAt > 0 && textAt > plusAt && actionsAt > textAt,
    "the `+` opens the row, the prompt fills it, Send closes it");
  const actions = chatInput.slice(actionsAt, chatInput.indexOf("</div>", actionsAt));
  assert.match(actions, /composer-send-button/, "Send is the actions box's control");
});

test("the row's filler is the prompt, not the chips", () => {
  const text = cssRule(css, ".chat-composer-editor[data-inline] > .chat-input-textarea");
  assert.match(text, /flex: 1 1 auto;/, "the prompt takes the free width");
  assert.doesNotMatch(chatInput, /chat-composer-controls/,
    "no controls cell in the row: the chips live in the `+` menu and the strip under the card");
  assert.match(chatInput, /className="composer-context-row"/,
    "the project and branch chips sit in a strip under the card, not in the row");
});

test("the card has no clear button, and its row is quiet", () => {
  assert.doesNotMatch(chatInput, /clearComposer|chat\.clearComposer/,
    "no clear button: selecting the text and deleting is how a prompt is discarded");
});

test("Send is icon-only, and named by title", () => {
  const send = chatInput.match(/className=\{compact \? "native-primary-button" : "native-primary-button composer-send-button"\}[\s\S]*?aria-label=\{[^}]*\}/);
  assert.ok(send, "Send renders with a title and an accessible name");
  assert.match(send[0], /title=\{[^}]*t\("chat\.send"\)/, "the title names the action");
  assert.match(send[0], /aria-label=\{[^}]*t\("chat\.send"\)/, "the accessible name names the action");
});

test("the `+` hub owns the session controls, in one menu", () => {
  assert.match(plusSource, /className="native-toolbar-button composer-plus-button"/,
    "the `+` is a toolbar button at the row's left end");
  assert.match(plusSource, /composer-plus-menu/, "the hub opens one menu surface");
  for (const row of ["attach", "sideChat", "model", "reasoning", "tools", "automation"]) {
    assert.match(plusSource, new RegExp(row, "i"), `the hub carries a ${row} row`);
  }
});

test("the / @ # hint is the row's own item, clear of the controls", () => {
  const hint = chatInput.indexOf('className="composer-trigger-hint"');
  const textAt = chatInput.indexOf('className="chat-input-textarea"');
  const actionsAt = chatInput.indexOf('className="chat-composer-actions"');
  assert.ok(hint > textAt && hint < actionsAt, "the hint sits between the prompt and Send");
  assert.match(chatInput, /\{!compact && !isNarrow && !isStreaming && value\.length === 0 && \(\s*\n\s*<span className="composer-trigger-hint"/,
    "the hint shows only while the card is focused and empty");
});

test("the keyboard leaves the composer's row alone", async () => {
  const css = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /html\[data-keyboard-open\]\s+\.chat-composer-controls\s*\{[^}]*display:\s*none/,
    "the controls are not hidden when the keyboard opens: the row keeps the `+` and Send");
});

test("the row itself cannot widen the page", () => {
  assert.match(editorCard[0], /minWidth: 0/, "the card can shrink below its content's size");
});
