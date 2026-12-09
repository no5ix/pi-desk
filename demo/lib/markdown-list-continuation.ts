/**
 * The composer's Markdown list editing: a line break continues a list item, and
 * an ordered list keeps its numbers in sequence.
 *
 * The rule is the one the right-side editor's Markdown commands enforce
 * (`lib/editor/markdown/lists.ts` — `continuationOnEnter` and
 * `renumberedCommandEdits`), reduced to what a plain textarea can do in one
 * native edit: in the source a number is a *sequence marker, not a label*, so
 * starting an item in the middle of a numbered list must move every following
 * sibling along. Without that the composer produced `2.` twice — the new item
 * and the item that already carried it — and the list read as a typo.
 *
 * The whole change is ONE edit over one contiguous range, from the caret to the
 * last line the renumbering touched: `document.execCommand` keeps it on the
 * browser's native undo stack and fires the input event that updates the
 * controlled value, which rewriting `textarea.value` would not.
 */
export interface TextareaEdit {
  start: number;
  end: number;
  text: string;
  /**
   * Where the caret sits in the value after the edit. The edit spans the
   * renumbered tail, so the caret is not at the text's end.
   */
  caret: number;
}

interface ListItemPrefix {
  indent: string;
  marker: string;
  number: string | null;
  delimiter: string;
  spacing: string;
  task: boolean;
  length: number;
}

const BULLET_ITEM = /^([ \t]*)([-*+])([ \t]+)(\[[ xX]\](?:[ \t]+|$))?/;
const ORDERED_ITEM = /^([ \t]*)(\d{1,9})([.)])([ \t]+)(\[[ xX]\](?:[ \t]+|$))?/;
// "1、" is the usual way to number lines in Chinese text and is often typed without a space.
// Short numbers keep enumerations such as "2020、2021年" out of the list.
const CJK_ORDERED_ITEM = /^([ \t]*)(\d{1,3})(、)([ \t]*)/;
const THEMATIC_BREAK = /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const CODE_FENCE = /^[ \t]{0,3}(`{3,}|~{3,})/;
/** A line indented this far is a paragraph inside the item above, not the list's end. */
const INDENTED_CONTINUATION = /^( {3,}|\t)/;

function parseListItemPrefix(line: string): ListItemPrefix | null {
  if (THEMATIC_BREAK.test(line)) return null;
  const bullet = BULLET_ITEM.exec(line);
  if (bullet) {
    return {
      indent: bullet[1],
      marker: bullet[2],
      number: null,
      delimiter: "",
      spacing: bullet[3],
      task: bullet[4] !== undefined,
      length: bullet[0].length,
    };
  }
  const ordered = ORDERED_ITEM.exec(line) ?? CJK_ORDERED_ITEM.exec(line);
  if (!ordered) return null;
  return {
    indent: ordered[1],
    marker: "",
    number: ordered[2],
    delimiter: ordered[3],
    spacing: ordered[4],
    task: ordered[5] !== undefined,
    length: ordered[0].length,
  };
}

/** The caret's line as the renumbering sees it: tabs are four columns. */
function expandTabs(text: string): string {
  return text.replace(/\t/g, "    ");
}

function leadingWhitespaceLength(text: string): number {
  return (/^[ \t]*/.exec(text)?.[0] ?? "").length;
}

function isOrderedItem(line: string): boolean {
  const item = parseListItemPrefix(line);
  return item !== null && item.number !== null;
}

/**
 * Walk the lines' fence state. `flag` is whether the line is code (a fence line
 * itself is not), `insideAfter` is the state once the line has been read — the
 * caret's line is judged by that, since its own text has not been read yet.
 */
function visitFenceStates(lines: readonly string[], visit: (flag: boolean, insideAfter: boolean) => void): void {
  let openFence: string | null = null;
  for (const line of lines) {
    const fence = CODE_FENCE.exec(line)?.[1];
    if (fence) {
      const isClose = openFence !== null
        && fence[0] === openFence[0]
        && fence.length >= openFence.length
        && line.trim() === fence;
      visit(openFence !== null, isClose ? false : true);
      if (isClose) openFence = null;
      else if (openFence === null) openFence = fence;
      continue;
    }
    visit(openFence !== null, openFence !== null);
  }
}

/**
 * Which lines sit inside a fenced block. Renumbering into a fenced block
 * rewrites code, and the `1. ` of a shell comment is text, not a list item.
 */
function fencedLineFlags(lines: readonly string[]): boolean[] {
  const inside: boolean[] = [];
  visitFenceStates(lines, (flag) => inside.push(flag));
  return inside;
}

function isInsideFencedCode(textBeforeLine: string): boolean {
  let inside = false;
  visitFenceStates(textBeforeLine.split("\n"), (_flag, insideAfter) => {
    inside = insideAfter;
  });
  return inside;
}

function nextListItemPrefix(item: ListItemPrefix): string {
  const marker = item.number === null
    ? item.marker
    // A zero-padded list keeps its padding: `09.` continues as `10.`, not `10.`.
    : `${String(Number(item.number) + 1).padStart(item.number.length, "0")}${item.delimiter}`;
  return `${item.indent}${marker}${item.spacing}${item.task ? "[ ] " : ""}`;
}

/**
 * The number a sibling item continues: the nearest ordered item at the same
 * indentation, plus one; `1` under a parent item; `1` when the walk stops early.
 *
 * A bullet ends the walk only at the current item's level or above it — a bullet
 * deeper than the current item is one of its children, and the walk goes past it
 * to find the sibling above. Plain prose ends the walk, which is what keeps a
 * paragraph after the list from being numbered.
 */
function lookUpwardForMarker(lines: readonly string[], line: number, currentIndent: number, inside: readonly boolean[]): number {
  for (let probe = line - 1; probe >= 0; probe -= 1) {
    if (inside[probe]) continue;
    const text = expandTabs(lines[probe] ?? "");
    const item = parseListItemPrefix(text);
    if (item && item.number !== null) {
      const width = expandTabs(item.indent).length;
      const markerWidth = (item.number + item.delimiter).length;
      if (currentIndent < width) continue;
      if (currentIndent <= width + markerWidth) return Number(item.number) + 1;
      return 1;
    }
    if (item) {
      const width = expandTabs(item.indent).length;
      if (currentIndent >= width) break;
      continue;
    }
    if (text.trim() !== "" && leadingWhitespaceLength(text) < 3) break;
  }
  return 1;
}

function findNextOrderedLine(lines: readonly string[], from: number, inside: readonly boolean[]): number {
  for (let line = from; line < lines.length; line += 1) {
    const text = lines[line] ?? "";
    if (text.startsWith("#")) return -1;
    if (inside[line]) continue;
    if (isOrderedItem(text)) return line;
  }
  return -1;
}

/**
 * Renumber the ordered items below `fromLine`, in place.
 *
 * Ported from the editor's `renumberedCommandEdits` (`lib/editor/markdown/lists.ts`):
 * the walk starts under the item the keystroke produced, each item continues the
 * nearest ordered sibling above it, and the list ends at a blank line whose
 * successor is unindented, at a heading, at a bullet at the item's level, in a
 * fenced block, or at the value's end. Only the marker group of a line is
 * rewritten, so the checkbox, the text, and the spacing the writer chose stay
 * where they were.
 *
 * Returns the index of the last line it changed, or -1 when the list was already
 * in sequence — the caller's edit stays as small as the change.
 */
function renumberOrderedItems(lines: string[], fromLine: number): number {
  const inside = fencedLineFlags(lines);
  let lastChanged = -1;
  let line = fromLine;
  while (line < lines.length) {
    const target = findNextOrderedLine(lines, line, inside);
    if (target < 0) break;
    const item = parseListItemPrefix(lines[target] ?? "");
    if (!item || item.number === null) break;
    const width = expandTabs(item.indent).length;
    const fixed = String(lookUpwardForMarker(lines, target, width, inside)).padStart(item.number.length, "0");
    const markerGroupLength = (item.number + item.delimiter + item.spacing).length;
    if (fixed !== item.number) {
      // The writer's own spacing survives when the marker's width is unchanged;
      // when it moves, the spacing keeps the text at the column it already sat at
      // (the editor's rule), with at least one space.
      const sameWidth = (fixed + item.delimiter).length === (item.number + item.delimiter).length;
      const spacing = sameWidth
        ? item.spacing
        : " ".repeat(Math.max(1, markerGroupLength - (fixed + item.delimiter).length));
      const markerStart = item.indent.length;
      lines[target] = lines[target].slice(0, markerStart)
        + `${fixed}${item.delimiter}${spacing}`
        + lines[target].slice(markerStart + markerGroupLength);
      lastChanged = target;
    }
    line = target + 1;
    // Walk to the next ordered item; a blank line whose successor is unindented
    // closes the list.
    while (line < lines.length) {
      const text = lines[line] ?? "";
      if (isOrderedItem(text)) break;
      const closesList = (lines[line - 1] ?? "").trim() === ""
        && text.trim() !== ""
        && !INDENTED_CONTINUATION.test(text);
      if (closesList) break;
      line += 1;
    }
  }
  return lastChanged;
}

/**
 * Returns the edit a line break should make in a Markdown list item: start the
 * next item, or clear an empty item so the list ends. Returns null when the
 * line break should be inserted unchanged.
 *
 * For an ordered item the edit also carries the renumbered siblings below the
 * new item, in one range, so the list stays in sequence and one undo step undoes
 * the whole keystroke.
 */
export function getMarkdownListContinuation(
  value: string,
  selectionStart: number,
  selectionEnd: number,
): TextareaEdit | null {
  if (selectionStart !== selectionEnd) return null;
  const lineStart = value.lastIndexOf("\n", selectionStart - 1) + 1;
  const newlineIndex = value.indexOf("\n", selectionStart);
  const lineEnd = newlineIndex === -1 ? value.length : newlineIndex;
  const line = value.slice(lineStart, lineEnd);
  const item = parseListItemPrefix(line);
  if (!item || selectionStart - lineStart < item.length) return null;
  if (isInsideFencedCode(value.slice(0, lineStart))) return null;
  if (line.slice(item.length).trim() === "") {
    return { start: lineStart, end: lineEnd, text: "", caret: lineStart };
  }
  const prefix = nextListItemPrefix(item);
  const continuation: TextareaEdit = {
    start: selectionStart,
    end: selectionStart,
    text: `\n${prefix}`,
    caret: selectionStart + prefix.length + 1,
  };
  // A bullet needs no renumbering, and a bullet below an ordered list is renumbered
  // from the ordered item the keystroke produced — which only an ordered item has.
  if (item.number === null) return continuation;
  return withRenumberedTail(value, lineStart, continuation);
}

/**
 * Grow the continuation into one edit that also rewrites the numbers below it.
 *
 * The caret's line splits: its text after the caret rides down into the new item,
 * so the inserted text is the newline, the new marker, and that text. The lines
 * below are renumbered on the text the keystroke is about to produce, exactly as
 * the editor's renumbering decides numbers on the text after its command's edits.
 */
function withRenumberedTail(value: string, lineStart: number, continuation: TextareaEdit): TextareaEdit {
  const caret = continuation.start;
  const lines = value.split("\n");
  const caretLine = value.slice(0, caret).split("\n").length - 1;
  const caretColumn = caret - lineStart;
  const caretLineText = lines[caretLine] ?? "";
  const restOfLine = caretLineText.slice(caretColumn);

  const after: string[] = [
    ...lines.slice(0, caretLine),
    caretLineText.slice(0, caretColumn),
    `${continuation.text.slice(1)}${restOfLine}`,
    ...lines.slice(caretLine + 1),
  ];
  const lastChanged = renumberOrderedItems(after, caretLine + 2);
  if (lastChanged < 0) return continuation;

  // After-index `i` is original line `i - 1`: one line was inserted. The edit
  // therefore ends at the end of original line `lastChanged - 1`.
  const lastOriginalLine = lastChanged - 1;
  // The new item's own line first: the marker plus the caret line's text that
  // rides down into it. Then the lines below, as the renumbering left them.
  const rest = [`\n${after[caretLine + 1]}`];
  for (let index = caretLine + 1; index <= lastOriginalLine; index += 1) rest.push(`\n${after[index + 1]}`);
  const end = lines.slice(0, lastOriginalLine + 1).join("\n").length;
  return {
    start: caret,
    end,
    text: rest.join(""),
    caret: continuation.caret,
  };
}
