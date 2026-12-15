/**
 * Markdown tables, made rectangular.
 *
 * The shape rules are the reference's (`src/tableFormatter.ts`): a column is as
 * wide as its widest cell (the delimiter row does not count), the delimiter row
 * is rewritten to that width with the alignment's colons, and a centred, left or
 * right column raises the minimum to five, four and four columns so the colons
 * fit. Every row of one table shares the table's indentation, and a row is
 * rendered from the cells it has.
 *
 * The reference runs on a Markdown parser's token stream; this app has none in
 * the editor, so a table is recognised by its shape: a header row over a
 * delimiter row of `:---`, `:---:` and `---:`, with the data rows below. Leading
 * and trailing pipes are optional, as GitHub reads them.
 *
 * Where this app and the reference part ways on purpose: rows are padded to the
 * table's widest row, so a five-cell row in a three-column table does not stay a
 * five-cell row. The reference renders each row as parsed and leaves the ragged
 * table; a table you have to format twice to read is not an improvement.
 */

import { lineText, position, range, type CommandResult, type MarkdownDocument, type TextEdit } from "./document.ts";

/** A delimiter row: dash groups separated by pipes, with optional outer pipes. */
const DELIMITER_ROW = /^[ \t]*\|?[ \t]*:{0,1}-{1,}:{0,1}[ \t]*(?:\|[ \t]*:{0,1}-{1,}:{0,1}[ \t]*)*\|?[ \t]*$/;
/** A row of a table: any line with a pipe in it, `\|` not counting. */
const TABLE_ROW = /^[ \t]*(?:[^|\n]|\\[|])*[ \t]*\|[^\n]*$/;
/**
 * The clusters that fill two columns: the emoji pictographs and the CJK ranges,
 * the reference's own rule. A combining mark is part of the cluster before it,
 * which is why Thai text pads by syllable and not by code point.
 */
const DOUBLE_WIDTH = /^(?:\p{Extended_Pictographic}|[\u3000-\u9fff\uac00-\ud7af\uff01-\uff60])/u;

export type Alignment = "none" | "left" | "right" | "center";

export interface TableSettings {
  /** Pack the delimiter row: `|---|---|` instead of `| --- | --- |`. */
  delimiterRowNoPadding: boolean;
}

let segmenter: Intl.Segmenter | null = null;
/** The text's visible clusters: a base letter and its marks count once. */
function graphemes(text: string): string[] {
  segmenter ??= new Intl.Segmenter("en", { granularity: "grapheme" });
  return Array.from(segmenter.segment(text), (part) => part.segment);
}

/**
 * A cell's width in columns: East Asian text and most emoji take two, a combining
 * mark takes none of its own, a zero width joiner glues a family of emoji into
 * one glyph. Padding a table by `String.length` goes ragged the moment a cell
 * holds CJK, and padding it by code point goes ragged on Thai.
 */
export function displayWidth(text: string): number {
  let width = 0;
  for (const cluster of graphemes(text)) width += DOUBLE_WIDTH.test(cluster) ? 2 : 1;
  return width;
}

/**
 * The number of characters that fill a column of `visualWidth` columns: wide
 * clusters cost two, and the spaces that make up the difference cost one. The
 * reference counts the same way — it asks for the first `visualWidth` graphemes
 * and measures what that costs in characters — because the padding is spaces and
 * spaces are one column each.
 */
function fillLength(cell: string, visualWidth: number): number {
  let columns = 0;
  let characters = 0;
  for (const cluster of graphemes(cell)) {
    const width = DOUBLE_WIDTH.test(cluster) ? 2 : 1;
    if (columns + width > visualWidth) break;
    columns += width;
    characters += cluster.length;
    if (columns >= visualWidth) return characters;
  }
  return characters + (visualWidth - columns);
}

/**
 * The table the caret is in, formatted. `null` when the caret is not in a table,
 * so the caller can say so plainly.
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
  return {
    edits: tables.map((table) => formatTable(doc, table.start, table.end, settings).edits).flat(),
    selections: [],
  };
}

/**
 * Rebuild one table.
 *
 * The delimiter row carries the alignment and is rebuilt from it, which is how
 * the alignment survives a column being added by hand. A row with fewer cells
 * than the widest row is padded, so `| a |` in a three-column table becomes
 * `| a |   |   |` — the difference from the reference, which renders the short
 * row as it stands.
 */
function formatTable(doc: MarkdownDocument, start: number, end: number, settings: TableSettings): CommandResult {
  const source: string[] = [];
  for (let line = start; line <= end; line += 1) source.push(lineText(doc, line));
  const delimiterIndex = source.findIndex(isDelimiterRow);
  if (delimiterIndex < 0) return { edits: [], selections: [] };

  const rows = source.map((row) => splitRow(row));
  const columns = Math.max(1, ...rows.map((row) => row.length));

  // The table's own indentation: every row of one table sits at the same column.
  const indentation = /^[ \t]*/.exec(source[0])?.[0] ?? "";

  // A column is as wide as its widest cell. The delimiter row is not a cell: its
  // dashes are the thing being generated, not a width to honour.
  const widths: number[] = [];
  for (let column = 0; column < columns; column += 1) {
    let width = 0;
    for (let index = 0; index < rows.length; index += 1) {
      if (index === delimiterIndex) continue;
      width = Math.max(width, displayWidth(rows[index][column] ?? ""));
    }
    widths.push(width);
  }

  const aligns: Alignment[] = [];
  const delimiterCells = (rows[delimiterIndex] ?? []).slice(0, columns);
  for (let column = 0; column < columns; column += 1) {
    const cell = delimiterCells[column] ?? "";
    const align = alignOf(cell);
    aligns.push(align);
    // The alignment raises the floor: a centred column needs `:---:`.
    const floor = align === "center" ? 5 : align === "none" ? 3 : 4;
    widths[column] = Math.max(widths[column], settings.delimiterRowNoPadding ? floor - 2 : floor);
  }

  const edits: TextEdit[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const line = start + index;
    const isDelimiter = index === delimiterIndex;
    const cells: string[] = [];
    for (let column = 0; column < columns; column += 1) {
      const text = escapePipes(rows[index][column] ?? "");
      cells.push(isDelimiter
        ? delimiterCell(widths[column], aligns[column], settings.delimiterRowNoPadding)
        : alignText(text, aligns[column], fillLength(text, widths[column])));
    }
    const rendered = isDelimiter && settings.delimiterRowNoPadding
      ? `${indentation}|${cells.join("|")}|`
      : `${indentation}| ${cells.join(" | ")} |`;
    const original = source[index];
    if (rendered === original) continue;
    edits.push({ range: range(position(line, 0), position(line, original.length)), text: rendered });
  }
  return { edits, selections: [] };
}

/** A cell padded to its column, sitting on the aligned side. */
function alignText(text: string, align: Alignment, length: number): string {
  if (align === "center" && length > text.length) {
    return `${" ".repeat(Math.floor((length - text.length) / 2))}${text}${" ".repeat(length)}`.slice(0, length);
  }
  if (align === "right") return `${" ".repeat(length)}${text}`.slice(-length);
  return `${text}${" ".repeat(length)}`.slice(0, length);
}

/** A delimiter cell: dashes to the column's width, colons for the alignment. */
function delimiterCell(width: number, align: Alignment, noPadding: boolean): string {
  const span = noPadding ? width + 2 : width;
  if (align === "center") return `:${"-".repeat(Math.max(1, span - 2))}:`;
  if (align === "left") return `:${"-".repeat(Math.max(1, span - 1))}`;
  if (align === "right") return `${"-".repeat(Math.max(1, span - 1))}:`;
  return "-".repeat(Math.max(1, span));
}

/** A cell's text as it goes back into the source: a bare pipe would split it. */
function escapePipes(text: string): string {
  // An escape pair (`\` + the next character) is kept whole so its pipe is
  // never escaped twice — the reference's field pattern, and the reason the
  // pattern is a scanner and not `(?<!\\)\|`: Safari before 16.4 cannot
  // parse a lookbehind (lib/lookbehind-regex-compat.test.mjs).
  return text.replace(/\\[\s\S]|[|]/g, (piece) => (piece === "|" ? "\\|" : piece));
}

/**
 * A row's cells: the text between the pipes, trimmed.
 *
 * The cell keeps its `\|`: the reference measures a column by the cell as it is
 * written, so an escaped pipe costs the column a character and the cell is not
 * cut short when the row is laid out. A cell is split on a pipe that is not
 * escaped, which is the reference's own field pattern.
 */
function splitRow(content: string): string[] {
  const trimmed = content.trim();
  const inner = trimmed.startsWith("|") ? trimmed.slice(1) : trimmed;
  const body = inner.endsWith("|") ? inner.slice(0, -1) : inner;
  // Split on bare pipes only: the capture keeps every escape pair (`\` + the
  // next character) as a piece that belongs to the cell, which is the
  // lookbehind-free form of the reference's field pattern (#753 class).
  const cells: string[] = [];
  let cell = "";
  for (const piece of body.split(/(\\[\s\S]|[|])/)) {
    if (piece === "|") {
      cells.push(cell);
      cell = "";
    } else {
      cell += piece;
    }
  }
  cells.push(cell);
  return cells.map((value) => value.trim());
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

/**
 * Is the line a delimiter row? A row of dashes with no pipe is not: `---` under
 * a line of text is a setext heading, and `a | b` over `---` is a paragraph, not
 * a one and a half row table. The pipe is what makes it a table.
 */
export function isDelimiterRow(line: string): boolean {
  return line.includes("|") && DELIMITER_ROW.test(line);
}

/** Every table in the document, as line ranges. */
export function findTables(doc: MarkdownDocument): { start: number; end: number }[] {
  const tables: { start: number; end: number }[] = [];
  for (let line = 0; line + 1 < doc.lines.length; line += 1) {
    const last = tables[tables.length - 1];
    if (last && line <= last.end) continue;
    if (!TABLE_ROW.test(lineText(doc, line))) continue;
    if (!isDelimiterRow(lineText(doc, line + 1))) continue;
    let end = line + 1;
    while (end + 1 < doc.lines.length && isTableRow(lineText(doc, end + 1))) end += 1;
    tables.push({ start: line, end });
  }
  return tables;
}

/** A row of a table: it has a pipe in it and is not a delimiter row of its own. */
function isTableRow(line: string): boolean {
  return line.trim() !== "" && TABLE_ROW.test(line);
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
 * A table skeleton from a header row: the row, and a delimiter row as wide as
 * its widest cell needs. Used when the editor inserts a table.
 */
export function makeTable(header: readonly string[], settings: TableSettings): string {
  const widths = header.map((cell) => Math.max(3, displayWidth(escapePipes(cell))));
  const cells = header.map((cell, index) => alignText(escapePipes(cell), "none", fillLength(escapePipes(cell), widths[index])));
  // A fresh table has no alignment to honour, so the delimiter row is a plain
  // run of dashes as wide as the column.
  const marks = widths.map((width) => "-".repeat(width));
  return settings.delimiterRowNoPadding
    ? [`| ${cells.join(" | ")} |`, `|${marks.join("|")}|`].join("\n")
    : [`| ${cells.join(" | ")} |`, `| ${marks.join(" | ")} |`].join("\n");
}
