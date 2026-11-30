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
  createDocument,
  lineText,
  normalizeEdits,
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
      // The caret follows the text out: the line is `remove` characters shorter,
      // and a caret past its end sits at its end, which is how the editor places
      // a caret when the line under it shrinks.
      const column = Math.min(Math.max(0, at.column - remove), Math.max(0, line.length - remove));
      return {
        edits: [{ range: range(position(at.line, 0), position(at.line, remove)), text: "" }],
        selections: [caret(at.line, column)],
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
      result.edits = renumberedCommandEdits(doc, edits, at.line + 1, settings);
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

  // A paragraph that is wrapped keeps its place. The list and the quote above own
  // their own prefixes; this is the case neither of them claims: prose written
  // under a list item, or inside an indented block. The editor's own newline puts
  // the next line at the margin (its `full` auto-indent reads Markdown's own
  // indentation rules, which de-indent a paragraph that follows a list item), so
  // the reader's second line lands a level to the left of the first — the text
  // that was at one column moves to another while they type. The layer takes the
  // keystroke and repeats the line's own indentation **once**, which is the only
  // indentation the new line gets: the editor's newline is not run on top of it,
  // and nothing is added to the prefix.
  const paragraph = paragraphContinuation(doc, at, parsed);
  if (paragraph) return paragraph;

  return null;
}

/**
 * A newline that keeps an indented paragraph's alignment, or null when the
 * keystroke belongs to the editor.
 *
 * The rule is the line's own leading whitespace, copied once. Nothing is computed
 * from a tab stop, a list level, or the language's indentation rules: the reader
 * is continuing the text they are looking at, and the text stays where it is.
 */
export function paragraphContinuation(
  doc: MarkdownDocument,
  at: TextPosition,
  parsed: ParsedLine,
): CommandResult | null {
  const indent = parsed.indent;
  // Nothing to keep: the paragraph starts at the margin, and the editor's own
  // newline puts the next line at the margin too. Leaving the keystroke to the
  // editor is what a plain paragraph at the margin has always done.
  if (indent.length === 0) return null;
  const line = lineText(doc, at.line);
  // A caret inside the indentation itself is a caret moving around the document,
  // not the end of a line being continued.
  if (at.column < indent.length) return null;
  // A line of whitespace continues nothing.
  const text = line.slice(indent.length);
  if (text.trim() === "") return null;
  // The shapes that are not prose: a heading, a table row, raw HTML, a fence. Each
  // has its own Enter, and the table formatter owns its rows.
  if (PARAGRAPH_LINE_REJECTS.some((pattern) => pattern.test(line))) return null;
  return {
    edits: [{ range: range(at, at), text: `\n${indent}` }],
    selections: [caret(at.line + 1, indent.length)],
  };
}

/** The lines that are not a paragraph: the markers own their own newline. */
const PARAGRAPH_LINE_REJECTS: readonly RegExp[] = [
  /^\s*#{1,6}(\s|$)/,       // an ATX heading
  /^\s*[|]/,               // a table row
  /^\s*(?:`{3,}|~{3,})/,   // a fence
  /^\s*<[A-Za-z!/]/,       // raw HTML
  /^\s*(?:=+|-{3,})\s*$/,  // a setext heading's underline
];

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
 * Cmd+Enter: an empty item below the caret's line, with that line's marker,
 * number and (emptied) task box. The caret lands where the text starts.
 *
 * This is the reference's `onCtrlEnterKey`: the key break goes at the end of
 * the line, so the item the reader is on is not split and the new item is
 * theirs to fill in.
 */
export function insertItemBelow(
  doc: MarkdownDocument,
  at: TextPosition,
  settings: MarkdownEditingSettings,
): CommandResult | null {
  if (!settings.listContinuation) return null;
  if (isInsideFence(doc, at.line)) return null;
  const item = parseLine(lineText(doc, at.line)).item;
  if (!item) return null;
  const prefix = nextItemPrefix(item, settings);
  const end = position(at.line, lineText(doc, at.line).length);
  const edits: TextEdit[] = [{ range: range(end, end), text: `\n${prefix}` }];
  const result: CommandResult = { edits, selections: [caret(at.line + 1, prefix.length)] };
  if (item.number !== null) {
    result.edits = renumberedCommandEdits(doc, edits, at.line + 1, settings);
  }
  return result;
}

/**
 * Cmd+Enter: an empty item above the current line, with the current line's
 * indentation, quote and marker. The caret lands in the new item.
 *
 * A this-app addition: the reference's Cmd+Enter works below (see
 * `insertItemBelow`), and that is the key. This command has no chord, and the
 * palette is where it lives.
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
  // The reference's boundary is a marker and ONE space (`^([-+*]|[0-9]+[.)]) $`),
  // and a task box and one space. A marker with two spaces after it is prose with
  // a dash in front of it as far as that command is concerned, and the key is the
  // plain delete: the reader removes one space, not the item. A CJK enumeration
  // marker is written without a space, so it keeps its own boundary.
  const markerBoundary = item.spacing === " " || (item.delimiter === "、" && item.spacing.length <= 1);
  const checkboxBoundary = item.checkbox !== null && /^\[[ xX]\] $/.test(item.checkbox);

  if (item.checkbox && checkboxBoundary && at.column === afterCheckbox) {
    const from = at.column - item.checkbox.length;
    return {
      edits: [{ range: range(position(at.line, from), position(at.line, at.column)), text: "" }],
      selections: [caret(at.line, from)],
    };
  }
  if (!markerBoundary || at.column !== afterMarker) return null;
  if (parsed.quoteDepth === 0 && item.markerStart > 0) {
    const size = indentationUnit(doc, at.line, settings, tabSize);
    const remove = Math.min(size, item.markerStart);
    // The reference outdents the line and renumbers the list it sits in.
    const edits = [{ range: range(position(at.line, 0), position(at.line, remove)), text: "" }];
    return {
      edits: renumberedCommandEdits(doc, edits, at.line, settings),
      selections: [caret(at.line, Math.max(0, at.column - remove))],
    };
  }
  // The marker becomes spaces, so the item's text keeps its column. The reference
  // does not renumber here: the line is no longer an item, and the numbers below
  // it belong to a list that has not lost a member.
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
  /** How far each edited line moves, so a caret on a line that was not touched stays. */
  const widths = new Map<number, number>();
  for (let line = startLine; line <= lastLine; line += 1) {
    const text = lineText(doc, line);
    if (direction === "in") {
      // The reference indents every line of the range that has any text at all:
      // a line of spaces is text, and a nested block stays a nested block.
      if (text.length === 0) continue;
      edits.push({ range: range(position(line, 0), position(line, 0)), text: " ".repeat(size) });
      widths.set(line, size);
      continue;
    }
    const remove = Math.min(size, leadingWhitespaceLength(text));
    if (remove <= 0) continue;
    edits.push({ range: range(position(line, 0), position(line, remove)), text: "" });
    widths.set(line, -remove);
  }
  if (edits.length === 0) return null;

  // A caret moves by the width of the line it sits on. The reference's indent
  // and outdent touch only the range's lines, and a selection that ends on a
  // line outside them keeps that end exactly where it was.
  const shift = (at: TextPosition): TextPosition => {
    const width = widths.get(at.line) ?? 0;
    if (width === 0) return at;
    return { line: at.line, column: at.column === 0 && width < 0 ? 0 : Math.max(0, at.column + width) };
  };
  const moved = selections.map((state) => ({
    selection: range(shift(state.selection.start), shift(state.selection.end)),
    active: shift(state.active),
  }));

  const result: CommandResult = { edits, selections: moved };
  result.edits = renumberedCommandEdits(doc, result.edits, startLine, settings);
  return result;
}

/**
 * Move, or copy, the selection's whole lines — and renumber the ordered items,
 * which is the half that makes a moved item land in the right place.
 *
 * The reference runs the editor's move (or copy) and then its `fixMarker`; the
 * marker fix is asked to join the move's undo element, so the reader's Cmd+Z
 * undoes the move and the numbers together. This app says the same thing in one
 * edit list: one `executeEdits`, one undo step.
 *
 * With several carets the answer is `null` and the editor's own action runs:
 * moving several blocks at once is the editor's problem, and its answer is the
 * one the reader knows.
 */
export function moveLines(
  doc: MarkdownDocument,
  selections: readonly CursorState[],
  direction: "up" | "down",
  copy: boolean,
  settings: MarkdownEditingSettings,
): CommandResult | null {
  if (!settings.autoRenumber) return null;
  if (selections.length !== 1) return null;
  const lines = doc.lines;
  const state = selections[0];
  const first = state.selection.start.line;
  let last = state.selection.end.line;
  if (last > first && state.selection.end.column === 0) last -= 1;
  if (first < 0 || last >= lines.length) return null;
  // A block at the edge of the document has nowhere to go, and the editor's own
  // action does the same nothing.
  if (direction === "up" && first === 0) return null;
  if (direction === "down" && last === lines.length - 1) return null;

  const block = lines.slice(first, last + 1);
  const blockText = `${block.join("\n")}\n`;
  const edits: TextEdit[] = [];
  let lineShift = 0;
  if (copy) {
    if (direction === "up") {
      edits.push({ range: range(position(first, 0), position(first, 0)), text: blockText });
      lineShift = 0;
    } else {
      edits.push({ range: range(position(last + 1, 0), position(last + 1, 0)), text: blockText });
      lineShift = 1;
    }
  } else {
    // One edit for the whole move: the line the block passes, and the block, in
    // the order they end up in. Two edits (delete here, insert there) cannot
    // describe a block at the document's edge, where there is no line break
    // after the block to delete.
    if (direction === "up") {
      const above = lines[first - 1];
      edits.push({
        range: range(position(first - 1, 0), position(last, lines[last].length)),
        text: `${block.join("\n")}\n${above}`,
      });
      lineShift = -1;
    } else {
      const below = lines[last + 1];
      edits.push({
        range: range(position(first, 0), position(last + 1, lines[last + 1].length)),
        text: `${below}\n${block.join("\n")}`,
      });
      lineShift = 1;
    }
  }

  const moved = selections.map((caret) => {
    const shift = (at: TextPosition): TextPosition => ({ line: at.line + lineShift, column: at.column });
    return { selection: range(shift(caret.selection.start), shift(caret.selection.end)), active: shift(caret.active) };
  });

  // The renumbering starts at the item the caret ended up on. A move down
  // starts one line earlier, so the item the block leapfrogged is numbered too.
  const fromLine = direction === "down" && !copy
    ? Math.max(0, moved[0]!.selection.start.line - 1)
    : moved[0]!.selection.start.line;
  const result: CommandResult = { edits, selections: moved };
  result.edits = renumberedCommandEdits(doc, edits, fromLine, settings);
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

/**
 * The document as the renumbering sees it: the text after the command's own
 * edits, mutable line by line.
 */
class WorkingLines {
  readonly lines: string[];

  constructor(lines: readonly string[]) {
    this.lines = [...lines];
  }

  text(line: number): string {
    return this.lines[line] ?? "";
  }

  set(line: number, text: string): void {
    this.lines[line] = text;
  }
}

/**
 * Renumber the ordered items below the one the command acted on.
 *
 * The rule the reader depends on: a number always continues its parent list, so
 * inserting an item in a nested list yields `1.` and every following sibling
 * keeps its sequence — in the source, numbers are sequence markers, not labels.
 * The walk mirrors the reference:
 *
 * - The item under the caret is the walk's start; the item it continues is the
 *   nearest ordered item above at the same indentation, whose number plus one is
 *   the next. A sibling list, a bullet list, and a heading all stop the walk.
 * - A line indented less than three spaces that carries no item also stops it:
 *   that is the end of the list, and prose does not get renumbered.
 * - A list closed by a blank line stops it, and so does a code fence: renumbering
 *   into a fenced block rewrites code.
 * - With `orderedListMarker = "one"`, every item keeps the literal `1.`.
 *
 * The numbers are decided on the text AFTER the command's own edits — an inserted
 * item is in the list the walk follows — and the fixes are turned back into edits
 * by diffing that text against the command's text. Every fix therefore lands on
 * the line it belongs to, including a copied item's line, which no position in
 * the original document names. One command, one edit list, one undo step.
 */
export function renumberedCommandEdits(
  doc: MarkdownDocument,
  pending: readonly TextEdit[],
  fromLine: number,
  settings: MarkdownEditingSettings,
): TextEdit[] {
  if (!settings.autoRenumber || settings.orderedListMarker === "one") return [...pending];

  // The text the command is about to write, as lines: the renumbering walks it,
  // and the diff at the end is taken against the document the command read.
  const after = createDocument(applyEdits(doc, normalizeEdits(doc, pending)));
  const work = new WorkingLines(after.lines);
  const base = after.lines;
  const inside = fencedLineFlags(after);

  let line = fromLine;
  while (line < work.lines.length) {
    const target = findNextOrderedLine(work, line, inside);
    if (target < 0) break;
    const parsed = parseLine(work.text(target));
    const item = parsed.item;
    if (!item || item.number === null) break;
    const width = (item.indent + item.quote).replace(/\t/g, "    ").length;
    const fixed = String(lookUpwardForMarker(work, target, width, inside));
    const markerGroupLength = (item.number + item.delimiter + item.spacing).length;
    if (fixed !== item.number) {
      const spacing = " ".repeat(Math.max(1, markerGroupLength - (fixed + item.delimiter).length));
      // Only the marker group is rewritten: the checkbox, the text, and the
      // spacing the document chose stay as they are.
      const markerStart = item.markerStart;
      work.set(
        target,
        work.text(target).slice(0, markerStart)
          + `${fixed}${item.delimiter}${spacing}`
          + work.text(target).slice(markerStart + markerGroupLength),
      );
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
      if (closesList) break;
      line += 1;
    }
  }

  // Nothing to fix: hand the command's own edits back untouched.
  if (work.lines.join("\n") === base.join("\n")) return [...pending];
  // The command's edits and the numbering fixes become ONE list: the difference
  // between the document and the finished text. That is why a copied item's
  // number can be fixed at all — its line exists only after the command's edit,
  // so no position in the document names it — and why the command stays a single
  // undo step.
  return textDiffEdits(doc.lines, work.lines);
}

/**
 * The whole change of one command, as edits in the document's coordinates.
 *
 * The region between the two texts is trimmed at both ends, so an untouched
 * prefix and suffix cost nothing. Inside it: when the line count is unchanged —
 * a renumbering never adds or removes a line — each line is narrowed to the
 * columns that differ, so a number becomes a three-character replace, not a line
 * rewrite. When lines came or went, the region is one block replace: the command
 * inserted an item, and the block is that item and the numbers it moved.
 */
function textDiffEdits(original: readonly string[], final: readonly string[]): TextEdit[] {
  let prefix = 0;
  while (prefix < original.length && prefix < final.length && original[prefix] === final[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < original.length - prefix
    && suffix < final.length - prefix
    && original[original.length - 1 - suffix] === final[final.length - 1 - suffix]
  ) suffix += 1;
  const regionEnd = original.length - suffix;
  const finalEnd = final.length - suffix;
  const before = original.slice(prefix, regionEnd);
  const after = final.slice(prefix, finalEnd);
  if (before.length === 0 && after.length === 0) return [];

  if (before.length === after.length) {
    const edits: TextEdit[] = [];
    before.forEach((line, index) => {
      const next = after[index];
      if (line === next) return;
      let head = 0;
      while (head < line.length && head < next.length && line[head] === next[head]) head += 1;
      let tail = 0;
      while (
        tail < line.length - head
        && tail < next.length - head
        && line[line.length - 1 - tail] === next[next.length - 1 - tail]
      ) tail += 1;
      const at = prefix + index;
      edits.push({ range: range(position(at, head), position(at, line.length - tail)), text: next.slice(head, next.length - tail) });
    });
    return edits;
  }

  if (regionEnd >= original.length) {
    // The region runs to the document's last line. Starting the range at the
    // previous line's end takes the line break with it, so the text does not end
    // with a newline it did not have.
    const from = prefix > 0 ? position(prefix - 1, original[prefix - 1].length) : position(0, 0);
    const to = position(original.length - 1, original[original.length - 1].length);
    return [{ range: range(from, to), text: `${prefix > 0 ? "\n" : ""}${after.join("\n")}` }];
  }
  // The region is followed by a line, so its range ends at that line's start and
  // the text carries the line break back.
  return [{ range: range(position(prefix, 0), position(regionEnd, 0)), text: `${after.join("\n")}\n` }];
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
    if (item) {
      // A bullet ends the walk only when it sits at the current item's level or
      // above it. A bullet deeper than the current item is one of its children,
      // and the walk goes past it to find the sibling above.
      const width = (item.indent + item.quote).replace(/\t/g, "    ").length;
      if (currentIndent >= width) break;
      continue;
    }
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
  result.edits = renumberedCommandEdits(doc, result.edits, startLine, settings);
  return result;
}

/**
 * Check or uncheck the task boxes the selection touches. The first box decides
 * the direction, so a range of boxes lands in one state.
 *
 * A line a selection only brushes is left alone, both ways the selection can
 * touch it: a range that ends at a line's start stops before that line, and a
 * range that starts at a line's end began after it. That is the reference's
 * rule, and it is why dragging through the middle of a list checks the items
 * the finger really crossed.
 */
export function toggleTaskList(doc: MarkdownDocument, selections: readonly CursorState[]): CommandResult {
  const edits: TextEdit[] = [];
  let makeChecked: boolean | null = null;
  const touched = new Set<number>();
  for (const state of selections) {
    const multiLine = state.selection.start.line !== state.selection.end.line;
    for (let line = state.selection.start.line; line <= state.selection.end.line; line += 1) {
      if (touched.has(line)) continue;
      // A range that ends at a line's start does not name that line: the reader
      // selected up to it, not through it.
      if (state.selection.start.line !== state.selection.end.line && line === state.selection.end.line
        && state.selection.end.column === 0) continue;
      // A range that starts at a line's end began after that line's text.
      if (multiLine && line === state.selection.start.line
        && state.selection.start.column >= lineText(doc, line).length) continue;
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
