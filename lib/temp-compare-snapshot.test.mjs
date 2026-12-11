import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * The temp file's snapshot name, chosen by the browser.
 *
 * The name is the tab's identity on disk, and two facts ride on it: the file follows
 * the **tab id's number**, never the translated label (a Chinese page names the tab
 * `未命名-2`, and the disk and the diff's caption want `untitled-2.md`), and it follows
 * the syntax the buffer is read in, so a Markdown buffer's snapshot is not named
 * `.txt`. One name per tab is also what bounds the snapshot folder: a closed tab frees
 * its index, and the next press overwrites the same file.
 */

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { tempCompareSnapshotName } = await jiti.import("./temp-compare-snapshot.ts");

test("the number comes from the tab id and the extension from the syntax", () => {
  assert.equal(tempCompareSnapshotName({ id: "untitled:2", label: "Untitled-2" }), "untitled-2.md",
    "a new temp file opens in Markdown, and the snapshot says so");
  assert.equal(tempCompareSnapshotName({ id: "untitled:2", label: "Untitled-2", languageOverride: "json" }), "untitled-2.json");
  assert.equal(tempCompareSnapshotName({ id: "untitled:11", label: "未命名-11", languageOverride: "typescript" }), "untitled-11.ts",
    "the translated label never names the file: the tab id does");
});

test("a tab with an index-free id falls back to a stem of its label", () => {
  assert.equal(tempCompareSnapshotName({ id: "untitled:scratch", label: "notes.md", languageOverride: "markdown" }), "notes.md");
  assert.match(tempCompareSnapshotName({ id: "untitled:scratch", label: "a/b:c", languageOverride: "plaintext" }), /^a-b-c\.txt$/);
});
