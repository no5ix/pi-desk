import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./FileViewer.tsx", import.meta.url), "utf8");

function functionBlock(name, nextName) {
  const start = source.indexOf(`function ${name}(`);
  const end = nextName ? source.indexOf(`function ${nextName}(`, start) : source.length;
  assert.notEqual(start, -1, `${name} not found`);
  assert.notEqual(end, -1, `${nextName} not found after ${name}`);
  return source.slice(start, end);
}

const viewer = functionBlock("TextFileViewer", null);

/** The text from `marker` up to the next `nextMarker`, so a callback's body is a unit. */
function blockOf(startIndex, nextMarker) {
  assert.ok(startIndex > 0, "the marker is in the viewer");
  const end = viewer.indexOf(nextMarker, startIndex);
  assert.ok(end > startIndex, `${nextMarker} follows the marker`);
  return viewer.slice(startIndex, end);
}

/**
 * The auto-save race, pinned at the wiring.
 *
 * `lib/editor/auto-save.test.mjs` drives the machine through the races with a fake
 * clock. These assertions keep the *viewer* wired to it: a component that keeps
 * its own debounce, or clears the draft when a response lands, restores the race
 * without touching the machine and its tests.
 */

test("the viewer hands auto-save to the machine", () => {
  assert.match(source, /from "@\/lib\/editor\/auto-save"/, "the machine lives in lib/editor/auto-save.ts");
  assert.match(viewer, /createAutoSave\(\{/, "one machine per document identity");
  assert.match(viewer, /delayMs: AUTO_SAVE_MS/, "the editor's second is still the quiet period");
  assert.match(viewer, /autoSaveRef\.current = autoSave;/);
  assert.match(viewer, /autoSaveRef\.current\?\.setContent\(value\);/, "every buffer change is a revision");
  // The write goes to wherever the document lives: the server owns a path inside a
  // folder the app was granted, the shell's handle owns the file the browser picked.
  // One machine, one rhythm, two writers — and a document with a writer is a document
  // that saves itself, which is what "auto save" means for a picked file.
  assert.match(viewer, /write: \(buffer, base, opts\) => \(shellWriterRef\.current\n\s*\? writeThroughShell\(buffer\)\n\s*: writeBuffer\(buffer, base, opts\.overwrite\)\),/,
    "the write is chosen by what the document is, in the machine's one write slot");
});

test("the viewer keeps no save loop of its own", () => {
  // An effect keyed on `saveState` re-armed on the saving→saved transition, which
  // is the shape that raced the in-flight write.
  assert.doesNotMatch(viewer, /setTimeout\(\(\) => \{ void saveDraft\(\); \}/);
  assert.doesNotMatch(viewer, /const timer = setTimeout\(\(\) => \{ void saveDraft/, "no second debounce in the component");
});

test("one PUT per file, built in one place", () => {
  // Two places building the write body is how two overlapping requests appeared:
  // the older one's answer then set the base time the newer one saved against.
  const writes = source.match(/method: "PUT"/g) ?? [];
  assert.equal(writes.length, 1, "the write is the machine's `write`, nowhere else");
  // The base is the **version** the read answered with, compared by equality on the
  // server. `baseMtime` rides along for a server that has not learned the version rule,
  // and is the rounded `stat.mtime` shape that rule keeps working.
  assert.match(viewer,
    /body: JSON\.stringify\(\{\s*content,\s*baseVersion: base\?\.version \?\? undefined,[\s\S]*?baseMtime:[\s\S]*?allowOverwrite: overwrite,\s*writeId,\s*\}\)/,
    "the write carries the buffer, the version it was read at, the legacy time, the explicit overwrite, and the write id the answer is matched by");
});

test("the settled answer clears the buffer; the stale one does not", () => {
  const settled = viewer.indexOf("onSettled: (content, settledBase) =>");
  const stale = viewer.indexOf("onStaleSave:");
  assert.ok(settled > 0 && stale > settled, "both callbacks are on the machine");
  const settledBlock = viewer.slice(settled, stale);
  assert.match(settledBlock, /setDraftAndDirtyRef\.current\(null\);/, "the disk holds the buffer, so the buffer goes — through the ref, so the setter's moving identity cannot rebuild the machine");
  // The read after a clean save is kept — a formatter that rewrote the file is visible —
  // and it **names itself** as the save's own confirmation (`reason: "save-confirmation"`),
  // which is what keeps it out of the editor while the reader is typing. It is
  // non-authoritative for the machine's base too: a confirmation that arrives after the
  // next save has moved the disk is the stale answer that used to be taken as the disk, and
  // its mtime became the base the false conflict was measured against. The one exception is
  // a server whose answer carries no version at all: then this read is the only word there
  // is, and `diskIsUnversioned` says so — and it buys the base, never the editor's bytes.
  assert.match(settledBlock,
    /reason: "save-confirmation",\s*\n\s*diskIsUnversioned: !settledBase\?\.version,/,
    "a clean save re-reads the disk, as a confirmation: it may re-base the machine only when the write answered with no version, and it never owns the live buffer");
  // A document with no path has no read to make: the write went to the browser's handle,
  // the bytes there are the document, and a read of the empty path answers with an error
  // that would paint itself over the words the reader just saved.
  assert.match(settledBlock, /if \(filePath\)/, "the pathless document's save confirms itself with no read");

  const staleBlock = blockOf(stale, "onPhase:");
  assert.doesNotMatch(staleBlock, /setDraftAndDirty/, "a save of older content never clears the newer buffer");
  assert.doesNotMatch(staleBlock, /fetchContent/, "and it never re-reads a file the machine is about to overwrite");
  // The re-base is the machine's own: its write's answer carries the version the file
  // has now (`lib/editor/auto-save.ts` moves to `result.base ?? inFlightBaseOf(mine)`),
  // so nobody has to notice the save from the outside. The viewer's `applyBase` is for the
  // read and the watcher; a viewer that re-based by hand from a response body is the
  // second opinion that raced the machine, and that is the false conflict.
  assert.doesNotMatch(staleBlock, /applyBase/, "the viewer does not re-base by hand after a save");
  assert.match(viewer, /autoSaveRef\.current\?\.setBase\(/, "the base moves through the machine's setter, from one place");
});

test("watcher echoes are correlated to the exact editor write, not merely the server process", () => {
  assert.match(viewer, /writeId,/, "each PUT carries its unique write identity");
  assert.match(viewer, /selfWriteId === activeWriteRef\.current\?\.id/,
    "only this viewer's matching request is treated as its own watcher echo");
  assert.doesNotMatch(viewer, /if \(info\.self && autoSaveRef\.current\?\.phase\(\) === "saving"\)/,
    "another window's server-side write must not be hidden by this viewer's saving phase");
});

test("an older successful save cannot clear a newer external-change notification", () => {
  assert.match(viewer, /externalChangeRevisionRef\.current \+= 1;/,
    "every real external-change event advances the notification generation");
  assert.match(viewer, /completedWrite\?\.externalChangeRevision === externalChangeRevisionRef\.current/,
    "a save clears the warning only if no newer external event arrived after it began");
});

test("a document that goes away writes what it is holding", () => {
  // A tab switch keeps the buffer in the tab's state; the disk must not lag behind it.
  // The machine's flush is ungated (a flush that was asked for is a demand), so the
  // viewer is the one that decides whether a closing tab asks — and with Settings ›
  // Editor › Auto save off, a path-backed document is *not* flushed: closing a tab is
  // not a request to write the file. The scratch buffer the shell can write where it
  // lies keeps its flush, because its temp file is how it survives a restart.
  assert.match(viewer, /const shellBacked = Boolean\(shellWriterRef\.current\);/);
  assert.match(viewer, /flush: readEditorAutoSave\(\) \? \(!untitledRef\.current \|\| shellBacked\) : shellBacked,/,
    "auto save off closes the flush for a document that has a path, and keeps it for the shell-backed scratch buffer");
  // The flush is only half of leaving. The shell's tab record — the unsaved dot, the
  // close confirm, the dirty list Find and Replace refuses — is fed by an effect, and a
  // component that is gone runs no effect, so a switch that wrote the file left the tab
  // saying *unsaved* until the tab was opened again. The machine's own answer is said
  // after `stop()` settles, when the flush has answered.
  assert.match(viewer, /void autoSave\.stop\(\{[\s\S]*?\}\)\.finally\(\(\) => \{[\s\S]*?onDirtyChangeRef\.current\?\.\(autoSave\.isPending\(\)\);/,
    "the closing report carries the machine's last word on the buffer, after the flush answers");
  assert.match(viewer, /onDirtyChangeRef\.current\?\.\(autoSave\.isPending\(\)\);/,
    "the word is the machine's own — the buffer against the revision the disk is known to hold — clean for a flush that wrote, dirty for a flush auto save refused");
  assert.match(viewer, /if \(untitledRef\.current && !shellWriterRef\.current\) return false;[\s\S]*?if \(displayModeRef\.current === "edit"\) return true;\n\s*if \(displayModeRef\.current === "diff"\) return editableDiffRef\.current;\n\s*return false;/,
    "a scratch buffer and a view with no buffer of its own never save themselves — the guards, read off the refs the machine lives past. A pathless document the shell can write where it lies (the browser's picked file and its live handle) is not in that class: it saves itself, and a gate that named only `untitled` left it silently unsaved. The mode guard names `diff` because the Diff pane's right column is the file and is typed in (`FileViewer.diff-edit.test.mjs`); every other view writes nothing.");
});

test("the app's auto save switch gates the machine's own writes, and is read at the decision", () => {
  assert.match(source, /from "@\/lib\/editor\/auto-save-settings"/, "the switch is the app's store, not a prop the viewer threads");
  assert.match(viewer, /autoEnabled: \(\) => readEditorAutoSave\(\),/,
    "the switch is asked when the machine decides, so a flip takes the next keystroke without a remount");
  // The two gates stay two gates. `enabled` answers whether the document can be
  // written where it lies, and gates every save including a press; the app's switch
  // answers whether the machine may act unasked. Folding the switch into `enabled`
  // is the bug: Cmd+S would stop saving, and the header's Save button with it.
  const enabledStart = viewer.indexOf("enabled: () => {");
  assert.ok(enabledStart > 0, "the machine's own gate is on the machine");
  const enabledBlock = viewer.slice(enabledStart, viewer.indexOf("autoEnabled:", enabledStart));
  assert.doesNotMatch(enabledBlock, /readEditorAutoSave/, "the switch is not inside `enabled`: a press is gated by the document, never by the switch");
  // And the reader's ways to save stay wired, whatever the switch says — including
  // the one the row only *shows* with the switch off. The button was taken from a
  // file with a path because the machine wrote a second after the typing stopped; the
  // switch removes that reason, so the row speaks when the machine is quiet, routes by
  // what the document is (the editor's own Cmd+S routing), and names the press `Save`
  // — a control labelled "Save As" that overwrites the open file teaches the reader
  // not to press it.
  assert.match(viewer, /const \[autoSaveOn, setAutoSaveOn\] = useState\(\(\) => readEditorAutoSave\(\)\);/,
    "the row follows the switch, so a flip repaints the control with no remount");
  // The row's status shape is a named condition now (`bufferNews`), because a read of
  // the document that failed joins the row. The meaning pinned here is unchanged: the
  // row is that shape for a file with a path exactly when the machine is off. It is
  // pinned through the definition and its use, not an inline literal.
  assert.match(viewer, /const bufferNews = \(effectiveDisplayMode === "edit" \|\| diffEditable\) && \(untitled \|\| !autoSaveOn\);/,
    "the saver's row is shown for a file with a path exactly when the machine is off");
  assert.match(viewer, /\{bufferNews \|\| \(readFailure !== null && !saveNews\) \|\| blameNotice !== null \? \(/,
    "the row keeps that shape, and takes the read's news and the blame page's news when nothing on the row is more urgent");
  assert.match(viewer, /\(effectiveDisplayMode === "edit" \|\| diffEditable\) && !untitled && !autoSaveOn \?/,
    "the chip is offered to a file with a path exactly when the machine is off — in Edit and in the typed Diff right column, the two places the machine writes");
  assert.match(viewer, /className="file-viewer-icon-button file-viewer-save-button"[\s\S]*?onClick=\{\(\) => void saveDraft\(\)\}[\s\S]*?aria-label=\{t\("files\.save"\)\}/,
    "the chip presses the machine, and its accessible name is Save");
  assert.match(viewer, /<FileSaveIcon \/>/,
    "the chip is an icon on the row's square-chip family, with the word kept unpainted");
  assert.match(viewer, /onClick=\{\(\) => void \(onWriteDocument \? saveDraft\(\) : saveUntitled\(\)\)\}/,
    "and the scratch control is routed by the document, not by which writer prop happens to be set");
  assert.match(viewer, /\{t\(saveLabelKey \?\? "files\.saveAs"\)\}/,
    "a scratch buffer's control says Save As; a file with a path never wears that word");
  assert.match(viewer, /saveDraft\(\{ overwrite: true \}\)/, "the conflict row's Overwrite is untouched by the switch");
  assert.match(viewer, /onClick=\{reloadDraft\}/);
});

test("Command-S is answered by the viewer that owns the key, in capture", () => {
  // The chip writes when clicked; the key is the other door, and the one that went
  // silent. The Keyboard Shortcuts record gives `pi.editor.save` its `mod+s`, and a
  // registered chord that answers nothing (a precondition the focused element does not
  // satisfy, a webview that hands the event to the document) consumes the press before
  // any viewer is asked. Capture on the window runs first; ownership is what keeps the
  // old broadcast bug out — the window capture listener this family replaced saved every
  // open file at once and opened the OS panel for every scratch buffer in the strip.
  assert.match(viewer, /window\.addEventListener\("keydown", saveFromGesture, true\)/,
    "capture on the window: a chord Monaco consumes, and a press on the toolbar, reach the viewer");
  assert.match(viewer, /const aimsAtThisViewer = useCallback\(\(target: EventTarget \| null\) => \{[\s\S]*?\(node\?\.closest\("\.file-viewer-shell"\) \?\? null\) === row \|\|\s*\(focused != null && row\.contains\(focused\)\);/,
    "ownership decides: the target's row, or the focus this row holds — never every mounted viewer, and one rule shared by the save, the undo and the redo");
  assert.match(viewer, /if \(!aimsAtThisViewer\(event\.target\)\) return;/,
    "a viewer the key is not aimed at says nothing");
  assert.match(viewer, /event\.preventDefault\(\);\s*event\.stopPropagation\(\);/,
    "the browser's Save dialog and an inert editor chord are both taken out of the press");
  assert.match(viewer, /void saveDraft\(\);\s*\}, \[aimsAtThisViewer, saveDraft, saveUntitled\]\);/,
    "and the press routes by the document: a scratch buffer asks the shell for a place, a file writes through the machine");
});

test("the machine is one per document, and a machine born mid-life is seeded", () => {
  // The machine owns the buffer, the revision count, the write in flight and the
  // disk's version. Every one of those is lost when it is rebuilt, and its memo deps
  // are exactly where a rebuild is born: the caller's `onDraftChange` is an inline
  // arrow in AppShell (one per tab), so a memo that names `setDraftAndDirty` rebuilds
  // the machine on most renders. Auto save on hid it — the dying machine flushed the
  // buffer, so the words reached the disk; with the switch off the flush is not asked
  // for and a Save press on the empty fresh machine answers nothing. Measured in
  // `e2e/file-save-lifecycle.mjs`.
  assert.match(viewer, /const setDraftAndDirtyRef = useRef\(setDraftAndDirty\);/,
    "the draft setter reaches the machine through a ref, so its moving identity cannot rebuild it");
  assert.match(viewer, /\}\), \[filePath, writeBuffer, writeThroughShell, fetchContent\]\);/,
    "the machine's deps name the document, not a prop callback");
  // Seeded base-first: the buffer is what arms the quiet period, and the write that
  // goes out has to carry the version the disk holds, not none.
  assert.match(viewer, /autoSave\.setBase\(baseMirrorRef\.current, \{ authoritative: true \}\);\n\s*autoSave\.setContent\(draftRef\.current\);/,
    "a machine created after the reader has typed is given the words and the disk's version");
  assert.match(viewer, /if \(settledBase\) baseMirrorRef\.current = settledBase;/,
    "the version a write produced is mirrored, so the next machine carries it");
  assert.match(viewer, /const kept = autoSaveRef\.current\?\.base\(\);/,
    "the mirror reads the machine's answer back, never the offer it refused");
});

test("the toolbar's words come from the machine's phase", () => {
  assert.match(viewer, /onPhase: \(phase, message\) => \{[\s\S]*?setSaveState\(phase\);[\s\S]*?setSaveMessage\(message\);/);
  // The conflict row keeps its two actions: read the disk, or write over it.
  assert.match(viewer, /saveDraft\(\{ overwrite: true \}\)/);
  assert.match(viewer, /onClick=\{reloadDraft\}/);
});
