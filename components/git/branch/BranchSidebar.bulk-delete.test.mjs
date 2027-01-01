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
  assert.match(rowView, /label=\{bulkSelectable \? bulkPickTitle : bulkSkipTitle\}/,
    "the box names the ref it picks (and the checkout it takes), and names the reason when it cannot be picked");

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

test("only the rows that cannot go are out of the list", () => {
  // The branch this checkout stands on, and a branch the project's **main** checkout holds:
  // the main checkout is the project's own folder and nothing in the app removes it, so the
  // branch behind it cannot be deleted either. A box that answers "no" when pressed is worse
  // than a box that shows the reason, so each refusal has its own sentence in the tip.
  assert.match(sidebar, /const bulkBranchSelectable = \(info: import\("@\/lib\/git\/types"\)\.BranchInfo\) =>\n\s*!info\.isCurrent && !info\.checkedOutWorktreeIsMain;/,
    "the rule is one function, named");
  assert.match(sidebar, /info\.isCurrent\n\s*\? t\("git\.bulkDeleteSkipCurrent"\)\n\s*: info\.checkedOutWorktreeIsMain\n\s*\? t\("git\.bulkDeleteSkipMainWorktree"\)\n\s*: ""/,
    "and each refusal has its own sentence, in the box's tip");
  assert.doesNotMatch(sidebar, /git\.bulkDeleteSkipWorktree/,
    "the box that refused a linked worktree's branch is gone: that pair is picked now");
  assert.match(rowView, /disabled=\{!bulkSelectable \|\| busy\}/, "the box that cannot answer is disabled");
  assert.match(ruleBody(".git-branch-row.is-bulk.is-unselectable"), /opacity: 0\.6;/, "and reads as not offered");
});

test("a branch checked out in a linked worktree is picked, and its checkout goes with it", () => {
  // By request: the multi-delete is how a finished stack of worktrees gets cleaned up, and the
  // branch a linked checkout holds used to be refused by a box that answered nothing. git will
  // not delete a branch a standing checkout holds, so picking that branch **means** removing
  // the worktree: the box says so, the plan carries the path, and the batch takes the checkout
  // through the app's own removal (deregister, Trash, prune) before it asks git for the branch.
  const plan = slice(sidebar, "const bulkPlan = useMemo(() => {", "const leaveBulkDelete", "the plan");
  assert.match(plan, /\.\.\.\(branch\.checkedOutWorktreePath \? \{ worktreePath: branch\.checkedOutWorktreePath \} : \{\}\),/,
    "the picked row carries the checkout that holds it");
  assert.match(sidebar, /interface BulkDeleteItem \{[\s\S]*?worktreePath\?: string;/,
    "and the plan's row names the field, with the reason it exists");

  // The removal is one step of the row, in front of the delete, and it is the app's removal —
  // the call that deregisters the checkout, moves its folder to the system Trash, and prunes
  // git's record — never a bare `git worktree remove`.
  const loop = slice(bulkRun, "for (let index = 0;", "await gitCommand(at, \"refreshGitState\")", "the loop");
  assert.match(loop, /if \(item\.worktreePath\) \{[\s\S]*?await removeProjectWorktree\(at\.cwd, item\.worktreePath, bulkForce\);/,
    "the checkout goes first, under the batch's own force switch");
  assert.ok(loop.indexOf("removeProjectWorktree") < loop.indexOf("await gitCommand(at, item.command, params)"),
    "checkout first, then the branch: git refuses a branch a standing checkout holds");
  assert.match(sidebar, /import \{ filterBranchRows, removeProjectWorktree \} from "\.\.\/\.\.\/ProjectContextMenu";/,
    "the app's one worktree removal, the same call the project menu uses");
  assert.match(loop, /key: "git\.op\.removeWorktree",\n\s*params: \{ branch: item\.label, folder: worktreeFolderName\(item\.worktreePath\) \},/,
    "the removal names itself in the status row, through the one operation table");
  assert.match(loop, /if \(removed\.outcome === "needs-force"\) \{[\s\S]*?refusal = `\$\{item\.label\}: \$\{t\("git\.bulkDeleteWorktreeDirty"\)\}`;/,
    "a dirty checkout is one refusal, in the strip's words, and the batch goes on");
  assert.match(loop, /if \(!refusal\) \{[\s\S]*?const operation = operations\.report\(/,
    "a row whose checkout would not move does not also report a branch git refused: one row, one news");
  assert.match(loop, /const left = removed\.trashError \?\? removed\.pruneError;[\s\S]*?setBulkRefusal\(`\$\{item\.label\}: \$\{left\}`\);/,
    "a folder the Trash would not take, or a record git kept, is said and never retried against git");
  assert.match(loop, /invalidateProjectBranch\(item\.worktreePath\);/,
    "the removed checkout's cached branch goes with it, as the project menu's removal does");

  // The box's tip promises the pair, in the folder's name: a tooltip has no room for a
  // 90-character absolute path, and the folder's name is what the switcher shows.
  assert.match(rowView, /t\("git\.bulkDeletePickWorktree", \{ name: bulkPickLabel, folder: worktreeFolderName\(info\.checkedOutWorktreePath \?\? ""\) \}\)/,
    "the tip names the branch and the worktree folder it takes with it");
  assert.match(sidebar, /function worktreeFolderName\(path: string\): string \{/,
    "one folder-name helper for the whole tree");

  // The count says both halves went.
  assert.match(bulkRun, /worktreesRemoved > 0\n\s*\? \{ text: t\("git\.bulkDeleteDoneWorktrees", \{ count: deleted, worktrees: worktreesRemoved \}\), tone: "success", ms: BULK_SUCCESS_STATUS_MS \}/,
    "the summary counts the worktrees too, so the news matches what the press removed");
});

test("a picked worktree row's delete **completes** the pair, and names the half that is left", async () => {
  // What the reader met: the folder went to the Trash, the branch stayed, and the row quoted
  // git's "not fully merged". That guard compares the ref against **this** checkout's HEAD, and
  // for a branch whose only standing checkout the press itself removed, HEAD is some unrelated
  // branch — so the ordinary finished feature branch was refused, and the sentence said nothing
  // about the folder that was already gone. The row carries the fact to the server, and the
  // server finishes the pair when the tip provably lives elsewhere.
  const loop = slice(bulkRun, "for (let index = 0;", "await gitCommand(at, \"refreshGitState\")", "the loop");
  assert.match(loop, /let checkoutRemoved: string \| null = null;/, "the row remembers the checkout its own press removed");
  assert.match(loop, /checkoutRemoved = item\.worktreePath;/, "it is remembered per row, never as a batch-wide flag");
  assert.match(loop, /const params = \{\n\s*\.\.\.\(checkoutRemoved \? \{ \.\.\.item\.params, worktreeRemoved: true \} : item\.params\),\n\s*skipFetch: true,\n\s*\};/,
    "the delete is asked with the fact, so the pair completes instead of half-deleting (and the batch's row skips its own fetch)");
  assert.match(loop, /deleteError\.code === BranchShiftErrorCode\.BRANCH_WORKTREE_UNMERGED\n\s*\? t\("git\.bulkDeleteWorktreeUnmerged", \{ folder: worktreeFolderName\(checkoutRemoved\) \}\)/,
    "the refusal names the folder that is gone, the branch that is not, and the switch that answers it");

  // The server half: the flag is a boolean the app states about its own press, the escalation is
  // gated on git's own reachability answers, and a tip that lives on no other ref is a refusal —
  // never a silent -D of somebody's work.
  const commands = await read("lib/git/commands.ts");
  assert.match(commands, /worktreeRemoved: optionalBoolean\(params, "worktreeRemoved"\),/,
    "the flag is read as a boolean, never as a string that reaches git");
  const service = await read("lib/git/git-service.ts");
  assert.match(service, /async deleteBranch\(\n\s*branchName: string,\n\s*force = false,\n\s*options: \{ worktreeRemoved\?: boolean \} = \{\},/,
    "the delete knows the case it is answering");
  assert.match(service, /if \(options\.worktreeRemoved && \(await this\.isTipHeldElsewhere\(branchName\)\)\) \{[\s\S]*?await this\.execGit\(\["branch", "-D", branchName\]\);/,
    "the pair completes only when the tip is provably reachable elsewhere");
  assert.match(service, /BranchShiftErrorCode\.BRANCH_WORKTREE_UNMERGED/, "a tip on no other ref is refused under a code of its own");
  assert.match(service, /\.execGit\(\["branch", \.\.\.args, "--contains", branchName\]\)/,
    "the test is git's own --contains: merged into its upstream, on a remote-tracking ref, or on another local branch");
  assert.match(service, /"merge-base", "--is-ancestor"/, "and reachability is git's answer, never a parse of a log");

  // The row menu presses the same pair: the bulk box promises it, and a menu whose Delete can
  // only ever fail on that row is a menu that says "Delete" about a press git refuses by rule.
  const menu = slice(sidebar, "const branchMenu = (row: GitBranchRow", "const tagMenu", "the branch menu");
  assert.match(menu, /worktreeHeld\(row\.info\)\n\s*\? deleteWorktreeBranch\(row\.info\)\n\s*: act\("deleteBranch", \{ branch: row\.name, force: false \}\)/,
    "a linked checkout's row removes the checkout, then deletes the branch");
  assert.match(menu, /t\("git\.branchDeleteWorktreeTitle", \{/, "and the menu row says the press takes the folder with it");
  const pair = slice(sidebar, "const deleteWorktreeBranch = async", "`AI Merge`: git's own merge first", "the menu's pair press");
  assert.match(pair, /await removeProjectWorktree\(target\.cwd, checkout, false\);/,
    "the app's own removal (deregister, Trash, prune), never a bare `git worktree remove`");
  assert.match(pair, /removed\.outcome === "needs-force"[\s\S]*?t\("git\.branchDeleteWorktreeDirty", \{ folder \}\)/,
    "a checkout git will not move without force is one sentence naming the dead end, and nothing is deleted");
  assert.match(pair, /await act\("deleteBranch", \{ branch: info\.name, force: false, worktreeRemoved: true \}\);/,
    "the branch is then asked exactly the way the batch asks it");
  assert.match(pair, /invalidateProjectBranch\(checkout\);/, "the removed checkout's cached branch goes with it");
});

test("local branches, remote branches and tags are **one** batch", async () => {
  // Asked for in those words. One press, and each row carries the command that actually
  // removes it: `deleteBranch` for a local ref, `deleteRemoteBranch` for a remote-tracking
  // row, `deleteBranch` with force for a tag.
  const plan = slice(sidebar, "const bulkPlan = useMemo(() => {", "const leaveBulkDelete", "the plan");
  assert.match(plan, /command: "deleteBranch",/, "the local half");
  assert.match(plan, /for \(const row of remoteRows\) \{[\s\S]*command: "deleteRemoteBranch",[\s\S]*params: \{ remote, branch: row\.name \},/,
    "the remote half, by the pair the row's own ref names");
  assert.match(plan, /const remote = branchRemoteName\(row\.info\);/, "the remote comes from the ref, never assumed");
  assert.ok(
    plan.indexOf('command: "deleteBranch"') < plan.indexOf('command: "deleteRemoteBranch"'),
    "the network rows go last, so the fast local deletes are the first news the status row prints",
  );
  assert.match(bulkRun, /await gitCommand\(at, item\.command, params\);/, "the loop runs each row's own command");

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
  assert.match(server, /async deleteRemoteBranch\(_params, _context\) \{[\s\S]*?GIT_POLICY_BLOCKED[\s\S]*?Deleting remote branches is blocked by the Git safety policy\./, "remote deletion is refused by policy, not performed");
  assert.match(server, /assertRefName\(remote, "remote"\);/, "and the remote name is validated, so no option is smuggled");
  const labels = await read("lib/git/operation-labels.ts");
  assert.match(labels, /deleteRemoteBranch: \{\s*key: "git\.op\.deleteRemoteBranch",/, "it names itself for the status row");
  const api = await read("components/git/git-api.ts");
  assert.match(api, /const NETWORK_GIT_MUTATIONS = new Set\(\["deleteRemoteBranch", "deleteBranch", "resetToCommit"\]\);/,
    "a push, and the two deletes and the reset that end by fetching the remotes, get the fetch's patience, not a 20s local-ref deadline");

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

  const strip = slice(sidebar, '{bulkMode ? (\n        <div className="git-bulk-strip">', "{/* A read git refused is not a line in the tree", "the picking list's strip");
  // The "N selected" line is gone (2026-12, by request): mounted the moment the bin opens, it read
  // "0 selected" at the reader who has picked nothing, and the number it counted is on the check
  // mark's own label at the press that is about to delete them.
  assert.doesNotMatch(strip, /git\.bulkDeletePicked/, "the strip prints no picked count");
  assert.match(strip, /<div className="git-bulk-strip">\n\s*<label className="git-check-row git-bulk-switch">[\s\S]*?t\("git\.bulkDeleteForce"\)/,
    "the strip opens on the Force switch, not on a count of a batch that has nothing in it yet");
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

  assert.match(ruleBody(".git-bulk-strip"), /flex-wrap: wrap;/, "a long translation wraps under the switches");
  // The strip closes with the Commits header's own rule: the panel's separator ink at the
  // file header's hairline, not a literal 1px and not the heavier --border.
  assert.match(ruleBody(".git-bulk-strip"), /border-bottom: var\(--hairline\) solid var\(--separator, var\(--border\)\);/,
    "the strip ends on the Commits head's bottom rule");
  assert.match(ruleBody(".git-bulk-strip"), /justify-content: center;/,
    "the switches and the two presses are centred in the column, not docked to its left edge");
  assert.doesNotMatch(css, /\.git-bulk-count\b/, "and the count's own class went with the count it styled");
});

test("Both couples a branch's two rows, one press per name", () => {
  // A finished feature branch is two rows of this tree: the local branch and its remote row,
  // under a section that starts folded. Asked for (2026-12): a `Both` box after `Force` that
  // makes one box answer both halves, in both directions, and takes both back on the uncheck.
  assert.match(sidebar, /const \[bulkBoth, setBulkBoth\] = useState\(false\);/, "off by default");
  const strip = slice(sidebar, '{bulkMode ? (\n        <div className="git-bulk-strip">', "{/* A read git refused is not a line in the tree", "the picking list's strip");
  assert.ok(strip.indexOf("git.bulkDeleteForce") < strip.indexOf("git.bulkDeleteBoth"), "Both sits after Force");
  assert.match(strip, /label=\{t\("git\.bulkDeleteBoth"\)\}[\s\S]*checked=\{bulkBoth\}/, "and the box is the switch itself");
  assert.match(strip, /title=\{t\("git\.bulkDeleteBothTitle"\)\}/, "with the sentence naming what it couples");
  assert.match(ruleBody(".git-bulk-switch"), /min-width: 0;/, "both switches' words shrink before their boxes do");

  // The coupling is a key's partner set, derived from the rows the tree paints: a local name
  // answers every remote row of that name (two remotes are two boxes), and a remote row
  // answers its local one — only when that row can be picked at all, because the plan drops
  // the checked-out branch and the main checkout's, and a box checked for a dropped row lies.
  const links = slice(sidebar, "const bulkLinkedKeys = (key: string)", "const toggleBulk", "the partner set");
  assert.match(links, /if \(!bulkBoth\) return \[key\];/, "off, a box answers only itself");
  assert.match(links, /return \[key, \.\.\.\(bulkRemoteKeysByBranch\.get\(name\) \?\? \[\]\)\];/, "local A checks every remote A");
  assert.match(links, /return local && bulkBranchSelectable\(local\) \? \[key, bulkBranchKey\(name\)\] : \[key\];/,
    "remote A checks its local A, and only a row the batch can delete");
  const toggle = slice(sidebar, "const toggleBulk = (key: string", "// `getBranches` answers the local branches", "a box's press");
  assert.match(toggle, /for \(const link of bulkLinkedKeys\(key\)\)/, "one press answers the box and its partners");
  assert.match(toggle, /if \(next\.has\(link\) === checked\) continue;/, "unchecking takes the partners back with it");

  for (const [label, source] of [["leaving", sidebar.slice(sidebar.indexOf("const leaveBulkDelete"), sidebar.indexOf("const leaveBulkDelete") + 600)], ["the finished batch", bulkRun]]) {
    assert.match(source, /setBulkBoth\(false\);/, `the coupling is stated per batch (${label})`);
  }
  const reset = slice(sidebar, "setFilter(\"\");", "treeSeedStampRef.current = null;", "the switch reset");
  assert.match(reset, /setBulkBoth\(false\);/, "and a repository switch states it again");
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
  assert.match(bulkRun, /const operation = operations\.report\(describeGitOperation\(t, item\.command, params, item\.hint\)\);/,
    "the running words come from the table, before the request, for whichever command the row carries");
  assert.match(bulkRun, /\} finally \{\n\s*operations\.settle\(operation\);\n\s*\}/,
    "and are settled in the `finally`: git's own words about a refusal end the row too");
  assert.match(sidebar, /import \{ describeGitOperation \} from "@\/lib\/git\/operation-labels";/,
    "the tree takes the words from the one table");

  // 2. The count and the summary ride up to the panel's row: that is the news the
  // per-command label cannot say.
  assert.match(bulkRun, /setBulkNotice\(\{ text: t\("git\.bulkDeleteRunning", \{ done: index \+ 1, total: items\.length \}\), tone: "info", ms: BULK_NOTICE_MS \}\);/,
    "the progress line follows every branch git answers");
  assert.match(bulkRun, /setBulkNotice\(refused > 0\n\s*\? \{ text: t\("git\.bulkDeletePartial", \{ deleted, failed: refused \}\), tone: "info", ms: BULK_NOTICE_MS \}\n\s*: worktreesRemoved > 0\n\s*\? \{ text: t\("git\.bulkDeleteDoneWorktrees", \{ count: deleted, worktrees: worktreesRemoved \}\), tone: "success", ms: BULK_SUCCESS_STATUS_MS \}\n\s*: \{ text: t\("git\.bulkDeleteDone", \{ count: deleted \}\), tone: "success", ms: BULK_SUCCESS_STATUS_MS \}\);/,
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
  slice(panel, '<div className="git-panel-status" role="status">', "{dialog?.kind === \"blame\"", "the status row");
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
  assert.match(bulkRun, /\} catch \(deleteError\) \{[\s\S]*?gitSentence\(deleteError\)\}`;/,
    "git's refusal (not fully merged) is kept for the count and the batch goes on: a run that died on the first unmerged branch would leave the rest picked with no explanation");
  assert.match(bulkRun, /if \(refusal\) \{\n\s*refused \+= 1;/, "one refusal per row, counted once, even for a row that is a branch and a checkout");
  const loop = slice(bulkRun, "for (let index = 0;", "await gitCommand(at, \"refreshGitState\")", "the loop");
  assert.doesNotMatch(loop, /refreshAll\(\)/, "no re-read per branch: five deletes are one changed tree");
  assert.match(bulkRun, /await gitCommand\(at, "refreshGitState"\)\.catch\(\(\) => null\);\n\s*refreshAll\(\);\n\s*onChanged\(\);/,
    "one refresh, in the same shape as a single press's");
  assert.match(bulkRun, /const at = target;[\s\S]*await gitCommand\(at, item\.command, params\)/,
    "the target is taken at the press, so a repository switch mid-batch cannot point the rest at another repository");

  // A refusal is counted in the status row **and** named in the tree, in git's own words:
  // `Deleted 4 branches, 1 refused` without the sentence leaves the reader guessing which
  // pick survived and why a row is still on screen.
  assert.match(bulkRun, /\} catch \(deleteError\) \{[\s\S]*setBulkRefusal\(refusal\);/,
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
  assert.match(statusRow, /\{branchWarning \? \([\s\S]*?<GitStatusWarningItem\n\s*text=\{branchWarning\.split\("\\n"\)\[0\]\}\n\s*title=\{t\("git\.operationErrorTitle"\)\}\n\s*fullText=\{branchWarning\}\n\s*\/>\n\s*\) : null\}/,
    "the row prints the refusal's first line through the shared warning item — the triangle, the words, and the tip a hover **or a tap** opens with the rest (2026-02, by request: the details must open on any device)");
  assert.match(gitUi, /<span className="git-status-warning" role="alert" \{\.\.\.anchorProps\}>\s*<GitWarningIcon \/>\s*<span className="git-status-item">\{text\}<\/span>/,
    "the shared item leads with the warning triangle and prints git's words after it");
  assert.match(gitUi, /const pressOpensTip = tipCarriesNews \|\| !deviceCanHover\(\);\s*\n\s*const anchorProps = pressOpensTip[\s\S]*?\.closest\("\.git-status-action"\)/,
    "the warning is a tap target on any device — on a phone, every warning, whose row cuts its words short (2026-02) — and the row's own action button keeps its press");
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
    "git.bulkDeleteDoneWorktrees",
    "git.bulkDeletePartial",
    "git.bulkDeletePick",
    "git.bulkDeletePickWorktree",
    "git.bulkDeleteSkipCurrent",
    "git.bulkDeleteSkipMainWorktree",
    "git.bulkDeleteForce",
    "git.bulkDeleteForceTitle",
    "git.bulkDeleteBoth",
    "git.bulkDeleteBothTitle",
    "git.bulkDeleteWorktreeDirty",
    "git.bulkDeleteWorktreeUnmerged",
    "git.bulkDeleteCancel",
    "git.bulkDeleteExit",
    "git.branchDeleteRemote",
    "git.branchDeleteWorktreeTitle",
    "git.branchDeleteWorktreeDirty",
    "git.op.deleteRemoteBranch",
    "git.op.removeWorktree",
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
  assert.equal(holes(message("git.bulkDeleteDoneWorktrees", "en")), "count,worktrees", "the clean summary counts the worktrees it removed too");
  assert.equal(holes(message("git.bulkDeletePickWorktree", "en")), "folder,name", "the box's tip names the branch and the checkout");
  assert.equal(holes(message("git.op.removeWorktree", "en")), "branch,folder", "the running line names the checkout it is removing");
  assert.ok(message("git.bulkDeleteWorktreeDirty", "en").includes("Force"), "the dirty sentence points at the switch that answers it");
  assert.equal(holes(message("git.bulkDeleteWorktreeUnmerged", "en")), "folder", "the half-deleted refusal names the checkout that went");
  assert.ok(message("git.bulkDeleteWorktreeUnmerged", "en").includes("Force"), "and points at the switch that answers it");
  assert.equal(holes(message("git.branchDeleteWorktreeTitle", "en")), "folder,name", "the menu's Delete names the branch and the folder it takes");
  assert.equal(holes(message("git.branchDeleteWorktreeDirty", "en")), "folder", "the menu's dead end names the checkout that would not move");
});

test("the foot row's warning answers a press on any device", async () => {
  // 2026-02, by request: "on any device, I should be able to click the error or warning on the
  // git view bottom status bar to see its details, it should pop out the same tip as its
  // hovering over tip on the computer". A phone has no hover; `hoverProps` alone left the row's
  // whole git answer unreachable there.
  const topbarTip = await read("components/TopbarTip.tsx");
  assert.match(topbarTip, /const hoverTapProps = \{[\s\S]*?\.\.\.hoverProps,[\s\S]*?onClick: \(\) => setPinned\(\(current\) => !current\),/,
    "the hook grows a tap-pinning spread for a non-button anchor whose tap is the way in");
  assert.match(topbarTip, /return \{ anchorRef, tipRef, tipId, open, pop, pos, copied, triggerProps, hoverProps, hoverTapProps, close \}/);
  assert.match(gitUi, /hoverTapProps/, "the warning item spreads it on the span when the tip carries news");
  assert.match(gitUi, /closest\("\.git-status-action"\)/, "and the row's own action button keeps its press");
  assert.match(panel, /branchWarning\.split\("\\n"\)\[0\]/, "the tree's refusal joins the tip-bearing items: first line in the row, the rest in the tip");
  assert.match(css, /\.git-status-warning\[tabindex\] \{\s*cursor: pointer;/, "the press target is marked in the sheet");
  assert.match(css, /\.git-status-warning:focus-visible \{\s*outline: 2px solid var\(--focus-ring\);/);
});

test("the box is a target on a finger, like the row's other presses", () => {
  assert.match(css, /@media \(pointer: coarse\)[\s\S]*?\.git-panel \.git-bulk-check \.git-checkbox,[\s\S]{0,80}\{\s*width: 20px;\s*height: 20px;\s*\}/,
    "20px on a phone, in the list's rows and on the strip's switch, so a tap beside the box does not move the row's selection by accident");
  assert.match(ruleBody(".git-checkbox:disabled"), /cursor: default;/, "a box that answers nothing says so");
  assert.match(gitUi, /disabled\?: boolean;/, "the box takes the state (the checkbox had no disabled face before)");
});

test("a delete and a reset fetch the remotes, then read the repository again", async () => {
  // Asked for (2026-12): deleting a local branch, deleting a remote branch, and resetting a
  // branch all move refs the panel reports from the **remote-tracking** ones — ahead/behind, and
  // whether the branch survives upstream at all. The re-read every mutation already gets reads
  // what git knows **locally**, so the tree redrew with the numbers the press was meant to
  // change. The fetch is therefore the mutation's own last step, ahead of the re-read.
  const commands = await read("lib/git/commands.ts");
  const service = await read("lib/git/git-service.ts");
  const api = await read("components/git/git-api.ts");

  assert.match(service,
    /async fetchRemotes\(\): Promise<void> \{\n\s*await this\.execGit\(\["fetch", "--all", "--prune"\], MAX_BUFFER, NETWORK_OPTIONS\);/,
    "the fetch is every remote, and --prune drops the tracking refs the remote no longer has");

  // The three handlers: the fetch is the last statement before the answer, so the scope event
  // the dispatcher publishes (and the panel's refreshGitState + refreshAll) is a read of the
  // repository as the remote has it.
  for (const command of ["deleteBranch", "resetToCommit"]) {
    const handler = slice(commands, `async ${command}(params, context) {`, "\n  },\n", `the ${command} handler`);
    assert.match(handler, /await fetchRemotesAfterMutation\(params, context\);\n\s*return null;/,
      `${command} fetches the remotes, then the re-read runs`);
  }
  // Remote deletion is policy-blocked, so it fetches nothing: the refusal is the answer.
  const remoteHandler = slice(commands, "async deleteRemoteBranch(_params, _context) {", "\n  },\n", "the deleteRemoteBranch handler");
  assert.match(remoteHandler, /GIT_POLICY_BLOCKED/);

  const helper = slice(commands, "async function fetchRemotesAfterMutation(", "}\n", "the fetch helper");
  assert.match(helper, /if \(params\.skipFetch === true\) return;/,
    "the batch opts out per ref: ten refs are not ten round trips to the remote");
  assert.match(helper, /\.catch\(\(\) => undefined\)/,
    "and a remote that wants a credential never turns a finished delete into a failure");

  // The batch: no fetch per ref, and one fetch of its own ahead of its single re-read.
  const loop = slice(bulkRun, "for (let index = 0;", 'await gitCommand(at, "fetchAll"', "the loop");
  assert.match(loop, /skipFetch: true,/, "no fetch per branch");
  assert.doesNotMatch(loop, /"fetchAll"/, "and the fetch is not inside the loop");
  assert.match(bulkRun,
    /await gitCommand\(at, "fetchAll", \{\}, undefined, \{ timeoutMs: GIT_FETCH_DEADLINE_MS \}\)\.catch\(\(\) => null\);\n\s*await gitCommand\(at, "refreshGitState"\)\.catch\(\(\) => null\);\n\s*refreshAll\(\);/,
    "fetch the remotes, then read the repository again — once, for the whole batch");
  assert.match(sidebar, /GIT_FETCH_DEADLINE_MS,/, "the batch's fetch gets the fetch's own deadline");

  // The single presses' deadline: they end on a round trip now, so the 20s a local ref write
  // gets is shorter than a fetch, and the row would report a delete the browser gave up on.
  assert.match(api, /const NETWORK_GIT_MUTATIONS = new Set\(\["deleteRemoteBranch", "deleteBranch", "resetToCommit"\]\);/,
    "the three get the fetch's patience");
});
