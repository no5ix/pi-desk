import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const chipSource = await readFile(new URL("./ComposerBranchMenu.tsx", import.meta.url), "utf8");
const hookSource = await readFile(new URL("../hooks/useProjectWorktreeActions.ts", import.meta.url), "utf8");
const shellSource = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const pickerSource = await readFile(new URL("./ProjectContextMenu.tsx", import.meta.url), "utf8");
const worktreeLibSource = await readFile(new URL("../lib/worktree.ts", import.meta.url), "utf8");
const routeSource = await readFile(new URL("../app/api/worktrees/route.ts", import.meta.url), "utf8");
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

test("the filter box is a glyph and a borderless field, in the fork's theme file", async () => {
  const css = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");
  const rule = (selector) => {
    const at = css.indexOf(selector);
    assert.ok(at >= 0, `${selector} is in the theme file`);
    return css.slice(at, css.indexOf("}", at));
  };
  const box = rule(".sidebar-project-context-menu-filter {");
  for (const declaration of [
    "border: 0;",
    "border-radius: var(--radius-sm);",
    "background: var(--composer-bg);",
    "flex: 0 1 80%;",
  ]) {
    assert.ok(box.includes(declaration), `the filter box keeps ${declaration}`);
  }
  assert.ok(!box.includes("box-shadow"), "the box carries no ring: its colour is what makes it a box");
  assert.ok(!box.includes("background: var(--bg-selected)"),
    "the field is not the ink gray the current-branch row paints behind itself: in that gray the box and the list's first row read as one block");
  assert.ok(!box.includes("background: color-mix(in srgb, var(--menu-selection-color)"),
    "the field wears the composer's surface, not the menu's selection blue: the box you type in is the same kind of box as the prompt");
  const field = rule(".sidebar-project-context-menu-filter-input {");
  for (const declaration of [
    "font-family: var(--font-mono);",
    "border: 0;",
    "background: transparent;",
  ]) {
    assert.ok(field.includes(declaration), `the input keeps ${declaration}`);
  }
  const icon = rule(".sidebar-project-context-menu-filter-icon {");
  assert.match(icon, /padding: 0 4px 0 calc\(\(var\(--menu-row-height\) - 24px\) \/ 2\);/,
    "the glyph's left inset is computed from the row's height, so it matches its top/bottom inset on every device: the fixed 5px matched only the 34px row, and a 44px coarse-pointer row put the glyph 10px from the top and 5px from the left");
  assert.match(css, /\.native-popover input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\):not\(\.sidebar-project-context-menu-filter-input\)/,
    "the popover's input wash skips this field: --surface-muted is a white wash on the panel's own white, which paints the box away");
  assert.match(css, /\.sidebar-project-context-menu-filter:focus-within \{[\s\S]*?outline: 2px solid var\(--accent\);/,
    "the box shows the accent only while it has the caret, and the ring is the box's, not the bare input's");
});
test("the filter's label is a glyph: the words are the accessible name, not the placeholder", () => {
  assert.ok(!/placeholder=\{t\("sidebar\.filterBranches"\)\}/.test(pickerSource),
    "the words left the box: the search glyph is the label, and it costs no width");
  assert.ok(/aria-label=\{t\("sidebar\.filterBranches"\)\}/.test(pickerSource), "the field is still named, in every language");
  assert.ok(/title=\{t\("sidebar\.filterBranchesTitle"\)\}/.test(pickerSource), "and it still says what typing does");
  assert.match(pickerSource, /className="sidebar-project-context-menu-filter-icon"[\s\S]{0,700}<path d="M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z"\s*\/>/,
    "the glyph is a real icon, not a character a font may not have");
});

test("a row's clear removes that branch's worktree, confirmed first, and both lists re-read after", () => {
  // The row's icon asks; the shared action hook owns the git call and the confirm.
  assert.match(chipSource, /onRequestRemove=\{actions\.requestRemove\}/, "the row's clear asks for the removal");
  // The confirm press removes through the hook — asked of the repository main checkout, not
  // of the folder the removal deletes (a folder git has just taken away answers "not a git
  // repository", which is the list the panel must not be reading after).
  assert.match(chipSource, /onConfirmRemove=\{\(removal\) => \{[\s\S]*?void actions\.remove\(menu\?\.projectRoot \?\? cwd, removal\);[\s\S]*?\}\}/,
    "the confirm press removes through the hook, asked of the folder that outlives the removal");
  // The git call is git's own worktree removal, never a directory delete.
  assert.match(worktreeLibSource, /\["worktree", "remove", \.\.\.\(force \? \["--force"\] : \[\]\), target\.path\]/,
    "`git worktree remove` is the mechanism");
  assert.match(worktreeLibSource, /throw new Error\("Cannot remove the main worktree"\)/,
    "and the repository's own folder is refused at the git boundary");
  // The first press is a question, not a discard: the dirty answer is what escalates.
  assert.match(hookSource, /removeProjectWorktree\(projectRoot, removal\.path, removal\.force\)/);
  assert.match(hookSource, /if \(result\.outcome === "needs-force"\) \{[\s\S]*?setConfirmRemove\(\{ \.\.\.removal, force: true \}\);/,
    "uncommitted changes are asked about again, with force, before anything goes: the whole removal is re-armed, the branch it carries included");
  const removeBody = hookSource.slice(hookSource.indexOf("const remove = useCallback"), hookSource.indexOf("}, [busy, onWorktreeRemoved]);"));
  assert.match(removeBody, /if \(busy\) return;/, "one removal at a time");
  assert.match(removeBody, /\} catch \(e\) \{\s*setError\(message\(e\)\);/,
    "git's refusal — a folder in use, a folder not empty — is shown in the panel, not swallowed");
  assert.match(removeBody, /const left = \[result\.trashError, result\.pruneError, branchNote\][\s\S]*?if \(left\.length\) setError\(left\.join\(" "\)\);/,
    "a folder the Trash would not take, or a prune that failed, is said in the panel — and git is never asked again for a worktree it has already deregistered");
  // The folder is part of the removal: git deletes it when it can, the route sends what is
  // left to the system Trash (the app's rule for every removed folder), and git's own
  // record of the checkout is pruned, so the next read of the branch picker and the
  // Worktrees list agrees with the disk.
  assert.match(worktreeLibSource, /export async function trashRemovedWorktreeFolder\(/);
  assert.match(worktreeLibSource, /const target = await moveFolderToTrash\(worktreePath, options\);/,
    "the leftover folder goes to the Trash, never erased");
  assert.match(worktreeLibSource, /export function trashableFolder\(path: string\): boolean/, "and a root or the home is never a trash target");
  assert.match(worktreeLibSource, /export async function pruneWorktrees\(cwd: string\)[\s\S]*?\["worktree", "prune"\]/,
    "`git worktree prune` is the mechanism");
  assert.match(routeSource, /await removeWorktree\(body\.cwd, body\.path, body\.force === true\);[\s\S]*?const trash = await trashRemovedWorktreeFolder\(body\.path\);[\s\S]*?await pruneWorktrees\(body\.cwd\);/,
    "the route removes the checkout, sends the folder to the Trash, then prunes git");
  assert.match(routeSource, /pruneError = errorMessage\(error\);/, "a prune that fails is reported, and never undoes the removal");
  // The row's removal slot is four states on one icon: trash, tick, question, disc. The
  // confirm strip that used to pop out of the row is gone from this component entirely.
  assert.ok(!pickerSource.includes("removalStrip"), "nothing pops out of the row: the component has no confirm strip");
  assert.match(pickerSource, /const asking = slot\.path !== null && confirmRemove\?\.path === slot\.path;/);
  assert.match(pickerSource, /if \(asking && worktreeBusy\) \{[\s\S]*?aria-busy="true"/, "the press lands as the turning, switched-off disc");
  assert.match(pickerSource, /if \(asking && confirmRemove\?\.force\) \{[\s\S]*?<QuestionIcon \/>/,
    "git's refusal — changes, submodules — is the question mark, in the same slot");
  assert.match(pickerSource, /if \(asking\) \{[\s\S]*?<CheckIcon \/>/, "the first press arms the tick");
  // The ask belongs to the row that asked: it names a path, and only that row's slot moves.
  assert.match(pickerSource, /const removable = removableWorktreeForBranch\(row\);/);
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

test("on a phone the panel is a sheet under the conversation header, not a box under the keyboard", async () => {
  // The report, from an iPhone: the new-worktree form opened over the composer, its field and its
  // Create row under the software keyboard — "on mobile devices, this panel should show up below
  // the conversation header, don't overlap with the keyboard below".
  const placementHookSource = await readFile(new URL("../hooks/useMenuPlacement.ts", import.meta.url), "utf8");
  const placementSource = await readFile(new URL("../lib/menu-placement.ts", import.meta.url), "utf8");

  // The chip asks for the pin twice: for the panel it places itself, and for the hook that
  // re-places the panel when the page changes (a branch list, then the form that raises the keyboard).
  assert.match(chipSource, /const side: MenuSide \| undefined = isMobile \? "above" : undefined;\n\s*const pinToTop = isMobile;/,
    "the phone's panel opens upward and pinned, in the same decision");
  assert.match(chipSource, /\{ gap: MENU_GAP, topLimit, side, pinToTop \}/,
    "the chip's own first-paint placement is the pinned one, so the first rectangle is the final one");
  assert.match(chipSource, /side=\{isMobile \? "above" : null\}\n\s*pinToTop=\{isMobile\}/,
    "and the panel is handed the same rule");

  // One implementation: the panel forwards to the hook, and the hook asks placement.
  assert.match(pickerSource, /pinToTop: pinToTop \?\? undefined,/, "the panel forwards the pin");
  assert.match(placementHookSource, /pinToTop: options\.pinToTop/, "the hook passes it to placement");
  assert.match(placementSource, /options\.pinToTop\s*\?\s*floor\s*:\s*Math\.max\(floor, Math\.min\(above, lowestTop\)\)/,
    "pinned, the panel's top edge is the chrome above it; unpinned, it is clamped into the visible box");

  // The keyboard rule reaches the form's own suggestions list too: it is `position: fixed` and was
  // placed by `window.innerHeight`, which an iOS keyboard leaves at the screen's full height.
  const comboboxSource = await readFile(new URL("./AppCombobox.tsx", import.meta.url), "utf8");
  assert.match(comboboxSource, /const box = visibleViewportBox\(\);/, "the suggestions read the visual viewport");
  assert.doesNotMatch(comboboxSource, /window\.innerHeight/,
    "and never the layout viewport, keyboard included (the phrase is kept out of this file's comments so the rule is enforceable)");
});
