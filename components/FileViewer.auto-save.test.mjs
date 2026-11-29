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
  assert.match(viewer, /body: JSON\.stringify\(\{ content: buffer, baseMtime: baseMtimeRef\.current, allowOverwrite: overwrite \}\)/,
    "and it still carries the modification time the buffer was read at");
});

test("the settled answer clears the buffer; the stale one does not", () => {
  const settled = viewer.indexOf("onSettled: (content, mtime) =>");
  const stale = viewer.indexOf("onStaleSave:");
  assert.ok(settled > 0 && stale > settled, "both callbacks are on the machine");
  const settledBlock = viewer.slice(settled, stale);
  assert.match(settledBlock, /setDraftAndDirty\(null\);/, "the disk holds the buffer, so the buffer goes");
  assert.match(settledBlock, /void fetchContent\(filePath\);/, "the read after a clean save shows a formatter's rewrite");

  const staleBlock = viewer.slice(stale, viewer.indexOf("onPhase:", stale));
  assert.match(staleBlock, /applyBase\(mtime\);/, "the next write is re-based on the save that landed");
  assert.doesNotMatch(staleBlock, /setDraftAndDirty/, "a save of older content never clears the newer buffer");
  assert.doesNotMatch(staleBlock, /fetchContent/, "and it never re-reads a file the machine is about to overwrite");
});

test("a document that goes away writes what it is holding", () => {
  // A tab switch keeps the buffer in the tab's state; the disk must not lag behind it.
  assert.match(viewer, /void autoSave\.stop\(\{ flush: !untitledRef\.current \}\);/);
  assert.match(viewer, /if \(untitledRef\.current\) return false;\n\s*if \(displayModeRef\.current !== "edit"\) return false;/,
    "a temp file and a paused editor never save themselves — the two guards, read off the refs the machine lives past");
});

test("the toolbar's words come from the machine's phase", () => {
  assert.match(viewer, /onPhase: \(phase, message\) => \{[\s\S]*?setSaveState\(phase\);[\s\S]*?setSaveMessage\(message\);/);
  // The conflict row keeps its two actions: read the disk, or write over it.
  assert.match(viewer, /saveDraft\(\{ overwrite: true \}\)/);
  assert.match(viewer, /onClick=\{reloadDraft\}/);
});
