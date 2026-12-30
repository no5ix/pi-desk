import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const panel = await readFile(new URL("./GitPanel.tsx", import.meta.url), "utf8");
const shell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const icons = await readFile(new URL("./GitIcons.tsx", import.meta.url), "utf8");
const i18n = await readFile(new URL("../lib/i18n/locale-plugins.ts", import.meta.url), "utf8");

/**
 * The repository switcher's root page carries `File List Worktree` as its
 * first menu item, above every project row (by request).
 *
 * The Git view's repository switcher opens on the app's projects — Projects,
 * a refresh, `pi-desk`, … The very first menu item under that header is
 * `File List Worktree`: one press makes the Git view read the checkout the
 * panel's file list shows. It is the mirror of the file list menu's
 * `Git View Worktree Folder` row (ba09a9f79,
 * `components/FileListProjectMenu.git-view-worktree.test.mjs`), and it wears
 * the panel file list's own glyph, the folder's path, and the check when the
 * two views already read the same checkout. It is a press, not a setting, and
 * it lives on the root page — the project submenu is left as it was.
 */

test("the switcher's first menu item is the File List Worktree pick", () => {
  const header = panel.indexOf('onClick={() => void loadRepos(true)}');
  assert.ok(header > 0, "the root page's Projects header exists");
  const rowStart = panel.indexOf('t("git.fileListWorktree")', header);
  const projectsMap = panel.indexOf("{projectRows.map((project) =>", header);
  assert.ok(rowStart > header && rowStart < projectsMap,
    "the row sits under the Projects header and above the first project row — the first menu item");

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

test("the project submenu keeps only the worktree rows", () => {
  const submenuStart = panel.indexOf("{submenuProject ? (");
  const rootPage = panel.indexOf('<div className="git-repo-menu-header">');
  assert.ok(submenuStart > 0 && rootPage > submenuStart, "submenu branch, then the root page");
  assert.ok(!panel.slice(submenuStart, rootPage).includes("git.fileListWorktree"),
    "the row is not in the submenu — it is the root page's first item, as asked");
});

test("the shell hands the switcher the file list's own gated folder", () => {
  assert.match(shell, /<GitPanel[\s\S]*?fileListCwd=\{panelFolder\}/,
    "panelFolder is the probe-gated folder the file list shows: the Git view follows the file list, the mirror of gitCwd={gitFolder} on the file list menu");
});

test("the glyph is the app's own and the label is in every locale", () => {
  assert.ok(icons.includes("export function FileListIcon"), "the file-list glyph lives with the shared git icons");
  const hits = i18n.split('"git.fileListWorktree"').length - 1;
  assert.equal(hits, 3, "en, zh-CN and zh-TW all name the row");
});
