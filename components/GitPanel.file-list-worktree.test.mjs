import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const panel = await readFile(new URL("./GitPanel.tsx", import.meta.url), "utf8");
const shell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const icons = await readFile(new URL("./GitIcons.tsx", import.meta.url), "utf8");
const i18n = await readFile(new URL("../lib/i18n/locale-plugins.ts", import.meta.url), "utf8");

/**
 * The worktree picker's first row is `File List Worktree` (by request).
 *
 * The Git view's repository switcher slides a second menu — the picker of the
 * repository's worktrees. Its very first row, in every state (loading, empty,
 * list), is `File List Worktree`: one press makes the Git view read the
 * checkout the panel's file list shows, through the same switch every worktree
 * row below it uses. It is the mirror of the file list menu's
 * `Git View Worktree Folder` row (ba09a9f79,
 * `components/FileListProjectMenu.git-view-worktree.test.mjs`), and it wears
 * the panel file list's own glyph, the folder's path, and the check when the
 * two views already read the same checkout. The row is a press, not a
 * setting: no pref, no AppShell gate — a pick is a pick.
 */

test("the worktree picker's first row is the File List Worktree pick", () => {
  const submenuStart = panel.indexOf("{submenuProject ? (");
  assert.ok(submenuStart > 0, "the worktree submenu exists");
  const headerEnd = panel.indexOf("</div>", submenuStart);
  const rowStart = panel.indexOf('t("git.fileListWorktree")', submenuStart);
  const loadingRow = panel.indexOf("{submenuLoading && !submenuList ?", submenuStart);
  const reposMap = panel.indexOf("(submenuList?.repos ?? []).map", submenuStart);
  const emptyRow = panel.indexOf("{submenuList && !submenuList.repos.length ?", submenuStart);

  assert.ok(rowStart > headerEnd, "the row sits under the submenu's own header");
  assert.ok(rowStart < loadingRow && rowStart < reposMap && rowStart < emptyRow,
    "the row is above the loading row, every worktree row and the empty row — the first row in every state");

  const row = panel.slice(panel.lastIndexOf("<button", rowStart), panel.indexOf("</button>", rowStart));
  assert.match(row, /role="menuitemradio"/, "the row is a radio menu item, as the mirror row is");
  assert.match(row, /aria-checked=\{fileListCwd === activeCwd\}/, "the row carries the check when the Git view already reads that checkout");
  assert.match(row, /<FileListIcon size=\{16\}/, "the row wears the panel file list's own glyph");
  assert.match(row, /title=\{fileListCwd\}/, "the row carries the folder's path, as the mirror row does");
  assert.match(row, /<span className="git-repo-row-parent">\{fileListCwd\}<\/span>/, "the path rides the row's trailing slot");
  assert.match(row, /setActiveCwd\(fileListCwd\);\s*onSwitchRepository\?\.\(fileListCwd\);/,
    "the press switches the Git view through the same path every worktree row uses");

  assert.match(panel, /fileListCwd\?: string \| null;/, "the file list's folder arrives as a prop");
  assert.match(panel, /\{fileListCwd \? \(/, "the row renders only when the file list has a folder to name");
  assert.ok(!panel.includes("gitFileListWorktree") && !panel.includes("FileListWorktreeHint"),
    "the row is one press, not a stored setting");
});

test("the shell hands the picker the file list's own gated folder", () => {
  assert.match(shell, /<GitPanel[\s\S]*?fileListCwd=\{panelFolder\}/,
    "panelFolder is the probe-gated folder the file list shows: the Git view follows the file list, the mirror of gitCwd={gitFolder} on the file list menu");
});

test("the glyph is the app's own and the label is in every locale", () => {
  assert.ok(icons.includes("export function FileListIcon"), "the file-list glyph lives with the shared git icons");
  const hits = i18n.split('"git.fileListWorktree"').length - 1;
  assert.equal(hits, 3, "en, zh-CN and zh-TW all name the row");
});
