import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = async (file) => (await readFile(new URL(file, import.meta.url), "utf8")).replace(/\r\n/g, "\n");

/**
 * The Diff tab you can type in.
 *
 * The report: open a file in the `Diff` view mode and the file cannot be edited — not
 * by typing, not by Cmd/S+S, not by auto save — while the pane's **right column is the
 * file itself**. A working-tree diff answers with the working tree's bytes on the right
 * and a buffer diff with the reader's own words: the left side is a record, the right
 * side is the document. A pane that shows a document and refuses keystrokes is what the
 * reader met.
 *
 * Four shapes of that fix, pinned as source shape because each one is a rule that can
 * regress quietly in a file of 4,000 lines:
 *
 *  1. the pane is editable **exactly** where its right column is the reader's document
 *     (never a comparison, never a session's record, never a deleted/binary/truncated
 *     file), and the widget's right column is the only writable side;
 *  2. the keystrokes go to the **same** buffer the `Edit` tab owns, so auto save, the
 *     version rule, the tab's unsaved mark and the Save chip keep working — a second
 *     writer of the file is the regression the comparison-tab note names;
 *  3. the pair is not rebuilt by the buffer's round trip: a keystroke travels widget →
 *     buffer → prop, and a pair rebuilt on that return takes the caret, the selection
 *     and the undo stack away in the middle of a word;
 *  4. the baseline is stable: the left column keeps the record's copy while the reader
 *     types, so the diff does not change shape under the hand that is editing it.
 */

test("the Diff pane is editable exactly where its right column is the reader's document", async () => {
  const viewer = await read("./FileViewer.tsx");
  const gate = viewer.match(/const diffEditable = effectiveDisplayMode === "diff"[\s\S]*?;\n/);
  assert.ok(gate, "one named verdict, not a condition spread through the JSX");
  const rule = gate[0];
  assert.match(rule, /&& !diffCommitSha/, "a commit tab's pair is the commit's copy and its parent's — writing those bytes to the working file pastes history into the present");
  assert.match(rule, /&& !isCompareTab/, "a comparison is two files on disk, and neither is the reader's document");
  assert.match(rule, /&& canEdit/, "a binary, a deleted file, a path the editor will not hold: no buffer anywhere");
  assert.match(rule, /&& !isDeletedDiff/);
  assert.match(rule, /&& data !== null/, "the pane's right column is the viewer's read of the file, so a read that has not landed is not a document");
  assert.match(rule, /&& !data\.truncated/, "a prefix beside a whole buffer has no clean state to answer");
  assert.match(rule, /&& diffHasSides/, "the patch renderer paints rows, not a document");
  assert.match(rule, /\(diffSource === "git" \|\| diffSource === "buffer"\)/,
    "a session's record is the bytes that session wrote, not the file as it is now");

  // The same verdict, in the machine's words: auto save writes the buffer while the
  // reader types into the file, and no other view writes anything.
  assert.match(viewer, /if \(displayModeRef\.current === "edit"\) return true;\s*\n\s*if \(displayModeRef\.current === "diff"\) return editableDiffRef\.current;\s*\n\s*return false;/);
  assert.doesNotMatch(viewer, /if \(displayModeRef\.current !== "edit"\) return false;/,
    "the edit-mode-only auto-save gate is the regression this file pins");
  // Cmd/S+S, aimed at this viewer, writes the buffer in the editable Diff pane too.
  assert.match(viewer, /const saveFromGesture = useCallback\(\(event: KeyboardEvent\) => \{\s*\n\s*if \(displayModeRef\.current !== "edit" && !editableDiffRef\.current\) return;/);
  assert.match(viewer, /const editableDiffRef = useRef\(false\);/,
    "the machine and the listener read the verdict through a ref: both outlive the render that decided it");
});

test("the keystrokes join the Edit tab's one buffer, with its one writer", async () => {
  const viewer = await read("./FileViewer.tsx");
  const handler = viewer.match(/const handleDiffEdit = useCallback\(\(value: string\) => \{[\s\S]*?\n  \}, \[setDraftAndDirty\]\);/);
  assert.ok(handler, "one named handler feeds the pane's keystrokes into the buffer");
  assert.match(handler[0], /if \(!editableDiffRef\.current\) return;/, "a keystroke in a reading view changes nothing");
  assert.match(handler[0], /setDraftAndDirty\(value === disk \? null : value\);/,
    "the same rule as the Edit tab: the buffer is clean when the words are the disk's");
  assert.match(handler[0], /if \(value === \(draftRef\.current \?\? disk\)\) return;/);

  assert.match(viewer, /editable=\{diffEditable\}/);
  assert.match(viewer, /onModifiedChange=\{handleDiffEdit\}/);
  assert.match(viewer, /onModifiedSave=\{\(\) => void saveDraft\(\)\}/,
    "the widget's Cmd/S+S lands on the machine that owns the version rule, never a second write path");

  // The row's controls answer in the editable Diff pane: the Save chip with auto save
  // off, and the row that carries a decision (a file that moved on disk, a refused write).
  assert.match(viewer, /\{\(effectiveDisplayMode === "edit" \|\| diffEditable\) && !untitled && !autoSaveOn \? \(/);
  assert.match(viewer, /const saveNews = \(effectiveDisplayMode === "edit" \|\| diffEditable\)/);
  assert.match(viewer, /const bufferNews = \(effectiveDisplayMode === "edit" \|\| diffEditable\) && \(untitled \|\| !autoSaveOn\);/);
});

test("the pair survives the buffer's round trip, and the baseline does not move", async () => {
  const viewer = await read("./FileViewer.tsx");
  // The left column stays the record's while the reader types: the source rule lets a
  // dirty buffer outrank the working tree, and in a pane you type in that moves the
  // left column from HEAD's copy to the disk's on the first keystroke.
  assert.match(viewer, /const diffPaneSource: "session" \| "git" \| "buffer" = diffEditable && gitDiffHasSides \? "git" : diffSource;/);
  assert.match(viewer, /const diffPaneModified = diffEditable \? \(draft \?\? diskContent\) : \(diffPane\?\.modified \?\? ""\);/,
    "the right column is the document: the reader's words, and the viewer's own read of the file under them — never the record's answer, which lags a save by a beat");
  // The pane's own words about itself — its note row, its switch, its menu title — come
  // from the same source the pair is read from, so one story is told.
  assert.match(viewer, /diffPaneSource === "session" && \(\n\s*<div className="file-diff-source-note">/);
  assert.match(viewer, /t\(diffPaneSource === "git" \? "files\.diffSwitchToSession" : "files\.diffSwitchToGit"\)/);
  assert.doesNotMatch(viewer, /original=\{activeDiff\?\.original \?\? ""\}/,
    "the pane no longer paints the raw record: the reader's words belong on its right side");
  assert.match(viewer, /original=\{diffPane\.original\}\n\s*modified=\{diffPaneModified\}/);

  const widget = await read("./MonacoDiffView.tsx");
  // The widget recognises its own text on the way back and lets only the baseline move.
  const swap = widget.match(/const current = modelsRef\.current;[\s\S]*?const createPair = \(\): DiffModel\[\] \| null =>/);
  assert.ok(swap, "the model effect answers the round trip before it rebuilds anything");
  assert.match(swap[0], /if \(modified === \(selfReportedRef\.current \?\? currentModified\.getValue\(\)\)\) \{/);
  assert.match(swap[0], /if \(currentOriginal\.getValue\(\) !== original\) currentOriginal\.setValue\(original\);\s*\n\s*\} finally \{/);
  assert.match(swap[0], /applyingRef\.current = true;/, "the widget's own write is never reported back as a keystroke");
  assert.match(widget, /selfReportedRef\.current = modified;/, "a real swap re-owns the right side's text");

  const report = widget.match(/onDidChangeModelContent\(\(\) => \{[\s\S]*?\}\);/);
  assert.ok(report, "the right column's keystrokes are reported");
  assert.match(report[0], /if \(applyingRef\.current\) return;/);
  assert.match(widget, /editor\.getModifiedEditor\(\)\.onDidChangeModelContent\(/,
    "the listener is on the editor, so it follows a model swap");
});

test("only the right column is writable, and the record's read-only order is obeyed", async () => {
  const widget = await read("./MonacoDiffView.tsx");
  const viewer = await read("./FileViewer.tsx");
  assert.match(widget, /function modifiedSideEditable\(editable: boolean\): boolean \{\s*\n\s*return editable && readEditorSettings\(\)\.global\["editor\.readOnly"\] !== true;\s*\n\}/,
    "Settings › Editor's app-wide read-only switch outranks a pane that wants a buffer");
  assert.match(widget, /originalEditable: false,[\s\S]{0,700}?readOnly: !modifiedSideEditable\(editable\),/,
    "the left side is never typed in; the one option is the right column's");
  assert.doesNotMatch(widget, /originalEditable: false,\n\s*readOnly: true,/,
    "the always-read-only widget is the regression this file pins");
  assert.match(widget, /editor\.updateOptions\(\{ readOnly: !modifiedSideEditable\(editable\) \} as never\);/,
    "a flip of the pane's verdict moves a live widget: no caret thrown away");
  assert.match(widget, /readOnly: side === "original" \? true : !sideEditable,/);

  // The reader's own save gesture inside the widget, on the record's own chord.
  assert.match(widget, /const SAVE_FILE_COMMAND_ID = "pi\.editor\.save";/);
  assert.match(widget, /registerEditorCommands\(modified, \[/);
  // Undo and redo are the app's commands too, and the pane hands its two gestures up to the
  // viewer. Monaco's core `undo` is a MultiCommand whose first implementation asks the code
  // editor service which editor has text focus, and in a standalone page that service does not
  // know a diff editor's sub-editors — the keystroke falls through to the browser's textarea
  // undo and gives nothing back to the document (`model.canUndo()` true throughout).
  assert.match(widget, /const step = \(direction: "undo" \| "redo"\) => \{\s*\(modified\.getModel\(\) as UndoableTextModel \| null\)\?\.\[direction\]\?\.\(\);/,
    "the right column's undo is the document's own stack, read when the gesture is made (a refresh swaps the pair under the widget)");
  assert.match(widget, /const undo = \(\) => step\("undo"\);\s*\n\s*const redo = \(\) => step\("redo"\);/);
  assert.match(widget, /id: UNDO_COMMAND_ID,[\s\S]*?run: undo,/);
  assert.match(widget, /id: REDO_COMMAND_ID,[\s\S]*?run: redo,/);
  assert.match(widget, /onUndoRedoHandleRef\.current\?\.\(writable \? \{ undo, redo \} : null\);/, "the viewer is handed the gestures, and `null` when the side is closed");
  assert.match(viewer, /onUndoRedoHandle=\{\(handle\) => \{\s*diffUndoRedoRef\.current = handle;/, "the viewer keeps the pane's gestures");
  assert.match(widget, /const writable = modifiedSideEditable\(editable\);[\s\S]*?\.\.\.\(writable/,
    "a side the reader's record closed types nothing and undoes nothing");
  // The keystroke itself is answered by the viewer's window-level gesture, in the same
  // capture-phase family as the save, gated by the pane's verdict and by ownership.
  assert.match(viewer, /const undoRedoFromGesture = useCallback\(\(event: KeyboardEvent\) => \{\s*if \(!editableDiffRef\.current\) return;/);
  assert.match(viewer, /if \(!aimsAtThisViewer\(event\.target\)\) return;/, "only the viewer that owns the focused element answers");
  assert.match(viewer, /matches\("pi\.editor\.undo", "mod\+z"\)[\s\S]*?step\.undo\(\);/);
  assert.match(viewer, /matches\("pi\.editor\.redo", "mod\+shift\+z"\)[\s\S]*?step\.redo\(\);/);
  assert.match(viewer, /window\.addEventListener\("keydown", undoRedoFromGesture, true\);/, "capture, as the save's is");
  assert.match(viewer, /window\.removeEventListener\("keydown", undoRedoFromGesture, true\);/, "and released");
  // The chords are the record's, not the widget's: the ids are Pi Desk commands the
  // Keyboard Shortcuts page edits.
  const { PI_DESK_COMMANDS } = await import("../lib/editor/settings/keybindings.ts");
  const chords = new Map(PI_DESK_COMMANDS.map((command) => [command.id, command.key]));
  assert.equal(chords.get("pi.editor.undo"), "mod+z", "the undo's default chord is the record's");
  assert.equal(chords.get("pi.editor.redo"), "mod+shift+z", "the redo's default chord is the record's");
});

test("the pane names what the right column is, in the language the reader reads", async () => {
  const viewer = await read("./FileViewer.tsx");
  assert.match(viewer, /\{diffEditable && diffPaneSource !== "buffer" && \(\n\s*<div className="file-diff-source-note">\n\s*\{t\(autoSaveOn \? "files\.diffEditableAuto" : "files\.diffEditableManual"\)\}/,
    "the buffer's own row already says the words are unsaved, so the sentence is not said twice");

  const messages = await read("../lib/i18n/locale-plugins.ts");
  for (const key of ["files.diffEditableAuto", "files.diffEditableManual"]) {
    const hits = messages.match(new RegExp(`"${key}":`, "g")) ?? [];
    assert.equal(hits.length, 3, `${key} is in the English, Simplified and Traditional packs (registry.test.mjs keeps the sets equal)`);
  }
  const english = messages.match(/"files\.diffEditableAuto": "[^"]+"/)?.[0] ?? "";
  assert.match(english, /right side is the file/i);
});
