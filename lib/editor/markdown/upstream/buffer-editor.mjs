/**
 * The editor the upstream scenarios run against.
 *
 * The reference extension's tests call `testCommand(command, lines, selection,
 * expectedLines, expectedSelection)`, and the command is VS Code's: the Markdown
 * layer's own edit, or VS Code's plain editing command when the layer has nothing
 * to say. A compatibility suite that fakes only the Markdown half would score a
 * hand, not the keystroke: the fallback is half of what a reader feels.
 *
 * So this buffer implements both halves — the bridge the Markdown commands use,
 * and the editor's own commands the layer hands the key back to. The plain
 * commands follow VS Code's documented behaviour, which is the same code Monaco
 * runs: a `type` inserts at the caret, `deleteLeft` joins lines at column zero,
 * `indentLines` aligns to the next tab stop, moving a line swaps it with its
 * neighbour and copying one leaves the caret on the original.
 *
 * Everything is synchronous and asserted through plain values: no timers, no
 * DOM, no editor instance. `editSteps` counts the writes, because "one command,
 * one undo step" is a claim about how many times the editor was told to write.
 */

import { applyEdits, createDocument, normalizeEdits } from "../document.ts";

/** @typedef {{ line: number, column: number }} Position */
/** @typedef {{ selection: { start: Position, end: Position }, active: Position }} CursorState */

const caretAt = (line, column) => ({
  selection: { start: { line, column }, end: { line, column } },
  active: { line, column },
});

const span = (startLine, startColumn, endLine, endColumn) => {
  const start = { line: startLine, column: startColumn };
  const end = { line: endLine, column: endColumn };
  const forward = start.line < end.line || (start.line === end.line && start.column <= end.column);
  return {
    selection: forward ? { start, end } : { start: end, end: start },
    active: end,
  };
};

/** The lines a selection touches; a range that ends at a line's start does not name it. */
function touchedLines(state, lineCount) {
  const first = Math.min(state.selection.start.line, lineCount - 1);
  let last = Math.min(state.selection.end.line, lineCount - 1);
  if (state.selection.end.line > state.selection.start.line && state.selection.end.column === 0) {
    last = Math.max(first, last - 1);
  }
  const lines = [];
  for (let line = first; line <= last; line += 1) lines.push(line);
  return lines;
}

/**
 * A document, a caret, and the editor's own commands.
 *
 * `tabSize` is the editor's, since `indentLines` is tab-stop aligned and the
 * adaptive list indentation reads the same number.
 */
export function createBufferEditor(initialText, selections, options = {}) {
  const tabSize = options.tabSize ?? 4;
  const state = {
    text: initialText,
    doc: createDocument(initialText),
    selections: selections.length > 0 ? selections : [caretAt(0, 0)],
    editSteps: 0,
    fallbacks: [],
    notices: [],
    clipboard: options.clipboard ?? null,
  };

  const write = (text, selectionsAfter) => {
    state.text = text;
    state.doc = createDocument(text);
    if (selectionsAfter) state.selections = selectionsAfter;
    state.editSteps += 1;
  };

  /** Replace every caret's range with `text` and put each caret after it. */
  const type = (text) => {
    const inserted = text.split("\n");
    const addedLines = inserted.length - 1;
    const ascending = [...state.selections].sort((a, b) =>
      a.active.line - b.active.line || a.active.column - b.active.column);
    // Apply from the last caret backwards, so each range still names the text
    // it was read against.
    let doc = state.doc;
    for (let i = ascending.length - 1; i >= 0; i -= 1) {
      doc = createDocument(applyRange(doc, { range: ascending[i].selection, text }));
    }
    // A caret lands after the text it inserted; a caret below another caret is
    // pushed down by the lines the one above added.
    const moved = ascending.map((s, index) => {
      const above = index * addedLines;
      const line = s.active.line + addedLines + above;
      const column = addedLines > 0 ? inserted[inserted.length - 1].length : s.active.column + text.length;
      return { selection: { start: { line, column }, end: { line, column } }, active: { line, column } };
    });
    write(doc.lines.join("\n"), moved);
  };

  const applyRange = (doc, edit) => {
    const lines = doc.lines;
    const start = lines[edit.range.start.line] ?? "";
    const endLine = lines[edit.range.end.line] ?? "";
    const head = start.slice(0, edit.range.start.column);
    const tail = endLine.slice(edit.range.end.column);
    // The lines before and after the replaced span are part of the document: a
    // write that spans lines keeps them, it does not truncate the file.
    return [...lines.slice(0, edit.range.start.line), head + edit.text + tail, ...lines.slice(edit.range.end.line + 1)].join("\n");
  };

  const deleteLeft = () => {
    const at = state.selections[0];
    if (at.selection.start.line !== at.selection.end.line || at.selection.start.column !== at.selection.end.column) {
      const text2 = applyRange(state.doc, { range: at.selection, text: "" });
      write(text2, [caretAt(at.selection.start.line, at.selection.start.column)]);
      return;
    }
    const lines = state.doc.lines;
    if (at.active.column === 0) {
      if (at.active.line === 0) return;
      const previous = lines[at.active.line - 1];
      const current = lines[at.active.line];
      const merged = `${previous}${current}`;
      const next = [...lines.slice(0, at.active.line - 1), merged, ...lines.slice(at.active.line + 1)];
      write(next.join("\n"), [caretAt(at.active.line - 1, previous.length)]);
      return;
    }
    const edit = { range: { start: { line: at.active.line, column: at.active.column - 1 }, end: at.active }, text: "" };
    write(applyRange(state.doc, edit), [caretAt(at.active.line, at.active.column - 1)]);
  };

  /** Tab advances to the next tab stop, which is what the editor's Tab does. */
  const tab = () => {
    const at = state.selections[0];
    const column = at.active.column;
    const width = tabSize - (column % tabSize);
    const edit = { range: { start: at.active, end: at.active }, text: " ".repeat(width) };
    write(applyRange(state.doc, edit), [caretAt(at.active.line, column + width)]);
  };

  const indentLines = () => {
    const lines = state.doc.lines;
    const touched = touchedLines(state.selections[0], lines.length);
    const edits = [];
    const widths = new Map();
    for (const line of touched) {
      const text = lines[line];
      const indent = (/^[ \t]*/.exec(text)?.[0] ?? "").length;
      const width = tabSize - (indent % tabSize);
      if (width <= 0) continue;
      widths.set(line, width);
      edits.push({ range: { start: { line, column: 0 }, end: { line, column: 0 } }, text: " ".repeat(width) });
    }
    if (edits.length === 0) return;
    const moved = state.selections.map((s) => shiftByLines(s, widths));
    write(applyEdits(state.doc, edits), moved);
  };

  const outdentLines = () => {
    const lines = state.doc.lines;
    const touched = touchedLines(state.selections[0], lines.length);
    const edits = [];
    const widths = new Map();
    for (const line of touched) {
      const text = lines[line];
      const indent = (/^[ \t]*/.exec(text)?.[0] ?? "").length;
      if (indent === 0) continue;
      // VS Code steps down to the previous tab stop.
      const width = indent % tabSize === 0 ? tabSize : indent % tabSize;
      const remove = Math.min(indent, width);
      widths.set(line, -remove);
      edits.push({ range: { start: { line, column: 0 }, end: { line, column: remove } }, text: "" });
    }
    if (edits.length === 0) return;
    const moved = state.selections.map((s) => shiftByLines(s, widths));
    write(applyEdits(state.doc, edits), moved);
  };

  const insertLine = (after) => {
    const lines = state.doc.lines;
    const at = state.selections[0].active;
    const line = Math.min(at.line, lines.length - 1);
    const atEnd = after
      ? { line, column: (lines[line] ?? "").length }
      : { line, column: 0 };
    const edit = { range: { start: atEnd, end: atEnd }, text: "\n" };
    const text2 = applyRange(state.doc, edit);
    const target = after ? line + 1 : line;
    write(text2, [caretAt(target, 0)]);
  };

  /** Move (or copy) the selection's whole lines, the editor's own way. */
  const moveLines = (direction, copy) => {
    const lines = [...state.doc.lines];
    const state0 = state.selections[0];
    const touched = touchedLines(state0, lines.length);
    if (touched.length === 0) return;
    if (direction === "up" && touched[0] === 0) return;
    if (direction === "down" && touched[touched.length - 1] === lines.length - 1) return;
    const block = touched.map((line) => lines[line]);
    let caretLineShift = 0;
    if (copy) {
      if (direction === "up") lines.splice(touched[0], 0, ...block);
      else lines.splice(touched[touched.length - 1] + 1, 0, ...block);
      caretLineShift = 0;
    } else {
      const remove = touched[touched.length - 1];
      lines.splice(touched[0], block.length);
      if (direction === "up") {
        lines.splice(touched[0] - 1, 0, ...block);
        caretLineShift = -1;
      } else {
        lines.splice(remove, 0, ...block);
        caretLineShift = 1;
      }
    }
    const shift = (s) => {
      const move = (p) => ({ line: p.line + caretLineShift, column: p.column });
      return { selection: { start: move(s.selection.start), end: move(s.selection.end) }, active: move(s.active) };
    };
    write(lines.join("\n"), state.selections.map(shift));
  };

  /** A caret on an edited line moves by that line's width; other carets stay. */
  const shiftByLines = (s, widths) => {
    const shift = (p) => {
      const width = widths.get(p.line);
      if (width === undefined) return p;
      return { line: p.line, column: Math.max(0, p.column + width) };
    };
    return { selection: { start: shift(s.selection.start), end: shift(s.selection.end) }, active: shift(s.active) };
  };

  const fallback = (commandId, args) => {
    state.fallbacks.push(args === undefined ? commandId : { id: commandId, args });
    switch (commandId) {
      case "type":
        if (args && typeof args.text === "string") type(args.text);
        return;
      case "deleteLeft":
        deleteLeft();
        return;
      case "tab":
        tab();
        return;
      case "editor.action.indentLines":
        indentLines();
        return;
      case "editor.action.outdentLines":
        outdentLines();
        return;
      case "editor.action.insertLineAfter":
        insertLine(true);
        return;
      case "editor.action.insertLineBefore":
        insertLine(false);
        return;
      case "editor.action.moveLinesUpAction":
        moveLines("up", false);
        return;
      case "editor.action.moveLinesDownAction":
        moveLines("down", false);
        return;
      case "editor.action.copyLinesUpAction":
        moveLines("up", true);
        return;
      case "editor.action.copyLinesDownAction":
        moveLines("down", true);
        return;
      default:
        // An id this buffer does not know is a hole in the suite, not a pass.
        state.unhandled = [...(state.unhandled ?? []), commandId];
    }
  };

  const bridge = {
    document: () => state.doc,
    selections: () => state.selections,
    apply(result) {
      const kept = normalizeEdits(state.doc, result.edits);
      const text = applyEdits(state.doc, kept);
      write(text, result.selections.length > 0 ? result.selections : state.selections);
      if (result.notice) state.notices.push(result.notice);
      // The command layer said "the editor does this keystroke": that is the
      // other half of the reference's behaviour, so the buffer runs it here.
      if (result.fallback) fallback(result.fallback, result.fallbackArgs);
    },
    fallback,
    tabSize: () => tabSize,
    clipboardText: () => state.clipboard,
    state,
  };
  return bridge;
}

export { caretAt, span };
