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
    /body: JSON\.stringify\(\{[\s\S]*?content: buffer,[\s\S]*?baseVersion: base\?\.version \?\? undefined,[\s\S]*?baseMtime:[\s\S]*?allowOverwrite: overwrite,[\s\S]*?\}\)/,
    "the write carries the buffer, the version it was read at, the legacy time, and the explicit overwrite");
});

test("the settled answer clears the buffer; the stale one does not", () => {
  const settled = viewer.indexOf("onSettled: (content, settledBase) =>");
  const stale = viewer.indexOf("onStaleSave:");
  assert.ok(settled > 0 && stale > settled, "both callbacks are on the machine");
  const settledBlock = viewer.slice(settled, stale);
  assert.match(settledBlock, /setDraftAndDirty\(null\);/, "the disk holds the buffer, so the buffer goes");
  // The read after a clean save is kept — a formatter that rewrote the file is visible —
  // and it is NON-authoritative: a confirmation read that arrives after the next save has
  // moved the disk is the stale answer that used to be taken as the disk, and its mtime
  // became the base the false conflict was measured against.
  assert.match(settledBlock, /if \(filePath\) void fetchContent\(filePath, \{ authoritative: !settledBase\?\.version \}\);/,
    "a clean save re-reads the disk, and only a server with no version in its answer gets an authoritative read");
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

test("a document that goes away writes what it is holding", () => {
  // A tab switch keeps the buffer in the tab's state; the disk must not lag behind it.
  assert.match(viewer, /void autoSave\.stop\(\{ flush: !untitledRef\.current \|\| Boolean\(shellWriterRef\.current\) \}\);/);
  assert.match(viewer, /if \(untitledRef\.current && !shellWriterRef\.current\) return false;\n\s*if \(displayModeRef\.current !== "edit"\) return false;/,
    "a scratch buffer and a paused editor never save themselves — the two guards, read off the refs the machine lives past. A pathless document the shell can write where it lies (the browser's picked file and its live handle) is not in that class: it saves itself, and a gate that named only `untitled` left it silently unsaved");
});

test("the toolbar's words come from the machine's phase", () => {
  assert.match(viewer, /onPhase: \(phase, message\) => \{[\s\S]*?setSaveState\(phase\);[\s\S]*?setSaveMessage\(message\);/);
  // The conflict row keeps its two actions: read the disk, or write over it.
  assert.match(viewer, /saveDraft\(\{ overwrite: true \}\)/);
  assert.match(viewer, /onClick=\{reloadDraft\}/);
});
