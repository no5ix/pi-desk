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

test("git's answers, the push a clean merge earns, and the one session a conflict earns", () => {
  const handler = slice(appShell, "const handleAiMerge = useCallback", "// ── the tab bar's `+`", "the shell's handler");
  assert.match(handler, /planAiMerge\(\{ outcome, displayRef, cwd, t: translate \}\)/, "the decision is `lib/ai-merge.ts`'s, not a branch in the JSX");
  assert.match(handler, /if \(notice\.kind === "success"\) appNotify\.success/, "a clean merge is a notice");
  assert.match(handler, /else if \(notice\.kind === "warning"\) appNotify\.warning/, "a refused merge is the refusal's own words");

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
test("the prompt is the contract with the reader that finishes the merge", () => {
  // The prompt is what the app hands the session, so its content is the contract:
  // the state to read, all three sides, the repository's own checks, the commit,
  // the push, and the prohibitions. It travels with the rest of the Git UI, so
  // every locale pack carries it.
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
  assert.match(en, /typecheck, lint, the focused tests/, "verify with the repository's own checks");
  assert.match(en, /MERGE_HEAD` exists/, "the reader is told the repository is mid-merge, by the file that says so");
  assert.ok(en.includes("never `git merge --abort`"), "the session is told to finish the merge, never to throw it away");
  assert.match(en, /[Pp]ush the branch/, "and to push, the repository's last step");
  assert.match(en, /[Ff]orce-push/, "and never to force-push");
  assert.match(en, /Report at the end/, "and to report what it did, checks and results included");
  for (const key of [
    "git.branchAiMerge",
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

