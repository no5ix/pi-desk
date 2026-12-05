// "Open the worktree folder" must never answer with silence.
//
// Asked for (2026-07, by request): the branch row's menu carries a row under
// "Open the worktree that holds it" that opens the worktree's folder in Finder (macOS) or
// Explorer (Windows). The first cut of it shipped the failure the reader reports as
// "nothing happened": a browser page asks the app's server, every refusal is answered with a
// **code** (`remote`, `access-denied`, `not-a-directory`, `unsupported-platform`), and the code
// went only to the Git view's foot row — a row the branch tree's own rules deliberately keep for
// git's news, so in the tree the press printed nothing at all.
//
// So the shape that is asserted here: the row sits directly under the checkout row, the press
// uses the route's **folder** half (`cwd`, not `path`), and every outcome — window raised, or
// refused for a stated reason — is said in the tree's own notice line, in the app's words.
//
// Asserted on the source and the three locale packs, as the panel's other fixes are.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (rel) => readFile(new URL(`../../../${rel}`, import.meta.url), "utf8");

const sidebar = await read("components/git/branch/BranchSidebar.tsx");
const route = await read("app/api/open-in-explorer/route.ts");
const locales = await read("lib/i18n/locale-plugins.ts");

/** The source between two markers, both required. */
function slice(source, start, end, label) {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `${label}: ${start} is there`);
  const to = source.indexOf(end, from);
  assert.ok(to > from, `${label}: ${end} follows it`);
  return source.slice(from, to);
}

const press = slice(sidebar, "const openWorktreeFolder = async", "  /**\n   * `AI Merge`", "the folder press");
const menu = slice(sidebar, "const branchMenu = (row: GitBranchRow", "const tagMenu", "the row menu");

test("the folder row sits directly under the checkout row, and only where a window can be raised", () => {
  assert.match(menu, /const folderRows: GitMenuItem\[\] = fileManager\.supported/,
    "the row is drawn only where the app can raise a file-manager window on this computer");
  assert.match(menu, /items\.splice\(3, 0, \{\s*id: "open-worktree",[\s\S]*?\}, \.\.\.folderRows\);/,
    "the folder row is spliced in the same press as the checkout row, directly under it");
  assert.match(menu, /id: "open-worktree-folder",\s*label: t\("git\.openWorktreeFolder"\),/,
    "the row is labelled for the folder, not for the checkout");
  assert.match(sidebar, /fetch\("\/api\/open-in-explorer"\)/,
    "the browser asks the server once whether a window can be raised, and which file manager answers");
});

test("the press opens the folder on both shells, through the route's folder half", () => {
  assert.match(press, /await openPathNative\(folder\);/,
    "the desktop shell asks its own process (`open_path`: /usr/bin/open on macOS, explorer.exe on Windows)");
  assert.match(press, /body: JSON\.stringify\(\{ cwd: folder \}\)/,
    "a browser page asks the server with `cwd`, the half that opens a directory (the file list's Reveal uses `path`, which selects one item)");
  assert.match(route, /if \(isDirectory\) await launchFileManager\(target\);/,
    "and the route's `cwd` half opens the directory");
  assert.match(route, /if \(!isDirectory && typeof body\.cwd === "string" && body\.cwd\.trim\(\)\) \{[\s\S]*not-a-directory/,
    "so a worktree folder that is gone is refused by name, not revealed as a stranger's parent folder");
});

test("every outcome is said in the tree, in the app's words, so the press never reads as unwired", () => {
  assert.match(press, /setFolderNotice\(t\("git\.openWorktreeFolderDone", \{ manager \}\)\);/,
    "a window raised is named, in the file manager's own name");
  assert.match(press, /setFolderNotice\(t\("git\.openWorktreeFolderFailed", \{ message: sentence \}\)\);/,
    "and a refusal is said where the reader pressed, not only in the panel's foot row");
  assert.match(press, /const key = FILE_MANAGER_REFUSAL_KEYS\[code\];/,
    "the route's refusal code is translated, never printed raw");
  assert.match(sidebar, /useGitStatusNotice\(\s*"branch-folder",\s*folderNotice \? \{ text: folderNotice, title: t\("git\.openWorktreeFolder"\) \} : null,\s*\);/,
    "the sentence rides the panel's bottom status row, with the warning triangle (2026-12, by request)");
  assert.doesNotMatch(sidebar, /className="git-locate-notice"/,
    "and the tree prints no notice line of its own");

  for (const code of ["remote", "unsupported-platform", "access-denied", "not-a-directory"]) {
    assert.match(sidebar, new RegExp(`"?${code}"?:\\s*"git\\.folderRefusal[A-Za-z]+"`),
      `the refusal the route can answer as \`${code}\` has a sentence of its own`);
  }
});

test("the words exist in all three locale packs", async () => {
  const keys = [
    "git.openWorktreeFolder",
    "git.fileManagerFinder",
    "git.fileManagerExplorer",
    "git.fileManagerFiles",
    "git.openWorktreeFolderDone",
    "git.openWorktreeFolderFailed",
    "git.folderRefusalRemote",
    "git.folderRefusalPlatform",
    "git.folderRefusalDenied",
    "git.folderRefusalGone",
  ];
  const source = locales;
  for (const key of keys) {
    const hits = source.split(`"${key}":`).length - 1;
    assert.equal(hits, 3, `${key} is written in en, zh-CN and zh-TW`);
  }
  for (const key of ["git.openWorktreeFolderDone", "git.openWorktreeFolderFailed"]) {
    const placeholders = new Set([...source.matchAll(new RegExp(`"${key}": "[^"]*\\{([\\w.-]+)\\}[^"]*"`, "g"))].map((m) => m[1]));
    assert.ok(placeholders.size >= 1, `${key} interpolates the words it is given`);
  }
});
