import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const chipSource = await readFile(new URL("./ComposerBranchMenu.tsx", import.meta.url), "utf8");
const hookSource = await readFile(new URL("../hooks/useProjectWorktreeActions.ts", import.meta.url), "utf8");
const shellSource = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const pickerSource = await readFile(new URL("./ProjectContextMenu.tsx", import.meta.url), "utf8");
const worktreeLibSource = await readFile(new URL("../lib/worktree.ts", import.meta.url), "utf8");
const messages = Object.fromEntries(await Promise.all(["en", "zh-CN", "zh-TW"].map(async (locale) => [
  locale,
  await readFile(new URL(`../lib/i18n/messages/${locale}.ts`, import.meta.url), "utf8"),
])));

test("the branch chip opens the app's menu, where a row carries buttons", () => {
  const click = chipSource.match(/function openChipMenu\(\) \{[\s\S]*?\n  \}/);
  assert.ok(click, "the chip's click handler");
  assert.doesNotMatch(click[0], /canUseNativeMenu\(\)/,
    "a native popup cannot host the two buttons per branch, so the click opens the in-app menu");
  assert.match(click[0], /openMenu\(\);/, "the click opens the app's menu");
  // The desktop shell keeps the OS popup, one gesture away, for a plain list.
  assert.match(chipSource, /onContextMenu=\{\(event\) => \{[\s\S]*?canUseNativeMenu\(\)[\s\S]*?openNativeMenu\(\);/);
});

test("a branch checked out in a worktree takes the session to that worktree", () => {
  // git would only refuse, and the row's tip already promises the worktree.
  assert.match(hookSource, /const holder = loaded\?\.worktrees\.find\(\(w\) => w\.branch === branch && w\.path !== \(checkoutOf \?\? cwd\)\);/);
  const body = hookSource.slice(hookSource.indexOf("const holder = loaded"), hookSource.indexOf("}, [onBranchSwitched, onBranchInWorktree, switchingBranch]);"));
  assert.match(body, /if \(holder\) \{\s*worktreePath = holder\.path;\s*\} else \{/,
    "the holder branch never reaches git");
  assert.match(body, /onBranchInWorktree\?\.\(cwd, branch, worktreePath\);/);
  assert.doesNotMatch(body, /already checked out at/, "git's refusal is not shown as an error");
  // The chip answers by selecting the worktree: same project, that folder, so the
  // header's branch icon becomes the worktree's (the topbar reads the cwd).
  assert.match(chipSource, /onBranchInWorktree: \(_cwd, _branch, path\) => \{[\s\S]*?close\(\);\s*onWorktreeSelected\?\.\(path\);/);
});

test("a plain branch is checked out in this checkout as before", () => {
  assert.ok(hookSource.includes('body: JSON.stringify({ cwd, branch }),'), "the checkout is a PUT to the worktree route");
  assert.match(hookSource, /if \(checkedOut\) onBranchSwitched\?\.\(cwd, checkedOut\);/);
  assert.match(hookSource, /return \{ branch: checkedOut, worktreePath: null \};/);
});

test("a row's worktree button opens the new-worktree form for that branch", () => {
  // The user's report: pressing the row's worktree button answered with a plain list of
  // branch names. The form is the page that says which branch the new one starts from and
  // which folder it lands in, so the button goes there and nowhere else.
  assert.match(chipSource, /onCreateWorktreeFromBranch=\{openWorktreeForm\}/);
  const form = chipSource.match(/const openWorktreeForm = useCallback\(\(from: string\) => \{[\s\S]*?\n  \}, \[actions\]\);/);
  assert.ok(form, "the chip owns the step into the form");
  assert.match(form[0], /setView\(NEW_WORKTREE_VIEW\);/, "the new-worktree page, not the branch list");
  assert.match(form[0], /setBaseBranch\(from \|\| null\);/, "the row's branch is the base");
  assert.match(chipSource, /worktreeBaseBranch=\{baseBranch\}/, "so the form can name what it starts from");
  assert.match(chipSource, /actions\.create\(cwd, baseBranch \?\? undefined\)/, "and create from it");
  // The branch page carries no "Worktrees…" item and no "back to Project actions": the
  // worktree branches are rows of the list, and the native popup keeps its own page.
  assert.ok(!chipSource.includes("onShowWorktrees="), "the list has no Worktrees… row to wire");
  assert.ok(!chipSource.includes("onBackToActions="), "and no back row to wire");
});

test("the composer's branch chip follows the project a new session starts in", () => {
  // The bug: the project chip showed the new session's project while the branch
  // chip listed the previously selected session's project.
  const line = shellSource.match(/onBranchChipCwd=\{([^\n]*)\}/);
  assert.ok(line, "the composer's branch chip is wired in AppShell");
  assert.match(line[1], /newSessionCwd \?\? activeCwd/,
    "the chip reads the new-session folder, the same one the project chip names");
  assert.match(line[1], /!selectedSession && !pageOpen/, "and only on a new-session composer");
});

test("the new branch words exist in every language", () => {
  for (const locale of ["en", "zh-CN", "zh-TW"]) {
    for (const key of [
      "sidebar.filterBranches",
      "sidebar.filterBranchesTitle",
      "sidebar.noBranchMatches",
      "sidebar.openWorktreeForBranchTitle",
    ]) {
      assert.match(messages[locale], new RegExp(`"${key.replace(/\./g, "\\.")}":`), `${locale} ${key}`);
    }
  }
  // The filter's value is the query; the worktree-opening tip names the branch.
  assert.match(messages["en"], /"sidebar\.noBranchMatches": "No branch matches “\{query\}”"/);
  assert.match(messages["en"], /"sidebar\.openWorktreeForBranchTitle": "\{branch\} is checked out in a worktree/);
});

test("every locale can say the branch tree's words", async () => {
  // The tree's glyphs are only half the story: each row also says what it will do, and
  // the new-worktree form's sentence carries a {branch} and a {path}.
  const source = await readFile(new URL("../lib/i18n/locale-plugins.ts", import.meta.url), "utf8");
  for (const key of [
    "sidebar.currentBranchTitle",
    "sidebar.mainCheckoutBranchTitle",
    "sidebar.branchGroupExpand",
    "sidebar.branchGroupCollapse",
    "sidebar.branchGroupCount",
    "sidebar.newWorktreeFrom",
    "sidebar.newWorktreeInto",
  ]) {
    assert.equal(source.match(new RegExp(`"${key.replace(/\./g, "\\.")}":`, "g"))?.length, 3, `${key} in en, zh-CN and zh-TW`);
  }
  assert.match(source, /"sidebar\.newWorktreeFrom": "Create a new branch based on “\{branch\}”, in the folder"/,
    "the English sentence the user asked for: the base branch inside it, the folder on the row below");
});

test("the filter box is styled from the menu tokens, in the fork's theme file", async () => {
  const css = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");
  const rule = css.slice(css.indexOf(".sidebar-project-context-menu-filter {"), css.indexOf("}", css.indexOf(".sidebar-project-context-menu-filter {")));
  for (const declaration of [
    "font-family: var(--font-mono);",
    "border: 0;",
    "border-radius: var(--radius-sm);",
    "background: color-mix(in srgb, var(--menu-selection-color) 14%, var(--surface-elevated));",
  ]) {
    assert.ok(rule.includes(declaration), `the filter box keeps ${declaration}`);
  }
  assert.ok(!rule.includes("background: var(--bg-selected)"),
    "the field is not the ink gray the current-branch row paints behind itself: in that gray the box and the list's first row read as one block");
  assert.match(css, /\.native-popover input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\):not\(\.sidebar-project-context-menu-filter\)/,
    "the popover's input wash skips this field: --surface-muted is a white wash on the panel's own white, which paints the box away");
  assert.match(css, /\.sidebar-project-context-menu-filter:focus \{[\s\S]*?background: color-mix\(in srgb, var\(--menu-selection-color\) 22%, var\(--surface-elevated\)\);/,
    "the focused field deepens its own tint");
  assert.ok(!rule.includes("border: var(--hairline)"), "the box carries no border: in a flat panel a bordered box reads as a form field");
  assert.match(css, /\.sidebar-project-context-menu-filter:focus \{[\s\S]*?outline: 2px solid var\(--accent\);/,
    "the box shows the accent only while it has the caret");
});
test("a row's clear removes that branch's worktree, confirmed first, and both lists re-read after", () => {
  // The row's icon asks; the shared action hook owns the git call and the confirm.
  assert.match(chipSource, /onRequestRemove=\{actions\.requestRemove\}/, "the row's clear asks for the removal");
  assert.match(chipSource, /onConfirmRemove=\{\(removal\) => void actions\.remove\(cwd, removal\)\}/);
  // The git call is git's own worktree removal, never a directory delete.
  assert.match(worktreeLibSource, /\["worktree", "remove", \.\.\.\(force \? \["--force"\] : \[\]\), target\.path\]/,
    "`git worktree remove` is the mechanism");
  assert.match(worktreeLibSource, /throw new Error\("Cannot remove the main worktree"\)/,
    "and the repository's own folder is refused at the git boundary");
  // The first press is a question, not a discard: the dirty answer is what escalates.
  assert.match(hookSource, /removeProjectWorktree\(projectRoot, removal\.path, removal\.force\)/);
  assert.match(hookSource, /if \(result === "needs-force"\) \{[\s\S]*?setConfirmRemove\(\{ path: removal\.path, force: true \}\);/,
    "uncommitted changes are asked about again, with force, before anything goes");
  const removeBody = hookSource.slice(hookSource.indexOf("const remove = useCallback"), hookSource.indexOf("}, [busy, onWorktreeRemoved]);"));
  assert.match(removeBody, /if \(busy\) return;/, "one removal at a time");
  assert.match(removeBody, /\} catch \(e\) \{\s*setError\(message\(e\)\);/,
    "git's refusal — a folder in use, a folder not empty — is shown in the panel, not swallowed");
  // The confirm strip belongs to the row that asked.
  assert.match(pickerSource, /const removable = removableWorktreeForBranch\(row\);/);
  assert.match(pickerSource, /if \(removable && confirmRemove\?\.path === removable\) \{\s*return <div key=\{key\}>\{removalStrip\(\)\}<\/div>;/);
  // Afterwards both lists are re-read, from a folder that still exists: a folder git has
  // just deleted answers "not a git repository" with no worktrees at all, which is exactly
  // the answer that cannot name the main checkout the composer has to move to.
  const after = chipSource.match(/onWorktreeRemoved: async \(_root, path\) => \{[\s\S]*?\n    \},/);
  assert.ok(after, "the chip owns what the removal leaves behind");
  assert.match(after[0], /const standingHere = cwd === path;/);
  assert.match(after[0], /fetchProjectBranchMenu\(standingHere && known \? known\.projectRoot : cwd\)/);
  assert.match(after[0], /if \(fresh\.isGit\) setMenu\(fresh\);/, "a read that saw nothing does not empty the panel");
  assert.match(after[0], /onWorktreeRemoved\?\.\(path, standingHere \? main : null\);/, "and the composer leaves a folder that is gone");
  assert.match(hookSource, /invalidateProjectBranch\(removal\.path\);/, "the removed folder's branch cache is dropped");
});
