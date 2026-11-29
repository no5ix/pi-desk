/**
 * The document model the Markdown editing commands work on.
 *
 * Every Markdown behaviour in this app is a **pure transformation**: text plus
 * cursors in, a list of edits plus the new cursors out. Keeping the model this
 * small is what makes the features testable without Monaco and without a
 * browser (the tests under `lib/editor/markdown/*.test.mjs` run in plain node),
 * and it keeps the Monaco layer thin: it converts a model and its selections
 * into these shapes, applies the edits, and restores the cursors.
 *
 * Lines and columns are **0-based**, as in the editor's own API, and a column
 * counts UTF-16 code units (the same unit Monaco counts), so an edit's range
 * maps to a Monaco range without arithmetic.
 */

export interface TextPosition {
  line: number;
  column: number;
}

export interface TextRange {
  start: TextPosition;
  end: TextPosition;
}

/**
 * One cursor: the selection it covers and the caret inside it. `active` is the
 * end that moves when the user presses an arrow key, so a backwards selection
 * has `active === selection.start`.
 */
export interface CursorState {
  selection: TextRange;
  active: TextPosition;
}

export interface TextEdit {
  range: TextRange;
  text: string;
}

/** What a command produced: the edits, where the cursors end up, and a note. */
export interface CommandResult {
  edits: TextEdit[];
  selections: CursorState[];
  /**
   * A sentence for the user, shown when a command refused to do anything
   * (the selection holds no table, a task list has no checkbox). Null means the
   * command did the work.
   */
  notice?: string | null;
}

export interface MarkdownDocument {
  /** The whole text, exactly as the editor holds it. */
  text: string;
  /** The text's lines, without their line terminators. */
  lines: string[];
  /** The line terminator the document uses: the first one found, `\n` when the text has none. */
  eol: string;
}

export function position(line: number, column: number): TextPosition {
  return { line, column };
}

export function range(start: TextPosition, end: TextPosition): TextRange {
  return comparePositions(start, end) <= 0 ? { start, end } : { start: end, end: start };
}

export function cursor(selection: TextRange, active: TextPosition): CursorState {
  return { selection: range(selection.start, selection.end), active };
}

/** A caret: an empty selection at one position. */
export function caret(line: number, column: number): CursorState {
  const at = position(line, column);
  return { selection: { start: at, end: at }, active: at };
}

export function comparePositions(a: TextPosition, b: TextPosition): number {
  return a.line === b.line ? a.column - b.column : a.line - b.line;
}

export function isMultiLine(selection: CursorState): boolean {
  return selection.selection.start.line !== selection.selection.end.line;
}

/**
 * The document, split for editing.
 *
 * `text.split(/\r?\n/)` would hide the terminator and make a CRLF file's offsets
 * uncomputable, so the lines and the terminator are kept apart and the offsets
 * are rebuilt from the lines.
 */
export function createDocument(text: string): MarkdownDocument {
  const crlf = text.indexOf("\r\n");
  const eol = crlf >= 0 ? "\r\n" : "\n";
  const lines: string[] = [];
  let index = 0;
  while (index <= text.length) {
    const next = indexOfLineBreak(text, index);
    if (next < 0) {
      lines.push(text.slice(index));
      break;
    }
    lines.push(text.slice(index, next));
    index = next + lengthOfLineBreak(text, next);
  }
  return { text, lines, eol };
}

function indexOfLineBreak(text: string, from: number): number {
  const lf = text.indexOf("\n", from);
  const cr = text.indexOf("\r", from);
  if (cr < 0) return lf;
  if (lf < 0) return cr;
  return Math.min(lf, cr);
}

function lengthOfLineBreak(text: string, at: number): number {
  return text[at] === "\r" && text[at + 1] === "\n" ? 2 : 1;
}

export function lineCount(doc: MarkdownDocument): number {
  return doc.lines.length;
}

export function lineText(doc: MarkdownDocument, line: number): string {
  return doc.lines[line] ?? "";
}

/** The whole line including its terminator: a range a whole-line replacement uses. */
export function lineRange(doc: MarkdownDocument, line: number): TextRange {
  const text = lineText(doc, line);
  return { start: position(line, 0), end: position(line, text.length) };
}

export function documentRange(doc: MarkdownDocument): TextRange {
  const last = doc.lines.length - 1;
  return { start: position(0, 0), end: position(last, lineText(doc, last).length) };
}

export function textOf(doc: MarkdownDocument, target: TextRange): string {
  const parts: string[] = [];
  for (let line = target.start.line; line <= target.end.line; line += 1) {
    const text = lineText(doc, line);
    const from = line === target.start.line ? target.start.column : 0;
    const to = line === target.end.line ? target.end.column : text.length;
    parts.push(text.slice(Math.min(from, text.length), Math.min(Math.max(to, from), text.length)));
  }
  return parts.join(doc.eol);
}

/** The offset of a position in `doc.text`. A position past the document maps to its end. */
export function offsetAt(doc: MarkdownDocument, at: TextPosition): number {
  const offsets = lineOffsets(doc);
  const lastIndex = doc.lines.length - 1;
  if (at.line > lastIndex) return offsets[lastIndex] + doc.lines[lastIndex].length;
  const line = Math.max(at.line, 0);
  const column = Math.min(Math.max(at.column, 0), doc.lines[line].length);
  return offsets[line] + column;
}

/** The position of an offset in `doc.text`. */
export function positionAt(doc: MarkdownDocument, offset: number): TextPosition {
  const offsets = lineOffsets(doc);
  const clamped = Math.min(Math.max(offset, 0), doc.text.length);
  let low = 0;
  let high = offsets.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (offsets[middle] <= clamped) low = middle;
    else high = middle - 1;
  }
  return { line: low, column: clamped - offsets[low] };
}

let offsetsCache: { doc: MarkdownDocument; offsets: number[] } | null = null;

/** The offset each line starts at, in the original text (so a CRLF file counts its `\r`). */
function lineOffsets(doc: MarkdownDocument): number[] {
  if (offsetsCache && offsetsCache.doc === doc) return offsetsCache.offsets;
  const offsets: number[] = [];
  let offset = 0;
  for (const line of doc.lines) {
    offsets.push(offset);
    offset += line.length + doc.eol.length;
  }
  offsetsCache = { doc, offsets };
  return offsets;
}

/** An edit lifted into offsets, which is what the two appliers compare. */
interface OffsetEdit {
  start: number;
  end: number;
  edit: TextEdit;
}

/**
 * Every edit as an offset range, in document order. An edit whose end sits
 * before its start is dropped: it names no range, and the appliers below would
 * write the document backwards.
 */
function offsetEdits(doc: MarkdownDocument, edits: readonly TextEdit[]): OffsetEdit[] {
  const pieces: OffsetEdit[] = [];
  for (const edit of edits) {
    const start = offsetAt(doc, edit.range.start);
    const end = offsetAt(doc, edit.range.end);
    if (end < start) continue;
    pieces.push({ start, end, edit });
  }
  pieces.sort((a, b) => a.start - b.start || a.end - b.end);
  return pieces;
}

/**
 * The same edits in document order, with the ones that land inside an earlier
 * one taken out.
 *
 * A command that works per caret produces one edit per caret, and two carets
 * inside the same token ask for the same range twice (bold over one word with
 * two cursors in it is the everyday case). Applying an edit over text an earlier
 * edit already replaced would write text over text, so the earlier edit wins and
 * the later one is dropped — a word gets its marks once, not twice.
 *
 * This is also the shape Monaco's `executeEdits` accepts: it sorts the list
 * itself and throws `Overlapping ranges are not allowed!` when the next range
 * starts before the previous one ends. The bridge normalizes with this function
 * and `applyEdits` skips the same pieces, so the editor and the model always
 * write the same text, and the tests that assert on `applyEdits` describe what
 * the reader sees.
 */
export function normalizeEdits(doc: MarkdownDocument, edits: readonly TextEdit[]): TextEdit[] {
  const kept: TextEdit[] = [];
  let cursor = 0;
  for (const piece of offsetEdits(doc, edits)) {
    if (piece.start < cursor) continue;
    kept.push(piece.edit);
    cursor = piece.end;
  }
  return kept;
}

/**
 * Apply edits to the text, in document order, dropping the ones that overlap an
 * earlier edit (see `normalizeEdits`).
 */
export function applyEdits(doc: MarkdownDocument, edits: readonly TextEdit[]): string {
  const parts: string[] = [];
  let cursor = 0;
  for (const piece of offsetEdits(doc, edits)) {
    if (piece.start < cursor) continue;
    parts.push(doc.text.slice(cursor, piece.start));
    parts.push(piece.edit.text);
    cursor = piece.end;
  }
  parts.push(doc.text.slice(cursor));
  return parts.join("");
}

/** The document a command's result describes, as text. Tests use it to assert. */
export function applyResult(doc: MarkdownDocument, result: Pick<CommandResult, "edits">): string {
  return applyEdits(doc, result.edits);
}

/**
 * The token under a position: the maximal run of non-space characters that
 * contains the caret, where the caret may sit at the run's right edge.
 *
 * A token, not a “word”, because the marks these commands add are the
 * separators: on `**text**|` the caret sits after the closing marks, and the
 * thing to unwrap is the whole `**text**`. Splitting at punctuation would find
 * no token there and would wrap the empty range in a second pair of marks,
 * which is the bug the reference extension's own tests call out.
 */
export function wordRangeAt(doc: MarkdownDocument, at: TextPosition): TextRange | null {
  const line = lineText(doc, at.line);
  const column = Math.min(at.column, line.length);
  const isToken = (ch: string | undefined) => ch !== undefined && !/\s/.test(ch);
  if (column > 0 && isToken(line[column - 1])) {
    let start = column;
    while (start > 0 && isToken(line[start - 1])) start -= 1;
    let end = column;
    while (end < line.length && isToken(line[end])) end += 1;
    return { start: position(at.line, start), end: position(at.line, end) };
  }
  if (column < line.length && isToken(line[column])) {
    let end = column;
    while (end < line.length && isToken(line[end])) end += 1;
    return { start: position(at.line, column), end: position(at.line, end) };
  }
  return null;
}

/** A caret moved by a whole-line delta, clamped to the document. */
export function clampCursor(doc: MarkdownDocument, state: CursorState): CursorState {
  const at = clampPosition(doc, state.active);
  const start = clampPosition(doc, state.selection.start);
  const end = clampPosition(doc, state.selection.end);
  return { selection: range(start, end), active: at };
}

export function clampPosition(doc: MarkdownDocument, at: TextPosition): TextPosition {
  const line = Math.min(Math.max(at.line, 0), doc.lines.length - 1);
  return { line, column: Math.min(Math.max(at.column, 0), lineText(doc, line).length) };
}

/**
 * The visible width of a string, counting grapheme clusters and giving an
 * East-Asian full-width or emoji glyph two cells. A table padded by UTF-16
 * length puts CJK text out of column, and the reader sees the columns drift.
 */
export function visualWidth(text: string): number {
  const graphemes = countGraphemes(text);
  const wide = text.match(DOUBLE_WIDTH);
  return graphemes + (wide ? wide.length : 0);
}

/**
 * Wide glyphs: the emoji ranges (Extended_Pictographic) and the CJK, full-width
 * and Hangul ranges a fixed-width font draws in two cells. The list follows the
 * reference implementation's ranges, and `graphemeCount` counts the rest.
 */
const DOUBLE_WIDTH = /\p{Extended_Pictographic}|[\u3000-\u303f\u3040-\u309f\u30a0-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/gu;

let segmenter: Intl.Segmenter | null = null;

export function countGraphemes(text: string): number {
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    segmenter = segmenter ?? new Intl.Segmenter(undefined, { granularity: "grapheme" });
    return Array.from(segmenter.segment(text)).length;
  }
  // An engine without Segmenter: code points, which is right for everything
  // except joined emoji sequences and combining marks.
  return Array.from(text).length;
}

/**
 * Pad a cell to a visible width, aligned. The padding is spaces, so a monospace
 * editor shows the columns lined up.
 */
export function alignCell(text: string, width: number, alignment: "left" | "right" | "center"): string {
  const fill = Math.max(0, width - visualWidth(text));
  if (alignment === "right") return " ".repeat(fill) + text;
  if (alignment === "center") {
    const before = Math.floor(fill / 2);
    return " ".repeat(before) + text + " ".repeat(fill - before);
  }
  return text + " ".repeat(fill);
}
