import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// What the branch menu's `AI Merge` does with git's answer. The Git panel runs
// git; the shell starts sessions; this is the seam, and it is the part with a
// decision in it: which answers are a notice, and which one becomes a session
// whose prompt carries the conflicted paths and the rules for finishing.

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { formatConflictList, isAlreadyUpToDate, planAiMerge } = await jiti.import("./ai-merge.ts");

/** The app's `t()`, stubbed: the English pack's text, with `{params}` filled. */
const PACK = {
  "git.aiMergeMerged": "Merged {branch} into {current} — git finished with no conflicts.",
  "git.aiMergeUpToDate": "{branch} is already merged into {current}.",
  "git.aiMergeConflicts": "{branch} conflicts with {current} in {count} file(s). Starting an agent session to finish the merge.",
  "git.aiMergeFailed": "Merging {branch} failed: {message}",
  "git.aiMergeFailedNoReason": "Merging {branch} failed: git refused the merge.",
  "git.aiMergePrompt": "Merge `{branch}` into `{current}` in this repository ({cwd}) and finish the job.\n\nThe app ran `git merge --no-edit {branch}` and git stopped with conflicts in {count} file(s):\n{conflicts}",
};
const t = (key, params) => (PACK[key] ?? key).replace(/\{(\w+)\}/g, (match, name) => String(params?.[name] ?? match));

const outcome = (over = {}) => ({
  status: "merged",
  currentBranch: "main",
  targetBranch: "feature/x",
  conflicts: [],
  message: "Merge made by the 'ort' strategy.",
  ...over,
});

test("a clean merge is a notice, and never a session", () => {
  const plan = planAiMerge({ outcome: outcome(), displayRef: "feature/x", cwd: "/repo", t });

  assert.equal(plan.kind, "merged");
  assert.equal(plan.session, null);
  assert.equal(plan.notice.kind, "success");
  assert.match(t(plan.notice.key, plan.notice.params), /Merged feature\/x into main/);
});

test("git's \"Already up to date.\" is named as that, not as a merge commit", () => {
  assert.equal(isAlreadyUpToDate("Already up to date."), true);
  assert.equal(isAlreadyUpToDate("Merge made by the 'ort' strategy."), false);

  const plan = planAiMerge({ outcome: outcome({ message: "Already up to date." }), displayRef: "feature/x", cwd: "/repo", t });
  assert.equal(plan.kind, "upToDate");
  assert.equal(plan.session, null);
  assert.match(t(plan.notice.key, plan.notice.params), /feature\/x is already merged into main/);
});

test("a conflicted merge starts one session in the same project, prompted with the paths", () => {
  const plan = planAiMerge({
    outcome: outcome({ status: "conflicts", conflicts: ["src/a.ts", "src/b.ts"], message: "CONFLICT (content): Merge conflict in src/a.ts" }),
    displayRef: "origin/feature/x",
    cwd: "/repo/worktree",
    t,
  });

  assert.equal(plan.kind, "conflicts");
  assert.equal(plan.notice.kind, "info");
  assert.match(t(plan.notice.key, plan.notice.params), /in 2 file\(s\)/);
  assert.ok(plan.session, "the session is the whole point");
  assert.equal(plan.session.cwd, "/repo/worktree");
  // The prompt is the contract with the reader that finishes the merge: the
  // branches, the repository, the conflicted paths, and the rules.
  assert.match(plan.session.prompt, /Merge `origin\/feature\/x` into `main` in this repository \(\/repo\/worktree\)/);
  assert.match(plan.session.prompt, /- src\/a\.ts\n- src\/b\.ts/);
  assert.match(plan.session.prompt, /git merge --no-edit origin\/feature\/x/);
});

test("a refused merge is git's words, and no session (there is no merge to finish)", () => {
  const plan = planAiMerge({
    outcome: outcome({ status: "failed", message: "error: Your local changes to the following files would be overwritten by merge" }),
    displayRef: "feature/x",
    cwd: "/repo",
    t,
  });

  assert.equal(plan.kind, "failed");
  assert.equal(plan.session, null);
  assert.equal(plan.notice.kind, "warning");
  assert.match(t(plan.notice.key, plan.notice.params), /Merging feature\/x failed: error: Your local changes/);
});

test("a refusal with no words of its own is a sentence, not a placeholder left in the UI", () => {
  const plan = planAiMerge({ outcome: outcome({ status: "failed", message: "   " }), displayRef: "feature/x", cwd: "/repo", t });
  assert.equal(plan.kind, "failed");
  assert.equal(plan.session, null);
  const said = t(plan.notice.key, plan.notice.params);
  assert.equal(said, "Merging feature/x failed: git refused the merge.");
  assert.doesNotMatch(said, /\{\w+\}/, "no {token} survives into the notice — the shape lib/i18n/usage.test.mjs gates");
});

test("a conflicted merge with no listable path still points the reader at git status", () => {
  const list = formatConflictList([]);
  assert.match(list, /git status/);
  assert.equal(formatConflictList(["a.txt"]), "- a.txt");
});
