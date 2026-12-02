// Deleting a dozen finished branches is a dozen row menus.
//
// Asked for: a delete plate in front of the branch search's `+`; press it and every branch
// row grows a checkbox in front of its branch icon, so many branches are picked at once. The
// plate stays the bin (press it again, or Escape, to leave the list); the batch's own presses
// live in the strip under the field — the check mark deletes the picked rows, the cross
// cancels — and the plate turns into the spinning arrow and answers nothing while git has the
// batch. When the last call answers, the picking list is closed and the plate is the bin
// again. And
// the Git view's bottom status row says what is happening the whole way: which branch git is
// deleting, how far the batch has come, and what git refused.
//
// Asserted on the source, the sheet, and the three locale packs, as the panel's other fixes
// are: what is cheap to prove here is the **shape** — the order of the two presses, the
// plate's faces, the rows that are not in the list, and the fact that no press runs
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

test("one plate, two faces: the bin and the spinning arrow", () => {
  assert.match(actions, /\{bulkRunning \? <BulkDeleteSpinIcon \/> : <TrashIcon \/>/,
    "the plate is the bin at rest and the turned arrow while git has the batch: it never becomes the check mark");
  assert.doesNotMatch(actions, /bulkMode \? <CheckIcon \/>/,
    "the delete's check mark lives in the strip, not on the plate");
  assert.match(actions, /active=\{bulkMode\}/, "the bin is lit while picking: the row's state is the list's state");
  assert.match(actions, /onClick=\{\(\) => \{\n\s*if \(bulkMode\) \{\n\s*leaveBulkDelete\(\);\n\s*return;\n\s*\}\n\s*setBulkMode\(true\);\n\s*\}\}/,
    "the plate's second press leaves the list, and deletes nothing");

  // The batch's strip carries the press that deletes: it cannot answer while the batch runs,
  // and cannot answer with nothing picked. The plate is the list's opener, so it goes quiet
  // only while git has the batch — leaving the picking list is always allowed.
  assert.match(actions, /disabled=\{bulkRunning \|\| \(!bulkMode && Boolean\(busy\)\)\}/,
    "the plate answers while picking, and goes quiet only while git has the batch");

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
  // Escape and the plate's own second press (and the strip's cross) are the ways out that are
  // not a delete: a reader who opened the bin by accident must be able to leave.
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
  assert.match(rowView, /label=\{bulkSelectable \? t\("git\.bulkDeletePick", \{ name: bulkPickLabel \}\) : bulkSkipTitle\}/,
    "the box names the ref it picks, and names the reason when it cannot be picked");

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
});

test("local branches, remote branches and tags are **one** batch", async () => {
  // Asked for in those words. One press, and each row carries the command that actually
  // removes it: `deleteBranch` for a local ref, `deleteRemoteBranch` for a remote-tracking
  // row, `deleteBranch` with force for a tag.
  const plan = slice(sidebar, "const bulkPlan = useMemo(() => {", "const leaveBulkDelete", "the plan");
  assert.match(plan, /command: "deleteBranch",/, "the local half");
  assert.match(plan, /for \(const row of remoteRows\) \{[\s\S]*command: "deleteRemoteBranch",[\s\S]*params: \{ remote, branch: row\.name \}/,
    "the remote half, by the pair the row's own ref names");
  assert.match(plan, /const remote = branchRemoteName\(row\.info\);/, "the remote comes from the ref, never assumed");
  assert.ok(
    plan.indexOf('command: "deleteBranch"') < plan.indexOf('command: "deleteRemoteBranch"'),
    "the network rows go last, so the fast local deletes are the first news the status row prints",
  );
  assert.match(bulkRun, /await gitCommand\(at, item\.command, item\.params\);/, "the loop runs each row's own command");

  // The remote row's box speaks the pair, not the short name a reader cannot match to a remote.
  const remoteSection = slice(sidebar, 'favorite={isFavorite("remote", item.row.name)}', "onOpen=", "the remote rows");
  assert.match(remoteSection, /bulkSelectable/, "a remote row is in the picking list");
  assert.doesNotMatch(remoteSection, /bulkSelectable=\{false\}/, "and no longer a box that answers nothing");
  assert.match(remoteSection, /bulkPickLabel=\{`\$\{branchRemoteName\(\(item\.row as GitBranchRow\)\.info\)\}\/\$\{item\.row\.name\}`\}/,
    "its box names `origin/feature`");
  assert.match(rowView, /t\("git\.bulkDeletePick", \{ name: bulkPickLabel \}\)/, "the row speaks the label it is given");

  // The server half: a command of its own, scoped, worded, and patient with the network.
  const server = await read("lib/git/commands.ts");
  assert.match(server, /deleteRemoteBranch: "branches",/, "it is a mutation with a refresh scope");
  assert.match(server, /async deleteRemoteBranch\(params, context\) \{[\s\S]*await context\.git\.deleteRemoteBranch\(`\$\{remote\}\/\$\{branch\}`\);/,
    "it deletes the remote half alone — no local `git branch -d` of the short name");
  assert.match(server, /assertRefName\(remote, "remote"\);/, "and the remote name is validated, so no option is smuggled");
  const labels = await read("lib/git/operation-labels.ts");
  assert.match(labels, /deleteRemoteBranch: \{\s*key: "git\.op\.deleteRemoteBranch",/, "it names itself for the status row");
  const api = await read("components/git/git-api.ts");
  assert.match(api, /const NETWORK_GIT_MUTATIONS = new Set\(\["deleteRemoteBranch"\]\);/, "a push gets the fetch's patience, not a 20s local-ref deadline");

  // The row menu's own Delete is fixed by the same command: asked of an `origin/topic` row it
  // used to run `git branch -d topic` and destroy a local branch the reader was not looking at.
  const menu = slice(sidebar, "const branchMenu = (row: GitBranchRow", "const tagMenu", "the branch menu");
  assert.match(menu, /label: row\.remote \? t\("git\.branchDeleteRemote"\) : t\("git\.branchDelete"\)/,
    "a remote row's menu says which one it deletes");
  assert.match(menu, /act\("deleteRemoteBranch", \{ remote: remoteName, branch: row\.name \}\)/,
    "and runs the remote command");
});

test("the batch states its force switch, per batch", () => {
  // git's `-d` refuses a branch with a commit its upstream has never seen, which is the
  // ordinary shape of a finished feature branch. The single-press row menu keeps the guard;
  // the picking list is a named, counted, deliberate batch, so it carries the switch — and
  // states it every time, because a force left on is the next batch destroying work.
  assert.match(sidebar, /const \[bulkForce, setBulkForce\] = useState\(false\);/, "off by default");
  const plan = slice(sidebar, "const bulkPlan = useMemo(() => {", "const leaveBulkDelete", "the plan");
  assert.match(plan, /params: \{ branch: branch\.name, force: bulkForce \}/, "the switch is the local delete's flag");
  assert.match(plan, /params: \{ branch: tag\.name, force: true \}/, "a tag is forced as the tag menu forces it");

  const strip = slice(sidebar, '{bulkMode ? (\n        <div className="git-bulk-strip">', "{branches.error", "the picking list's strip");
  assert.match(strip, /t\("git\.bulkDeletePicked", \{ count: bulkPlan\.length \}\)/, "the count the check mark is about");
  assert.match(strip, /label=\{t\("git\.bulkDeleteForce"\)\}[\s\S]*checked=\{bulkForce\}/, "and the switch itself");
  assert.match(strip, /title=\{t\("git\.bulkDeleteForceTitle"\)\}/, "with the sentence naming what it costs");
  // The strip ends with the batch's own two presses, after the switch: the check mark that
  // runs it and the cross that leaves the list with nothing deleted.
  assert.match(strip, /danger\n\s*disabled=\{bulkRunning \|\| bulkPlan\.length === 0\}\n\s*onClick=\{\(\) => void runBulkDelete\(\)\}\n\s*>\n\s*<CheckIcon \/>/,
    "the check mark in the strip runs the batch");
  assert.match(strip, /label=\{t\("git\.bulkDeleteCancel"\)\}\n\s*disabled=\{bulkRunning\}\n\s*onClick=\{leaveBulkDelete\}\n\s*>\n\s*<CrossIcon \/>/,
    "and the cross after it cancels the deletion");

  for (const [label, source] of [["leaving", sidebar.slice(sidebar.indexOf("const leaveBulkDelete"), sidebar.indexOf("const leaveBulkDelete") + 400)], ["the finished batch", bulkRun]]) {
    assert.match(source, /setBulkForce\(false\);/, `the switch is stated per batch (${label})`);
  }
  const reset = slice(sidebar, "setFilter(\"\");", "treeSeedStampRef.current = null;", "the switch reset");
  assert.match(reset, /setBulkForce\(false\);/, "and a repository switch states it again");

  assert.match(ruleBody(".git-bulk-strip"), /flex-wrap: wrap;/, "a long translation wraps under the count");
  // The strip closes with the Commits header's own rule: the panel's separator ink at the
  // file header's hairline, not a literal 1px and not the heavier --border.
  assert.match(ruleBody(".git-bulk-strip"), /border-bottom: var\(--hairline\) solid var\(--separator, var\(--border\)\);/,
    "the strip ends on the Commits head's bottom rule");
  assert.match(ruleBody(".git-bulk-count"), /color: var\(--accent\);/, "the number is the line's one accented thing");
});

test("the plan is the picked keys against the current answers", () => {
  const plan = slice(sidebar, "const bulkPlan = useMemo(() => {", "const leaveBulkDelete", "the plan");
  assert.match(plan, /if \(!bulkChecked\.has\(bulkBranchKey\(branch\.name\)\)\) continue;/,
    "only the picked rows");
  assert.match(plan, /if \(!bulkBranchSelectable\(branch\)\) continue;/,
    "only the deletable ones, re-tested against the read (a key whose ref is gone is dropped, never deleted)");
  assert.doesNotMatch(sidebar, /git\.bulkDeleteSkipRemote/,
    "the remote rows' \"not deletable\" words went with the rule they explained");
  assert.match(plan, /params: \{ branch: tag\.name, force: true \},\n\s*hint: \{ key: "git\.op\.deleteTag", params: \{ tag: tag\.name \} \}/,
    "a tag is deleted the way the tag menu deletes it, and the status row names it as a tag");
});

test("the bottom status row carries the whole batch", () => {
  // 1. Each branch names itself through the panel's operation host — the one funnel the
  // panel's rule allows, with the words from the operation table, never the plate's label.
  assert.match(bulkRun, /const operation = operations\.report\(describeGitOperation\(t, item\.command, item\.params, item\.hint\)\);/,
    "the running words come from the table, before the request, for whichever command the row carries");
  assert.match(bulkRun, /\} finally \{\n\s*operations\.settle\(operation\);\n\s*\}/,
    "and are settled in the `finally`: git's own words about a refusal end the row too");
  assert.match(sidebar, /import \{ describeGitOperation \} from "@\/lib\/git\/operation-labels";/,
    "the tree takes the words from the one table");

  // 2. The count and the summary ride up to the panel's row: that is the news the
  // per-command label cannot say.
  assert.match(bulkRun, /setBulkNotice\(\{ text: t\("git\.bulkDeleteRunning", \{ done: index \+ 1, total: items\.length \}\), tone: "info", ms: BULK_NOTICE_MS \}\);/,
    "the progress line follows every branch git answers");
  assert.match(bulkRun, /setBulkNotice\(refused > 0\n\s*\? \{ text: t\("git\.bulkDeletePartial", \{ deleted, failed: refused \}\), tone: "info", ms: BULK_NOTICE_MS \}\n\s*: \{ text: t\("git\.bulkDeleteDone", \{ count: deleted \}\), tone: "success", ms: BULK_SUCCESS_STATUS_MS \}\);/,
    "and the summary says what was deleted and what git refused");
  // A clean count is the row's **success** news for six seconds (2026-12, by request): the
  // check ahead of "4 branches have been deleted.", not the dim summary line, not a banner.
  assert.match(sidebar, /const BULK_SUCCESS_STATUS_MS = 6_000;/, "six seconds");
  assert.match(sidebar, /const timer = setTimeout\(\(\) => \{\n\s*setBulkNotice\(null\);\n\s*\}, bulkNotice\.ms\);/,
    "every sentence carries its own length, and the tree keeps the timer");
  const statusRow = slice(panel, '<div className="git-panel-status" role="status">', '{dialog?.kind === "blame"', "the status row");
  assert.match(statusRow, /\{branchNotice \? <BranchStatusItem message=\{branchNotice\} \/> : null\}/,
    "the row renders the tree's sentence in the tone the tree picked");
  assert.match(panel, /if \(message\.tone === "success"\) \{\n\s*return \(\n\s*<span className="git-status-success">\n\s*<GitSuccessIcon \/>/,
    "the success item is the check ahead of the count");
  assert.match(gitUi, /export function GitSuccessIcon\(\) \{[\s\S]*?<path d="M2\.8 8\.4l3\.7 3\.7 6\.7-8" \/>/,
    "the check is the panel's shared glyph");
  assert.match(ruleBody(".git-status-success"), /color: var\(--success\);/, "in the success ink");
  assert.match(sidebar, /useEffect\(\(\) => \{\n\s*onStatusNotice\?\.\(bulkNotice\);\n\s*\}, \[bulkNotice, onStatusNotice\]\);/,
    "the tree hands the sentence to the panel, it paints no status row of its own");

  // 3. The panel renders it in the row that is already a live region.
  const status = slice(panel, '<div className="git-panel-status" role="status">', "{dialog?.kind === \"blame\"", "the status row");
  assert.match(panel, /return <span className="git-status-item git-status-dim">\{message\.text\}<\/span>;/,
    "the batch's dim news is still in the status row, announced as it changes");
  assert.match(panel, /onStatusNotice=\{setBranchNotice\}/, "fed by the branch tree");
  assert.match(panel, /const \[branchNotice, setBranchNotice\] = useState<GitStatusMessage \| null>\(null\);/, "kept in the panel's own state, tone and length and all");

  // A tree that goes away (the tab moved) takes its sentence with it.
  assert.match(sidebar, /useEffect\(\(\) => \(\) => \{\n\s*onStatusNotice\?\.\(null\);\n\s*onStatusWarning\?\.\(null\);\n\s*\}, \[onStatusNotice, onStatusWarning\]\);/,
    "unmount clears both sentences, so the row cannot keep a finished batch's news forever");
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
  assert.match(bulkRun, /const at = target;[\s\S]*await gitCommand\(at, item\.command, item\.params\)/,
    "the target is taken at the press, so a repository switch mid-batch cannot point the rest at another repository");

  // A refusal is counted in the status row **and** named in the tree, in git's own words:
  // `Deleted 4 branches, 1 refused` without the sentence leaves the reader guessing which
  // pick survived and why a row is still on screen.
  assert.match(bulkRun, /\} catch \(deleteError\) \{[\s\S]*setBulkRefusal\(`\$\{item\.label\}: \$\{deleteError instanceof Error \? deleteError\.message : String\(deleteError\)\}`\);/,
    "the count says how many, the tree's line says why");
  // 4. The refusal itself is not a line in the tree (2026-12, by request): it rides the
  // panel's bottom status row, behind the warning triangle, for six seconds, then goes.
  assert.doesNotMatch(sidebar, /className="git-tree-notice is-warning"/,
    "the tree paints no refusal line of its own — one place says what a press refused");
  assert.match(sidebar, /useEffect\(\(\) => \{\n\s*onStatusWarning\?\.\(bulkRefusal\);\n\s*if \(!bulkRefusal\) return;\n\s*const timer = setTimeout\(\(\) => setBulkRefusal\(null\), BULK_REFUSAL_STATUS_MS\);\n\s*return \(\) => clearTimeout\(timer\);\n\s*\}, \[bulkRefusal, onStatusWarning\]\);/,
    "the sentence rides up to the panel and clears itself");
  assert.match(sidebar, /const BULK_REFUSAL_STATUS_MS = 6_000;/, "six seconds, the panel's measure for a sentence about one press");
  const statusRow = slice(panel, '<div className="git-panel-status" role="status">',
    '{dialog?.kind === "blame"', "the status row");
  assert.match(statusRow, /\{branchWarning \? \(\n\s*<span className="git-status-warning">\n\s*<GitWarningIcon \/>\n\s*<span className="git-status-item">\{branchWarning\}<\/span>\n\s*<\/span>\n\s*\) : null\}/,
    "the status row leads it with the warning triangle, git's words after it");
  assert.match(panel, /onStatusWarning=\{setBranchWarning\}/, "fed by the branch tree");
  assert.match(panel, /const \[branchWarning, setBranchWarning\] = useState<string \| null>\(null\);/, "kept in the panel's own state");
  assert.match(gitUi, /export function GitWarningIcon\(\) \{[\s\S]*?<path d="M8 2\.9 1\.9 13\.4h12\.2L8 2\.9Z" \/>/,
    "the triangle is the panel's shared glyph, in the row's 14px box");
  assert.match(ruleBody(".git-status-warning"), /color: var\(--warning\);/, "in the warning ink, the row's step for work git would not do");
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
    "git.bulkDeletePicked",
    "git.bulkDeleteForce",
    "git.bulkDeleteForceTitle",
    "git.bulkDeleteCancel",
    "git.bulkDeleteExit",
    "git.branchDeleteRemote",
    "git.op.deleteRemoteBranch",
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
  assert.match(css, /@media \(pointer: coarse\)[\s\S]*?\.git-panel \.git-bulk-check \.git-checkbox,[\s\S]{0,80}\{\s*width: 20px;\s*height: 20px;\s*\}/,
    "20px on a phone, in the list's rows and on the strip's switch, so a tap beside the box does not move the row's selection by accident");
  assert.match(ruleBody(".git-checkbox:disabled"), /cursor: default;/, "a box that answers nothing says so");
  assert.match(gitUi, /disabled\?: boolean;/, "the box takes the state (the checkbox had no disabled face before)");
});
