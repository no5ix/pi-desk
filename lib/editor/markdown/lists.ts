/**
 * List editing: Enter, Backspace, Tab, the list toggles, and ordered renumbering.
 *
 * The behaviour is the reference extension's (`yzhang-gh/vscode-markdown`,
 * `src/listEditing.ts`), line for line where the reference is unambiguous, with
 * three deliberate differences, all listed in
 * `docs/agents/fork-markdown-editing.md`:
 *
 *  - a list inside a block quote continues as `> - `, not as a bare `> `;
 *  - `1、` — the Chinese enumeration marker the composer already understands —
 *    is a list marker here too, so a numbered Chinese list behaves like an English one;
 *  - Tab and Shift+Tab fall back to the editor's own indent and outdent when the
 *    document holds no sibling item to measure against, which is the reference's
 *    own `indentLines` fallback.
 *
 * Every function is pure: document and cursors in, edits and the new cursors
 * out. A `null` answer means "this keystroke is the plain editor's" and the
 * caller runs the editor's own command, which is what keeps a fenced block, a
 * thematic break, and a line with no list item behaving exactly as before.
 */

import {
  applyEdits,
  caret,
  comparePositions,
  createDocument,
  lineText,
  position,
  range,
  type CommandResult,
  type CursorState,
  type MarkdownDocument,
  type TextEdit,
  type TextPosition,
} from "./document.ts";
import { listIndentationSize, type ListToggleMarker, type MarkdownEditingSettings } from "./config.ts";

/** A bullet item: `- `, `* `, `+ `, with an optional GFM checkbox. */
const BULLET_ITEM = /^([-*+])([ \t]+)(\[[ xX]\][ \t]+)?/;
/** An ordered item: `12. `, `3) `, and the CJK enumeration `3、` (its spacing may be absent). */
const ORDERED_ITEM = /^(\d{1,9})([.)、])([ \t]*)(\[[ xX]\][ \t]+)?/;
/** A thematic break: `---`, `***`, `___`, spaces allowed between the marks. */
const THEMATIC_BREAK = /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
/** A block quote prefix: `>`, `> `, `>> `, counted to any depth a document reaches. */
const QUOTE_PREFIX = /^([ \t]*)((?:>[ \t]*)+)/;
/** A fence opener. */
const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})/;
/** A GFM task box, behind any block quote depth. */
const TASK_BOX = /^(\s*(?:>[ \t]*)*(?:[-+*]|\d{1,9}[.)、])[ \t]+\[)([ xX])\]/;

export interface ListItemInfo {
  /** The line's leading whitespace. */
  indent: string;
  /** The block quote prefix in front of the marker; empty when the line is not quoted. */
  quote: string;
  /** Column the marker text starts at. */
  markerStart: number;
  /** The marker's own text: `-`, `1.`, `12)`, `3、`. */
  marker: string;
  /** The digits of an ordered marker; null for a bullet. */
  number: string | null;
  /** `.` / `)` / `、`; empty for a bullet. */
  delimiter: string;
  /** Whitespace between the marker and the checkbox or the text. */
  spacing: string;
  /** `[ ] ` / `[x] `, with its spacing; null when the item is not a task item. */
  checkbox: string | null;
  /** Column the item's text begins at. */
  contentStart: number;
}

export interface ParsedLine {
  line: string;
  indent: string;
  quote: string;
  /** How many `>` marks the line opens. */
  quoteDepth: number;
  item: ListItemInfo | null;
  isThematicBreak: boolean;
  isEmptyOrWhitespace: boolean;
}

/**
 * Parse one line: its block quote prefix and, behind that prefix, its list item.
 * A thematic break is not a list item — `- - -` is a rule, which is GitHub's own
 * reading and the reason Enter on `---` must not continue anything.
 */
export function parseLine(line: string): ParsedLine {
  const quoteMatch = QUOTE_PREFIX.exec(line);
  const indent = quoteMatch ? quoteMatch[1] : (/^[ \t]*/.exec(line)?.[0] ?? "");
  const quote = quoteMatch ? quoteMatch[2] : "";
  const markerStart = quoteMatch ? quoteMatch[0].length : indent.length;
  const rest = line.slice(markerStart);
  const quoteDepth = quoteMatch ? (quote.match(/>/g)?.length ?? 0) : 0;

  let item: ListItemInfo | null = null;
  if (!THEMATIC_BREAK.test(line)) {
    const bullet = BULLET_ITEM.exec(rest);
    if (bullet) {
      item = {
        indent,
        quote,
        markerStart,
        marker: bullet[1],
        number: null,
        delimiter: "",
        spacing: bullet[2],
        checkbox: bullet[3] ?? null,
        contentStart: markerStart + bullet[0].length,
      };
    } else {
      const ordered = ORDERED_ITEM.exec(rest);
      if (ordered) {
        item = {
          indent,
          quote,
          markerStart,
          marker: ordered[1] + ordered[2],
          number: ordered[1],
          delimiter: ordered[2],
          spacing: ordered[3],
          checkbox: ordered[4] ?? null,
          contentStart: markerStart + ordered[0].length,
        };
      }
    }
  }

  return {
    line,
    indent,
    quote,
    quoteDepth,
    item,
    isThematicBreak: THEMATIC_BREAK.test(line),
    isEmptyOrWhitespace: line.trim() === "",
  };
}

let fenceCache: { doc: MarkdownDocument; inside: boolean[] } | null = null;

/**
 * Which lines sit inside a fenced block. The `#` of a shell comment and the `- `
 * of a diff inside a ``` block are text, and continuing them as Markdown is how
 * a command eats a code sample.
 */
export function fencedLineFlags(doc: MarkdownDocument): boolean[] {
  if (fenceCache && fenceCache.doc === doc) return fenceCache.inside;
  const inside: boolean[] = [];
  let openFence: string | null = null;
  for (const line of doc.lines) {
    const fence = FENCE.exec(line)?.[1];
    if (fence) {
      // A closing fence is the same character, at least as long, and alone on the line.
      const isClose: boolean = openFence !== null
        && fence[0] === openFence[0]
        && fence.length >= openFence.length
        && line.trim() === fence;
      inside.push(false);
      openFence = isClose ? null : (openFence ?? fence[0]);
      continue;
    }
    inside.push(openFence !== null);
  }
  fenceCache = { doc, inside };
  return inside;
}

export function isInsideFence(doc: MarkdownDocument, line: number): boolean {
  return fencedLineFlags(doc)[line] === true;
}

/** The prefix a continued ordered item repeats: the number steps, the checkbox empties. */
function nextItemPrefix(item: ListItemInfo, settings: MarkdownEditingSettings): string {
  let marker = item.marker;
  let spacing = item.spacing;
  if (item.number !== null) {
    const textIndent = (item.number + item.delimiter + item.spacing).length;
    marker = (settings.orderedListMarker === "ordered" ? String(Number(item.number) + 1) : "1") + item.delimiter;
    // Keep the text column the item's text sat at, with at least one space. The
    // CJK enumeration marker is written without a space, so it keeps its own.
    spacing = item.delimiter === "、" ? item.spacing : " ".repeat(Math.max(1, textIndent - marker.length));
  }
  const checkbox = item.checkbox ? item.checkbox.replace(/[xX]/, " ") : "";
  return `${item.indent}${item.quote}${marker}${spacing}${checkbox}`;
}

/** The line's own prefix, checkbox untouched: what `- [x] item` moves down with. */
function ownItemPrefix(item: ListItemInfo): string {
  return `${item.indent}${item.quote}${item.marker}${item.spacing}${item.checkbox ?? ""}`;
}

/**
 * Enter on a list, a task list, or a block quote.
 *
 * Null for a keystroke that belongs to the plain editor: a fenced block, a
 * thematic break, a line that is not a list item, a line the quote branch does
 * not claim.
 */
export function continuationOnEnter(
  doc: MarkdownDocument,
  at: TextPosition,
  selections: readonly CursorState[],
  settings: MarkdownEditingSettings,
  tabSize: number,
): CommandResult | null {
  if (!settings.listContinuation) return null;
  // Two carets: the reader is doing a multi-cursor edit, and the reference
  // extension steps aside for that case too.
  if (selections.length > 1) return null;
  if (isInsideFence(doc, at.line)) return null;

  const line = lineText(doc, at.line);
  const after = line.slice(at.column);
  const parsed = parseLine(line);

  // A rule of `-` or `*` is not a list item (GitHub #785): Enter breaks the line.
  const marksOnly = line.replace(/\s/g, "");
  if (marksOnly.length > 2
    && (marksOnly.replace(/-/g, "").length === 0 || marksOnly.replace(/\*/g, "").length === 0)) {
    return null;
  }

  const item = parsed.item;
  const itemIsEmpty = item !== null
    && at.column >= item.contentStart
    && line.slice(item.contentStart).trim() === ""
    && after.trim() === "";

  // An empty item ends the list: outdent while it is nested, clear it at the top.
  if (item && itemIsEmpty) {
    // A nested item steps out one level; a top-level one loses its marker.
    // A quoted item has nothing to step out of, so its marker is cleared.
    if (parsed.quoteDepth === 0 && item.markerStart > 0) {
      const size = indentationUnit(doc, at.line, settings, tabSize);
      const remove = Math.min(size, item.markerStart);
      return {
        edits: [{ range: range(position(at.line, 0), position(at.line, remove)), text: "" }],
        selections: [caret(at.line, Math.max(0, at.column - remove))],
      };
    }
    if (item.checkbox) {
      // `- [ ] |` — drop the checkbox; the next Enter drops the marker.
      const from = item.contentStart - item.checkbox.length;
      return {
        edits: [{ range: range(position(at.line, from), position(at.line, item.contentStart)), text: "" }],
        selections: [caret(at.line, from)],
      };
    }
    return {
      edits: [{ range: range(position(at.line, 0), position(at.line, at.column)), text: "" }],
      selections: [caret(at.line, 0)],
    };
  }

  // A task item whose caret sits right after the box moves down: the box the
  // reader is ticking belongs on the new line, their text stays where it was.
  if (item && item.checkbox && at.column === item.contentStart) {
    const own = ownItemPrefix(item);           // `- [x] `, the line the reader is on
    const boxColumn = own.indexOf("[") + 1;    // the `x` inside the box
    const edits: TextEdit[] = [
      // The box left behind empties; the item moves to the line below with its
      // own box, and the caret stays with the text.
      { range: range(position(at.line, boxColumn), position(at.line, boxColumn + 1)), text: " " },
      { range: range(at, at), text: `\n${item.indent}${item.quote}${item.marker}${item.spacing}${item.checkbox}` },
    ];
    return { edits, selections: [caret(at.line + 1, item.contentStart)] };
  }

  // A list, quoted or not, continues with its own marker.
  if (item && at.column >= item.markerStart) {
    const prefix = nextItemPrefix(item, settings);
    const edits: TextEdit[] = [{ range: range(at, at), text: `\n${prefix}` }];
    const result: CommandResult = { edits, selections: [caret(at.line + 1, prefix.length)] };
    if (item.number !== null) {
      result.edits.push(...renumberOrderedEdits(doc, edits, at.line + 1, settings));
    }
    return result;
  }

  // A block quote continues with its own prefix, and two empty quotes close it.
  const quotePrefix = `${parsed.indent}${parsed.quote}`;
  const quoteMarks = `${parsed.indent}${parsed.quote.trim()}`;
  if (parsed.quoteDepth > 0 && at.column >= quoteMarks.length) {
    const trimmedLine = line.replace(/[ \t]+$/, "");
    if (trimmedLine === quoteMarks) {
      if (at.line === 0) {
        return { edits: [{ range: range(position(0, 0), at), text: "" }], selections: [caret(0, 0)] };
      }
      const previousText = lineText(doc, at.line - 1);
      const previous = parseLine(previousText);
      if (previous.quoteDepth > 0 && previousText.replace(/[ \t]+$/, "") === `${previous.indent}${previous.quote.trim()}`) {
        // Two empty quote lines: the quote is over.
        return {
          edits: [{ range: range(position(at.line - 1, 0), at), text: "\n" }],
          selections: [caret(at.line, 0)],
        };
      }
      // Drop the trailing spaces, then continue the quote.
      return {
        edits: [{ range: range(position(at.line, trimmedLine.length), position(at.line, line.length)), text: `\n${quotePrefix}` }],
        selections: [caret(at.line + 1, quotePrefix.length)],
      };
    }
    return {
      edits: [{ range: range(at, at), text: `\n${quotePrefix}` }],
      selections: [caret(at.line + 1, quotePrefix.length)],
    };
  }

  return null;
}

/**
 * Shift+Enter inside a list item: a newline that carries the item's own prefix,
 * so the text splits into two items at the caret and the caret lands where the
 * text resumes. The reference's `insertLine`, and the reason a long item is
 * split with one keystroke instead of three.
 */
export function insertLineInsideItem(
  doc: MarkdownDocument,
  at: TextPosition,
  settings: MarkdownEditingSettings,
): CommandResult | null {
  if (!settings.listContinuation) return null;
  if (isInsideFence(doc, at.line)) return null;
  const item = parseLine(lineText(doc, at.line)).item;
  if (!item) return null;
  const prefix = ownItemPrefix(item);
  return {
    edits: [{ range: range(at, at), text: `\n${prefix}` }],
    selections: [caret(at.line + 1, item.contentStart)],
  };
}

/**
 * Cmd+Enter: an empty item above the current line, with the current line's
 * indentation, quote and marker. The caret lands in the new item.
 */
export function insertItemAbove(
  doc: MarkdownDocument,
  at: TextPosition,
  settings: MarkdownEditingSettings,
): CommandResult | null {
  if (!settings.listContinuation) return null;
  if (isInsideFence(doc, at.line)) return null;
  const item = parseLine(lineText(doc, at.line)).item;
  if (!item) return null;
  const prefix = ownItemPrefix(item).replace(/\[[ xX]\]/, "[ ]");
  return {
    edits: [{ range: range(position(at.line, 0), position(at.line, 0)), text: `${prefix}\n` }],
    selections: [caret(at.line, item.contentStart)],
  };
}

/**
 * Backspace on a list line: a nested item steps out, a top-level marker becomes
 * spaces (so the text does not move), a task item loses its checkbox. Anything
 * else is the plain delete, so the answer is null.
 */
export function backspaceOnListLine(
  doc: MarkdownDocument,
  at: TextPosition,
  settings: MarkdownEditingSettings,
  tabSize: number,
): CommandResult | null {
  if (!settings.listContinuation) return null;
  if (isInsideFence(doc, at.line)) return null;
  const parsed = parseLine(lineText(doc, at.line));
  const item = parsed.item;
  if (!item) return null;
  const afterMarker = `${item.indent}${item.quote}${item.marker}${item.spacing}`.length;
  const afterCheckbox = afterMarker + (item.checkbox ? item.checkbox.length : 0);

  if (item.checkbox && at.column === afterCheckbox) {
    const from = at.column - item.checkbox.length;
    return {
      edits: [{ range: range(position(at.line, from), position(at.line, at.column)), text: "" }],
      selections: [caret(at.line, from)],
    };
  }
  if (at.column !== afterMarker) return null;
  if (parsed.quoteDepth === 0 && item.markerStart > 0) {
    const size = indentationUnit(doc, at.line, settings, tabSize);
    const remove = Math.min(size, item.markerStart);
    return {
      edits: [{ range: range(position(at.line, 0), position(at.line, remove)), text: "" }],
      selections: [caret(at.line, Math.max(0, at.column - remove))],
    };
  }
  // The marker becomes spaces, so the item's text keeps its column.
  return {
    edits: [{ range: range(position(at.line, 0), position(at.line, at.column)), text: " ".repeat(at.column) }],
    selections: [caret(at.line, at.column)],
  };
}

/**
 * Tab and Shift+Tab on a list item: indent and outdent the selection's lines.
 *
 * The Tab stays the editor's own (it accepts a completion, it indents inside a
 * word) unless the caret sits on the item's marker or lines are selected — the
 * reference's gate, so typing a word is never interrupted. Shift+Tab works
 * anywhere on a list item, as it does in the reference.
 */
export function indentListLines(
  doc: MarkdownDocument,
  selections: readonly CursorState[],
  settings: MarkdownEditingSettings,
  tabSize: number,
  direction: "in" | "out",
  gate: "marker" | "anywhere" = "marker",
): CommandResult | null {
  if (!settings.listContinuation) return null;
  const primary = selections[0];
  if (!primary) return null;
  const startLine = primary.selection.start.line;
  if (isInsideFence(doc, startLine)) return null;
  const item = parseLine(lineText(doc, startLine)).item;
  if (!item) return null;

  const selection = primary.selection;
  const hasRange = selection.start.line !== selection.end.line
    || selection.start.column !== selection.end.column;
  // Tab is the editor's key, so the list only takes it when the caret sits on the
  // marker (or lines are selected): typing inside a word is never interrupted.
  // A named command (`Cmd+]`) has no such reason to hold back.
  if (direction === "in" && gate === "marker" && !hasRange && primary.active.column > item.contentStart) return null;

  const size = indentationUnit(doc, startLine, settings, tabSize);
  // A range that ends at column 0 does not touch that last line.
  const lastLine = selection.end.line > selection.start.line && selection.end.column === 0
    ? selection.end.line - 1
    : selection.end.line;

  const edits: TextEdit[] = [];
  for (let line = startLine; line <= lastLine; line += 1) {
    const text = lineText(doc, line);
    if (direction === "in") {
      if (text.trim() === "") continue;
      edits.push({ range: range(position(line, 0), position(line, 0)), text: " ".repeat(size) });
      continue;
    }
    const remove = Math.min(size, leadingWhitespaceLength(text));
    if (remove <= 0) continue;
    edits.push({ range: range(position(line, 0), position(line, remove)), text: "" });
  }
  if (edits.length === 0) return null;

  const delta = direction === "in" ? size : -size;
  const shift = (at: TextPosition): TextPosition =>
    ({ line: at.line, column: at.column === 0 && delta < 0 ? 0 : Math.max(0, at.column + delta) });
  const moved = selections.map((state) => ({
    selection: range(shift(state.selection.start), shift(state.selection.end)),
    active: shift(state.active),
  }));

  const result: CommandResult = { edits, selections: moved };
  result.edits.push(...renumberOrderedEdits(doc, result.edits, startLine, settings));
  return result;
}

/**
 * How far a nested item moves per Tab.
 *
 * The reference measures the previous sibling's marker: `- ` is two columns,
 * `- [ ] ` is six, so a nested item lands under its sibling's text. With no
 * sibling to measure, the answer is the editor's tab size — the reference's own
 * fallback (`editor.action.indentLines`).
 */
export function indentationUnit(
  doc: MarkdownDocument,
  line: number,
  settings: MarkdownEditingSettings,
  tabSize: number,
): number {
  const configured = listIndentationSize(settings, doc, tabSize);
  if (settings.listIndentationSize === "tabSize") return configured;
  const currentIndent = leadingWhitespaceLength(lineText(doc, line));
  for (let probe = line - 1; probe >= 0; probe -= 1) {
    const item = parseLine(lineText(doc, probe)).item;
    if (!item) continue;
    if (item.markerStart <= currentIndent) return item.contentStart - item.markerStart;
  }
  return configured;
}

function leadingWhitespaceLength(text: string): number {
  return (/^[ \t]*/.exec(text)?.[0] ?? "").length;
}

/** A working copy of the document, so renumbering sees the fixes it has made. */
class WorkingLines {
  readonly lines: string[];
  /**
   * Which line of the original document each working line came from. A replayed
   * edit that splits a line leaves its pieces on one original line, so the
   * renumbering reports its edits in the coordinates the editor will apply —
   * otherwise an inserted item shifts every number below it by one line.
   */
  readonly source: number[];

  constructor(doc: MarkdownDocument) {
    this.lines = [...doc.lines];
    this.source = doc.lines.map((_, line) => line);
  }

  text(line: number): string {
    return this.lines[line] ?? "";
  }

  /** The document line a working line stands for, or -1 for a line only the replay created. */
  originalOf(line: number): number {
    return this.source[line] ?? -1;
  }

  private write(lines: string[], sources: number[], at: number, count: number): void {
    this.lines.splice(at, count, ...lines);
    this.source.splice(at, count, ...sources);
  }

  replace(line: number, from: number, to: number, text: string): void {
    const current = this.text(line);
    const joined = current.slice(0, from) + text + current.slice(to);
    if (!joined.includes("\n")) {
      this.lines[line] = joined;
      return;
    }
    // A replacement that carries newlines splits the line, so the working copy
    // keeps the line numbers the renumbering walks. An empty last piece is the
    // line's end, not a new empty line at the document's end.
    const pieces = joined.split("\n");
    if (pieces.length > 1 && pieces[pieces.length - 1] === "") pieces.pop();
    // The first piece is the original line; the rest are lines the replay created.
    this.write(pieces, pieces.map((_, index) => (index === 0 ? line : -1)), line, 1);
  }

  /** A replayed edit that spans lines: its text replaces the whole range. */
  replaceRange(startLine: number, endLine: number, text: string, tail: string): void {
    const joined = [this.text(startLine).slice(0, 0), text, tail].join("\n");
    const pieces = joined.split("\n");
    if (pieces.length > 1 && pieces[pieces.length - 1] === "") pieces.pop();
    this.write(pieces, pieces.map((_, index) => (index === 0 ? startLine : -1)), startLine, endLine - startLine + 1);
  }
}

/**
 * Renumber the ordered items from `fromLine` down, the reference's way: find the
 * next ordered item, look up for the sibling at the same indentation and follow
 * it, and stop at a heading, at a blank line whose successor is unindented, or
 * at the document's end.
 */
export function renumberOrderedEdits(
  doc: MarkdownDocument,
  pending: readonly TextEdit[],
  fromLine: number,
  settings: MarkdownEditingSettings,
): TextEdit[] {
  if (!settings.autoRenumber || settings.orderedListMarker === "one") return [];

  const work = new WorkingLines(doc);
  // Replay the command's own edits first: the item the command just inserted is
  // part of the list the renumbering has to follow.
  for (const edit of [...pending].sort((a, b) => comparePositions(a.range.start, b.range.start))) {
    const { start, end } = edit.range;
    if (start.line === end.line) {
      work.replace(start.line, start.column, end.column, edit.text);
      continue;
    }
    // A multi-line edit rewrites the lines its text spans.
    work.replaceRange(start.line, end.line, edit.text, work.text(end.line).slice(end.column));
  }

  const inside = fencedLineFlags(doc);
  const edits: TextEdit[] = [];
  let line = Math.max(0, fromLine);
  while (line < work.lines.length) {
    const target = findNextOrderedLine(work, line, inside);
    if (target < 0) break;
    // A line the replay created has no document line to edit; its number is the
    // one the command just wrote.
    const original = work.originalOf(target);
    if (original < 0) {
      line = target + 1;
      continue;
    }
    const parsed = parseLine(work.text(target));
    const item = parsed.item;
    if (!item || item.number === null) break;
    const width = (item.indent + item.quote).replace(/\t/g, "    ").length;
    const fixed = String(lookUpwardForMarker(work, target, width, inside));
    const markerGroupLength = (item.number + item.delimiter + item.spacing).length;
    if (fixed !== item.number) {
      const spacing = " ".repeat(Math.max(1, markerGroupLength - (fixed + item.delimiter).length));
      const replacement = `${fixed}${item.delimiter}${spacing}`;
      const from = item.markerStart;
      const to = item.markerStart + markerGroupLength;
      edits.push({ range: range(position(original, from), position(original, to)), text: replacement });
      work.replace(target, from, to, replacement);
    }
    line = target + 1;
    // Walk to the next ordered item; a blank line whose successor is unindented
    // closes the list.
    while (line < work.lines.length) {
      const text = work.text(line);
      if (/^\s*\d+[.)、][ \t]/.test(text)) break;
      const closesList = work.text(line - 1).trim() === ""
        && text.trim() !== ""
        && !/^( {3,}|\t)/.test(text)
        && parseLine(text).quoteDepth === 0;
      if (closesList) return edits;
      line += 1;
    }
  }
  return edits;
}

function findNextOrderedLine(work: WorkingLines, from: number, inside: boolean[]): number {
  for (let line = from; line < work.lines.length; line += 1) {
    const text = work.text(line);
    if (text.startsWith("#")) return -1;
    if (inside[line]) continue;
    if (/^\s*\d+[.)、][ \t]/.test(text)) return line;
  }
  return -1;
}

/**
 * The number a sibling item continues: the nearest ordered item at the same
 * indentation plus one; `1` under a parent item; `1` when the walk stops early.
 */
function lookUpwardForMarker(work: WorkingLines, line: number, currentIndent: number, inside: boolean[]): number {
  for (let probe = line - 1; probe >= 0; probe -= 1) {
    if (inside[probe]) continue;
    const text = work.text(probe).replace(/\t/g, "    ");
    const item = parseLine(text).item;
    if (item && item.number !== null) {
      const width = (item.indent + item.quote).replace(/\t/g, "    ").length;
      const markerWidth = (item.number + item.delimiter).length;
      if (currentIndent < width) continue;
      if (currentIndent <= width + markerWidth) return Number(item.number) + 1;
      return 1;
    }
    if (item) break; // a bullet sibling ends the walk
    if (text.trim() !== "" && leadingWhitespaceLength(text) < 3) break;
  }
  return 1;
}

/**
 * Cycle each touched line's list marker through the configured markers
 * (`- → * → + → 1. → 1) → none`), keeping the spacing and any checkbox.
 *
 * With a `target` the command is a switch instead of a cycle: prose and the other
 * kind become that marker, and a line already of that kind loses its marker. That
 * is what `Cmd+Shift+8` and `Cmd+Shift+7` mean to a reader, and the same reason a
 * second press of the key does not leave the line looking the same as it started.
 */
export function toggleListMarkers(
  doc: MarkdownDocument,
  selections: readonly CursorState[],
  settings: MarkdownEditingSettings,
  target?: ListToggleMarker,
): CommandResult {
  const markers: ListToggleMarker[] = settings.listToggleMarkers.length > 0 ? settings.listToggleMarkers : ["-"];
  const isTargetKind = (marker: string | null) => target === "-"
    ? marker === "-" || marker === "*" || marker === "+"
    : target === "1." ? marker === "1." || marker === "1)" : marker === target;
  const inside = fencedLineFlags(doc);
  const edits: TextEdit[] = [];
  const lines = new Set<number>();
  for (const state of selections) {
    for (let line = state.selection.start.line; line <= state.selection.end.line; line += 1) {
      // A range that only touches a line at its very start does not name it.
      if (state.selection.start.line !== state.selection.end.line
        && line === state.selection.end.line
        && state.selection.end.column === 0) continue;
      if (line >= 0 && line < doc.lines.length) lines.add(line);
    }
  }
  for (const line of lines) {
    if (inside[line]) continue;
    const parsed = parseLine(lineText(doc, line));
    const item = parsed.item;
    const prefixLength = parsed.indent.length + parsed.quote.length;
    const current: string | null = item ? (item.number !== null ? (item.delimiter === ")" ? "1)" : "1.") : item.marker) : null;
    const index = current === null ? -1 : markers.indexOf(current as ListToggleMarker);
    const next: ListToggleMarker | null = target !== undefined
      ? (isTargetKind(current) ? null : target)
      : index + 1 >= markers.length ? null : markers[index + 1];
    if (item === null) {
      if (next === null) continue; // no marker and the cycle is spent: nothing to do
      edits.push({ range: range(position(line, prefixLength), position(line, prefixLength)), text: `${next} ` });
      continue;
    }
    // Setting a marker swaps its text and keeps the spacing; removing one takes
    // the spacing with it, and leaves a task box where there was one.
    const from = item.markerStart;
    const to = next === null
      ? item.contentStart - (item.checkbox ? item.checkbox.length : 0)
      : item.markerStart + item.marker.length;
    edits.push({ range: range(position(line, from), position(line, to)), text: next ?? "" });
  }
  const result: CommandResult = { edits, selections: [...selections] };
  const startLine = selections[0]?.selection.start.line ?? 0;
  result.edits.push(...renumberOrderedEdits(doc, result.edits, startLine, settings));
  return result;
}

/**
 * Check or uncheck the task boxes the selection touches. The first box decides
 * the direction, so a range of boxes lands in one state.
 */
export function toggleTaskList(doc: MarkdownDocument, selections: readonly CursorState[]): CommandResult {
  const edits: TextEdit[] = [];
  let makeChecked: boolean | null = null;
  const touched = new Set<number>();
  for (const state of selections) {
    for (let line = state.selection.start.line; line <= state.selection.end.line; line += 1) {
      if (touched.has(line)) continue;
      // A range that ends at a line's start does not name that line: the reader
      // selected up to it, not through it.
      if (state.selection.start.line !== state.selection.end.line && line === state.selection.end.line
        && state.selection.end.column === 0) continue;
      if (line >= doc.lines.length) continue;
      touched.add(line);
      const match = TASK_BOX.exec(lineText(doc, line));
      if (!match) continue;
      const checked = match[2] === "x" || match[2] === "X";
      if (makeChecked === null) makeChecked = !checked;
      if (makeChecked === checked) continue;
      const column = match[1].length;
      edits.push({
        range: range(position(line, column), position(line, column + 1)),
        text: makeChecked ? "x" : " ",
      });
    }
  }
  return {
    edits,
    selections: [...selections],
    notice: edits.length === 0 ? "markdown.notice.noTaskList" : null,
  };
}

/** The document a result describes, for a command that chains onto another. */
export function documentAfter(doc: MarkdownDocument, result: Pick<CommandResult, "edits">): MarkdownDocument {
  return createDocument(applyEdits(doc, result.edits));
}
