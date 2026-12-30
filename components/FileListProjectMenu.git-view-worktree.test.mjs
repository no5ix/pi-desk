import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (rel) => readFile(new URL(`../${rel}`, import.meta.url), "utf8");
const menu = await read("components/FileListProjectMenu.tsx");
const shell = await read("components/AppShell.tsx");
const i18n = await read("lib/i18n/locale-plugins.ts");

await test("the file list menu carries a Git View Worktree Folder row below Projects", () => {
  const projects = menu.indexOf('t("files.projectsMenu")');
  const row = menu.indexOf('t("files.gitViewWorktreeFolder")');
  assert.notEqual(projects, -1, "the Projects row is on the root page");
  assert.ok(row > projects && row < menu.indexOf('git-repo-menu-page-title'), "the row sits below Projects on the root page, before the sub-pages");
  assert.match(menu, /gitCwd: string \| null;/, "the Git view's own folder arrives as a prop");
  assert.match(menu, /\{gitCwd \? \(/, "the row renders only when the Git view has a folder to name");
  assert.match(menu, /onClick=\{\(\) => pick\(gitCwd\)\}/, "the press hands the folder to the same picker every row uses: it validates, then becomes the file list's folder");
  assert.match(menu, /aria-checked=\{gitCwd === panelCwd\}/, "the row carries the check when the list already shows that folder");
  assert.match(menu, /<WorktreeIcon size=\{16\} \/>/, "the row wears the worktree glyph, the header's own");
});

await test("the shell hands the menu the Git view's own gated folder", () => {
  assert.match(shell, /<FileListProjectMenu[\s\S]*?gitCwd=\{gitFolder\}/, "gitFolder is the probe-gated checkout the Git view reads: the file list follows the Git view, never the other way");
});

await test("the label exists in every locale", () => {
  const hits = i18n.split('"files.gitViewWorktreeFolder"').length - 1;
  assert.equal(hits, 3, "en, zh-CN and zh-TW all name the row");
});
