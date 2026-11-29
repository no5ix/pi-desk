/**
 * The command layer, checked without a browser.
 *
 * A fake editor implements the same bridge Monaco does, so what is checked here
 * is the part that matters: which keystroke the Markdown layer claims, which one
 * it hands back to the editor untouched, what the edit writes, and what the app
 * tells the reader when the answer needs words.
 */
import assert from "node:assert/strict";
import test from "node:test";

const { MARKDOWN_COMMANDS, runMarkdownCommand, runMarkdownPaste } = await import("./commands.ts");
const { applyEdits, createDocument } = await import("./document.ts");
const { MARKDOWN_DEFAULT_SETTINGS } = await import("./config.ts");

/** A caret at `column` of line 0, the shape most cases need. */
const at = (line, column) => ({ selection: { start: { line, column }, end: { line, column } }, active: { line, column } });
const span = (line, from, to) => ({
  selection: { start: { line, column: from }, end: { line, column: to } },
  active: { line, column: to },
});

function fakeEditor(text, selections, { tabSize = 4, clipboard = null } = {}) {
  const state = {
    doc: createDocument(text),
    text,
    selections: selections.length > 0 ? selections : [at(0, 0)],
    fallbacks: [],
    applied: 0,
  };
  const bridge = {
    document: () => state.doc,
    selections: () => state.selections,
    apply(result) {
      state.text = applyEdits(state.doc, result.edits);
      state.doc = createDocument(state.text);
      state.selections = result.selections.length > 0 ? result.selections : state.selections;
      state.applied += 1;
    },
    // A keystroke handed back records its argument, when the command needs one:
    // `{ id: "type", args: { text: "\n" } }` is the plain Enter, and dropping the
    // argument is how Enter stops working outside a list.
    fallback(commandId, args) { state.fallbacks.push(args === undefined ? commandId : { id: commandId, args }); },
    tabSize: () => tabSize,
    clipboardText: () => clipboard,
    state,
  };
  return bridge;
}

function run(id, text, selections, options = {}, settings = MARKDOWN_DEFAULT_SETTINGS) {
  const bridge = fakeEditor(text, Array.isArray(selections) ? selections : [selections], options);
  const notice = runMarkdownCommand(id, bridge, settings);
  return { text: bridge.state.text, notice, fallbacks: bridge.state.fallbacks, applied: bridge.state.applied, selection: bridge.state.selections[0] };
}

// ── The keys ─────────────────────────────────────────────────────────────────

test("Enter continues the item, and the caret lands where the text starts", () => {
  const result = run("pi.markdown.list.newline", "- one", at(0, 5));
  assert.equal(result.text, "- one\n- ");
  assert.deepEqual(result.selection.active, { line: 1, column: 2 });
});

test("Enter in prose is the editor's own newline, not a Markdown edit", () => {
  const result = run("pi.markdown.list.newline", "prose", at(0, 4));
  assert.deepEqual(result.fallbacks, [{ id: "type", args: { text: "\n" } }]);
  assert.equal(result.applied, 0);
});

test("Enter on an empty item ends the list, and a nested one steps out", () => {
  assert.equal(run("pi.markdown.list.newline", "  - ", at(0, 4)).text, "- ");
  assert.equal(run("pi.markdown.list.newline", "- ", at(0, 2)).text, "");
});

test("Enter renumbers the ordered items below, so the list stays a list", () => {
  const result = run("pi.markdown.list.newline", "1. one\n2. two\n3. three", at(0, 6));
  assert.equal(result.text, "1. one\n2. \n3. two\n4. three");
});

test("the renumbering follows the item Enter just wrote, not the text before it", () => {
  const result = run("pi.markdown.list.newline", "1. one\n2. two", at(0, 6));
  assert.equal(result.text, "1. one\n2. \n3. two");
});

test("Shift+Enter splits an item, Cmd+Enter opens an item above", () => {
  assert.equal(run("pi.markdown.list.insertLine", "- one two", at(0, 5)).text, "- one\n-  two");
  assert.equal(run("pi.markdown.list.insertAbove", "- one", at(0, 2)).text, "- \n- one");
  assert.equal(run("pi.markdown.list.insertAbove", "- [x] one", at(0, 2)).text, "- [ ] \n- [x] one");
});

test("Backspace takes a nested item out one level, and prose goes to the editor", () => {
  assert.equal(run("pi.markdown.list.backspace", "  - one", at(0, 4)).text, "- one");
  assert.deepEqual(run("pi.markdown.list.backspace", "prose", at(0, 4)).fallbacks, ["deleteLeft"]);
});

test("Cmd+] and Cmd+[ move a list item, and outside a list the editor keeps its keys", () => {
  // The step is the parent's text column when there is one, and the editor's tab
  // size at the top level (the reference's adaptive rule).
  assert.equal(run("pi.markdown.list.indent", "- one", at(0, 4)).text, "    - one");
  assert.equal(run("pi.markdown.list.indent", "- parent\n- one", at(1, 4)).text, "- parent\n  - one");
  assert.equal(run("pi.markdown.list.outdent", "  - one", at(0, 6)).text, "- one");
  assert.deepEqual(run("pi.markdown.list.indent", "prose", at(0, 4)).fallbacks, ["editor.action.indentLines"]);
  assert.deepEqual(run("pi.markdown.list.outdent", "prose", at(0, 4)).fallbacks, ["editor.action.outdentLines"]);
});

test("the switches take the keys away, so the editor is plain again", () => {
  const result = run("pi.markdown.list.newline", "- one", at(0, 5), {}, { ...MARKDOWN_DEFAULT_SETTINGS, listContinuation: false });
  assert.deepEqual(result.fallbacks, [{ id: "type", args: { text: "\n" } }]);
  const off = run("pi.markdown.list.newline", "- one", at(0, 5), {}, { ...MARKDOWN_DEFAULT_SETTINGS, enabled: false });
  assert.equal(off.notice, undefined, "the whole feature is off: the command is not ours to run");
  assert.equal(off.applied, 0);
});

// ── Formatting ───────────────────────────────────────────────────────────────

test("the emphasis commands write the marks the settings name", () => {
  assert.equal(run("pi.markdown.toggleBold", "|text|".replace(/\|/g, ""), [span(0, 0, 4)]).text, "**text**");
  assert.equal(run("pi.markdown.toggleItalic", "text", [span(0, 0, 4)]).text, "*text*");
  assert.equal(run("pi.markdown.toggleStrikethrough", "text", [span(0, 0, 4)]).text, "~~text~~");
  assert.equal(run("pi.markdown.toggleCodeSpan", "text", [span(0, 0, 4)]).text, "`text`");
  assert.equal(run("pi.markdown.toggleBold", "text", [span(0, 0, 4)], {}, { ...MARKDOWN_DEFAULT_SETTINGS, boldIndicator: "__" }).text, "__text__");
});

test("the code block fences the selection, and the caret goes after the fence", () => {
  const result = run("pi.markdown.toggleCodeBlock", "beta", [span(0, 0, 4)]);
  assert.equal(result.text, "```\nbeta\n```");
  assert.deepEqual(result.selection.active, { line: 0, column: 3 });
});

test("headings step up, down, and round the cycle", () => {
  assert.equal(run("pi.markdown.heading.up", "Title", at(0, 0)).text, "# Title");
  assert.equal(run("pi.markdown.heading.up", "# Title", at(0, 0)).text, "## Title");
  assert.equal(run("pi.markdown.heading.down", "## Title", at(0, 0)).text, "# Title");
  assert.equal(run("pi.markdown.heading.cycle", "###### Title", at(0, 0)).text, "Title");
});

test("the block quote, the rule and the math cycle", () => {
  assert.equal(run("pi.markdown.blockquote", "one\ntwo", [{ selection: { start: { line: 0, column: 0 }, end: { line: 1, column: 3 } }, active: { line: 1, column: 3 } }]).text, "> one\n> two");
  assert.equal(run("pi.markdown.horizontalRule", "text", at(0, 0)).text, "---\ntext");
  assert.equal(run("pi.markdown.math", "x", at(0, 1)).text, "x$$");
});

test("the link command takes a URL from the clipboard, and says when there is none", () => {
  const withUrl = run("pi.markdown.link", "text", [span(0, 0, 4)], { clipboard: "https://example.com/a" });
  assert.equal(withUrl.text, "[text](https://example.com/a)");
  assert.equal(withUrl.notice, null);
  const bare = run("pi.markdown.link", "text", [span(0, 0, 4)], { clipboard: null });
  assert.equal(bare.text, "[text]()");
  assert.equal(bare.notice, "markdown.notice.linkNeedsUrl");
});

test("the image command adds the bang", () => {
  assert.equal(run("pi.markdown.image", "logo.png", [span(0, 0, 8)]).text, "![logo.png]()");
});

// ── Lists, tasks ─────────────────────────────────────────────────────────────

test("the task command checks a box, and says when there is none", () => {
  assert.equal(run("pi.markdown.task.toggle", "- [ ] done", at(0, 0)).text, "- [x] done");
  assert.equal(run("pi.markdown.task.toggle", "- plain", at(0, 0)).notice, "markdown.notice.noTaskList");
});

test("the bullet and the ordered command switch a line, and a second press clears it", () => {
  assert.equal(run("pi.markdown.list.toggleBulleted", "Title", at(0, 0)).text, "- Title");
  assert.equal(run("pi.markdown.list.toggleBulleted", "- Title", at(0, 0)).text, "Title");
  assert.equal(run("pi.markdown.list.toggleNumbered", "Title", at(0, 0)).text, "1. Title");
  assert.equal(run("pi.markdown.list.toggleNumbered", "1. Title", at(0, 0)).text, "Title");
  assert.equal(run("pi.markdown.list.cycleMarker", "- Title", at(0, 0)).text, "* Title");
});

test("renumber orders a list that was typed by hand", () => {
  assert.equal(run("pi.markdown.list.renumber", "3. one\n3. two\n3. three", at(0, 0)).text, "1. one\n2. two\n3. three");
});

// ── Table of contents, section numbers, tables ───────────────────────────────

const docWithToc = "# Install\n\n## Download\n";

test("the TOC command writes the list, at the marker when there is one", () => {
  const created = run("pi.markdown.toc.create", docWithToc, at(0, 0));
  assert.equal(created.text, "- [Install](#install)\n  - [Download](#download)\n# Install\n\n## Download\n");
  const marked = run("pi.markdown.toc.create", "<!-- TOC -->\n# Install", at(1, 0));
  assert.equal(marked.text, "<!-- TOC -->\n- [Install](#install)\n# Install");
});

test("the TOC command says when there is nothing to list, and when there is no TOC to update", () => {
  assert.equal(run("pi.markdown.toc.create", "prose", at(0, 0)).notice, "markdown.notice.noHeadings");
  assert.equal(run("pi.markdown.toc.update", docWithToc, at(0, 0)).notice, "markdown.notice.noTocFound");
});

test("the section numbers go on and come off", () => {
  assert.equal(run("pi.markdown.toc.addNumbers", "# A\n\n## B", at(0, 0)).text, "# 1. A\n\n## 1.1. B");
  assert.equal(run("pi.markdown.toc.removeNumbers", "# 1. A\n\n## 1.1. B", at(0, 0)).text, "# A\n\n## B");
});

test("the table command aligns the table the caret is in", () => {
  const result = run("pi.markdown.table.format", "|a|b|\n|---|---|\n|longer|2|", at(1, 0));
  assert.equal(result.text, "| a      | b   |\n| ------ | --- |\n| longer | 2   |");
});

test("the table command says when the document has none", () => {
  assert.equal(run("pi.markdown.table.format", "# Title\n\nprose", at(0, 0)).notice, "markdown.notice.noTable");
  const off = run("pi.markdown.table.format", "|a|b|\n|---|---|", at(0, 0), {}, { ...MARKDOWN_DEFAULT_SETTINGS, tableFormatterEnabled: false });
  assert.equal(off.applied, 0, "the switch is honoured");
});

// ── Paste ────────────────────────────────────────────────────────────────────

test("a pasted URL over a selection becomes a link, and other text is the editor's paste", () => {
  const bridge = fakeEditor("text", [span(0, 0, 4)]);
  assert.notEqual(runMarkdownPaste(bridge, MARKDOWN_DEFAULT_SETTINGS, "https://example.com"), null);
  assert.equal(bridge.state.text, "[text](https://example.com)");

  const plain = fakeEditor("text", [span(0, 0, 4)]);
  assert.equal(runMarkdownPaste(plain, MARKDOWN_DEFAULT_SETTINGS, "a sentence"), null);
  assert.equal(plain.state.text, "text");

  const off = fakeEditor("text", [span(0, 0, 4)]);
  assert.equal(runMarkdownPaste(off, { ...MARKDOWN_DEFAULT_SETTINGS, pasteAsLink: false }, "https://example.com"), null);
});

// ── Discoverability ──────────────────────────────────────────────────────────

test("every command has an id, words, and at most one keyboard rule set", () => {
  const ids = new Set();
  for (const command of MARKDOWN_COMMANDS) {
    assert.match(command.id, /^pi\.markdown\./);
    assert.match(command.titleKey, /^markdown\.command\./);
    assert.ok(!ids.has(command.id), `${command.id} is registered twice`);
    ids.add(command.id);
    for (const chord of command.keybindings ?? []) assert.match(chord, /^(?:(?:ctrl|cmd|shift|alt)\+)*[a-z0-9`[\]/.,;\\+-]+$/i);
  }
});

test("no two commands claim the same key", () => {
  const seen = new Map();
  for (const command of MARKDOWN_COMMANDS) {
    for (const chord of command.keybindings ?? []) {
      assert.ok(!seen.has(chord), `${chord} is claimed by ${seen.get(chord)} and ${command.id}`);
      seen.set(chord, command.id);
    }
  }
});

test("the palette offers the whole feature set, so nothing is only reachable by a chord", () => {
  const titled = MARKDOWN_COMMANDS.filter((command) => command.titleKey.startsWith("markdown.command."));
  assert.equal(titled.length, MARKDOWN_COMMANDS.length);
  assert.ok(MARKDOWN_COMMANDS.length >= 24, `the feature set has ${MARKDOWN_COMMANDS.length} commands`);
});
