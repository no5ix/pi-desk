import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const {
  clearEditorViewStates,
  dropEditorViewState,
  editorViewStateKeys,
  recallEditorViewState,
  saveEditorViewState,
} = await jiti.import("./view-state.ts");

/**
 * The editor's view state, kept outside the component that owns the widget.
 *
 * The panel shows one document at a time, so switching tabs unmounts the editor: the
 * document's text survives in Monaco's model registry, and its scroll, caret and
 * selection live on the widget that goes away. The store is what makes a reader's
 * position outlive the component, and the rules that matter are the ones about
 * *whose* position is remembered — the document's, by its key — and what happens when
 * a day's work opens four hundred files.
 */

test("a document's position is remembered under its own key", () => {
  clearEditorViewStates();
  saveEditorViewState("file:/a.ts", { scroll: 400, caret: { line: 12 } });
  assert.deepEqual(recallEditorViewState("file:/a.ts"), { scroll: 400, caret: { line: 12 } });
  assert.equal(recallEditorViewState("file:/b.ts"), null, "another document has no position to restore");
});

test("the last state written is the one restored", () => {
  clearEditorViewStates();
  saveEditorViewState("file:/a.ts", { scroll: 10 });
  saveEditorViewState("file:/a.ts", { scroll: 90 });
  assert.deepEqual(recallEditorViewState("file:/a.ts"), { scroll: 90 });
});

test("a closed document's position goes with it", () => {
  clearEditorViewStates();
  saveEditorViewState("file:/a.ts", { scroll: 10 });
  saveEditorViewState("file:/b.ts", { scroll: 20 });
  dropEditorViewState("file:/a.ts");
  assert.equal(recallEditorViewState("file:/a.ts"), null);
  assert.deepEqual(recallEditorViewState("file:/b.ts"), { scroll: 20 }, "only the closed document is dropped");
  // An unknown key is not an error: a tab closed twice, or never opened, is the same
  // nothing to do.
  dropEditorViewState("file:/gone.ts");
});

test("an empty key and an empty state are not stored", () => {
  clearEditorViewStates();
  saveEditorViewState("", { scroll: 1 });
  saveEditorViewState("file:/a.ts", null);
  saveEditorViewState("file:/b.ts", undefined);
  assert.deepEqual(editorViewStateKeys(), []);
  assert.equal(recallEditorViewState(""), null);
});

test("the store is bounded, and the entry that leaves is the least recently shown", () => {
  clearEditorViewStates();
  for (let i = 0; i < 100; i += 1) saveEditorViewState(`file:/f${i}.ts`, { i });
  assert.equal(editorViewStateKeys().length, 64, "a cache that grows with the day's work is the leak");
  assert.equal(recallEditorViewState("file:/f0.ts"), null, "the oldest is the one nobody looked at lately");
  assert.deepEqual(recallEditorViewState("file:/f99.ts"), { i: 99 });

  // Re-showing a document moves it to the front of the eviction order.
  saveEditorViewState("file:/f1.ts", { i: 1 });
  for (let i = 100; i < 130; i += 1) saveEditorViewState(`file:/f${i}.ts`, { i });
  assert.deepEqual(recallEditorViewState("file:/f1.ts"), { i: 1 }, "shown again, so kept");
  assert.equal(recallEditorViewState("file:/f2.ts"), null, "the one that was not shown is the one that left");
});

test("the keys and the contents can be emptied", () => {
  clearEditorViewStates();
  saveEditorViewState("file:/a.ts", { scroll: 1 });
  clearEditorViewStates();
  assert.deepEqual(editorViewStateKeys(), []);
  assert.equal(recallEditorViewState("file:/a.ts"), null);
});
