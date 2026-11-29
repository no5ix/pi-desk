/**
 * Markdown tables, made rectangular.
 *
 * The shape rules are the reference's (`src/tableFormatter.ts`): every row gets
 * the same number of columns, a delimiter row of `:---`, `:---:` and `---:`
 * carries the alignment, cells are padded with spaces to their column's width,
 * and content sits on the side the delimiter row says. The reference runs on a
 * Markdown parser's token stream; this app has none in the editor, so a table is
 * recognised by its shape — a row of `| a | b |` over a `| --- | --- |` delimiter
 * row.
 */

import { lineText, position, range, type CommandResult, type MarkdownDocument, type TextEdit } from "./document.ts";

/** A table row: a pipe at each end, cells between them. */
const TABLE_ROW = /^[ \t]*\|.*\|[ \t]*$/;
const DELIMITER_ROW = /^[ \t]*\|(?:[ \t]*:?-+:?[ \t]*\|)+[ \t]*$/;

export type Alignment = "none" | "left" | "right" | "center";

export interface TableSettings {
  /** Pack the delimiter row: `|---|---|` instead of `| --- | --- |`. */
  delimiterRowNoPadding: boolean;
}

/**
 * Format the table the caret is in. `null` when the caret is not in a table, so
 * the caller can say so plainly.
 */
export function formatTableAtCaret(
  doc: MarkdownDocument,
  at: { line: number },
  settings: TableSettings,
): CommandResult | null {
  const table = findTable(doc, at.line);
  if (!table) return null;
  return formatTable(doc, table.start, table.end, settings);
}

/** Format every table in the document. */
export function formatAllTables(doc: MarkdownDocument, settings: TableSettings): CommandResult {
  const tables = findTables(doc);
  if (tables.length === 0) return { edits: [], selections: [], notice: "markdown.notice.noTable" };
  return { edits: tables.map((table) => formatTable(doc, table.start, table.end, settings).edits).flat(), selections: [] };
}

/**
 * Rebuild one table. A row with fewer cells than the widest row is padded, so
 * `| a |` in a three-column table becomes `| a |  |  |`; the delimiter row is
 * rewritten from the columns' alignment, which is how the alignment survives a
 * column being added by hand.
 */
function formatTable(doc: MarkdownDocument, start: number, end: number, settings: TableSettings): CommandResult {
  const rows: string[][] = [];
  const delimiterAt: boolean[] = [];
  for (let line = start; line <= end; line += 1) {
    const content = lineText(doc, line);
    delimiterAt.push(DELIMITER_ROW.test(content));
    rows.push(splitRow(content));
  }
  const columns = Math.max(...rows.map((row) => row.length), 1);

  // The alignment comes from the delimiter row and applies to every row's cells.
  const aligns: Alignment[] = [];
  const delimiterIndex = delimiterAt.findIndex(Boolean);
  for (let column = 0; column < columns; column += 1) {
    const cell = delimiterIndex >= 0 ? (rows[delimiterIndex][column] ?? "") : "";
    aligns.push(cell === "" ? "none" : alignOf(cell));
  }

  // A column is as wide as its widest cell, and at least three: what `---` needs.
  const widths: number[] = [];
  for (let column = 0; column < columns; column += 1) {
    widths.push(Math.max(3, ...rows.map((row) => displayWidth(escapePipes(row[column] ?? "")))));
  }

  const edits: TextEdit[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const line = start + index;
    const isDelimiter = delimiterAt[index];
    const cells: string[] = [];
    for (let column = 0; column < columns; column += 1) {
      const text = rows[index][column] ?? "";
      cells.push(isDelimiter
        ? delimiterCell(widths[column], aligns[column])
        : padCell(escapePipes(text), widths[column], aligns[column]));
    }
    const rendered = isDelimiter && settings.delimiterRowNoPadding
      ? `|${cells.join("|")}|`
      : `| ${cells.join(" | ")} |`;
    const original = lineText(doc, line);
    if (rendered === original) continue;
    // A table inside a list item is indented; the indentation is not the table's
    // and stays exactly as the writer left it.
    const indent = /^[ \t]*/.exec(original)?.[0] ?? "";
    edits.push({ range: range(position(line, 0), position(line, original.length)), text: `${indent}${rendered}` });
  }
  return { edits, selections: [] };
}

/** A cell padded to its column's width, sitting on the aligned side. */
function padCell(text: string, width: number, align: Alignment): string {
  if (text === "") return " ".repeat(width);
  const space = Math.max(0, width - displayWidth(text));
  switch (align) {
    case "right": return `${" ".repeat(space)}${text}`;
    case "center": {
      const left = Math.floor(space / 2);
      return `${" ".repeat(left)}${text}${" ".repeat(space - left)}`;
    }
    default: return `${text}${" ".repeat(space)}`;
  }
}

/** A delimiter cell: dashes to the column's width, colons for the alignment. */
function delimiterCell(width: number, align: Alignment): string {
  return align === "center"
    ? `:${"-".repeat(Math.max(1, width - 2))}:`
    : align === "left"
      ? `:${"-".repeat(Math.max(1, width - 1))}`
      : align === "right"
        ? `${"-".repeat(Math.max(1, width - 1))}:`
        : "-".repeat(width);
}

/** A cell's text as it goes back into the source: a bare pipe would split it. */
function escapePipes(text: string): string {
  return text.replace(/(?<!\\)\|/g, "\\|");
}

/** A row's cells: the text between the pipes, trimmed; `\|` stays a pipe. */
function splitRow(content: string): string[] {
  const trimmed = content.trim();
  const inner = trimmed.startsWith("|") ? trimmed.slice(1) : trimmed;
  const body = inner.endsWith("|") ? inner.slice(0, -1) : inner;
  return body.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

/** `:---` → left, `---:` → right, `:---:` → center. */
function alignOf(cell: string): Alignment {
  const left = cell.startsWith(":");
  const right = cell.endsWith(":");
  if (left && right) return "center";
  if (left) return "left";
  if (right) return "right";
  return "none";
}

/** Every table in the document, as line ranges. */
export function findTables(doc: MarkdownDocument): { start: number; end: number }[] {
  const tables: { start: number; end: number }[] = [];
  for (let line = 0; line + 1 < doc.lines.length; line += 1) {
    const last = tables[tables.length - 1];
    if (last && line <= last.end) continue;
    if (!TABLE_ROW.test(lineText(doc, line))) continue;
    if (!DELIMITER_ROW.test(lineText(doc, line + 1))) continue;
    let end = line + 1;
    while (end + 1 < doc.lines.length && TABLE_ROW.test(lineText(doc, end + 1))) end += 1;
    tables.push({ start: line, end });
  }
  return tables;
}

/** The table a line sits in, when it sits in one. */
export function findTable(doc: MarkdownDocument, line: number): { start: number; end: number } | null {
  for (const table of findTables(doc)) {
    if (line >= table.start && line <= table.end) return table;
  }
  return null;
}

/** Is the caret in a table? The toolbar's state says so with this. */
export function isInTable(doc: MarkdownDocument, line: number): boolean {
  return findTable(doc, line) !== null;
}

/**
 * A cell's width in columns: East Asian text and most emoji take two, a zero
 * width joiner and a variation selector take none. The reference measures with
 * `string-width` for the same reason — a table padded by `String.length` is
 * ragged the moment a cell holds CJK.
 */
export function displayWidth(text: string): number {
  let width = 0;
  let joined = false;
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    // A zero width joiner glues the next code point into the same glyph, and a
    // variation selector chooses the emoji form of the one before it.
    if (code === 0x200d) { joined = true; continue; }
    if (joined) { joined = false; continue; }
    if (code >= 0xfe00 && code <= 0xfe0f) continue;
    width += isFullWidth(code) ? 2 : 1;
  }
  return width;
}

function isFullWidth(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f)
    || (code >= 0x2e80 && code <= 0xa4cf)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe30 && code <= 0xfe6f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6)
    || (code >= 0x1f300 && code <= 0x1f9ff)
    || (code >= 0x20000 && code <= 0x3fffd)
  );
}

/**
 * A table skeleton from a header row: the row, and a delimiter row as wide as
 * its widest cell needs. Used when the editor inserts a table.
 */
export function makeTable(header: readonly string[], settings: TableSettings): string {
  const widths = header.map((cell) => Math.max(3, displayWidth(escapePipes(cell))));
  const cells = header.map((cell, index) => padCell(escapePipes(cell), widths[index], "none"));
  const marks = widths.map((width) => "-".repeat(width));
  return settings.delimiterRowNoPadding
    ? [`| ${cells.join(" | ")} |`, `|${marks.join("|")}|`].join("\n")
    : [`| ${cells.join(" | ")} |`, `| ${marks.join(" | ")} |`].join("\n");
}
