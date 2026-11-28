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
  const item = slice(menu, 'id: "ai-merge"', 'id: "rebase"', "the AI Merge row");
  assert.match(item, /label: t\("git\.branchAiMerge"\)/, "the label");
  assert.match(item, /title: t\("git\.branchAiMergeTitle", \{[\s\S]*?branch: row\.remote \? row\.info\.fullRef\.replace\(\/\^refs\\\/remotes\\\//, "the tooltip names both sides of the merge: the branch picked, the branch checked out");
  assert.match(item, /disabled: current \|\| Boolean\(busy\)/, "everything but the branch you are on");
  assert.match(item, /onSelect: \(\) => void aiMerge\(row\)/, "the row asks; it decides nothing");
  // The plain merge refuses remote rows (git's DWIM would invent a local branch);
  // AI Merge merges the remote-tracking ref, so the remote row is fair game.
  assert.match(menu, /id: "merge",[\s\S]*?disabled: current \|\| row\.remote/, "the plain merge is disabled for a remote row");
  assert.doesNotMatch(item, /disabled:[^\n]*row\.remote/, "AI Merge is not");

  const run = slice(branchSidebar, "const aiMerge = async (row: GitBranchRow)", "const branchMenu = (row: GitBranchRow", "the handler");
  assert.match(run, /const branch = row\.remote \? row\.info\.fullRef : row\.name;/, "a remote row merges `refs/remotes/origin/…`, not a short name git would DWIM into a new local branch");
  assert.match(run, /run<AgentMergeOutcome>\("mergeBranchForAgent", \{ branch \}\)/, "git runs first, in the panel's own repository");
  assert.match(run, /onBusy\(t\("git\.branchAiMerge"\)\);[\s\S]*?onBusy\(null\);/, "the row says it is working, and stops saying it");
  assert.match(run, /refreshAll\(\);[\s\S]*?onChanged\(\);[\s\S]*?if \(outcome\) onAiMerge\?\.\(outcome, displayRef\);/, "the panel refreshes from git's state, then hands the outcome up");
});

test("the ask travels up: BranchSidebar → GitPanel (with the repository) → AppShell", () => {
  assert.match(branchSidebar, /onAiMerge\?: \(outcome: AgentMergeOutcome, displayRef: string\) => void;/, "the row hands the outcome up, typed");
  assert.match(gitPanel, /onAiMerge\?: \(cwd: string, outcome: AgentMergeOutcome, displayRef: string\) => void;/, "GitPanel adds the repository it is showing");
  const forwards = gitPanel.match(/onAiMerge=\{onAiMerge \? \(outcome, displayRef\) => onAiMerge\(activeCwd, outcome, displayRef\) : undefined\}/g) ?? [];
  assert.equal(forwards.length, 2, "the local list and the remote list are both wired — a remote row is the interesting case");
  assert.match(appShell, /onAiMerge=\{handleAiMerge\}/, "the shell owns the outcome");

  assert.match(commands, /mergeBranchForAgent: "all",/, "the mutation's refresh scope: the panel redraws from git's new state");
  assert.match(commands, /async mergeBranchForAgent\(params, context\) \{[\s\S]*?return context\.git\.mergeWithAgentHandoff\(refName\(params, "branch"\)\);/, "the command runs the service method, and knows nothing about sessions");
});

test("git's four answers, and the one session they can earn", () => {
  const handler = slice(appShell, "const handleAiMerge = useCallback", "// ── the tab bar's `+`", "the shell's handler");
  assert.match(handler, /planAiMerge\(\{ outcome, displayRef, cwd, t: translate \}\)/, "the decision is `lib/ai-merge.ts`'s, not a branch in the JSX");
  assert.match(handler, /if \(plan\.notice\.kind === "success"\) appNotify\.success/, "a clean merge is a notice");
  assert.match(handler, /else if \(plan\.notice\.kind === "warning"\) appNotify\.warning/, "a refused merge is git's own words");
  assert.match(handler, /if \(!plan\.session\) return;/, "and neither of them starts a session");
  assert.match(handler, /handleNewSession\(`ai-merge-\$\{Date\.now\(\)\}`, plan\.session\.cwd, "project"\);/, "one session, in the project the merge belongs to");
  assert.match(handler, /setPendingAutoPrompt\(\{ cwd: plan\.session\.cwd, text: plan\.session\.prompt \}\);/, "prompted to resolve, verify, commit, push");
  assert.ok(handler.indexOf('if (!plan.session) return;') < handler.indexOf("handleNewSession("),
    "the session is the last thing, and only a plan that needs one gets one");
  assert.doesNotMatch(handler.slice(0, handler.indexOf('if (!plan.session) return;')), /handleNewSession|setPendingAutoPrompt/, "a clean merge and a refused one are notices, nothing more");

  // The prompt reaches the composer the same way a quoted selection does: the
  // new session mounts, takes the prompt once, and the shell lets go of it.
  const chat = slice(appShell, "initialPrompt={pendingQuotePrompt?.sessionId", "onInitialPromptConsumed", "the prompt's route into the new session");
  assert.match(chat, /selectedSession === null && pendingAutoPrompt\?\.cwd === effectiveNewSessionCwd[\s\S]*?\? pendingAutoPrompt\?\.text/, "only the new session in that project takes it, and only once");
  assert.match(appShell, /setPendingAutoPrompt\(null\);/, "and it is cleared when consumed, so a reload does not send it twice");

  // The pure part: four shapes, and the conflicted one is the only one with a session.
  assert.match(plan, /kind: "merged" \| "upToDate" \| "conflicts" \| "failed"/, "the four answers");
  assert.match(plan, /export function isAlreadyUpToDate\(message: string\): boolean/, "git's \"Already up to date.\" is named as that, not reported as a merge commit");
  assert.match(plan, /if \(outcome\.status === "failed"\) \{[\s\S]*?session: null,/, "a refused merge starts nothing: there is no merge in progress to finish");
  assert.match(plan, /if \(outcome\.status === "merged"\) \{[\s\S]*?session: null,/, "a clean merge starts nothing");
  assert.match(plan, /export function formatConflictList\(conflicts: readonly string\[\]\): string/, "the conflicted paths become the prompt's list");
  assert.match(plan, /if \(conflicts\.length === 0\) return "- \(see `git status`\)"/, "and an empty list still points the reader at git status — a rename/delete conflict has no both-sides path to name");
});

test("git runs a plain merge, and leaves a conflicted one mid-merge", () => {
  const service = slice(gitService, "async mergeWithAgentHandoff(branchName: string)", "async rebase(onto: string)", "the service method");
  assert.match(service, /this\.execGit\(\["merge", "--no-edit", branchName\]\)/, "git's own merge, non-interactive (a server has no editor for the message)");
  assert.match(service, /return \{ status: "merged", currentBranch, targetBranch: branchName, conflicts: \[\], message: output\.trim\(\) \}/, "git's words come back, so \"Already up to date.\" is distinguishable");
  assert.match(service, /const merging = await this\.getMergeState\(\)\.catch/, "a non-zero exit is classified by `MERGE_HEAD`, not guessed from the message");
  assert.match(service, /if \(!merging\.isMerging\) \{\s*return \{ status: "failed"/, "refused: nothing left behind for anyone to finish");
  assert.match(service, /const conflicts = await this\.getConflictFiles\(\)\.catch\(\(\) => \[\]\);[\s\S]*?status: "conflicts"/, "conflicted: the paths, and the checkout exactly where git stopped it");
  assert.doesNotMatch(service, /mergeAbort|merge --abort/, "nothing is aborted behind the reader's back — the mid-merge state is the whole point of the handoff");
  assert.match(gitService, /async getConflictFiles\(\): Promise<string\[\]> \{[\s\S]{0,200}"--diff-filter=U"/, "the paths come from the unmerged index (`git diff --diff-filter=U`), which names a rename/delete conflict by a path");
});

test("the prompt is the contract with the reader that finishes the merge", () => {
  const prompts = pack.match(/"git\.aiMergePrompt": ".*",\n/g) ?? [];
  assert.equal(prompts.length, 3, `one prompt per locale pack, got ${prompts.length}`);
  const en = prompts[0];
  for (const phrase of [
    "git merge --no-edit",
    "git status --short",
    "git show :2:<path>",
    "git diff --diff-filter=U",
    "git add",
    "git commit",
    "git push",
    "--no-verify",
  ]) {
    assert.ok(en.includes(phrase), `the prompt tells the reader: ${phrase}`);
  }
  assert.match(en, /never leave a conflict marker/i, "no conflict marker may survive");
  assert.match(en, /typecheck, lint, the focused tests/, "verify with the repository's own checks");
  assert.doesNotMatch(en, /git merge --abort/, "the session is told to finish the merge, never to throw it away");
  for (const key of ["git.branchAiMerge", "git.branchAiMergeTitle", "git.aiMergeMerged", "git.aiMergeUpToDate", "git.aiMergeConflicts", "git.aiMergeFailed"]) {
    const count = (pack.match(new RegExp(`"${key}":`, "g")) ?? []).length;
    assert.equal(count, 3, `${key} is in every locale pack`);
  }
});
