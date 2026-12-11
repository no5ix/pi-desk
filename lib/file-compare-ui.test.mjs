import assert from "node:assert/strict";
import test from "node:test";

/**
 * The "Select for Compare" / "Compare with X" workflow.
 *
 * The regression these tests were written for: the second press opened the target
 * file in a plain editor. Every case below is a decision the views used to make
 * for themselves — which side is the baseline, what pressing the marked row means,
 * what happens to a mark whose file is deleted — and each of them has produced a
 * tab that opened a file instead of a comparison.
 */

async function load() {
  return import("./file-compare-ui.ts");
}

test("the first press marks a baseline; the second press compares, with the baseline on the left", async () => {
  const { compareActionFor } = await load();
  assert.deepEqual(
    compareActionFor(null, "/repo/a.ts"),
    { kind: "select", path: "/repo/a.ts" },
    "nothing is marked, so this press is the mark",
  );
  assert.deepEqual(
    compareActionFor("/repo/a.ts", "/other/dir/b.ts"),
    { kind: "compare", left: "/repo/a.ts", right: "/other/dir/b.ts" },
    "the marked file is the left side, whatever row the press came from, and the two files need not share a folder",
  );
});

test("pressing the row of the marked file clears the mark, and a file is never compared with itself", async () => {
  const { compareActionFor } = await load();
  assert.deepEqual(
    compareActionFor("/repo/a.ts", "/repo/a.ts"),
    { kind: "clear", path: "/repo/a.ts" },
    "the marked row is the way to unmark, and a self-comparison is not a comparison",
  );
  assert.deepEqual(
    compareActionFor("/repo/a.ts/", "/repo/a.ts"),
    { kind: "clear", path: "/repo/a.ts" },
    "a trailing separator is the same file",
  );
  assert.deepEqual(
    compareActionFor("   ", "/repo/a.ts"),
    { kind: "select", path: "/repo/a.ts" },
    "a mark that is blank is no mark",
  );
});

test("the two rows answer on their own: one marks, the other opens the pair", async () => {
  const { compareSelectAction, compareWithBaselineAction } = await load();
  assert.deepEqual(compareSelectAction(null, "/repo/a.ts"), { kind: "select", path: "/repo/a.ts" });
  assert.deepEqual(
    compareSelectAction("/repo/b.ts", "/repo/a.ts"),
    { kind: "select", path: "/repo/a.ts" },
    "the mark row marks the file it was pressed on; it never opens a comparison behind the other row",
  );
  assert.deepEqual(compareSelectAction("/repo/a.ts", "/repo/a.ts"), { kind: "clear", path: "/repo/a.ts" },
    "pressing the mark row on the marked file is the way the mark goes away");
  assert.deepEqual(compareWithBaselineAction("/repo/b.ts", "/repo/a.ts"),
    { kind: "compare", left: "/repo/b.ts", right: "/repo/a.ts" },
    "the marked file stays the left side whatever row the press came from");
  assert.equal(compareWithBaselineAction(null, "/repo/a.ts"), null, "nothing marked: the row has nothing to open");
  assert.equal(compareWithBaselineAction("/repo/a.ts/", "/repo/a.ts"), null, "a file is never compared with itself");
  const { compareActionFor } = await load();
  assert.deepEqual(compareActionFor("/repo/b.ts", "/repo/a.ts"), compareWithBaselineAction("/repo/b.ts", "/repo/a.ts"),
    "the collapsed one-row form is the pair, not a third answer");
  assert.deepEqual(compareActionFor(null, "/repo/a.ts"), compareSelectAction(null, "/repo/a.ts"));
});

test("a comparison is a tab of its own, named for both files", async () => {
  const { compareTabId, isCompareTabId, compareTabLabel, comparePathsLabel } = await load();
  assert.equal(compareTabId("/repo/a.ts", "/repo/b.ts"), "compare:/repo/a.ts:/repo/b.ts");
  assert.ok(isCompareTabId(compareTabId("/repo/a.ts", "/repo/b.ts")));
  assert.ok(!isCompareTabId("file:/repo/a.ts"), "a plain file tab is not a comparison");
  assert.equal(compareTabLabel("/repo/nested/a.ts", "/other/b.ts"), "a.ts \u2194 b.ts",
    "the tab names both files; naming one reads as that file's editor");
  assert.equal(comparePathsLabel("/repo/a.ts", "/repo/b.ts"), "/repo/a.ts \u2194 /repo/b.ts",
    "the tooltip and the pane's caption carry the full paths");
});

test("the same pair lands in one tab, in either order", async () => {
  const { isSameComparePair } = await load();
  assert.ok(isSameComparePair("/repo/a.ts", "/repo/b.ts", "/repo/a.ts", "/repo/b.ts"));
  assert.ok(isSameComparePair("/repo/b.ts", "/repo/a.ts", "/repo/a.ts", "/repo/b.ts"),
    "a ↔ b and b ↔ a are the same two files: the patch flips, the tab does not multiply");
  assert.ok(!isSameComparePair("/repo/a.ts", "/repo/b.ts", "/repo/a.ts", "/repo/c.ts"));
});

test("a mark follows the file it points at, and dies with it", async () => {
  const { compareSourceAfterDelete, compareSourceAfterMove, compareSourceAfterPrefixRename } = await load();
  assert.equal(compareSourceAfterDelete("/repo/a.ts", "/repo/a.ts"), null,
    "a mark on a deleted file is a comparison of a ghost: it goes");
  assert.equal(compareSourceAfterDelete("/repo/a.ts", "/repo/other.ts"), "/repo/a.ts",
    "deleting another file keeps the mark");
  assert.equal(compareSourceAfterMove("/repo/a.ts", "/repo/a.ts", "/repo/renamed.ts"), "/repo/renamed.ts",
    "a rename takes the mark along: the reader marked that document");
  assert.equal(compareSourceAfterMove("/repo/a.ts", "/repo/z.ts", "/repo/y.ts"), "/repo/a.ts");
  assert.equal(
    compareSourceAfterPrefixRename("/repo/nested/a.ts", "/repo/nested", "/repo/deep"),
    "/repo/deep/a.ts",
    "a folder rename rewrites the marked child's path",
  );
  assert.equal(compareSourceAfterPrefixRename("/repo/other/a.ts", "/repo/nested", "/repo/deep"), "/repo/other/a.ts");
  assert.equal(compareSourceAfterDelete(null, "/repo/a.ts"), null, "no mark, nothing to clear");
});
