import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// What the branch menu's `AI Merge` does with git's answer. The Git panel runs
// git; the shell starts sessions and pushes; this is the seam, and it is the part
// with a decision in it: which answers are a notice, which one is a push, and
// which one becomes a session whose prompt carries the conflicted paths and the
// rules for finishing.

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { formatConflictList, isAlreadyUpToDate, planAiMerge, planAiMergePush } = await jiti.import("./ai-merge.ts");

/** The app's `t()`, stubbed: the English pack's text, with `{params}` filled. */
const PACK = {
  "git.aiMergeMerged": "Merged {branch} into {current} — git finished with no conflicts.",
  "git.aiMergeMergedCommit": "Merged {branch} into {current}: {commit}.",
  "git.aiMergeFastForward": "{branch} merged into {current} — the branch moved, and no merge commit was needed.",
  "git.aiMergeUpToDate": "{branch} is already merged into {current}.",
  "git.aiMergeConflicts": "{branch} conflicts with {current} in {count} file(s). Starting an agent session to finish the merge.",
  "git.aiMergeFailed": "Merging {branch} failed: {message}",
  "git.aiMergeFailedNoReason": "Merging {branch} failed: git refused the merge.",
  "git.aiMergePushed": "Pushed {branch}.",
  "git.aiMergePushFailed": "The merge is in {branch} on this computer; the push failed: {message}",
  "git.aiMergePrompt": "Merge `{branch}` into `{current}` in this repository ({cwd}) and finish the job.\n\nThe app ran `git merge --no-edit {branch}` and git stopped with conflicts in {count} file(s):\n{conflicts}",
};
const t = (key, params) => (PACK[key] ?? key).replace(/\{(\w+)\}/g, (match, name) => String(params?.[name] ?? match));

const outcome = (over = {}) => ({
  status: "merged",
  currentBranch: "main",
  targetBranch: "feature/x",
  conflicts: [],
  message: "Merge made by the 'ort' strategy.",
  mergeCommit: "a1b2c3d",
  upstream: "origin/main",
  ...over,
});

test("a clean merge is a notice, the commit it made, and a push — never a session", () => {
  const plan = planAiMerge({ outcome: outcome(), displayRef: "feature/x", cwd: "/repo", t });

  assert.equal(plan.kind, "merged");
  assert.equal(plan.session, null, "a finished merge needs no reader");
  assert.equal(plan.notice.kind, "success");
  assert.match(t(plan.notice.key, plan.notice.params), /Merged feature\/x into main: a1b2c3d/);
  // The repository's own workflow ends with the branch on the remote, so the plan
  // says which branch to push. The shell never writes a commit git already made.
  assert.deepEqual(plan.push, { cwd: "/repo", branch: "main", upstream: "origin/main" });
});

test("a fast-forward is not a merge commit, and a merge with no upstream is not pushed blind", () => {
  const ff = planAiMerge({
    outcome: outcome({ mergeCommit: null, message: "Updating a1b2c3d..d4e5f6a\nFast-forward" }),
    displayRef: "feature/x",
    cwd: "/repo",
    t,
  });
  assert.equal(ff.kind, "fastForward");
  assert.match(t(ff.notice.key, ff.notice.params), /no merge commit was needed/);
  assert.equal(ff.push.branch, "main");

  const noRemote = planAiMerge({
    outcome: outcome({ upstream: null }),
    displayRef: "feature/x",
    cwd: "/repo",
    t,
  });
  assert.equal(noRemote.push.upstream, null, "the shell says \"no upstream\" instead of pushing into a remote nobody set up");
});

test("git's \"Already up to date.\" is named as that, and pushes nothing", () => {
  assert.equal(isAlreadyUpToDate("Already up to date."), true);
  assert.equal(isAlreadyUpToDate("Merge made by the 'ort' strategy."), false);

  const plan = planAiMerge({ outcome: outcome({ message: "Already up to date." }), displayRef: "feature/x", cwd: "/repo", t });
  assert.equal(plan.kind, "upToDate");
  assert.equal(plan.session, null);
  assert.equal(plan.push, null, "nothing moved, so there is nothing to push");
  assert.match(t(plan.notice.key, plan.notice.params), /feature\/x is already merged into main/);
});

test("a conflicted merge starts one session in the same project, prompted with the paths", () => {
  const plan = planAiMerge({
    outcome: outcome({ status: "conflicts", mergeCommit: null, upstream: null, conflicts: ["src/a.ts", "src/b.ts"], message: "CONFLICT (content): Merge conflict in src/a.ts" }),
    displayRef: "origin/feature/x",
    cwd: "/repo/worktree",
    t,
  });

  assert.equal(plan.kind, "conflicts");
  assert.equal(plan.notice.kind, "info");
  assert.match(t(plan.notice.key, plan.notice.params), /in 2 file\(s\)/);
  assert.equal(plan.push, null, "a mid-merge tree is not pushed");
  assert.ok(plan.session, "the session is the whole point");
  assert.equal(plan.session.cwd, "/repo/worktree");
  // The prompt is the contract with the reader that finishes the merge: the
  // branches, the repository, the conflicted paths, and the rules.
  assert.match(plan.session.prompt, /Merge `origin\/feature\/x` into `main` in this repository \(\/repo\/worktree\)/);
  assert.match(plan.session.prompt, /- src\/a\.ts\n- src\/b\.ts/);
  assert.match(plan.session.prompt, /git merge --no-edit origin\/feature\/x/);
});

test("a refused merge is the refusal's own words, and no session (there is no merge to finish)", () => {
  for (const [reason, words] of [
    ["mergeInProgress", "A merge is already in progress. Finish it, or run Git → Abort merge, then ask for AI Merge."],
    ["uncommittedChanges", "The working tree has uncommitted changes. Commit or stash them first — a merge never discards them."],
    ["refGone", "There is no feature/x in this repository — it was deleted, or it has not been fetched."],
    ["detachedHead", "A detached HEAD has no branch to merge into. Check out a branch first."],
    ["other", "error: Your local changes to the following files would be overwritten by merge"],
  ]) {
    const plan = planAiMerge({
      outcome: outcome({ status: "failed", reason, message: words }),
      displayRef: "feature/x",
      cwd: "/repo",
      t,
    });
    assert.equal(plan.kind, "failed", reason);
    assert.equal(plan.session, null, `${reason}: a refusal opens no session`);
    assert.equal(plan.push, null, `${reason}: a refusal pushes nothing`);
    assert.equal(plan.notice.kind, "warning");
    // The refusal's sentence reaches the user; collapsing them all into "git
    // refused the merge" is how a merge-in-progress became an agent session.
    assert.equal(t(plan.notice.key, plan.notice.params), `Merging feature/x failed: ${words}`);
  }
});

test("a refusal with no words of its own is a sentence, not a placeholder left in the UI", () => {
  const plan = planAiMerge({ outcome: outcome({ status: "failed", message: "   " }), displayRef: "feature/x", cwd: "/repo", t });
  assert.equal(plan.kind, "failed");
  assert.equal(plan.session, null);
  const said = t(plan.notice.key, plan.notice.params);
  assert.equal(said, "Merging feature/x failed: git refused the merge.");
  assert.doesNotMatch(said, /\{\w+\}/, "no {token} survives into the notice — the shape lib/i18n/usage.test.mjs gates");
});

test("a refused push keeps the merge it earned, and says both", () => {
  const plan = planAiMerge({ outcome: outcome(), displayRef: "feature/x", cwd: "/repo", t });
  const ok = planAiMergePush({ plan, pushError: null });
  assert.equal(ok.kind, "success");
  assert.equal(t(ok.key, ok.params), "Pushed main.");

  const failed = planAiMergePush({ plan, pushError: "remote rejected (non-fast-forward)" });
  assert.equal(failed.kind, "warning");
  const said = t(failed.key, failed.params);
  assert.match(said, /The merge is in main on this computer/);
  assert.match(said, /remote rejected \(non-fast-forward\)/);
  assert.doesNotMatch(said, /\{\w+\}/);
});

test("a conflicted merge with no listable path still points the reader at git status", () => {
  const list = formatConflictList([]);
  assert.match(list, /git status/);
  assert.equal(formatConflictList(["a.txt"]), "- a.txt");
});
