import assert from "node:assert/strict";
import test from "node:test";

import { buildFileActionItems } from "./file-action-items.ts";

/**
 * The one menu list every file surface draws.
 *
 * The regression these tests were written for: the file list's row menu carried a
 * single comparison row whose label flipped between "Select for Compare" and
 * "Compare with X", so the reader who right-clicked a file with a baseline already
 * marked saw one row and had no way to tell that pressing it opened the pair
 * rather than moving the mark. The two presses are now two rows, in the order they
 * are used, and the panel's file-tab menu draws the same list.
 */

const t = (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key);

const reveal = { label: "Reveal in Finder", onSelect: () => {} };
const copyPath = { onSelect: () => {} };

test("the comparison is two rows, in the order the presses are used", () => {
  const items = buildFileActionItems(t, {
    reveal,
    compareSelect: { label: "Select for Compare", onSelect: () => {} },
    compareWith: { label: "Compare with b.ts", onSelect: () => {} },
    copyPath,
    rename: { onSelect: () => {} },
    history: { onSelect: () => {} },
  });
  assert.deepEqual(items.map((item) => item.id), [
    "reveal", "compareSelect", "compareWith", "copyPath", "separator-1", "rename", "separator-2", "history",
  ], "mark the baseline, then open the pair — one row each, before the copy pair");
});

test("the two comparison rows sit between the reveal and the copy pair, with no separator of their own", () => {
  const items = buildFileActionItems(t, {
    reveal,
    compareSelect: { label: "Select for Compare", onSelect: () => {} },
    compareWith: { label: "Compare with b.ts", onSelect: () => {} },
    copyPath,
  });
  assert.deepEqual(items.map((item) => item.id), ["reveal", "compareSelect", "compareWith", "copyPath"]);
  assert.ok(!items.some((item) => item.separator), "a menu with nothing to separate draws no line");
});

test("a file with no baseline marked keeps both rows; the pair is disabled, not missing", () => {
  const items = buildFileActionItems(t, {
    reveal,
    compareSelect: { label: "Select for Compare", hint: "marked", onSelect: () => {} },
    compareWith: {
      label: "Compare with Selected",
      title: "Mark a file with “Select for Compare” first",
      disabled: true,
      onSelect: () => {},
    },
    copyPath,
  });
  const select = items.find((item) => item.id === "compareSelect");
  const withRow = items.find((item) => item.id === "compareWith");
  assert.equal(select.hint, "marked", "the mark's own row says the file is marked");
  assert.equal(withRow.disabled, true, "the gesture is shown and named, not hidden");
  assert.match(withRow.title, /Select for Compare/, "the disabled row names the press that unlocks it");
});

test("a folder, and any surface that omits the rows, draws neither of them", () => {
  const items = buildFileActionItems(t, { reveal, copyPath });
  assert.ok(!items.some((item) => item.id === "compareSelect" || item.id === "compareWith"),
    "a folder has no pair to open, so the rows are left out entirely");
});

test("the destructive and git groups keep their separators only when they separate", () => {
  const items = buildFileActionItems(t, {
    reveal,
    compareSelect: { label: "Select for Compare", onSelect: () => {} },
    compareWith: { label: "Compare with b.ts", onSelect: () => {} },
    remove: { onSelect: () => {} },
    blame: { onSelect: () => {} },
  });
  assert.deepEqual(items.map((item) => item.id), [
    "reveal", "compareSelect", "compareWith", "separator-1", "delete", "separator-2", "blame",
  ]);
});
