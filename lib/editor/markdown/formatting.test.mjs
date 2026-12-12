/**
 * The formatting toggles: the marks, and where the caret lands.
 *
 * The cases are the reference extension's (`src/test/suite/integration/
 * formatting.test.ts`) plus the ones this app adds: the code block, the heading
 * cycle, the block quote, the image, and the multi-caret edit.
 *
 * A case marks the caret with `|`, and the answer repeats it, so a command that
 * wraps the right text and leaves the caret in the wrong place fails as loudly
 * as one that wraps the wrong text.
 */
import assert from "node:assert/strict";
import test from "node:test";

const {
  insertHorizontalRule,
  isSingleLink,
  mathStateAt,
  pasteAsLink,
  toggleBlockquote,
  toggleCodeBlock,
  toggleHeading,
  toggleImage,
  toggleLink,
  toggleMath,
  toggleWrap,
} = await import("./formatting.ts");
const { applyEdits, caret, clampPosition, createDocument } = await import("./document.ts");
const { MARKDOWN_DEFAULT_SETTINGS } = await import("./config.ts");

function render(text, at) {
  const lines = text.split("\n");
  const line = lines[at.line] ?? "";
  lines[at.line] = line.slice(0, at.column) + "|" + line.slice(at.column);
  return lines.join("\n");
}

/**
 * Show a selection with `|` at each end (a caret shows one), clamped to the text
 * the way the editor clamps it: a command that wraps the right text and leaves
 * the selection the wrong width is a bug the reader feels, so it fails here.
 */
function renderState(text, state) {
  const doc = createDocument(text);
  const start = clampPosition(doc, state.selection.start);
  const end = clampPosition(doc, state.selection.end);
  const active = clampPosition(doc, state.active);
  if (start.line === end.line && start.column === end.column) return render(text, active);
  const lines = text.split("\n");
  if (start.line === end.line) {
    const line = lines[start.line];
    lines[start.line] = line.slice(0, start.column) + "|" + line.slice(start.column, end.column) + "|" + line.slice(end.column);
    return lines.join("\n");
  }
  lines[start.line] = lines[start.line].slice(0, start.column) + "|" + lines[start.line].slice(start.column);
  lines[end.line] = lines[end.line].slice(0, end.column) + "|" + lines[end.line].slice(end.column);
  return lines.join("\n");
}

/** Parse a case: `|` is the caret, a pair of `|` is the selection. */
function oneLine(caseText) {
  const first = caseText.indexOf("|");
  if (first < 0) return { doc: createDocument(caseText), state: caret(0, caseText.length) };
  const second = caseText.indexOf("|", first + 1);
  if (second < 0) return { doc: createDocument(caseText.slice(0, first) + caseText.slice(first + 1)), state: caret(0, first) };
  const text = caseText.slice(0, first) + caseText.slice(first + 1, second) + caseText.slice(second + 1);
  return {
    doc: createDocument(text),
    state: {
      selection: { start: { line: 0, column: first }, end: { line: 0, column: second - 1 } },
      active: { line: 0, column: second - 1 },
    },
  };
}

function run(toggle, caseText, ...args) {
  const { doc, state } = oneLine(caseText);
  const result = toggle(doc, [state], ...args);
  if (result === null) return null;
  return renderState(applyEdits(doc, result.edits), result.selections[0]);
}

// ── Emphasis ─────────────────────────────────────────────────────────────────

const bold = (caseText) => run((doc, selections) => toggleWrap(doc, selections, MARKDOWN_DEFAULT_SETTINGS.boldIndicator), caseText);
const italic = (caseText) => run((doc, selections) => toggleWrap(doc, selections, MARKDOWN_DEFAULT_SETTINGS.italicIndicator), caseText);
const strike = (caseText) => run((doc, selections) => toggleWrap(doc, selections, "~~"), caseText);
const codeSpan = (caseText) => run((doc, selections) => toggleWrap(doc, selections, "`"), caseText);
const wrappedIn = (mark) => (caseText) => run((doc, selections) => toggleWrap(doc, selections, mark), caseText);

test("bold on a trailing caret opens the marks and keeps the caret inside", () => {
  assert.equal(bold("text |"), "text **|**");
});

test("bold on a caret between the marks closes them", () => {
  assert.equal(bold("text **|**"), "text |");
  assert.equal(bold("text**|**"), "text|");
});

test("bold with the caret after the closing marks steps over them", () => {
  assert.equal(bold("**text|**"), "**text**|");
});

test("bold wraps the token under the caret, and unwraps it", () => {
  assert.equal(bold("text|"), "**text**|");
  assert.equal(bold("te|xt"), "**te|xt**");
  assert.equal(bold("**text**|"), "text|");
  assert.equal(bold("**te|xt**"), "te|xt");
});

test("bold over a selection wraps it, and unwraps a wrapped selection", () => {
  // The selection keeps covering the text it selected, marks included.
  assert.equal(bold("|text|"), "|**text**|");
  assert.equal(bold("|**text**|"), "|text|");
});

test("the indicator setting chooses the marks", () => {
  assert.equal(wrappedIn("__")("text|"), "__text__|");
  assert.equal(wrappedIn("_")("text|"), "_text_|");
});

test("italic uses one marker", () => {
  assert.equal(italic("text|"), "*text*|");
  assert.equal(italic("*text|*"), "*text*|");
});

test("strikethrough wraps the text, not the list marker", () => {
  assert.equal(strike("text|"), "~~text~~|");
  assert.equal(strike("- text text|"), "- ~~text text~~|");
  assert.equal(strike("- [ ] text text|"), "- [ ] ~~text text~~|");
  // A nested list marker stays outside the marks too, which the reference leaves
  // inside them: the rule is “strike the item's text, not its markers”.
  assert.equal(strike("> - text|"), "> - ~~text~~|");
});

test("the code span toggles, and unwraps a marked selection", () => {
  assert.equal(codeSpan("text|"), "`text`|");
  assert.equal(codeSpan("`text|`"), "text|");
  assert.equal(codeSpan("|`text`|"), "|text|");
});

test("every caret in a multi-caret edit is wrapped", () => {
  const doc = createDocument("one\ntwo");
  const result = toggleWrap(doc, [caret(0, 3), caret(1, 3)], "**");
  assert.equal(applyEdits(doc, result.edits), "**one**\n**two**");
  assert.deepEqual(result.selections.map((state) => state.active), [
    { line: 0, column: 7 },
    { line: 1, column: 7 },
  ]);
});

// ── Code block ───────────────────────────────────────────────────────────────

test("the code block fences the selection and leaves the caret after the fence", () => {
  const doc = createDocument("alpha\nbeta\ngamma");
  const state = {
    selection: { start: { line: 1, column: 0 }, end: { line: 1, column: 4 } },
    active: { line: 1, column: 4 },
  };
  const result = toggleCodeBlock(doc, [state]);
  assert.equal(applyEdits(doc, result.edits), "alpha\n```\nbeta\n```\ngamma");
  assert.deepEqual(result.selections[0].active, { line: 1, column: 3 });
});

test("the code block on an empty caret opens an empty block", () => {
  const doc = createDocument("text");
  const result = toggleCodeBlock(doc, [caret(0, 4)]);
  assert.equal(applyEdits(doc, result.edits), "text```\n\n```");
});

test("the code block takes the fences off the block the caret sits inside", () => {
  const doc = createDocument("```js\nconst x = 1;\n```");
  const result = toggleCodeBlock(doc, [caret(1, 5)]);
  assert.equal(applyEdits(doc, result.edits), "const x = 1;");
});

// ── Headings ─────────────────────────────────────────────────────────────────

function heading(lines, fromLine, toLine, mode) {
  const doc = createDocument(lines.join("\n"));
  const state = {
    selection: { start: { line: fromLine, column: 0 }, end: { line: toLine, column: (lines[toLine] ?? "").length } },
    active: { line: toLine, column: 0 },
  };
  return applyEdits(doc, toggleHeading(doc, [state], mode).edits).split("\n");
}

test("heading up turns text into a heading, and a heading deeper", () => {
  assert.deepEqual(heading(["text"], 0, 0, "up"), ["# text"]);
  assert.deepEqual(heading(["# text"], 0, 0, "up"), ["## text"]);
  assert.deepEqual(heading(["###### six"], 0, 0, "up"), ["###### six"], "level 6 is the last level");
  assert.deepEqual(heading(["#"], 0, 0, "up"), ["##"], "a bare # is a heading with no text");
});

test("heading down removes the level, and the space with a level 1", () => {
  assert.deepEqual(heading(["# text"], 0, 0, "down"), ["text"]);
  assert.deepEqual(heading(["## text"], 0, 0, "down"), ["# text"]);
  assert.deepEqual(heading(["text"], 0, 0, "down"), ["text"], "prose has no level to remove");
});

test("the heading cycle walks to 6 and back to prose", () => {
  assert.deepEqual(heading(["## two"], 0, 0, "cycle"), ["### two"]);
  assert.deepEqual(heading(["###### six"], 0, 0, "cycle"), ["six"]);
});

test("the heading command moves every line the selection touches", () => {
  assert.deepEqual(heading(["# one", "## two", "three"], 0, 2, "up"), ["## one", "### two", "# three"]);
});

test("a heading's leading spaces are kept, and a fenced line is left alone", () => {
  assert.deepEqual(heading(["   # spaced"], 0, 0, "up"), ["   ## spaced"]);
  const doc = createDocument("```\n# not a heading\n```");
  assert.equal(applyEdits(doc, toggleHeading(doc, [caret(1, 0)], "up").edits), "```\n# not a heading\n```");
});

// ── Block quote ──────────────────────────────────────────────────────────────

function quote(lines, fromLine, toLine) {
  const doc = createDocument(lines.join("\n"));
  const state = {
    selection: { start: { line: fromLine, column: 0 }, end: { line: toLine, column: (lines[toLine] ?? "").length } },
    active: { line: toLine, column: 0 },
  };
  return applyEdits(doc, toggleBlockquote(doc, [state]).edits).split("\n");
}

test("the block quote wraps the lines, and unwraps them when all carry it", () => {
  assert.deepEqual(quote(["one", "two"], 0, 1), ["> one", "> two"]);
  assert.deepEqual(quote(["> one", "> two"], 0, 1), ["one", "two"]);
  assert.deepEqual(quote(["> one", "two"], 0, 1), ["> > one", "> two"], "one line unquoted means quote them all");
  assert.deepEqual(quote(["  indented"], 0, 0), ["  > indented"], "the mark goes after the indentation");
});

// ── Horizontal rule ──────────────────────────────────────────────────────────

test("the horizontal rule gets its own line and a blank line above", () => {
  const doc = createDocument("text");
  const result = insertHorizontalRule(doc, [caret(0, 2)]);
  assert.equal(applyEdits(doc, result.edits), "---\ntext");
  assert.deepEqual(result.selections[0].active, { line: 1, column: 0 });
});

test("the horizontal rule fills an empty line", () => {
  const doc = createDocument("text\n\nmore");
  assert.equal(applyEdits(doc, insertHorizontalRule(doc, [caret(1, 0)]).edits), "text\n---\nmore");
});

// ── Links and images ─────────────────────────────────────────────────────────

test("the link command wraps a selection, the caret inside the destination", () => {
  const { doc, state } = oneLine("|text|");
  const result = toggleLink(doc, [state], "http://example.com/a");
  assert.equal(applyEdits(doc, result.edits), "[text](http://example.com/a)");
  assert.deepEqual(result.selections[0].active, { line: 0, column: 7 });
});

test("the link command leaves the destination empty and says so", () => {
  const { doc, state } = oneLine("|text|");
  const result = toggleLink(doc, [state], null);
  assert.equal(applyEdits(doc, result.edits), "[text]()");
  assert.equal(result.notice, "markdown.notice.linkNeedsUrl");
});

test("the link command unwraps a link back to its text", () => {
  const { doc, state } = oneLine("|[text](http://example.com)|");
  assert.equal(applyEdits(doc, toggleLink(doc, [state], null).edits), "text");
});

test("the link command on a bare caret takes the token under it", () => {
  const { doc, state } = oneLine("report|");
  assert.equal(applyEdits(doc, toggleLink(doc, [state], "https://example.com").edits), "[report](https://example.com)");
});

test("the image command adds the bang, and takes it off", () => {
  const { doc, state } = oneLine("|logo.png|");
  assert.equal(applyEdits(doc, toggleImage(doc, [state]).edits), "![logo.png]()");
  const doc2 = createDocument("![logo.png](a.png)");
  const state2 = {
    selection: { start: { line: 0, column: 0 }, end: { line: 0, column: 20 } },
    active: { line: 0, column: 20 },
  };
  assert.equal(applyEdits(doc2, toggleImage(doc2, [state2]).edits), "[logo.png](a.png)");
});

// ── Paste as link ────────────────────────────────────────────────────────────

test("a lone URL on the clipboard becomes a link over the selection", () => {
  const { doc, state } = oneLine("|text|");
  const result = pasteAsLink(doc, [state], "http://just.a.link");
  assert.equal(applyEdits(doc, result.edits), "[text](http://just.a.link)");
  // The caret stays at the end of the link's text, inside the brackets — the
  // reference leaves it there so the wording can be extended first. The address
  // is already written, so parking the caret after `(` served nothing.
  assert.deepEqual(result.selections[0].active, { line: 0, column: 5 });
});

test("the plain paste stays a paste", () => {
  const selected = oneLine("|text|");
  assert.equal(pasteAsLink(selected.doc, [selected.state], "a sentence"), null);
  const caretOnly = oneLine("text|");
  assert.equal(pasteAsLink(caretOnly.doc, [caretOnly.state], "http://x.example.com"), null, "nothing is selected");
  const already = oneLine("|[text](http://a.example.com)|");
  assert.equal(pasteAsLink(already.doc, [already.state], "http://b.example.com"), null, "the selection is already a link");
});

// ── Paste as link, at several cursors ────────────────────────────────────────
// Monaco reports the primary cursor first, and the primary is the last caret the
// reader placed. The capture-phase listener prevents the event whenever this
// layer answers, so an answer written for the primary alone is the report
// "cmd+v pasted the text at the last cursor only" — the other carets never see
// the clipboard, because Monaco's own paste (which walks every cursor) is gone.

/** A selection over `line`'s `[from, to)`, with its caret at the end. */
function span(line, from, to) {
  return {
    selection: { start: { line, column: from }, end: { line, column: to } },
    active: { line, column: to },
  };
}

test("a multi-cursor paste turns every selected word into a link", () => {
  const doc = createDocument("alpha\nbeta\ngamma");
  // The last caret first, the way the editor reports them.
  const result = pasteAsLink(doc, [span(2, 0, 5), span(1, 0, 4), span(0, 0, 5)], "https://pi.dev");
  assert.equal(
    applyEdits(doc, result.edits),
    "[alpha](https://pi.dev)\n[beta](https://pi.dev)\n[gamma](https://pi.dev)",
    "the clipboard landed at every cursor",
  );
  assert.equal(result.selections.length, 3, "the reader keeps all three carets");
  assert.deepEqual(result.selections[0].active, { line: 2, column: 6 }, "the primary caret sits inside its brackets");
});

test("a multi-cursor paste writes the clipboard at a cursor the rule cannot link", () => {
  const doc = createDocument("alpha\nbeta");
  // The reader's last caret is a bare one: the rule has no words there, and a
  // paste taken over must still leave the clipboard at that cursor.
  const result = pasteAsLink(doc, [caret(1, 4), span(0, 0, 5)], "https://pi.dev");
  assert.equal(
    applyEdits(doc, result.edits),
    "[alpha](https://pi.dev)\nbetahttps://pi.dev",
    "a bare caret gets what the editor's own paste gives it, and the selection still becomes a link",
  );
});

test("plain text on the clipboard stays the editor's paste at any number of cursors", () => {
  const doc = createDocument("alpha\nbeta");
  assert.equal(pasteAsLink(doc, [span(1, 0, 4), span(0, 0, 5)], "a sentence"), null);
});

test("the link test accepts what a reader pastes and rejects the rest", () => {
  assert.equal(isSingleLink("http://just.a.link"), true);
  assert.equal(isSingleLink("https://example.com/a?b=c#d"), true);
  assert.equal(isSingleLink("http://localhost:30141/api/home"), true);
  assert.equal(isSingleLink("http://127.0.0.1:3000"), true);
  assert.equal(isSingleLink("ftp://files.example.com/pub"), true);
  assert.equal(isSingleLink("not a link"), false);
  assert.equal(isSingleLink("example.com/path"), false, "a scheme is required");
  assert.equal(isSingleLink("https://example.com/a b"), false, "a space ends the URL");
});

// ── Math ─────────────────────────────────────────────────────────────────────

function math(caseText) {
  const { doc, state } = oneLine(caseText);
  const result = toggleMath(doc, [state]);
  return render(applyEdits(doc, result.edits), result.selections[0].active);
}

test("math walks the four states, in the reference's order", () => {
  // plain → inline: the pair opens at the caret, which stays inside it.
  assert.equal(math("x|"), "x$|$");
  // inline → a display block the caret sits in.
  assert.equal(math("$|$"), "$$\n|\n$$");
  // display → single-line display: `$$ | $$`, the caret in the middle of the gap.
  const doc = createDocument("$$\n\n$$");
  const result = toggleMath(doc, [caret(1, 0)]);
  assert.equal(render(applyEdits(doc, result.edits), result.selections[0].active), "$$ | $$");
  // single-line display → plain.
  const doc2 = createDocument("$$  $$");
  const result2 = toggleMath(doc2, [caret(0, 3)]);
  assert.equal(render(applyEdits(doc2, result2.edits), result2.selections[0].active), "|");
});

test("the math states are read from the caret's surroundings", () => {
  assert.equal(mathStateAt(createDocument("$$"), { line: 0, column: 1 }), "inline", "the caret sits in the pair");
  assert.equal(mathStateAt(createDocument("$$  $$"), { line: 0, column: 3 }), "single");
  assert.equal(mathStateAt(createDocument("$$\n\n$$"), { line: 1, column: 0 }), "display");
  assert.equal(mathStateAt(createDocument("text"), { line: 0, column: 2 }), "none");
});
