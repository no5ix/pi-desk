// Deleting a dozen finished branches is a dozen row menus.
//
// Asked for: a delete plate in front of the branch search's `+`; press it and the plate
// becomes a check mark while every branch row grows a checkbox in front of its branch icon,
// so many branches are picked at once; press the check mark and the picked rows are deleted
// — the plate turns into the spinning arrow and answers nothing while git has the batch, and
// when the last call answers the plate is the bin again and the picking list is closed. And
// the Git view's bottom status row says what is happening the whole way: which branch git is
// deleting, how far the batch has come, and what git refused.
//
// Asserted on the source, the sheet, and the three locale packs, as the panel's other fixes
// are: what is cheap to prove here is the **shape** — the order of the two presses, the
// plate's three faces, the rows that are not in the list, and the fact that no press runs
// without the status row naming it.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (rel) => readFile(new URL(`../../../${rel}`, import.meta.url), "utf8");

const sidebar = await read("components/git/branch/BranchSidebar.tsx");
const panel = await read("components/GitPanel.tsx");
const gitUi = await read("components/git/git-ui.tsx");
const css = await read("app/native-theme.css");
const locales = await read("lib/i18n/locale-plugins.ts");

/** The source between two markers, both required. */
function slice(source, start, end, label) {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `${label}: ${start} is there`);
  const to = source.indexOf(end, from);
  assert.ok(to > from, `${label}: ${end} follows it`);
  return source.slice(from, to);
}

/** One CSS rule body whose selector list names `selector` (comments in the selector text are stripped). */
function ruleBody(selector) {
  const bodies = [];
  for (const rule of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const head = rule[1].replace(/\/\*[\s\S]*?\*\//g, "");
    if (head.split(",").some((part) => part.trim() === selector)) bodies.push(rule[2]);
  }
  assert.ok(bodies.length, `the sheet styles ${selector}`);
  return bodies.join("\n");
}

/** The value of one message key in one locale pack. */
function message(key, locale) {
  const packStart = locales.indexOf(`"${locale}": {`);
  assert.ok(packStart >= 0, `the ${locale} pack`);
  const match = locales.slice(packStart).match(new RegExp(String.raw`"${key}": "([^"]*)"`, "s"));
  assert.ok(match, `${key} is in the ${locale} pack`);
  return match[1];
}

const actions = slice(
  sidebar,
  '<div className="git-search-row-actions">',
  '{/* No "read again" here.',
  "the search row's presses",
);
const rowView = slice(sidebar, "function BranchRowView({", "function BranchDialog({", "the branch row");
const bulkRun = slice(sidebar, "const runBulkDelete = async () => {", "\n  // The panel's status row is the panel's", "the batch");

test("the delete plate sits **in front of** the `add branch` +", () => {
  // By request: the bin leads the row's presses, so the destructive press is not the first
  // thing a hand reaches for next to the `+`.
  const bin = actions.indexOf('<GitIconButton\n            label={\n              bulkRunning');
  const plus = actions.indexOf('label={t("git.branchNew")}');
  assert.ok(bin > 0 && plus > bin, `the bulk plate is before the + (bin ${bin}, plus ${plus})`);
  assert.match(actions, /<TrashIcon \/>[\s\S]*?<\/GitIconButton>\s*<GitIconButton\s*label=\{t\("git\.branchNew"\)/,
    "the bin closes before the + opens, in the source order the row lays out in");
  assert.match(actions, /danger=\{!bulkMode\}/, "the bin wears the destructive ink, as the task card's Stop does");
});

test("one plate, three faces: bin, check mark, spinning arrow", () => {
  assert.match(actions, /\{bulkRunning \? <BulkDeleteSpinIcon \/> : bulkMode \? <CheckIcon \/> : <TrashIcon \/>/,
    "the plate is the bin at rest, the check mark while picking, the turned arrow while git has the batch");
  assert.match(actions, /active=\{bulkMode\}/, "the check mark is lit: the row's state is the list's state");

  // The press that deletes cannot answer while the batch runs, and cannot answer with
  // nothing picked: a disabled plate that stays the check mark says "waiting for a pick",
  // and a plate that turns says "git has it".
  assert.match(actions, /disabled=\{bulkRunning \|\| \(bulkMode \? bulkPlan\.length === 0 : Boolean\(busy\)\)\}/,
    "disabled while running, and while nothing is picked");

  // After the last git call the plate is the bin again, enabled, and the picking list is
  // closed — a picked set kept past a finished delete is a set of names that no longer exist.
  const settle = slice(bulkRun, "await gitCommand(at, \"refreshGitState\")", "setBulkNotice(refused > 0", "the batch's settle");
  assert.match(settle, /setBulkRunning\(false\);\s*setBulkMode\(false\);\s*setBulkChecked\(new Set\(\)\);/,
    "running off, list closed, picks cleared: the next press is asked for, never inherited");

  // The turning glyph is the panel's own spin rule, and the branches header is forbidden a
  // refresh *button* — so the glyph is named for the delete, never after the fetch's icon.
  assert.match(sidebar, /function BulkDeleteSpinIcon\(\) \{\n\s*return \(\n\s*<span className="git-panel-spin" aria-hidden="true">/,
    "the spinner is the panel's spin box, with the arrow inside it (an empty box animates nothing)");
  assert.doesNotMatch(sidebar, /RefreshIcon/, "no fetch glyph in the branches header, running included");
  assert.match(css, /\.git-panel-spin \{[^}]*animation:\s*spin 0\.8s linear infinite;/, "and the class turns");
});

test("the plate leaves the picking list without a destructive press", () => {
  // Escape is the only way out that is not the check mark, and a reader who opened the bin
  // by accident must be able to leave without pressing a delete.
  const root = slice(sidebar, 'className={`git-branch-sidebar', "The header *is* the search", "the tree's root");
  assert.match(root, /if \(event\.key === "Escape" && bulkMode\) \{[\s\S]*leaveBulkDelete\(\);/, "Escape leaves");
  assert.match(sidebar, /const leaveBulkDelete = \(\) => \{\n\s*setBulkMode\(false\);\n\s*setBulkChecked\(new Set\(\)\);/,
    "and leaving clears the picks, so re-entering starts from an empty list");
});

test("the picked rows grow a checkbox **before** the branch icon", () => {
  // In the row: box, then the branch glyph, then the name. The box is mounted only in the
  // picking list, because an empty span in a `gap: 5px` row is 5px of air on every row.
  const check = rowView.indexOf("git-bulk-check");
  const mark = rowView.indexOf("sidebar-project-context-menu-branch-mark");
  assert.ok(check > 0 && mark > check, `the box precedes the branch icon (box ${check}, mark ${mark})`);
  assert.match(rowView, /\{bulkMode \? \(\n\s*<span className="git-bulk-check">\n\s*<GitCheckbox/,
    "the box is the picking list's, not always there");
  assert.match(rowView, /label=\{bulkSelectable \? t\("git\.bulkDeletePick", \{ name: row\.name \}\) : bulkSkipTitle\}/,
    "the box names the branch it picks, and names the reason when it cannot be picked");

  // A row in the list is a box, not the log's filter: a press that also moved the log under
  // the reader's hand is two news at once.
  assert.match(rowView, /onClick=\{\(\) => \{\n\s*if \(bulkMode && bulkSelectable\) \{\n\s*pickThisRow\(\);/,
    "the row press picks while the list is open");

  // The tag rows are in the list too (a tag is deleted through `deleteBranch`, as its menu says).
  const tagRow = slice(sidebar, "{filteredTags.map((tag) => (", "</div>\n            ))}", "the tag rows");
  assert.ok(tagRow.indexOf("git-bulk-check") < tagRow.indexOf('className="git-branch-mark"'), "the tag box leads its tag icon");
  assert.match(tagRow, /toggleBulk\(bulkTagKey\(tag\.name\), !bulkChecked\.has\(bulkTagKey\(tag\.name\)\)\)/,
    "and its press picks the tag");

  // The star and the row's `⋮` are presses; in the picking list they come off, in CSS that
  // also takes them out of the tab order.
  assert.match(ruleBody(".git-branch-sidebar.is-bulk .git-branch-star"), /display: none;/,
    "the row's other presses are gone while picking, and out of the tab order with them");
  assert.match(ruleBody(".git-branch-sidebar.is-bulk .git-branch-row .git-row-menu-button"), /display: none;/,
    "the row's menu plate goes with the star");
  assert.match(ruleBody(".git-branch-row.is-bulk.is-checked"), /background: var\(--bg-selected\);/,
    "a picked row is lit, so the list shows what the check mark is about to delete");
});

test("the rows git cannot delete are not in the list", () => {
  // The current branch and a branch checked out in another worktree: git refuses both, and a
  // box that answers "no" when pressed is worse than a box that shows the reason.
  assert.match(sidebar, /const bulkBranchSelectable = \(info: import\("@\/lib\/git\/types"\)\.BranchInfo\) =>\n\s*!info\.isCurrent && !info\.checkedOutWorktreePath;/,
    "the rule is one function, named");
  assert.match(sidebar, /info\.isCurrent \? t\("git\.bulkDeleteSkipCurrent"\) : info\.checkedOutWorktreePath \? t\("git\.bulkDeleteSkipWorktree"\) : ""/,
    "and each refusal has its own sentence, in the box's tip");
  assert.match(rowView, /disabled=\{!bulkSelectable \|\| busy\}/, "the box that cannot answer is disabled");
  assert.match(ruleBody(".git-branch-row.is-bulk.is-unselectable"), /opacity: 0\.6;/, "and reads as not offered");

  // The remote-tracking rows are not in the bulk list at all. Their name in git's mouth is the
  // short one (`remote-rows.ts`), so a batch of `git branch -d` asked of `origin/feature`
  // deletes a **local** branch of that name, and a network delete is far too destructive to
  // hide inside a multi-select. The row's own menu is where a remote is deleted.
  const remoteSection = slice(sidebar, 'favorite={isFavorite("remote", item.row.name)}', "onOpen=", "the remote rows");
  assert.match(remoteSection, /bulkSelectable=\{false\}/, "a remote row's box never answers");
  assert.match(remoteSection, /bulkSkipTitle=\{t\("git\.bulkDeleteSkipRemote"\)\}/,
    "and the box that cannot answer names the reason, so it is not an unlabelled dead control");
  assert.match(sidebar, /if \(branch\.isRemote\) continue;/, "and the plan never takes a remote ref");
});

test("the plan is the picked keys against the current answers", () => {
  const plan = slice(sidebar, "const bulkPlan = useMemo(() => {", "const leaveBulkDelete", "the plan");
  assert.match(plan, /if \(!bulkChecked\.has\(bulkBranchKey\(branch\.name\)\)\) continue;/,
    "only the picked rows");
  assert.match(plan, /if \(!bulkBranchSelectable\(branch\)\) continue;/,
    "only the deletable ones, re-tested against the read (a key whose ref is gone is dropped, never deleted)");
  assert.match(plan, /params: \{ branch: tag\.name, force: true \},\n\s*hint: \{ key: "git\.op\.deleteTag", params: \{ tag: tag\.name \} \}/,
    "a tag is deleted the way the tag menu deletes it, and the status row names it as a tag");
});

test("the bottom status row carries the whole batch", () => {
  // 1. Each branch names itself through the panel's operation host — the one funnel the
  // panel's rule allows, with the words from the operation table, never the plate's label.
  assert.match(bulkRun, /const operation = operations\.report\(describeGitOperation\(t, "deleteBranch", item\.params, item\.hint\)\);/,
    "the running words come from the table, before the request");
  assert.match(bulkRun, /\} finally \{\n\s*operations\.settle\(operation\);\n\s*\}/,
    "and are settled in the `finally`: git's own words about a refusal end the row too");
  assert.match(sidebar, /import \{ describeGitOperation \} from "@\/lib\/git\/operation-labels";/,
    "the tree takes the words from the one table");

  // 2. The count and the summary ride up to the panel's row: that is the news the
  // per-command label cannot say.
  assert.match(bulkRun, /setBulkNotice\(t\("git\.bulkDeleteRunning", \{ done: index \+ 1, total: items\.length \}\)\);/,
    "the progress line follows every branch git answers");
  assert.match(bulkRun, /setBulkNotice\(refused > 0\n\s*\? t\("git\.bulkDeletePartial", \{ deleted, failed: refused \}\)\n\s*: t\("git\.bulkDeleteDone", \{ count: deleted \}\)\);/,
    "and the summary says what was deleted and what git refused");
  assert.match(sidebar, /useEffect\(\(\) => \{\n\s*onStatusNotice\?\.\(bulkNotice\);\n\s*\}, \[bulkNotice, onStatusNotice\]\);/,
    "the tree hands the sentence to the panel, it paints no status row of its own");

  // 3. The panel renders it in the row that is already a live region.
  const status = slice(panel, '<div className="git-panel-status" role="status">', "{dialog?.kind === \"blame\"", "the status row");
  assert.match(status, /\{branchNotice \? <span className="git-status-item git-status-dim">\{branchNotice\}<\/span> : null\}/,
    "the batch's sentence is in the status row, announced as it changes");
  assert.match(panel, /onStatusNotice=\{setBranchNotice\}/, "fed by the branch tree");
  assert.match(panel, /const \[branchNotice, setBranchNotice\] = useState<string \| null>\(null\);/, "kept in the panel's own state");

  // A tree that goes away (the tab moved) takes its sentence with it.
  assert.match(sidebar, /useEffect\(\(\) => \(\) => onStatusNotice\?\.\(null\), \[onStatusNotice\]\);/,
    "unmount clears the notice, so the row cannot keep a finished batch's news forever");
});

test("the batch is sequential, and one refresh for the whole batch", () => {
  assert.match(bulkRun, /for \(let index = 0; index < items\.length; index \+= 1\) \{/,
    "one git call at a time, so the status row names one branch at a time");
  assert.match(bulkRun, /\} catch \(deleteError\) \{\n\s*refused \+= 1;/,
    "git's refusal (not fully merged) is counted and the batch goes on: a run that died on the first unmerged branch would leave the rest picked with no explanation");
  const loop = slice(bulkRun, "for (let index = 0;", "await gitCommand(at, \"refreshGitState\")", "the loop");
  assert.doesNotMatch(loop, /refreshAll\(\)/, "no re-read per branch: five deletes are one changed tree");
  assert.match(bulkRun, /await gitCommand\(at, "refreshGitState"\)\.catch\(\(\) => null\);\n\s*refreshAll\(\);\n\s*onChanged\(\);/,
    "one refresh, in the same shape as a single press's");
  assert.match(bulkRun, /const at = target;[\s\S]*await gitCommand\(at, "deleteBranch", item\.params\)/,
    "the target is taken at the press, so a repository switch mid-batch cannot point the rest at another repository");

  // A refusal is counted in the status row **and** named in the tree, in git's own words:
  // `Deleted 4 branches, 1 refused` without the sentence leaves the reader guessing which
  // pick survived and why a row is still on screen.
  assert.match(bulkRun, /\} catch \(deleteError\) \{[\s\S]*setBulkRefusal\(`\$\{item\.label\}: \$\{deleteError instanceof Error \? deleteError\.message : String\(deleteError\)\}`\);/,
    "the count says how many, the tree's line says why");
  assert.match(sidebar, /<div className="git-tree-notice" role="status" aria-live="polite">\{bulkRefusal\}<\/div>/,
    "and the sentence is announced, in the tree, under the rows it is about");
  assert.match(ruleBody(".git-tree-notice"), /color: var\(--text-muted\);/, "on the tree's one muted line, not a banner");
});

test("a repository switch drops the picked set", () => {
  // The keys are names, and the next repository has its own: a check mark left from another
  // project would delete this project's branch of that name.
  const reset = slice(sidebar, "setFilter(\"\");", "treeSeedStampRef.current = null;", "the switch reset");
  assert.match(reset, /setBulkMode\(false\);\n\s*setBulkChecked\(new Set\(\)\);/, "the list closes and the picks go");
});

test("the words are written in all three languages, with the same holes", () => {
  const keys = [
    "git.bulkDeleteStart",
    "git.bulkDeleteModeTitle",
    "git.bulkDeleteConfirm",
    "git.bulkDeleteNone",
    "git.bulkDeleteRunning",
    "git.bulkDeleteDone",
    "git.bulkDeletePartial",
    "git.bulkDeletePick",
    "git.bulkDeleteSkipCurrent",
    "git.bulkDeleteSkipWorktree",
    "git.bulkDeleteSkipRemote",
  ];
  const holes = (value) => [...value.matchAll(/\{([\w.-]+)\}/g)].map((match) => match[1]).sort().join(",");
  for (const key of keys) {
    const en = message(key, "en");
    for (const locale of ["zh-CN", "zh-TW"]) {
      const value = message(key, locale);
      assert.notEqual(value, en, `${key} is translated in ${locale}, not copied`);
      assert.equal(holes(value), holes(en), `${key} interpolates the same fields in ${locale}`);
    }
  }
  assert.equal(holes(message("git.bulkDeleteRunning", "en")), "done,total", "the progress line counts");
  assert.equal(holes(message("git.bulkDeletePartial", "en")), "deleted,failed", "the summary counts both sides");
});

test("the box is a target on a finger, like the row's other presses", () => {
  assert.match(css, /@media \(pointer: coarse\)[\s\S]*?\.git-panel \.git-bulk-check \.git-checkbox \{\s*width: 20px;\s*height: 20px;\s*\}/,
    "20px on a phone, so a tap beside the box does not move the row's selection by accident");
  assert.match(ruleBody(".git-checkbox:disabled"), /cursor: default;/, "a box that answers nothing says so");
  assert.match(gitUi, /disabled\?: boolean;/, "the box takes the state (the checkbox had no disabled face before)");
});
