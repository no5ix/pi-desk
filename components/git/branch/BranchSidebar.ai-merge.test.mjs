import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

// `AI Merge` — a branch row's answer to "merge this", for the case where git
// cannot finish the job alone. The split is deliberate: the Git panel runs git
// and knows nothing about sessions; the shell starts sessions and knows nothing
// about git; `lib/ai-merge.ts` is the seam, kept pure so the four answers are
// testable without a repository. Two rules are worth pinning hard: a conflicted
// merge leaves the checkout **mid-merge** (the session finishes what git started
// — aborting behind the reader's back would destroy the state it is told to
// read), and only a conflicted merge starts a session (a clean merge is news,
// and a session for it is a bill).

const branchSidebar = readFileSync(new URL("./BranchSidebar.tsx", import.meta.url), "utf8");
const gitPanel = readFileSync(new URL("../../GitPanel.tsx", import.meta.url), "utf8");
const appShell = readFileSync(new URL("../../AppShell.tsx", import.meta.url), "utf8");
const commands = readFileSync(new URL("../../../lib/git/commands.ts", import.meta.url), "utf8");
const gitService = readFileSync(new URL("../../../lib/git/git-service.ts", import.meta.url), "utf8");
const plan = readFileSync(new URL("../../../lib/ai-merge.ts", import.meta.url), "utf8");
const session = readFileSync(new URL("../../../lib/ai-merge-session.ts", import.meta.url), "utf8");
const pack = readFileSync(new URL("../../../lib/i18n/locale-plugins.ts", import.meta.url), "utf8");

function slice(source, start, end, label) {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `${label}: ${start} is there`);
  const to = source.indexOf(end, from);
  assert.ok(to > from, `${label}: ${end} follows it`);
  return source.slice(from, to);
}

test("every branch row offers AI Merge, and a remote branch is a first-class target", () => {
  const menu = slice(branchSidebar, "const branchMenu = (row: GitBranchRow", "const tagMenu = (name: string, hash: string)", "the row menu");
  const item = slice(menu, "...AI_MERGE_LEVELS.map((level) => ({", 'id: "rebase"', "the AI Merge rows");
  assert.match(item, /id: `ai-merge-\$\{level\}`/, "one row per level, keyed by the level");
  assert.match(item, /label: t\(AI_MERGE_LEVEL_KEYS\[level\]\.label\)/, "the label names the level, so the row says how hard the merge will be checked");
  assert.match(item, /title: aiMergeTitle\(row, level\)/, "the tooltip names both sides of the merge and what that level verifies");
  assert.match(item, /disabled: current \|\| Boolean\(busy\)/, "everything but the branch you are on");
  assert.match(item, /onSelect: \(\) => void aiMerge\(row, level\)/, "the row asks with its level, and decides nothing else");
  // The three rows are one map over the seam's own levels: a row cannot promise a
  // level the plan does not know, and a label cannot drift from the prompt.
  assert.match(branchSidebar, /import \{ AI_MERGE_LEVELS, AI_MERGE_LEVEL_KEYS, type AiMergeRiskLevel \} from "@\/lib\/ai-merge";/, "the levels come from the seam, `lib/ai-merge.ts`");
  assert.match(plan, /export const AI_MERGE_LEVELS: readonly AiMergeRiskLevel\[\] = \["routine", "significant", "high"\]/, "three levels, in the menu's order");
  assert.match(plan, /routine: \{ label: "git\.branchAiMergeL1", short: "git\.aiMergeLevelL1", verify: "git\.aiMergeVerifyL1" \}/, "one key set per level: the row's label, the level inside a sentence, the checks");
  // The plain merge refuses remote rows (git's DWIM would invent a local branch);
  // AI Merge merges the remote-tracking ref, so the remote row is fair game.
  assert.match(menu, /id: "merge",[\s\S]*?disabled: current \|\| row\.remote/, "the plain merge is disabled for a remote row");
  assert.doesNotMatch(item, /disabled:[^\n]*row\.remote/, "AI Merge is not");

  const run = slice(branchSidebar, "const aiMerge = async (row: GitBranchRow, level: AiMergeRiskLevel)", "const branchMenu = (row: GitBranchRow", "the handler");
  assert.match(run, /const branch = row\.remote \? row\.info\.fullRef : row\.name;/, "a remote row merges `refs/remotes/origin/…`, not a short name git would DWIM into a new local branch");
  assert.match(run, /run<AgentMergeOutcome>\("mergeBranchForAgent", \{ branch \},/, "git runs first, in the panel's own repository, and runs the same merge for every level — the level is what the reader verifies at, not what git does, so it is not a git parameter");
  assert.match(
    run,
    /key: "git\.op\.mergeBranchForAgent",\s*params: \{ branch: displayRef, level: t\(AI_MERGE_LEVEL_KEYS\[level\]\.label\) \},/,
    "the running row names the merge **and the level the reader pressed**: the tree knows that much, and passes it as a hint to the hook that reports the operation",
  );
  assert.match(run, /\{ branch \}, \{/, "the level is the third argument (the hint), never a git parameter");
  assert.match(run, /refreshAll\(\);[\s\S]*?onChanged\(\);[\s\S]*?if \(outcome\) onAiMerge\?\.\(outcome, displayRef, level\);/, "the panel refreshes from git's state, then hands the outcome and the level up");
});

test("the ask travels up: BranchSidebar → GitPanel (with the repository) → AppShell", () => {
  assert.match(branchSidebar, /onAiMerge\?: \(outcome: AgentMergeOutcome, displayRef: string, level: AiMergeRiskLevel\) => void;/, "the row hands the outcome and its level up, typed");
  assert.match(gitPanel, /onAiMerge\?: \(cwd: string, outcome: AgentMergeOutcome, displayRef: string, level: AiMergeRiskLevel\) => void;/, "GitPanel adds the repository it is showing");
  const forwards = gitPanel.match(/onAiMerge=\{onAiMerge \? \(outcome, displayRef, level\) => onAiMerge\(activeCwd, outcome, displayRef, level\) : undefined\}/g) ?? [];
  assert.equal(forwards.length, 1, "the tree is written once and the layout places it (the split's column and the phone's stack), and its ask carries the repository it reads — the remote row is the interesting case");
  assert.match(appShell, /onAiMerge=\{handleAiMerge\}/, "the shell owns the outcome");

  assert.match(commands, /mergeBranchForAgent: "all",/, "the mutation's refresh scope: the panel redraws from git's new state");
  assert.match(commands, /async mergeBranchForAgent\(params, context\) \{[\s\S]*?return context\.git\.mergeWithAgentHandoff\(refName\(params, "branch"\)\);/, "the command runs the service method, and knows nothing about sessions");
});

test("git's answers, the push a clean merge earns, and the one session a conflict earns", () => {
  const handler = slice(appShell, "const handleAiMerge = useCallback", "// ── the tab bar's `+`", "the shell's handler");
  assert.match(handler, /planAiMerge\(\{ outcome, displayRef, cwd, level, t: translate \}\)/, "the decision is `lib/ai-merge.ts`'s, not a branch in the JSX, and the level travels with it");
  assert.match(handler, /if \(notice\.kind === "success"\) appNotify\.success/, "a clean merge is a notice");
  assert.match(handler, /else if \(notice\.kind === "warning"\) notifyGitViewWarning\(message\)/, "a refused merge is the refusal's own words, said in the Git view's bottom status row behind the warning triangle — not a toast over the app (2026-12, by request)");

  // A clean merge: git made the commit, so the shell writes none, and the last
  // step of the repository's own workflow is the push the plan names.
  assert.match(handler, /if \(plan\.push\) \{[\s\S]*?const pushError = await pushMergedBranch\(cwd, branch\);[\s\S]*?notify\(planAiMergePush\(\{ plan, pushError \}\)\)/,
    "the merged branch is pushed, and a refused push is reported as a merge that succeeded locally");
  assert.match(handler, /if \(!upstream\) \{[\s\S]*?translate\("git\.aiMergeNoRemote"/, "a branch with no upstream is named, not pushed into a remote nobody set up");
  assert.doesNotMatch(handler, /commitChanges|amendCommit/, "the shell never writes a commit git already made");

  // A conflicted merge: the session is created on the server, by id, and the
  // prompt goes to that id. The composer's pending auto-prompt could not answer
  // for itself — a prompt that never reached a composer left no session, no
  // error, and a merge in progress with nobody named to finish it.
  assert.match(handler, /if \(!plan\.session\) return;/, "only a plan that needs a reader gets one");
  assert.match(handler, /const created = await createAiMergeSession\(plan\.session\.cwd\);/, "the session is created in the project the merge belongs to, and the answer is its id");
  assert.match(handler, /if \(!created\.ok\) \{[\s\S]*?translate\("git\.aiMergeSessionFailed"[\s\S]*?created\.message/, "a session that cannot start is said, with the merge state it leaves behind");
  assert.match(handler, /void handleOpenSession\(created\.sessionId\);/, "the session is opened, so the merge is watched where the work happens");
  assert.match(handler, /void sendAiMergePrompt\(created\.sessionId, plan\.session\.prompt,[\s\S]*?translate\("git\.aiMergeSessionFailed"/, "a prompt the server refused is reported, not swallowed");
  assert.match(handler, /translate\("git\.aiMergeStarted"/, "and the running session is named");
  assert.doesNotMatch(handler, /setPendingAutoPrompt|handleNewSession\(`ai-merge/, "the composer's pending prompt is retired: it was the step that failed in silence");

  // The service half. The tool loadout is the full preset: a chat-only session
  // can read a conflict and change nothing.
  assert.match(session, /toolNames: PRESET_FULL/, "the merge session gets the shell and the file tools");
  assert.match(session, /type: "ensure_session"/, "the runtime is created first, so a no-model / no-credentials failure answers before any prompt is sent");
  assert.match(session, /export async function pushMergedBranch\(cwd: string, branch: string\)/, "the push goes through the app's own Git endpoint, as the branch menu's Push does");
  assert.match(session, /if \(!response\.ok \|\| !body\.sessionId\)/, "a session the server refused is a message, not an undefined id");

  // The pure part: the answers, and which ones earn a session and which a push.
  assert.match(plan, /"merged"\s*\|\s*"fastForward"\s*\|\s*"upToDate"\s*\|\s*"conflicts"\s*\|\s*"failed"/, "the answers");
  assert.match(plan, /export function isAlreadyUpToDate\(message: string\): boolean/, "git's already-up-to-date answer is named as that, not reported as a merge commit");
  assert.match(plan, /if \(outcome\.status === "failed"\) \{[\s\S]*?session: null,[\s\S]*?push: null,/, "a refused merge starts nothing and pushes nothing: there is no merge in progress to finish");
  assert.match(plan, /export function planAiMergePush\(/, "the push's outcome is the pure module's too, so its wording is testable");
  assert.match(plan, /export function formatConflictList\(conflicts: readonly string\[\]\): string/, "the conflicted paths become the prompt's list");
  assert.match(plan, /if \(conflicts\.length === 0\) return "- \(see `git status`\)"/, "and an empty list still points the reader at git status — a rename/delete conflict has no both-sides path to name");
  assert.match(plan, /const levelName = t\(levelKeys\.short\);[\s\S]*?verify: t\(levelKeys\.verify\)/, "the level's own checks go into the prompt, and the notice says which level is running");
  assert.match(plan, /kind: "conflicts",\n\s*level,/, "the conflicted answer is the one that carries the level into a prompt: a merge git finished needs no verification, and a refusal touched nothing");
});
test("git runs a plain merge, refuses the states it must not enter, and leaves a conflicted one mid-merge", () => {
  const service = slice(gitService, "async mergeWithAgentHandoff(branchName: string)", "async rebase(onto: string)", "the service method");
  assert.match(service, /this\.execGit\(\["merge", "--no-edit", branchName\]\)/, "git's own merge, non-interactive (a server has no editor for the message)");
  assert.match(service, /status: "merged",[\s\S]*?mergeCommit,[\s\S]*?upstream,/, "git's words, the commit it made, and the upstream to push to come back");

  // The pre-flight. The old code ran git, then asked "is `MERGE_HEAD` present?"
  // to tell a conflicted merge from a refused one — and a merge that was **already
  // in progress** answers yes, so the app opened a session prompted to finish
  // "the merge git just started" inside a merge it did not start.
  assert.match(service, /const mergeState = await this\.getMergeState\(\)[\s\S]*?if \(mergeState\.isMerging\)[\s\S]*?refused\("mergeInProgress"/, "a merge in progress is refused by name, before git runs");
  assert.match(service, /if \(rebaseState\.isRebasing\)[\s\S]*?refused\("rebaseInProgress"/, "a rebase in progress owns the checkout");
  assert.match(service, /if \(cherryPick\.isCherryPicking\)[\s\S]*?refused\("cherryPickInProgress"/, "so does a cherry-pick");
  assert.match(service, /if \(!currentBranch\) \{[\s\S]*?refused\("detachedHead"/, "a detached HEAD has no branch to merge into");
  assert.match(service, /"rev-parse", "--verify", "--quiet"[\s\S]*?refused\("refGone"/, "a source branch that is gone is named as gone, not as a merge that failed");
  assert.match(service, /const dirty = await this\.hasTrackedChanges\(\)[\s\S]*?refused\("uncommittedChanges"/, "uncommitted work is the named reason, and is never touched");
  assert.match(service, /"diff", "--quiet"[\s\S]*?"diff", "--cached", "--quiet"/, "tracked changes only: untracked files do not block a merge");
  assert.doesNotMatch(service, /merge --abort|mergeAbort|reset --hard/, "nothing is discarded, and nothing is aborted behind the reader's back");

  // After the merge: the commit is verified, not taken on trust.
  assert.match(service, /headMergeCommit\(\)[\s\S]*?"rev-list", "--parents"/, "a merge commit is two parents; a fast-forward made none, and the notice says which");
  assert.match(service, /const merging = await this\.getMergeState\(\)\.catch/, "a non-zero exit is classified by `MERGE_HEAD`, not guessed from the message");
  assert.match(service, /if \(!merging\.isMerging\) \{\s*return refused\("other", message\);/, "refused after all: nothing left behind for anyone to finish");
  assert.match(service, /const conflicts = await this\.getConflictFiles\(\)\.catch\(\(\) => \[\]\);[\s\S]*?status: "conflicts"/, "conflicted: the paths, and the checkout exactly where git stopped it");
  assert.match(gitService, /async getConflictFiles\(\): Promise<string\[\]> \{[\s\S]{0,200}"--diff-filter=U"/, "the paths come from the unmerged index (`git diff --diff-filter=U`), which names a rename/delete conflict by a path");
});
test("the prompt is the contract with the reader that finishes the merge, at the level the row chose", () => {
  // The prompt is what the app hands the session, so its content is the contract:
  // the state to read, all three sides, the level's checks, the commit, the push,
  // and the prohibitions. It travels with the rest of the Git UI, so every locale
  // pack carries it — the three verification blocks with it.
  const prompts = pack.match(/"git\.aiMergePrompt": ".*",\n/g) ?? [];
  assert.equal(prompts.length, 3, `one prompt per locale pack, got ${prompts.length}`);
  const en = prompts[0];
  for (const phrase of [
    "git merge --no-edit",
    "git status --short",
    "git diff --diff-filter=U",
    "git show :1:<path>",
    "git add",
    "git commit",
    "git push",
    "--no-verify",
  ]) {
    assert.ok(en.includes(phrase), `the prompt tells the reader: ${phrase}`);
  }
  assert.match(en, /never leave a conflict marker/i, "no conflict marker may survive");
  assert.match(en, /verification level \{level\}/, "the prompt names the level the row asked for, so the reader knows what it is graded on");
  assert.match(en, /3\. \{verify\}/, "the verification step is the level's own block, not one size for every merge");
  assert.match(en, /MERGE_HEAD` exists/, "the reader is told the repository is mid-merge, by the file that says so");
  assert.ok(en.includes("never `git merge --abort`"), "the session is told to finish the merge, never to throw it away");
  assert.match(en, /[Pp]ush the branch/, "and to push, the repository's last step");
  assert.match(en, /[Ff]orce-push/, "and never to force-push");
  assert.match(en, /Report at the end/, "and to report what it did, checks and results included");

  // The three blocks are the repository's own levels (`docs/merge-verification.md`).
  // None of them pays for the full suite: every level, in every language, says out
  // loud that the full unit suite is not the agent's work — CI carries the
  // whole-tree result — and no block asks for a whole-tree run at all.
  const verify = pack.match(/"git\.aiMergeVerifyL[123]": ".*",\n/g) ?? [];
  assert.equal(verify.length, 9, `three verification blocks per locale pack, got ${verify.length}`);
  const [l1, l2, l3] = verify;
  const refusesFullSuite = /Never run the full unit suite|切勿运行完整单元测试集|切勿執行完整單元測試集/;
  const asksForFullSuite = /full unit suite once|full unit suite on the merged tree|full unit suite against the final|一次完整单元测试集|一次完整單元測試集|完整单元测试集只跑一次|完整單元測試集只跑一次/;
  for (const block of verify) {
    assert.match(block, refusesFullSuite, "every level, in every locale, refuses the full suite in words");
    assert.doesNotMatch(block, asksForFullSuite, "and no level asks for a whole-tree run");
  }
  assert.match(l1, /Level 1 — Routine/, "L1 is named as the repository's Level 1");
  assert.match(l1, /typecheck, lint, the focused tests/, "L1 runs the checks the change calls for");
  assert.match(l1, /target-baseline run/, "and names the target-baseline run as out of scope");
  assert.match(l2, /Level 2 — Significant/, "L2 is named as the repository's Level 2");
  assert.match(l2, /focused tests for each affected area/, "L2 covers every area the merge touched");
  assert.match(l2, /integration tests relevant to the change/, "and the integration tests the change calls for");
  assert.match(l3, /Level 3 — High risk/, "L3 is named as the repository's Level 3");
  assert.match(l3, /target baseline/, "L3 establishes the baseline it compares against");
  assert.match(l3, /target_sha, node_version, lockfile_sha256, test_command, platform, result, report_location, completed_at/, "and records the baseline the policy asks for");
  assert.match(l3, /classify it as a new regression, a pre-existing failure, a fixed failure/, "and classifies every failure against the baseline");
  for (const key of [
    "git.branchAiMergeL1",
    "git.branchAiMergeL2",
    "git.branchAiMergeL3",
    "git.aiMergeLevelL1",
    "git.aiMergeLevelL2",
    "git.aiMergeLevelL3",
    "git.aiMergeVerifyL1",
    "git.aiMergeVerifyL2",
    "git.aiMergeVerifyL3",
    "git.branchAiMergeTitle",
    "git.aiMergeMerged",
    "git.aiMergeMergedCommit",
    "git.aiMergeFastForward",
    "git.aiMergeUpToDate",
    "git.aiMergeConflicts",
    "git.aiMergeFailed",
    "git.aiMergePushed",
    "git.aiMergePushFailed",
    "git.aiMergeNoRemote",
    "git.aiMergeStarted",
    "git.aiMergeSessionFailed",
  ]) {
    const count = (pack.match(new RegExp(`"${key}":`, "g")) ?? []).length;
    assert.equal(count, 3, `${key} is in every locale pack`);
  }
});


test("the pair's rows: `Checkout and rebase onto the current branch`, plain and AI, name the branch that moves and the base", () => {
  const menu = slice(branchSidebar, "const branchMenu = (row: GitBranchRow", "const tagMenu = (name: string, hash: string)", "the row menu");

  // The plain row. The base is the branch the reader is on, and it is the half that
  // was broken: the row used to hand git the literal `HEAD`, and after the checkout
  // `HEAD` *is* the branch that was just checked out — `git rebase HEAD` answers "up
  // to date" and the row reports a rebase that never happened.
  const plain = slice(menu, 'id: "checkout-rebase"', 'id: "ai-checkout-rebase"', "the plain pair");
  assert.match(plain, /label: t\("git\.branchCheckoutAndRebase"\)/, "the row's label");
  assert.match(plain, /title: t\("git\.branchCheckoutAndRebaseTitle", \{[\s\S]*?branch: row\.name,[\s\S]*?current: currentBranchName \?\? "HEAD",/, "the tooltip says which branch moves onto which, because the pair's direction is the thing a reader cannot see from the label");
  assert.match(plain, /onSelect: \(\) => void act\("checkoutAndRebase", \{ branch: row\.name, onto: currentBranchName \?\? "HEAD" \}\)/, "the base the row passes is the branch it is standing on, never `HEAD`");
  assert.match(plain, /disabled: current \|\| row\.remote \|\| !row\.info\.lastCommitHash/, "a remote row has no branch to check out, and the row on your own branch has no pair to run");

  // The AI row, beside it: the same pair, and a rebase git stops is finished by a
  // session in the checkout that holds the branch.
  const ai = slice(menu, 'id: "ai-checkout-rebase"', '{ id: "sep3"', "the AI pair");
  assert.match(ai, /label: t\("git\.branchAiCheckoutAndRebase"\)/, "the row is the plain pair's AI twin, and says so");
  assert.match(ai, /title: aiCheckoutRebaseTitle\(row\)/, "the tooltip names both sides, the level, and the worktree rule");
  assert.match(ai, /disabled: current \|\| row\.remote \|\| !row\.info\.lastCommitHash \|\| Boolean\(busy\)/, "local rows only: checking out a remote ref lands the reader on a detached HEAD, where a rebase has no branch to move");
  assert.match(ai, /onSelect: \(\) => void aiCheckoutRebase\(row\)/, "the row asks, and decides nothing else");

  const handler = slice(branchSidebar, "const aiCheckoutRebase = async (row: GitBranchRow)", "const aiCheckoutRebaseTitle", "the handler");
  assert.match(handler, /run<AgentRebaseOutcome>\("checkoutAndRebaseBranchForAgent", \{ branch, onto: base \}/, "git runs first, in the panel's own repository");
  assert.match(handler, /key: "git\.op\.checkoutAndRebaseBranchForAgent",\s*params: \{ branch, onto: base \},/, "the running row names the pair: the checkout and the base it reads before it moves");
  assert.match(handler, /refreshAll\(\);[\s\S]*?onChanged\(\);[\s\S]*?if \(outcome\) onAiRebase\?\.\(outcome, outcome\.targetBranch \|\| base\);/, "the display ref is the **base**: every sentence reads \"rebased {the branch that moved} onto {ref}\", so naming the clicked row here would print the pair backwards");
  assert.match(branchSidebar, /onAiRebase\?: \(outcome: AgentRebaseOutcome, displayRef: string\) => void;/, "the row hands the outcome up through the one rebase channel the panel already has");

  const title = slice(branchSidebar, "const aiCheckoutRebaseTitle = (row: GitBranchRow)", "const branchMenu = (row: GitBranchRow", "the tooltip");
  assert.match(title, /t\("git\.branchAiCheckoutAndRebaseTitle", \{[\s\S]*?level: t\(AI_REBASE_LEVEL_KEYS\.short\),[\s\S]*?verify: t\(AI_REBASE_LEVEL_KEYS\.verify\),/, "the level's words are the seam's own keys, so the row cannot promise a level the prompt does not ask for");
});

test("the pair runs where the branch is, and the session opens in that folder", () => {
  // The server half. `HEAD` cannot be the base after a checkout, and a branch checked
  // out in a linked worktree is rebased in that worktree — so the answer names the
  // checkout, and the shell opens the session there.
  assert.match(commands, /async checkoutAndRebase\(params, context\) \{[\s\S]*?context\.git\.checkoutAndRebase\(refName\(params, "branch"\)\);/, "the command asks for the pair by branch alone: the base is resolved from the checkout before it moves, so a caller cannot name it wrongly");
  assert.doesNotMatch(commands, /checkoutAndRebase\(refName\(params, "branch"\), requiredString\(params, "onto"\)\)/, "the caller's `onto` is no longer the base git is asked to rebase onto: that parameter, read after the checkout moved, is the no-op this row shipped with");
  assert.match(commands, /checkoutAndRebaseBranchForAgent: "all",/, "the mutation's refresh scope: the panel redraws from git's new state");
  const pairCommand = slice(commands, "async checkoutAndRebaseBranchForAgent(params, context)", "async rebaseAction(params, context)", "the AI pair's command");
  assert.match(pairCommand, /context\.git\.checkoutAndRebaseWithAgentHandoff\(refName\(params, "branch"\)\)/, "the command runs the service method and knows nothing about sessions");
  assert.match(pairCommand, /publishMovedCheckout\(context, outcome\.cwd\);/, "a rebase in a sibling worktree publishes for **that** repository, not only for the one the row was pressed in");
  assert.match(commands, /function publishMovedCheckout\(context: CommandContext, cwd: string \| undefined\): void \{\s*if \(cwd && cwd !== context\.runtime\.descriptor\.id\) emitGitStateChanged\(cwd, "all"\);/, "one implementation of that rule, keyed on the repository id being the checkout root, so the common case (the pair ran here) publishes nothing");
  assert.match(commands, /async checkoutAndRebase\(params, context\) \{[\s\S]*?publishMovedCheckout\(context, outcome\.cwd\);/, "the plain pair publishes it too: a worktree branch moved under the reader\'s feet in both rows");

  const service = slice(gitService, "private async runCheckoutAndRebase(", "private async checkoutOwningBranch(", "the service pair");
  assert.match(service, /const currentBranch = \(await this\.execGit\(\["branch", "--show-current"\]\)\)\.trim\(\);[\s\S]*?const base = named && named !== "HEAD" \? named : currentBranch/, "the base is read from the checkout **before** anything moves, and `HEAD` means the branch at the press");
  assert.match(service, /const selfRefusal = await this\.sequenceRefusal\(this\);[\s\S]*?if \(!base\) \{[\s\S]*?refused\("detachedHead"/, "a sequence in progress is refused before the base is read: a stopped rebase is detached HEAD by design, and \"check out a branch\" is the wrong advice for one");
  assert.match(service, /const isLocalBranch = async \(branch: string\) => this\.execGit\(\["rev-parse", "--verify", "--quiet", /, "both names are checked by a ref lookup, before git is asked for anything");
  assert.match(service, /`refs\/heads\/\$\{branch\}\^\{object\}`/, "and the ref is `refs/heads/<name>`: a tag, a detached HEAD and a remote-tracking ref all resolve to a commit, and none of them has a branch for `git rebase` to move");
  assert.match(service, /if \(!\(await isLocalBranch\(base\)\)\) \{[\s\S]{0,200}refused\("refGone"/, "the base is checked that way");
  assert.match(service, /if \(!\(await isLocalBranch\(branchToCheckout\)\)\) \{[\s\S]{0,200}refused\("refGone"/, "and so is the branch clicked, before the checkout runs");
  assert.match(service, /if \(target\.service !== this\) \{[\s\S]*?this\.sequenceRefusal\(target\.service\)/, "the worktree's own states are read in the worktree: a rebase stopped there is invisible from the panel's checkout");
  assert.match(service, /target\.service\.runRebase\(base, \{ pullUpstream: false \}\)/, "no upstream pull: `git pull` would merge the pre-rebase branch the remote holds straight back in and undo the replay");
  assert.match(service, /status: "rebased",[\s\S]*?cwd,[\s\S]*?baseBranch: base,[\s\S]*?inLinkedWorktree: target\.linked,/, "the answer names the checkout it ran in and the base it used");
  assert.match(service, /status: "conflicts",[\s\S]*?cwd,[\s\S]*?inLinkedWorktree: target\.linked,/, "a stopped rebase is handed over with its folder");
  assert.match(gitService, /is checked out and left mid-rebase onto/, "the plain row's failure names the state the reader is left in: the checkout moved, and the sequence is open");

  const resolve = slice(gitService, "private async checkoutOwningBranch(", "async push(", "the worktree resolution");
  assert.match(resolve, /readWorktreeBranchCheckouts\(([\s\S]*?)"worktree", "list", "--porcelain"[\s\S]*?checkouts\?\.get\(branchRef\(branchName\)\)/, "the checkout that owns the branch, from the one reading of `git worktree list` every other caller uses (detached rebase included)");
  assert.match(resolve, /new GitService\(\{ workTreeRoot: holder\.path, gitDir, commonDir: this\.paths\.commonDir \}\)/, "a worktree is its own checkout: its own index, HEAD and operation state, sharing the object database");
  assert.match(resolve, /linked: !holder\.isMain,\s*needsCheckout: false,/, "the branch is already current there, so nothing is checked out and the pair runs in place");

  // The shell half: the plan, and the session, belong to that folder.
  const shell = slice(appShell, "const handleAiRebase = useCallback", "// ── the tab bar's `+`", "the shell's rebase handler");
  assert.match(shell, /const handoffCwd = outcome\.cwd && outcome\.cwd\.trim\(\) \? outcome\.cwd : cwd;/, "the checkout the rebase is in wins over the panel's folder: a session opened where the rebase is not would be told to finish a sequence it cannot see");
  assert.match(shell, /planAiRebase\(\{ outcome, displayRef, cwd: handoffCwd, t: translate \}\)/, "the plan is built for that folder, so its prompt names it");
  assert.match(shell, /translate\("git\.aiRebaseStartedWorktree", \{ branch: displayRef, folder \}\)/, "and the notice says which folder the session is running in");

  const plan = readFileSync(new URL("../../../lib/ai-rebase.ts", import.meta.url), "utf8");
  assert.match(plan, /const folder = outcome\.inLinkedWorktree \? folderName\(cwd\) : null;/, "the plan learns it is a worktree from the server's answer, not from a path guess");
  assert.match(plan, /key: "git\.aiRebaseConflictsWorktree"/, "the conflicted notice names the worktree");
  assert.match(plan, /t\("git\.aiRebasePromptWorktree", \{ folder, cwd \}\)/, "the prompt is told the worktree: `git -C`, and where its rebase state lives");
  assert.match(plan, /session: \{ cwd, prompt \},/, "the session is created in the plan's folder — the worktree, when the rebase is in one");

  for (const key of [
    "git.branchCheckoutAndRebaseTitle",
    "git.branchAiCheckoutAndRebase",
    "git.branchAiCheckoutAndRebaseTitle",
    "git.aiRebaseConflictsWorktree",
    "git.aiRebasePromptWorktree",
    "git.aiRebaseStartedWorktree",
    "git.op.checkoutAndRebaseBranchForAgent",
  ]) {
    const count = (pack.match(new RegExp(`"${key}":`, "g")) ?? []).length;
    assert.equal(count, 3, `${key} is in every locale pack`);
  }
});
