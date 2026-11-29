/**
 * The table formatter.
 *
 * The cases are the reference's (`src/test/suite/integration/tableFormatter.test.ts`)
 * where they are about the text: a column is as wide as its widest cell, a short
 * row is padded, an empty cell keeps its column, alignment comes from the
 * delimiter row, and CJK counts as two columns so the table is aligned in the
 * reader's font, not in `String.length`.
 */
import assert from "node:assert/strict";
import test from "node:test";

const { displayWidth, findTable, findTables, formatAllTables, formatTableAtCaret, isInTable, makeTable } = await import("./tables.ts");
const { applyEdits, createDocument } = await import("./document.ts");

const settings = { delimiterRowNoPadding: false };
const packed = { delimiterRowNoPadding: true };

function format(text, line = 0, over = settings) {
  const doc = createDocument(text);
  const result = formatTableAtCaret(doc, { line }, over);
  if (result === null) return null;
  return applyEdits(doc, result.edits).split("\n");
}

test("a plain table is padded to its columns", () => {
  assert.deepEqual(format(["|a|b|", "|---|---|", "|1|2|"].join("\n")), [
    "| a   | b   |",
    "| --- | --- |",
    "| 1   | 2   |",
  ]);
  assert.deepEqual(format(["| a | b | c |", "| --- | --- | --- |", "| a || c |"].join("\n")), [
    "| a   | b   | c   |",
    "| --- | --- | --- |",
    "| a   |     | c   |",
  ]);
});

test("the widest cell sets the column, and a short row is padded", () => {
  assert.deepEqual(format(["| name | value |", "| --- | --- |", "| a |", "| longer name | 2 |"].join("\n")), [
    "| name        | value |",
    "| ----------- | ----- |",
    "| a           |       |",
    "| longer name | 2     |",
  ]);
});

test("alignment comes from the delimiter row and shapes every cell", () => {
  assert.deepEqual(format([
    "| left | center | right | plain |",
    "| :--- | :----: | ----: | ----- |",
    "| a | b | c | d |",
    "| aaaaaaaaaa | bbbbbbbbbb | cccccccccc | dddddddddd |",
  ].join("\n")), [
    "| left       |   center   |      right | plain      |",
    "| :--------- | :--------: | ---------: | ---------- |",
    "| a          |     b      |          c | d          |",
    "| aaaaaaaaaa | bbbbbbbbbb | cccccccccc | dddddddddd |",
  ]);
});

test("an escaped pipe stays inside its cell", () => {
  assert.deepEqual(format(["| a \\| b | c |", "| --- | --- |", "| x | y |"].join("\n")), [
    "| a \\| b | c   |",
    "| ------ | --- |",
    "| x      | y   |",
  ]);
});

test("CJK and emoji are measured in columns, not code units", () => {
  assert.deepEqual(format(["| 日本語 | b |", "| --- | --- |", "| x | y |"].join("\n")), [
    "| 日本語 | b   |",
    "| ------ | --- |",
    "| x      | y   |",
  ]);
  assert.equal(displayWidth("日本語"), 6);
  assert.equal(displayWidth("a😀b"), 4, "an emoji is two columns");
  assert.equal(displayWidth("👩‍💻"), 2, "a joined emoji is one glyph");
});

test("the delimiter row can be packed", () => {
  // The reference's packed row fills the cell's padded width: the dashes span
  // the column plus the two spaces the padding takes, and the row's own spaces
  // are what disappears. Same shape as the reference's own
  // `Delimiter row without padding` test.
  assert.deepEqual(format(["| name | v |", "| - | - |", "| abc | 1 |"].join("\n"), 0, packed), [
    "| name | v |",
    "|------|---|",
    "| abc  | 1 |",
  ]);
});

test("a table that is already aligned is left alone", () => {
  const text = ["| a   | b   |", "| --- | --- |", "| abc | def |"].join("\n");
  assert.deepEqual(applyEdits(createDocument(text), formatTableAtCaret(createDocument(text), { line: 0 }, settings).edits).split("\n"),
    text.split("\n"));
});

test("the caret outside a table gets a plain answer, not a rewrite", () => {
  assert.equal(format("# Title\n\nSome prose.\n", 1), null);
});

test("only the caret's table is formatted, and the whole document can be done", () => {
  const text = [
    "|a|b|",
    "|---|---|",
    "",
    "text",
    "",
    "|c|d|",
    "|---|---|",
  ].join("\n");
  const caretOnly = format(text, 0);
  assert.deepEqual(caretOnly, ["| a   | b   |", "| --- | --- |", "", "text", "", "|c|d|", "|---|---|"]);
  const doc = createDocument(text);
  const all = applyEdits(doc, formatAllTables(doc, settings).edits);
  assert.deepEqual(all.split("\n"), ["| a   | b   |", "| --- | --- |", "", "text", "", "| c   | d   |", "| --- | --- |"]);
});

test("a table is a header row over a delimiter row, and nothing less", () => {
  const doc = createDocument(["| a | b |", "| x | y |"].join("\n"));
  assert.deepEqual(findTables(doc), []);
  assert.equal(isInTable(doc, 0), false);
  const real = createDocument(["| a | b |", "| --- | --- |", "| x | y |"].join("\n"));
  assert.deepEqual(findTables(real), [{ start: 0, end: 2 }]);
  assert.equal(isInTable(real, 2), true);
  assert.equal(isInTable(real, 3), false, "there is no line 3");
  assert.deepEqual(findTable(real, 1), { start: 0, end: 2 });
});

test("a table inside a list item is found, with its indentation kept", () => {
  const doc = createDocument(["- item", "  | a | b |", "  | --- | --- |"].join("\n"));
  assert.deepEqual(findTables(doc), [{ start: 1, end: 2 }]);
  const result = formatTableAtCaret(doc, { line: 2 }, settings);
  assert.deepEqual(applyEdits(doc, result.edits).split("\n"), ["- item", "  | a   | b   |", "  | --- | --- |"]);
});

test("formatting every table in a document with none says so", () => {
  const doc = createDocument("# Title\n\nprose");
  assert.equal(formatAllTables(doc, settings).notice, "markdown.notice.noTable");
});

test("a new table skeleton is as wide as its header", () => {
  assert.equal(makeTable(["name", "value"], settings), "| name | value |\n| ---- | ----- |");
  assert.equal(makeTable(["name", "value"], packed), "| name | value |\n|----|-----|");
});
