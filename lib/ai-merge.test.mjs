import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// What the branch menu's `AI Merge` does with git's answer. The Git panel runs
// git; the shell starts sessions and pushes; this is the seam, and it is the part
// with a decision in it: which answers are a notice, which one is a push, and
// which one becomes a session whose prompt carries the conflicted paths and the
// rules for finishing.

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const {
  AI_MERGE_LEVELS,
  AI_MERGE_LEVEL_KEYS,
  formatConflictList,
  isAlreadyUpToDate,
  planAiMerge,
  planAiMergePush,
} = await jiti.import("./ai-merge.ts");
const { englishMessages } = await jiti.import("./i18n/locale-plugins.ts");

/** The app's `t()`, stubbed: the English pack's text, with `{params}` filled. */
const PACK = {
  "git.aiMergeMerged": "Merged {branch} into {current} — git finished with no conflicts.",
  "git.aiMergeMergedCommit": "Merged {branch} into {current}: {commit}.",
  "git.aiMergeFastForward": "{branch} merged into {current} — the branch moved, and no merge commit was needed.",
  "git.aiMergeUpToDate": "{branch} is already merged into {current}.",
  "git.aiMergeConflicts": "{branch} conflicts with {current} in {count} file(s). Starting an agent session to finish the merge and verify at {level}.",
  "git.aiMergeLevelL1": "L1 Routine",
  "git.aiMergeLevelL2": "L2 Significant",
  "git.aiMergeLevelL3": "L3 High risk",
  "git.aiMergeVerifyL1": "Verify at Level 1 — Routine: the focused tests, typecheck and lint. Never run the full unit suite.",
  "git.aiMergeVerifyL2": "Verify at Level 2 — Significant: focused tests per area, lint and typecheck, the relevant integration tests on the merged tree. Never run the full unit suite.",
  "git.aiMergeVerifyL3": "Verify at Level 3 — High risk: the CI target baseline, focused tests per area, the integration/E2E/build checks, every failure classified. Never run the full unit suite.",
  "git.aiMergeFailed": "Merging {branch} failed: {message}",
  "git.aiMergeFailedNoReason": "Merging {branch} failed: git refused the merge.",
  "git.aiMergePushed": "Pushed {branch}.",
  "git.aiMergePushFailed": "The merge is in {branch} on this computer; the push failed: {message}",
  "git.aiMergePrompt": "Merge `{branch}` into `{current}` in this repository ({cwd}) and finish the job. The merge was asked for at verification level {level}.\n\nThe app ran `git merge --no-edit {branch}` and git stopped with conflicts in {count} file(s):\n{conflicts}\n3. {verify}",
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
  const plan = planAiMerge({ outcome: outcome(), displayRef: "feature/x", cwd: "/repo", level: "routine", t });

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
    level: "routine",
    t,
  });
  assert.equal(ff.kind, "fastForward");
  assert.match(t(ff.notice.key, ff.notice.params), /no merge commit was needed/);
  assert.equal(ff.push.branch, "main");

  const noRemote = planAiMerge({
    outcome: outcome({ upstream: null }),
    displayRef: "feature/x",
    cwd: "/repo",
    level: "high",
    t,
  });
  assert.equal(noRemote.push.upstream, null, "the shell says \"no upstream\" instead of pushing into a remote nobody set up");
});

test("git's \"Already up to date.\" is named as that, and pushes nothing", () => {
  assert.equal(isAlreadyUpToDate("Already up to date."), true);
  assert.equal(isAlreadyUpToDate("Merge made by the 'ort' strategy."), false);

  const plan = planAiMerge({ outcome: outcome({ message: "Already up to date." }), displayRef: "feature/x", cwd: "/repo", level: "significant", t });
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
    level: "significant",
    t,
  });

  assert.equal(plan.kind, "conflicts");
  assert.equal(plan.notice.kind, "info");
  assert.match(t(plan.notice.key, plan.notice.params), /in 2 file\(s\)/);
  assert.match(t(plan.notice.key, plan.notice.params), /verify at L2 Significant/, "the notice says how hard the session will check, not just that a session started");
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
      level: "high",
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
  const plan = planAiMerge({ outcome: outcome({ status: "failed", message: "   " }), displayRef: "feature/x", cwd: "/repo", level: "routine", t });
  assert.equal(plan.kind, "failed");
  assert.equal(plan.session, null);
  const said = t(plan.notice.key, plan.notice.params);
  assert.equal(said, "Merging feature/x failed: git refused the merge.");
  assert.doesNotMatch(said, /\{\w+\}/, "no {token} survives into the notice — the shape lib/i18n/usage.test.mjs gates");
});

test("a refused push keeps the merge it earned, and says both", () => {
  const plan = planAiMerge({ outcome: outcome(), displayRef: "feature/x", cwd: "/repo", level: "routine", t });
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

test("the three levels each write their own verification into the prompt", () => {
  const conflicted = outcome({ status: "conflicts", mergeCommit: null, upstream: null, conflicts: ["src/a.ts"], message: "CONFLICT" });
  const asked = {
    routine: /Verify at Level 1 — Routine/,
    significant: /Verify at Level 2 — Significant/,
    high: /Verify at Level 3 — High risk/,
  };
  for (const level of ["routine", "significant", "high"]) {
    const plan = planAiMerge({ outcome: conflicted, displayRef: "feature/x", cwd: "/repo", level, t });
    assert.equal(plan.kind, "conflicts");
    assert.equal(plan.level, level, "the plan carries the level it was asked for");
    assert.match(plan.session.prompt, asked[level], `${level}: the prompt asks the reader for that level's checks`);
    assert.match(t(plan.notice.key, plan.notice.params), new RegExp(`verify at L[123]`), `${level}: the notice names the level`);
  }

  // Every level says out loud that the full suite is not its work: the levels are
  // not one prompt with a number in it, they are different work, and no level
  // unlocks a whole-tree run — CI carries that result.
  const l1 = planAiMerge({ outcome: conflicted, displayRef: "feature/x", cwd: "/repo", level: "routine", t });
  const l2 = planAiMerge({ outcome: conflicted, displayRef: "feature/x", cwd: "/repo", level: "significant", t });
  const l3 = planAiMerge({ outcome: conflicted, displayRef: "feature/x", cwd: "/repo", level: "high", t });
  for (const [name, plan] of [["L1", l1], ["L2", l2], ["L3", l3]]) {
    assert.match(plan.session.prompt, /Never run the full unit suite/, `${name} refuses the full suite in words`);
  }
  assert.doesNotMatch(l1.session.prompt, /target baseline/, "L1 does not go hunting for a baseline");
  assert.match(l3.session.prompt, /target baseline/, "L3 reads the baseline from CI");
  assert.notEqual(l1.session.prompt, l3.session.prompt, "the levels are not the same prompt");
});

test("a merge git finished, and a merge git refused, are the same at every level", () => {
  // The level is what the reader verifies at. A merge git finished needs no
  // reader, and a refusal touched nothing, so the level cannot change them.
  for (const level of ["routine", "significant", "high"]) {
    const clean = planAiMerge({ outcome: outcome(), displayRef: "feature/x", cwd: "/repo", level, t });
    assert.equal(clean.session, null, `${level}: a finished merge starts no session`);
    assert.deepEqual(clean.push, { cwd: "/repo", branch: "main", upstream: "origin/main" }, `${level}: the push is the same push`);

    const refused = planAiMerge({ outcome: outcome({ status: "failed", reason: "mergeInProgress", message: "A merge is already in progress." }), displayRef: "feature/x", cwd: "/repo", level, t });
    assert.equal(refused.session, null, `${level}: a refusal starts no session`);
    assert.equal(refused.push, null, `${level}: a refusal pushes nothing`);
    assert.equal(t(refused.notice.key, refused.notice.params), "Merging feature/x failed: A merge is already in progress.");
  }
});

test("a conflicted merge with no listable path still points the reader at git status", () => {
  const list = formatConflictList([]);
  assert.match(list, /git status/);
  assert.equal(formatConflictList(["a.txt"]), "- a.txt");
});

test("the three rows name the repository's three levels, in the pack's own words", () => {
  // The menu's rows and the session's prompt read the same keys (`AI_MERGE_LEVEL_KEYS`), so the
  // labels are checked as text here: `docs/merge-verification.md` names L1 Routine, L2 Significant
  // and L3 High risk, and a row that promises a level the prompt does not ask for is the drift
  // this seam exists to prevent.
  const labels = AI_MERGE_LEVELS.map((level) => englishMessages[AI_MERGE_LEVEL_KEYS[level].label]);
  assert.deepEqual(labels, ["AI merge L1 Routine", "AI merge L2 Significant", "AI merge L3 High risk"]);
  // The sentence and the tooltip name the level the same way, in the shorter form.
  const shorts = AI_MERGE_LEVELS.map((level) => englishMessages[AI_MERGE_LEVEL_KEYS[level].short]);
  assert.deepEqual(shorts, ["L1 Routine", "L2 Significant", "L3 High risk"]);
  // Each level's block is its own, and each names the level it asks for.
  const verifies = AI_MERGE_LEVELS.map((level) => englishMessages[AI_MERGE_LEVEL_KEYS[level].verify]);
  assert.equal(new Set(verifies).size, 3, "three levels, three verification blocks");
  assert.match(verifies[0], /Level 1/);
  assert.match(verifies[1], /Level 2/);
  assert.match(verifies[2], /Level 3/);
  // The plan puts the block in the prompt and the short name in the notice, for every level.
  const packT = (key, params) => (englishMessages[key] ?? key).replace(/\{(\w+)\}/g, (match, name) => String(params?.[name] ?? match));
  for (const level of AI_MERGE_LEVELS) {
    const plan = planAiMerge({
      cwd: "/repo",
      displayRef: "feature/x",
      outcome: { status: "conflicts", currentBranch: "main", targetBranch: "feature/x", conflicts: ["src/a.ts"], message: "CONFLICT (content): Merge conflict in src/a.ts" },
      t: packT,
      level,
    });
    assert.equal(plan.kind, "conflicts");
    const short = englishMessages[AI_MERGE_LEVEL_KEYS[level].short];
    assert.ok(plan.session.prompt.includes(englishMessages[AI_MERGE_LEVEL_KEYS[level].verify]), `${level}: the prompt carries its own verification block`);
    assert.ok(plan.session.prompt.includes(short), `${level}: the prompt names the level`);
    assert.ok(plan.notice.params && plan.notice.params.level === short, `${level}: the notice says which level is running`);
  }
});
