/**
 * Inline formatting: the toggles that wrap text in Markdown marks.
 *
 * The cursor behaviour is the reference extension's (`src/formatting.ts`,
 * `styleByWrapping`), because that is what makes these commands feel like typing
 * rather than like a macro:
 *
 *  - a selection is wrapped, and unwrapped when it already carries the marks;
 *  - a bare caret inside `**text**|` moves past the closing marks, so a second
 *    press does not stack a second pair;
 *  - a caret sitting on `**|**` removes the pair;
 *  - a caret inside a token wraps the token (`**text**|` unwraps, because the
 *    token under that caret is the whole `**text**`).
 *
 * Every command takes all the carets the editor reports, so a multi-cursor edit
 * formats every caret at once.
 */

import {
  caret,
  lineText,
  position,
  range,
  textOf,
  wordRangeAt,
  type CommandResult,
  type CursorState,
  type MarkdownDocument,
  type TextEdit,
  type TextPosition,
  type TextRange,
} from "./document.ts";
import { fencedLineFlags, parseLine } from "./lists.ts";

/** A list marker and its task box, so a strikethrough strikes the item's text. */
const LIST_PREFIX = /^\s*(?:>[ \t]*)*(?:[-+*]|\d{1,9}[.)、])[ \t]+(?:\[[ xX]\][ \t]+)?/;
const ATX_HEADING = /^( {0,3})(#{1,6})([ \t]|$)/;
/** `[text](destination)`, the shape the link commands recognise. */
const LINK_SHAPE = /^\[((?:\\.|[^\]\\])*)\]\(((?:\\.|[^()\\])*)\)$/;
const FENCE_LINE = /^[ \t]{0,3}(`{3,}|~{3,})/;

/**
 * Wrap the touched ranges in `start`/`end`, or take the marks off a range that
 * already carries them.
 */
export function toggleWrap(
  doc: MarkdownDocument,
  selections: readonly CursorState[],
  start: string,
  end: string = start,
): CommandResult {
  const edits: TextEdit[] = [];
  const moved: CursorState[] = [];
  /** What each earlier edit added at a line's end, for the caret arithmetic. */
  const shifts: { line: number; column: number; delta: number }[] = [];

  for (const state of selections) {
    const at = state.active;
    const shift = shifts
      .filter((entry) => entry.line === state.selection.start.line && state.selection.start.column >= entry.column)
      .reduce((total, entry) => total + entry.delta, 0);
    const selected = !(state.selection.start.line === state.selection.end.line
      && state.selection.start.column === state.selection.end.column);

    if (!selected) {
      const context = contextAround(doc, at, start, end);
      if (start === end && ["**", "*", "__", "_"].includes(start) && context === "text") {
        // `**text|**` → `**text**|`: the caret steps over the closing marks.
        moved.push(caret(at.line, at.column + end.length));
        continue;
      }
      if (context === "empty") {
        // `**|**` → `|`
        const target = range(
          position(at.line, Math.max(0, at.column - start.length)),
          position(at.line, at.column + end.length),
        );
        moved.push(wrapRange(doc, edits, shifts, target, false, start, end, at, shift));
        continue;
      }
      let target = wordRangeAt(doc, at) ?? range(at, at);
      if (start === "~~" && at.column >= lineText(doc, at.line).length) {
        // Strikethrough at the end of a list item strikes the item's text, marker
        // excluded — the reference's rule, which is what makes `cmd+shift-x` on a
        // done item a one-keystroke strike of the whole line.
        const line = lineText(doc, at.line);
        const marker = LIST_PREFIX.exec(line);
        if (marker) target = range(position(at.line, marker[0].length), position(at.line, line.length));
      }
      moved.push(wrapRange(doc, edits, shifts, target, false, start, end, at, shift));
      continue;
    }

    moved.push(wrapRange(doc, edits, shifts, state.selection, true, start, end, at, shift));
  }

  return { edits, selections: moved };
}

/** `text`: the marks sit around the caret. `empty`: the caret sits between them. */
function contextAround(doc: MarkdownDocument, at: TextPosition, start: string, end: string): "text" | "empty" | "none" {
  const line = lineText(doc, at.line);
  const left = line.slice(Math.max(0, at.column - start.length), at.column);
  const right = line.slice(at.column, at.column + end.length);
  if (right !== end) return "none";
  return left === start ? "empty" : "text";
}

function wrapRange(
  doc: MarkdownDocument,
  edits: TextEdit[],
  shifts: { line: number; column: number; delta: number }[],
  target: TextRange,
  isSelected: boolean,
  start: string,
  end: string,
  at: TextPosition,
  shift: number,
): CursorState {
  const text = textOf(doc, target);
  const width = start.length + end.length;
  const wrapped = text.length >= width && text.startsWith(start) && text.endsWith(end);
  const body = wrapped ? text.slice(start.length, text.length - end.length) : start + text + end;
  edits.push({ range: target, text: body });
  const delta = wrapped ? -width : width;
  shifts.push({ line: target.end.line, column: target.end.column, delta });

  if (isSelected) {
    const startColumn = target.start.column + shift;
    const endColumn = Math.max(0, target.end.column + shift + delta);
    return {
      selection: range(position(target.start.line, startColumn), position(target.end.line, endColumn)),
      active: position(target.end.line, endColumn),
    };
  }
  // A caret-only command. A range under the caret: the caret follows the edge it
  // sat at. An empty range: the caret lands inside the marks it just got.
  const emptyRange = target.start.line === target.end.line && target.start.column === target.end.column;
  let column: number;
  if (emptyRange) {
    column = at.column + shift + start.length;
  } else if (at.column === target.end.column) {
    column = at.column + shift + delta;
  } else {
    column = at.column + shift + (wrapped ? -start.length : start.length);
  }
  const next = position(at.line, Math.max(0, column));
  return { selection: range(next, next), active: next };
}

/**
 * Fence the selection in a code block, and take the fences off the block the
 * caret sits inside.
 */
export function toggleCodeBlock(doc: MarkdownDocument, selections: readonly CursorState[]): CommandResult {
  const inside = fencedLineFlags(doc);
  const primary = selections[0];
  if (primary && inside[primary.active.line]) {
    const opener = enclosingFenceLine(doc, primary.active.line, "up", inside);
    const closer = enclosingFenceLine(doc, primary.active.line, "down", inside);
    const edits = [deleteLineEdit(doc, opener), deleteLineEdit(doc, closer)].filter((edit): edit is TextEdit => edit !== null);
    return {
      edits,
      selections: [caret(Math.max(0, primary.active.line - 1), 0)],
    };
  }

  const edits: TextEdit[] = [];
  const moved: CursorState[] = [];
  for (const state of selections) {
    const text = textOf(doc, state.selection);
    const fence = "```";
    edits.push({ range: state.selection, text: text === "" ? `${fence}\n\n${fence}` : `${fence}\n${text}\n${fence}` });
    // The caret sits after the opening fence, where the language name goes.
    moved.push(caret(state.selection.start.line, fence.length));
  }
  return { edits, selections: moved };
}

/** The fence line that opens (or closes) the block a line sits inside. */
function enclosingFenceLine(doc: MarkdownDocument, line: number, direction: "up" | "down", inside: boolean[]): number {
  if (direction === "up") {
    for (let probe = line - 1; probe >= 0; probe -= 1) {
      if (FENCE_LINE.test(doc.lines[probe]) && !inside[probe]) return probe;
    }
    return 0;
  }
  for (let probe = line + 1; probe < doc.lines.length; probe += 1) {
    if (FENCE_LINE.test(doc.lines[probe]) && !inside[probe]) return probe;
  }
  return doc.lines.length - 1;
}

/** An edit that removes a whole line, its terminator included. */
function deleteLineEdit(doc: MarkdownDocument, line: number): TextEdit | null {
  if (line < 0 || line >= doc.lines.length) return null;
  if (line + 1 < doc.lines.length) {
    return { range: range(position(line, 0), position(line + 1, 0)), text: "" };
  }
  const previous = line > 0 ? line - 1 : 0;
  return {
    range: range(position(previous, line > 0 ? lineText(doc, previous).length : 0), position(line, lineText(doc, line).length)),
    text: "",
  };
}

/**
 * Change a heading's level: `up` adds a `#`, `down` removes one, `cycle` walks
 * h1 → h2 → … → h6 → plain. Every line the selection touches moves together,
 * which is the one place this app goes further than the reference (its heading
 * commands act on the caret's line only).
 */
export function toggleHeading(
  doc: MarkdownDocument,
  selections: readonly CursorState[],
  mode: "up" | "down" | "cycle",
): CommandResult {
  const inside = fencedLineFlags(doc);
  const edits: TextEdit[] = [];
  for (const line of collectLines(doc, selections)) {
    if (inside[line]) continue;
    const text = lineText(doc, line);
    const heading = ATX_HEADING.exec(text);
    const indent = heading ? heading[1] : (/^[ \t]{0,3}/.exec(text)?.[0] ?? "");
    if (!heading) {
      if (mode === "down") continue;
      edits.push({ range: range(position(line, indent.length), position(line, indent.length)), text: "# " });
      continue;
    }
    const level = heading[2].length;
    if (mode === "down") {
      // `# Title` loses its space too; a deeper level loses one `#`.
      const remove = level === 1 ? heading[2].length + (heading[3] ? 1 : 0) : 1;
      edits.push({ range: range(position(line, indent.length), position(line, indent.length + remove)), text: "" });
      continue;
    }
    if (mode === "cycle" && level >= 6) {
      const remove = heading[2].length + (heading[3] ? 1 : 0);
      edits.push({ range: range(position(line, indent.length), position(line, indent.length + remove)), text: "" });
      continue;
    }
    if (level >= 6) continue;
    edits.push({ range: range(position(line, indent.length), position(line, indent.length)), text: "#" });
  }
  return { edits, selections: [...selections] };
}

/**
 * Add `> ` to every touched line, or take it off when all of them carry it.
 * The reference has no such command (its Enter continues a quote); the toggle is
 * the missing half of that.
 */
export function toggleBlockquote(doc: MarkdownDocument, selections: readonly CursorState[]): CommandResult {
  const inside = fencedLineFlags(doc);
  const targets = collectLines(doc, selections).filter((line) => !inside[line]);
  const quoted = targets.filter((line) => /^\s*>/.test(lineText(doc, line)));
  const remove = targets.length > 0 && quoted.length === targets.length;
  const edits: TextEdit[] = [];
  for (const line of targets) {
    const text = lineText(doc, line);
    if (remove) {
      const match = /^(\s*)>[ \t]?/.exec(text);
      if (!match) continue;
      edits.push({ range: range(position(line, match[1].length), position(line, match[0].length)), text: "" });
      continue;
    }
    const indent = (/^\s*/.exec(text)?.[0] ?? "").length;
    edits.push({ range: range(position(line, indent), position(line, indent)), text: "> " });
  }
  return { edits, selections: [...selections] };
}

/**
 * A thematic break on a line of its own, with the blank line Markdown wants
 * above it, and the caret after it.
 */
export function insertHorizontalRule(doc: MarkdownDocument, selections: readonly CursorState[]): CommandResult {
  const primary = selections[0] ?? caret(0, 0);
  const line = primary.active.line;
  const text = lineText(doc, line);
  if (text.trim() === "") {
    return {
      edits: [{ range: range(position(line, 0), position(line, text.length)), text: "---" }],
      selections: [caret(line, 3)],
    };
  }
  const previous = line > 0 ? lineText(doc, line - 1) : "";
  const leading = previous.trim() === "" ? "" : "\n";
  return {
    edits: [{ range: range(position(line, 0), position(line, 0)), text: `${leading}---\n` }],
    selections: [caret(line + leading.split("\n").length, 0)],
  };
}

/**
 * Turn a selection into a Markdown link, or a link back into its text.
 *
 * A URL on the clipboard fills the destination and the caret stays inside the
 * parentheses; with nothing on the clipboard the destination is left empty and
 * the command says so, because a link to nowhere is not what was asked for.
 */
export function toggleLink(
  doc: MarkdownDocument,
  selections: readonly CursorState[],
  clipboardUrl: string | null,
): CommandResult {
  const edits: TextEdit[] = [];
  const moved: CursorState[] = [];
  let needsUrl = false;
  for (const state of selections) {
    const empty = state.selection.start.line === state.selection.end.line
      && state.selection.start.column === state.selection.end.column;
    const target = empty ? (wordRangeAt(doc, state.active) ?? range(state.active, state.active)) : state.selection;
    const text = textOf(doc, target);
    const trimmed = text.trim();
    const link = LINK_SHAPE.exec(trimmed);
    if (link) {
      const inner = link[1] ?? "";
      const leading = text.length - text.trimStart().length;
      const from = position(target.start.line, target.start.column + leading);
      const toColumn = Math.max(leading + trimmed.length, target.end.column - (text.length - text.trimEnd().length));
      edits.push({ range: range(from, position(target.end.line, toColumn)), text: inner });
      const at = position(from.line, from.column + inner.length);
      moved.push(caret(at.line, at.column));
      continue;
    }
    const body = trimmed === "" ? "text" : escapeLinkText(trimmed);
    const destination = clipboardUrl && isSingleLink(clipboardUrl) ? clipboardUrl.trim() : "";
    if (!destination) needsUrl = true;
    edits.push({ range: target, text: `[${body}](${destination})` });
    moved.push(caret(target.start.line, target.start.column + body.length + 3));
  }
  return {
    edits,
    selections: moved,
    notice: needsUrl ? "markdown.notice.linkNeedsUrl" : null,
  };
}

/** `![alt](url)` ↔ `[text](url)`. */
export function toggleImage(doc: MarkdownDocument, selections: readonly CursorState[]): CommandResult {
  const edits: TextEdit[] = [];
  const moved: CursorState[] = [];
  for (const state of selections) {
    const empty = state.selection.start.line === state.selection.end.line
      && state.selection.start.column === state.selection.end.column;
    const target = empty ? (wordRangeAt(doc, state.active) ?? range(state.active, state.active)) : state.selection;
    const text = textOf(doc, target);
    if (text.startsWith("![")) {
      edits.push({ range: target, text: text.slice(1) });
      moved.push(caret(target.end.line, Math.max(0, target.end.column - 1)));
      continue;
    }
    const body = text.trim() === "" ? "alt" : escapeLinkText(text.trim());
    edits.push({ range: target, text: `![${body}]()` });
    moved.push(caret(target.start.line, target.start.column + body.length + 4));
  }
  return { edits, selections: moved };
}

/**
 * Paste over the cursors: a lone URL on the clipboard becomes a Markdown link.
 *
 * The rule answers **every** cursor, not the primary one. Monaco reports the
 * last cursor first — `getSelections()[0]` is the primary, the caret the reader
 * placed last — and the capture-phase listener in `CodeEditor.tsx` prevents the
 * event when this function answers, so Monaco's own paste (which does walk every
 * cursor) never runs. An answer written for `selections[0]` alone is the report
 * "multi-cursor paste lands only at the last cursor".
 *
 * A cursor the rule has nothing to say about — a bare caret, a selection across
 * lines, text that is already a link — gets exactly the edit the editor's own
 * paste would make there, so the clipboard reaches every cursor all the same.
 *
 * `null` means "run the editor's own paste": a clipboard that is not one link,
 * and a set of cursors where none of them carries words to turn into a link (one
 * bare caret stays the editor's business, exactly as it always was).
 */
export function pasteAsLink(
  doc: MarkdownDocument,
  selections: readonly CursorState[],
  clipboardText: string,
): CommandResult | null {
  const url = clipboardText.trim();
  if (!isSingleLink(url)) return null;
  const words = selections.map((state) => linkableSelectionText(doc, state));
  if (!words.some((selected) => selected !== null)) return null;
  const edits: TextEdit[] = [];
  const carets: CursorState[] = [];
  selections.forEach((state, index) => {
    const selected = words[index];
    const { start, end } = state.selection;
    if (selected !== null) {
      // The caret stays inside the brackets, at the end of the text that became the
      // link — the reference leaves it there, so the reader can extend the wording
      // before reaching for the address.
      edits.push({ range: state.selection, text: `[${escapeLinkText(selected)}](${url})` });
      const at = position(start.line, start.column + selected.length + 1);
      carets.push(caret(at.line, at.column));
      return;
    }
    // The editor's own paste, at this cursor: the clipboard replaces the selection.
    edits.push({ range: state.selection, text: url });
    carets.push(caret(end.line, end.column + url.length));
  });
  return { edits, selections: carets };
}

/**
 * The words one cursor contributes to the rule, or `null` where it has none: a
 * selection on one line that carries text and is not a link already.
 */
function linkableSelectionText(doc: MarkdownDocument, state: CursorState): string | null {
  const { start, end } = state.selection;
  if (start.line !== end.line) return null;
  const selected = textOf(doc, state.selection);
  if (selected.trim() === "") return null;
  if (LINK_SHAPE.test(selected.trim())) return null;
  return selected;
}

/**
 * The reference extension's link test — its `isSingleLink`, a simplified Django
 * URL validator, kept as-is so "the clipboard holds a link" means the same thing
 * here as it does there. One deliberate addition: `localhost` counts, because a
 * local dev server is the link most often pasted here, and the reference (writing
 * into VS Code's own editor) never had that case.
 */
const SINGLE_LINK = new RegExp(
  "^(?:[a-z0-9.+-]*)://"
  + "(?:[^\\s:@/]+(?::[^\\s:@/]*)?@)?"
  + "(?:(?:25[0-5]|2[0-4]\\d|[0-1]?\\d?\\d)(?:\\.(?:25[0-5]|2[0-4]\\d|[0-1]?\\d?\\d)){3}"
  + "|\\[[0-9a-f:.]+\\]"
  + "|localhost"
  + "|[a-z¡-￿0-9](?:[a-z¡-￿0-9-]{0,61}[a-z¡-￿0-9])?(?:\\.(?!-)[a-z¡-￿0-9](?:[a-z¡-￿0-9-]{0,61}[a-z¡-￿0-9])?)*"
  + "\\.(?!-)(?:[a-z¡-￿-]{1,62}[a-z¡-￿0-9]|xn--[a-z0-9]{1,59})\\.?)"
  + "(?::\\d{2,5})?"
  + "(?:[/?#][^\\s]*)?"
  + "$",
  "i",
);

export function isSingleLink(text: string): boolean {
  return SINGLE_LINK.test(text.trim());
}

/** Escape the brackets a link's text cannot carry bare. */
function escapeLinkText(text: string): string {
  return text.replace(/([[\]])/g, "\\$1");
}

function collectLines(doc: MarkdownDocument, selections: readonly CursorState[]): number[] {
  const lines = new Set<number>();
  for (const state of selections) {
    const from = state.selection.start.line;
    const to = state.selection.end.line;
    if (from === to) {
      if (from >= 0 && from < doc.lines.length) lines.add(from);
      continue;
    }
    for (let line = from; line <= to; line += 1) {
      if (line === to && state.selection.end.column === 0) continue;
      if (line >= 0 && line < doc.lines.length) lines.add(line);
    }
  }
  return [...lines].sort((a, b) => a - b);
}

/** The math states, in the order the command walks them. */
export type MathState = "none" | "inline" | "display" | "single";
const MATH_CYCLE: MathState[] = ["none", "inline", "display", "single"];

/** The state a caret sits in: `$x$`, `$$ x $$`, a `$$` block, or none. */
export function mathStateAt(doc: MarkdownDocument, at: TextPosition): MathState {
  const line = lineText(doc, at.line);
  if (line.slice(Math.max(0, at.column - 1), at.column) === "$" && line.slice(at.column, at.column + 1) === "$") return "inline";
  if (line.slice(Math.max(0, at.column - 3), at.column) === "$$ " && line.slice(at.column, at.column + 3) === " $$") return "single";
  if (line.trim() === "" && at.line > 0 && lineText(doc, at.line - 1).endsWith("$$")
    && at.line + 1 < doc.lines.length && lineText(doc, at.line + 1).startsWith("$$")) {
    return "display";
  }
  return "none";
}

/**
 * The math cycle, the reference's four states and their order: plain,
 * `$inline$`, a `$$ … $$` block the caret sits inside, and a single-line
 * `$$ $$` display.
 */
export function toggleMath(doc: MarkdownDocument, selections: readonly CursorState[]): CommandResult {
  const state = selections[0] ?? caret(0, 0);
  const at = state.active;
  const current = mathStateAt(doc, at);
  const next = MATH_CYCLE[(MATH_CYCLE.indexOf(current) + 1) % MATH_CYCLE.length];
  const edits: TextEdit[] = [];

  if (current === "inline") {
    const from = Math.max(0, at.column - 1);
    edits.push({ range: range(position(at.line, from), position(at.line, at.column + 1)), text: "" });
  } else if (current === "single") {
    const from = at.column - 3;
    edits.push({ range: range(position(at.line, from), position(at.line, at.column + 3)), text: "" });
  } else if (current === "display") {
    const startColumn = Math.max(0, lineText(doc, at.line - 1).length - 2);
    edits.push({ range: range(position(at.line - 1, startColumn), position(at.line + 1, 2)), text: "" });
  }

  if (next === "none") {
    return { edits, selections: [caret(at.line, Math.max(0, at.column - (current === "inline" ? 1 : current === "single" ? 3 : 0)))] };
  }
  // The insertion point is where the old form used to start.
  const insertAt = current === "inline"
    ? position(at.line, Math.max(0, at.column - 1))
    : current === "single"
      ? position(at.line, at.column - 3)
      : current === "display"
        ? position(at.line - 1, Math.max(0, lineText(doc, at.line - 1).length - 2))
        : at;
  edits.push({ range: range(insertAt, insertAt), text: next === "inline" ? "$$" : next === "single" ? "$$  $$" : "$$\n\n$$" });
  const caretPosition = next === "inline"
    ? position(insertAt.line, insertAt.column + 1)
    : next === "single"
      ? position(insertAt.line, insertAt.column + 3)
      : position(insertAt.line + 1, 0);
  return { edits, selections: [caret(caretPosition.line, caretPosition.column)] };
}

/** Does the caret's line carry a list marker? The toolbar's state reads it. */
export function isListLine(doc: MarkdownDocument, line: number): boolean {
  return parseLine(lineText(doc, line)).item !== null;
}
