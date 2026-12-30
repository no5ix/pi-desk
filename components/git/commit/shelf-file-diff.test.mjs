// The Stash tab's file rows open diffs. The shelf row's `...` menu and the file name
// are the two presses the reader asked for (2026-02, by request): "the diff editor didn't
// pop out" — the menu item named Diff copied the patch to the clipboard and opened
// nothing; and the name was a plain span, so a tap on `AGENTS.md` asked for nothing.
// The rules pinned here: both presses call the panel's onOpenFileDiff, the entry
// travels with the request as the diff source, and the shelf's file list renders the
// name as the shared clickable `.git-file-name` press the commit tab's rows wear.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const panel = await readFile(new URL("./CommitPanel.tsx", import.meta.url), "utf8");
const gitPanel = await readFile(new URL("../../GitPanel.tsx", import.meta.url), "utf8");
const route = await readFile(new URL("../../../app/api/git/diff/route.ts", import.meta.url), "utf8");

function shelfTab() {
  const start = panel.indexOf("function ShelfTab(");
  assert.ok(start > 0, "the shelf tab lives in the commit panel");
  return panel.slice(start);
}

test("the shelf file menu's Diff opens the diff tab, not the clipboard", () => {
  const shelf = shelfTab();
  const at = shelf.indexOf('id: "diff"');
  assert.ok(at > 0, "the shelf file menu keeps its Diff item");
  const item = shelf.slice(at, shelf.indexOf('id: "unshelve-file"', at));
  assert.match(item, /onSelect: \(\) => openShelfFileDiff\(entry, filePath\)/, "the item opens the diff");
  assert.ok(!item.includes("clipboard"), "the Diff item never writes the clipboard");
  assert.ok(!item.includes("showShelfFileDiff"), "the patch-copy command is not the Diff item's answer");
});

test("the shelf file row's name is a press that opens the same diff", () => {
  const shelf = shelfTab();
  const list = shelf.slice(shelf.indexOf('className="git-shelf-files-list"'));
  const end = list.indexOf("<GitRowMenuButton");
  assert.ok(end > 0, "the file row keeps its menu button");
  const row = list.slice(0, end);
  assert.match(row, /className="git-file-name"/, "the name is the shared clickable file press");
  assert.match(row, /onClick=\{\(\) => openShelfFileDiff\(entry, filePath\)\}/, "the press opens the file's diff");
  assert.ok(!/<span className="git-file-path">\{filePath\}<\/span>/.test(row), "the name is not a plain span");
});

test("the shelf diff request carries its entry, through the panel to the route", () => {
  const shelf = shelfTab();
  assert.match(shelf, /onOpenFileDiff\(\{ label: filePath, filePath, staged: false, shelfId: entry\.id \}\)/, "the request names the shelf entry");
  assert.match(panel, /<ShelfTab[\s\S]*?onOpenFileDiff=\{onOpenFileDiff\}/, "the shelf tab receives the shell handler");
  assert.match(gitPanel, /onOpenFileDiff=\{\(\{ filePath, label, shelfId \}\) => openFileDiff\(filePath, label, shelfId\)\}/, "GitPanel carries the entry as the tab's diff source");
  assert.match(route, /!isCommitSha\(ref\) && !isStashFileRef\(ref\)/, "the diff route takes the stash entry name beside a commit hash");
});
