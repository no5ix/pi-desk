/**
 * The list editor: Enter, Backspace, Tab, the toggles, ordered renumbering.
 *
 * The cases are the reference extension's own (`src/test/suite/integration/
 * listEditing.test.ts`, `listRenumbering.test.ts`) plus the cases it has no
 * answer for: a list inside a block quote, `1、`, a task box nested in a list.
 *
 * A case is written with `|` marking the caret, and the answer is the whole text
 * with `|` marking where the caret landed, so a wrong cursor is as visible as a
 * wrong character.
 */
import assert from "node:assert/strict";
import test from "node:test";

const {
  backspaceOnListLine,
  continuationOnEnter,
  indentListLines,
  parseLine,
  renumberedCommandEdits,
  toggleListMarkers,
  toggleTaskList,
} = await import("./lists.ts");
const { caret, createDocument } = await import("./document.ts");
const { MARKDOWN_DEFAULT_SETTINGS } = await import("./config.ts");

/** Parse a text in which `|` marks the caret. */
function withCaret(text) {
  const lines = text.split("\n");
  let line = 0;
  let column = 0;
  const clean = [];
  for (let index = 0; index < lines.length; index += 1) {
    const at = lines[index].indexOf("|");
    if (at >= 0 && line === 0 && column === 0) {
      line = index;
      column = at;
      clean.push(lines[index].slice(0, at) + lines[index].slice(at + 1));
      continue;
    }
    clean.push(lines[index]);
  }
  return { doc: createDocument(clean.join("\n")), at: { line, column } };
}

function render(text, at) {
  const lines = text.split("\n");
  lines[at.line] = lines[at.line].slice(0, at.column) + "|" + lines[at.line].slice(at.column);
  return lines.join("\n");
}

function settings(overrides = {}) {
  return { ...MARKDOWN_DEFAULT_SETTINGS, ...overrides };
}

function enter(input, overrides = {}, tabSize = 4) {
  const { doc, at } = withCaret(input);
  const result = continuationOnEnter(doc, at, [caret(at.line, at.column)], settings(overrides), tabSize);
  if (!result) return null;
  const { applyEdits } = documentHelpers;
  const text = applyEdits(doc, result.edits);
  return render(text, result.selections[0].active);
}

const documentHelpers = await import("./document.ts");

// ── Enter: continuing an item ────────────────────────────────────────────────

test("Enter continues a bullet item", () => {
  assert.equal(enter("- item1|"), "- item1\n- |");
  assert.equal(enter("* item1|"), "* item1\n* |");
  assert.equal(enter("+ item1|"), "+ item1\n+ |");
});

test("Enter at the marker pushes the item down and keeps the marker", () => {
  assert.equal(enter("- |item1"), "- \n- |item1");
});

test("Enter continues a nested item with its indentation", () => {
  assert.equal(enter("- one\n  - two|"), "- one\n  - two\n  - |");
  assert.equal(enter("- one\n    - two|"), "- one\n    - two\n    - |");
});

test("Enter continues an ordered item and numbers the next one", () => {
  assert.equal(enter("1. one|"), "1. one\n2. |");
  assert.equal(enter("1. one\n2. two|"), "1. one\n2. two\n3. |");
  assert.equal(enter("9. nine|", {}, 4), "9. nine\n10. |");
});

test("Enter keeps the text column of a wide ordered marker", () => {
  // `9.  item` puts its text at column 4; the next marker is one wider, so it
  // keeps one space and the text stays where it was.
  assert.equal(enter("9.  item9|"), "9.  item9\n10. |");
});

test("Enter writes `1.` for every item when the marker mode is `one`", () => {
  assert.equal(enter("1. one\n2. two|", { orderedListMarker: "one" }), "1. one\n2. two\n1. |");
});

test("Enter continues a task item with an empty box", () => {
  assert.equal(enter("- [ ] item1|"), "- [ ] item1\n- [ ] |");
  assert.equal(enter("- [x] item1|"), "- [x] item1\n- [ ] |", "the new box is empty; the old one keeps its tick");
});

test("Enter right after a checked box moves the item down and empties the old box", () => {
  assert.equal(enter("- [x] |item1"), "- [ ] \n- [x] |item1");
});

test("Enter continues an ordered task item", () => {
  assert.equal(enter("1. [x] done|"), "1. [x] done\n2. [ ] |");
});

test("Enter continues a list inside a block quote, keeping the quote", () => {
  assert.equal(enter("> - quoted|"), "> - quoted\n> - |");
  assert.equal(enter("> 1. quoted|"), "> 1. quoted\n> 2. |");
});

test("Enter continues a Chinese enumeration", () => {
  assert.equal(enter("1、第一|"), "1、第一\n2、|");
});

// ── Enter: ending a list ─────────────────────────────────────────────────────

test("Enter on an empty item ends the list", () => {
  assert.equal(enter("- item1\n- |"), "- item1\n|");
});

test("Enter on an empty nested item steps it out one level", () => {
  assert.equal(enter("- item1\n  - |", {}, 2), "- item1\n- |");
});

test("Enter on an empty nested item steps out twice, then ends the list", () => {
  assert.equal(enter("- item1\n    - |", {}, 2), "- item1\n  - |");
  assert.equal(enter("- item1\n  - |", {}, 2), "- item1\n- |");
  assert.equal(enter("- item1\n- |"), "- item1\n|");
});

test("Enter on an empty task item drops the box, then the marker", () => {
  assert.equal(enter("- item1\n- [ ] |"), "- item1\n- |");
  assert.equal(enter("- item1\n- |"), "- item1\n|");
});

test("Enter on an ordered list's empty item clears the number", () => {
  assert.equal(enter("1. one\n2. |"), "1. one\n|");
});

test("Enter on a thematic break is a plain newline", () => {
  assert.equal(enter("---|"), null);
  assert.equal(enter("***|"), null);
  assert.equal(enter("- - -|"), null, "a spaced rule is a break, not three items");
});

test("Enter inside a fenced block is a plain newline", () => {
  assert.equal(enter("```sh\n- not a list|"), null);
  assert.equal(enter("```sh\n- no\n```|"), null, "the fence's own line is not a list item");
});

test("Enter on a line with no list item is a plain newline", () => {
  assert.equal(enter("plain text|"), null);
  assert.equal(enter("# heading|"), null);
  assert.equal(enter("1) ordered with a parenthesis|"), "1) ordered with a parenthesis\n2) |");
});

test("Enter with two carets is left to the editor", () => {
  const { doc, at } = withCaret("- item1|");
  const two = [caret(at.line, at.column), caret(at.line, at.column)];
  assert.equal(continuationOnEnter(doc, at, two, settings(), 4), null);
});

// ── Enter: block quotes ──────────────────────────────────────────────────────

test("Enter continues a block quote, and two empty quotes close it", () => {
  assert.equal(enter("> quoted|"), "> quoted\n> |");
  assert.equal(enter("> quoted\n> |"), "> quoted\n>\n> |");
  assert.equal(enter("> quoted\n>\n> |"), "> quoted\n\n|");
  assert.equal(enter("> |"), "|");
});

// ── Backspace ────────────────────────────────────────────────────────────────

function backspace(input, overrides = {}, tabSize = 4) {
  const { doc, at } = withCaret(input);
  const result = backspaceOnListLine(doc, at, settings(overrides), tabSize);
  if (!result) return null;
  return render(documentHelpers.applyEdits(doc, result.edits), result.selections[0].active);
}

test("Backspace on a top-level marker turns it into spaces", () => {
  assert.equal(backspace("- |item1"), "  |item1");
  assert.equal(backspace("1. |item1"), "   |item1");
});

test("Backspace on a nested marker steps the item out", () => {
  assert.equal(backspace("  - |item1", {}, 2), "- |item1");
});

test("Backspace on a task box removes the box", () => {
  assert.equal(backspace("- [ ] |item1"), "- |item1");
  assert.equal(backspace("  - [ ] |item1", {}, 2), "  - |item1");
});

test("Backspace anywhere else is the plain delete", () => {
  assert.equal(backspace("- item|1"), null);
  assert.equal(backspace("plain| text"), null);
  assert.equal(backspace("```js\n- |"), null, "inside a fence the delete is the editor's");
});

// ── Tab and Shift+Tab ────────────────────────────────────────────────────────

function tab(input, direction, overrides = {}, tabSize = 4) {
  const { doc, at } = withCaret(input);
  const result = indentListLines(doc, [caret(at.line, at.column)], settings(overrides), tabSize, direction);
  if (!result) return null;
  return render(documentHelpers.applyEdits(doc, result.edits), result.selections[0].active);
}

function tabRange(text, fromLine, toLine, toColumn, direction, overrides = {}, tabSize = 4) {
  const doc = createDocument(text);
  const state = {
    selection: { start: { line: fromLine, column: 0 }, end: { line: toLine, column: toColumn } },
    active: { line: toLine, column: toColumn },
  };
  const result = indentListLines(doc, [state], settings(overrides), tabSize, direction);
  if (!result) return null;
  return documentHelpers.applyEdits(doc, result.edits);
}

test("Tab on a marker indents the item; the caret follows", () => {
  assert.equal(tab("- |item1", "in", {}, 4), "    - |item1");
});

test("Tab in the middle of the text is the editor's own Tab", () => {
  assert.equal(tab("- item|1", "in"), null);
});

test("Tab indents by the sibling marker's width (adaptive)", () => {
  assert.equal(tab("- one\n- |two", "in", { listIndentationSize: "adaptive" }, 4), "- one\n  - |two");
});

test("Tab after a task sibling indents by the box's width", () => {
  assert.equal(tab("- [ ] one\n- [ ] |two", "in", { listIndentationSize: "adaptive" }, 4), "- [ ] one\n      - [ ] |two");
});

test("Tab on a task item after a plain bullet indents by the bullet's width", () => {
  assert.equal(tab("- one\n- [ ] |two", "in", { listIndentationSize: "adaptive" }, 4), "- one\n  - [ ] |two");
});

test("Tab with no sibling to measure falls back to the editor's tab size", () => {
  assert.equal(tab("- |item1", "in", { listIndentationSize: "adaptive" }, 3), "   - |item1");
  assert.equal(tab("- |item1", "in", { listIndentationSize: "tabSize" }, 4), "    - |item1");
});

test("Shift+Tab outdents by the same measure", () => {
  assert.equal(tab("  - |item1", "out", {}, 2), "- |item1");
  assert.equal(tab("    - item1\n  - two|", "out", { listIndentationSize: "adaptive" }, 4), "    - item1\n- two|");
});

test("Tab over a range of lines indents them all", () => {
  assert.equal(tabRange("1. one\n2. two\n3. three", 1, 2, 8, "in", { listIndentationSize: "tabSize" }, 2),
    "1. one\n  2. two\n  3. three");
});

test("A range that ends at a line's start does not indent that line", () => {
  assert.equal(tabRange("1. one\n2. two\n3. three", 1, 2, 0, "in", { listIndentationSize: "tabSize" }, 2),
    "1. one\n  2. two\n2. three",
    "and the renumbering follows: the item below returns to the top level's count");
});

test("Tab on a fenced line is the editor's own", () => {
  const { doc, at } = withCaret("```\n- |x\n```");
  assert.equal(indentListLines(doc, [caret(at.line, at.column)], settings(), 4, "in"), null);
});

// ── Renumbering ──────────────────────────────────────────────────────────────

function renumber(text, fromLine, overrides = {}) {
  const doc = createDocument(text);
  const edits = renumberedCommandEdits(doc, [], fromLine, settings(overrides));
  return documentHelpers.applyEdits(doc, edits);
}

test("Renumbering follows the item above at the same level", () => {
  assert.equal(renumber("1. one\n1. two\n1. three", 1), "1. one\n2. two\n3. three");
});

test("Renumbering restarts under a parent item", () => {
  assert.equal(
    renumber("- parent\n  1. one\n  1. two\n- other\n  1. one", 1),
    "- parent\n  1. one\n  2. two\n- other\n  1. one",
  );
});

test("Renumbering keeps the text column of a shrinking marker", () => {
  assert.equal(renumber("10.  ten\n11.  eleven", 1), "10.  ten\n11.  eleven");
  assert.equal(renumber("10.  ten\n9.  nine", 1), "10.  ten\n11. nine");
});

test("Renumbering stops at a heading and at a list the blank line closed", () => {
  assert.equal(renumber("1. one\n# Heading\n1. two", 1), "1. one\n# Heading\n1. two");
  assert.equal(renumber("1. one\n\nplain\n1. two", 1), "1. one\n\nplain\n1. two");
});

test("Renumbering is off in `one` mode and with autoRenumber off", () => {
  assert.equal(renumber("1. one\n1. two", 1, { orderedListMarker: "one" }), "1. one\n1. two");
  assert.equal(renumber("1. one\n1. two", 1, { autoRenumber: false }), "1. one\n1. two");
});

test("Enter in the middle of a list renumbers the items below it", () => {
  assert.equal(enter("1. one\n2. two|"), "1. one\n2. two\n3. |");
  // The reader splits a list by typing Enter on item 2 of a 1/2 pair: the item
  // below the new one must move to 3, which is what renumbering is for.
  const doc = createDocument("1. one\n2. two\n2. three");
  const result = continuationOnEnter(doc, { line: 0, column: 6 }, [caret(0, 6)], settings(), 4);
  // The renumbering is part of the answer, and its edits are reported in the
  // document's coordinates: the inserted item shifts every line below it.
  assert.equal(documentHelpers.applyEdits(doc, result.edits), "1. one\n2. \n3. two\n4. three");
});

// ── The list toggles ─────────────────────────────────────────────────────────

function toggle(text, fromLine, toLine, toColumn, overrides = {}) {
  const doc = createDocument(text);
  const state = {
    selection: { start: { line: fromLine, column: 0 }, end: { line: toLine, column: toColumn } },
    active: { line: toLine, column: toColumn },
  };
  const result = toggleListMarkers(doc, [state], settings(overrides));
  return documentHelpers.applyEdits(doc, result.edits);
}

test("The list toggle cycles the marker, then clears it", () => {
  assert.equal(toggle("- item", 0, 0, 6), "* item");
  assert.equal(toggle("* item", 0, 0, 6), "+ item");
  assert.equal(toggle("+ item", 0, 0, 6), "1. item");
  assert.equal(toggle("1. item", 0, 0, 7), "1) item");
  assert.equal(toggle("1) item", 0, 0, 7), "item");
  assert.equal(toggle("item", 0, 0, 4), "- item");
});

test("The list toggle keeps a task box, and the spacing", () => {
  assert.equal(toggle("- [ ] item", 0, 0, 11), "* [ ] item");
  assert.equal(toggle("1.  item", 0, 0, 10), "1)  item");
});

test("The list toggle works over a range, and on every line of a selection", () => {
  assert.equal(toggle("- one\n- two\n- three", 0, 2, 7), "* one\n* two\n* three");
});

test("The list toggle honours the configured markers", () => {
  assert.equal(toggle("- item", 0, 0, 6, { listToggleMarkers: ["-", "1."] }), "1. item");
  assert.equal(toggle("1. item", 0, 0, 7, { listToggleMarkers: ["-", "1."] }), "item");
});

test("The list toggle renumbers an ordered list it turns off", () => {
  assert.equal(toggle("1. one\n2. two\n3. three", 0, 2, 9, { listToggleMarkers: ["1.", "-"] }),
    "- one\n- two\n- three");
});

// ── Task list checking ───────────────────────────────────────────────────────

function checkTask(text, fromLine, toLine) {
  const doc = createDocument(text);
  const state = {
    selection: { start: { line: fromLine, column: 0 }, end: { line: toLine, column: 0 } },
    active: { line: toLine, column: 0 },
  };
  const result = toggleTaskList(doc, [state]);
  return { text: documentHelpers.applyEdits(doc, result.edits), notice: result.notice };
}

test("The task toggle checks a box", () => {
  assert.equal(checkTask("- [ ] test", 0, 1).text, "- [x] test");
});

test("The first box decides the direction for the range", () => {
  assert.equal(checkTask("- [ ] a\n- [ ] b\n- [ ] c", 0, 2).text, "- [x] a\n- [x] b\n- [ ] c",
    "the range covers the first two lines");
  const doc = createDocument("- [x] a\n- [ ] b\n- [x] c");
  const state = {
    selection: { start: { line: 0, column: 0 }, end: { line: 2, column: 1 } },
    active: { line: 2, column: 1 },
  };
  const result = toggleTaskList(doc, [state]);
  assert.equal(documentHelpers.applyEdits(doc, result.edits), "- [ ] a\n- [ ] b\n- [ ] c",
    "a range that reaches into the third line unchecks it too");
});

test("The task toggle reaches an ordered and a quoted box", () => {
  assert.equal(checkTask("1. [ ] a", 0, 1).text, "1. [x] a");
  assert.equal(checkTask("> - [ ] a", 0, 1).text, "> - [x] a");
});

test("The task toggle says so when there is no box", () => {
  const { notice } = checkTask("- plain item", 0, 1);
  assert.equal(notice, "markdown.notice.noTaskList");
});

// ── The parser the whole module reads through ────────────────────────────────

test("parseLine reads markers, quotes, and boxes", () => {
  assert.equal(parseLine("- item").item.marker, "-");
  assert.equal(parseLine("  - item").item.markerStart, 2);
  assert.equal(parseLine("> - item").item.marker, "-");
  assert.equal(parseLine(">> 1. item").item.number, "1");
  assert.equal(parseLine("- [x] item").item.checkbox, "[x] ");
  assert.equal(parseLine("3、item").item.delimiter, "、");
  assert.equal(parseLine("3、item").item.contentStart, 2, "the marker may be typed without a space");
  assert.equal(parseLine("---").item, null, "a rule is not an item");
  assert.equal(parseLine("12345").item, null, "a bare number is not an item");
  assert.equal(parseLine("# Heading").item, null);
  assert.equal(parseLine("> plain quote").item, null);
});

// ── Enter, indentation, and the text's horizontal place ──────────────────────
//
// The report these pin: a continued line arriving with **two** levels of
// indentation, so the text the reader is writing moves right as they type. The
// indentation is a prefix's own bytes, and the only way to double it is for a
// second rule to write the same whitespace again — so each case below states the
// whole document, and an assertion is the document, not a count. A line with two
// indents fails the string compare; there is no way to pass it by counting.

test("Enter continues a nested item at its own indentation, once", () => {
  assert.equal(enter("- top\n  - nested|"), "- top\n  - nested\n  - |");
  assert.equal(enter("- top\n    - nested|"), "- top\n    - nested\n    - |");
  assert.equal(enter("- top\n        - deep|"), "- top\n        - deep\n        - |");
});

test("Enter continues a nested item the same way at every tab stop", () => {
  // The prefix is the item's own bytes, so the document's tab stop changes nothing:
  // a continuation is one indentation at 2, at 4, and under a tab.
  assert.equal(enter("- top\n  - nested|", {}, 2), "- top\n  - nested\n  - |");
  assert.equal(enter("- top\n  - nested|", {}, 4), "- top\n  - nested\n  - |");
  assert.equal(enter("- top\n  - nested|", {}, 8), "- top\n  - nested\n  - |");
  assert.equal(enter("- top\n\t- tabbed|", {}, 4), "- top\n\t- tabbed\n\t- |");
});

test("Enter keeps a wrapped paragraph's own indentation", () => {
  // The line under a list item, at the item's text column: the second line of the
  // paragraph the reader is typing stays under the first.
  assert.equal(enter("- item\n  prose that wraps|"), "- item\n  prose that wraps\n  |");
  assert.equal(
    enter("- item\n  - nested\n    prose that wraps|"),
    "- item\n  - nested\n    prose that wraps\n    |",
  );
  assert.equal(enter("- item\n\tprose under a tabbed item|"), "- item\n\tprose under a tabbed item\n\t|");
});

test("Enter leaves a paragraph at the margin to the editor", () => {
  // Nothing to preserve: the layer hands the keystroke back, so the editor's own
  // newline (and its language's rules) is what a plain paragraph has always used.
  assert.equal(enter("first paragraph\nsecond paragraph|"), null);
});

test("A wrapped paragraph keeps one indentation at every tab stop", () => {
  for (const tabSize of [2, 4, 8]) {
    assert.equal(
      enter("- item\n    prose|", {}, tabSize),
      "- item\n    prose\n    |",
      `tabSize ${tabSize}: four spaces in, four spaces out`,
    );
  }
});

test("The paragraph continuation leaves the shapes that own their own newline", () => {
  // A heading, a table row, a fence, raw HTML and a setext underline each have
  // their own Enter; the paragraph rule must not speak for them.
  assert.equal(enter("  ## Heading|"), null);
  assert.equal(enter("  | a | b |"), null);
  assert.equal(enter("  ```js"), null);
  assert.equal(enter("  <div class='x'>"), null);
  assert.equal(enter("  ===="), null);
  assert.equal(enter("   |"), null, "a line of whitespace continues nothing");
  assert.equal(enter("  prose|", { listContinuation: false }), null, "the switch is the whole feature");
});

test("The paragraph continuation takes a caret past the indentation only", () => {
  // A caret inside the leading whitespace is a caret moving around the document.
  const { doc } = withCaret("  prose");
  const result = continuationOnEnter(doc, { line: 0, column: 1 }, [caret(0, 1)], settings(), 4);
  assert.equal(result, null, "a caret at column 1 of a 2-space indent is the editor's");
});

test("Enter continues a quote, a task box and an ordered marker at their own level", () => {
  assert.equal(enter("> quoted line|"), "> quoted line\n> |");
  assert.equal(enter("  > quoted line|"), "  > quoted line\n  > |", "an indented quote keeps its indent");
  assert.equal(enter("- [x] task|"), "- [x] task\n- [ ] |");
  assert.equal(enter("  - [x] nested task|"), "  - [x] nested task\n  - [ ] |");
  assert.equal(enter("1. ordered|"), "1. ordered\n2. |");
  assert.equal(enter("  1. nested ordered|"), "  1. nested ordered\n  2. |");
});
