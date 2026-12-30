import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const panel = await readFile(new URL("./GitPanel.tsx", import.meta.url), "utf8");
const shell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const icons = await readFile(new URL("./GitIcons.tsx", import.meta.url), "utf8");
const projectMenu = await readFile(new URL("./FileListProjectMenu.tsx", import.meta.url), "utf8");
const css = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");
const i18n = await readFile(new URL("../lib/i18n/locale-plugins.ts", import.meta.url), "utf8");

/**
 * The repository switcher's root page carries `File List Worktree` as its
 * first menu item, above every project row (by request).
 *
 * One press makes the Git view read the checkout the panel's file list shows
 * — the mirror of the file list menu's `Git View Worktree Folder` row
 * (ba09a9f79). The row wears the panel file list's own glyph and the check
 * when the two views already read the same checkout, and it shows no folder
 * path: the root menu's width fits the longest project name, not a worktree
 * path (the path is the row's tooltip). On the worktree page the menu sizes
 * to the longest row name and its whole branch name — no branch is cut off.
 * The row is a press, not a setting, and it lives on the root page — the
 * submenu keeps its rows alone.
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
  assert.match(row, /title=\{fileListCwd\}/, "the folder is the row's tooltip");
  assert.ok(!row.includes("git-repo-row-parent"),
    "the row shows no folder path: the root menu's width fits the longest project name, not a worktree path");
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

test("the width contract: the root fits the project names, the worktree page fits the branches", () => {
  assert.ok(panel.includes('native-popover app-menu git-repo-menu${submenuProject ? " git-repo-menu-worktrees" : ""}'),
    "the menu names its worktree page, so the branch-fit rule applies there alone");
  assert.match(css, /\.app-menu\.git-repo-menu\.git-repo-menu-worktrees \.git-repo-row-branch \{\n  max-width: none;\n}/,
    "the worktree page lifts the 45% trailing cap: the menu sizes to the longest row name and its whole branch name");
  assert.match(css, /\.git-repo-row-branch,\n\.git-repo-row-parent \{[\s\S]*?max-width: 45%;/,
    "the shared 45% cap stays for the root page and the other menus that share the row contract");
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

/**
 * The file list's Open Project/Folder menu shares the width contract:
 * its worktrees page carries the same page tag, so the same rule sizes the
 * menu to the longest row name plus its whole branch name.
 */
test("the file list menu's worktrees page carries the branch-fit page tag", () => {
  assert.ok(projectMenu.includes('native-popover app-menu git-repo-menu file-list-project-menu${page === "worktrees" ? " git-repo-menu-worktrees" : ""}'),
    "the Open Project/Folder submenu is tagged on the worktrees page, so the lifted 45% cap applies there too");
  assert.match(projectMenu, /page === "worktrees"/, "the menu has a worktrees page at all");
  assert.match(projectMenu, /<span className="git-repo-row-branch">\{repo\.branch \?\? t\("git\.detached"\)\}<\/span>/,
    "its rows carry branch names, which is what must show whole");
});
