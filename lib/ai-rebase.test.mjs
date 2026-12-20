import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// What the branch menu's two rebase rows do with git's answer: **AI Rebase the
// current branch onto it** and **AI Checkout and rebase onto the current branch**.
// One plan for both, because git's four answers are the same four — and the
// sentences read "rebased {the branch that moved} onto {the base}", which is why the
// pair hands the plan its *base* as the display ref and not the row it was pressed
// on.
//
// The pair's extra fact is the checkout. A branch checked out in a linked worktree
// is rebased **in that worktree**, so the session must open in that folder: a session
// created in the folder the rebase is not in is told to finish a sequence its own
// checkout cannot see, and the prompt's `.git/rebase-merge` is one directory deeper
// there. These assertions pin the folder, the notice that names it, and the prompt
// that tells the reader where to run git.

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { AI_REBASE_LEVEL, AI_REBASE_LEVEL_KEYS, isRebaseUpToDate, planAiRebase } = await jiti.import("./ai-rebase.ts");
const { englishMessages } = await jiti.import("./i18n/locale-plugins.ts");

/** The app's `t()`, stubbed on the real English pack: `{params}` filled in. */
const t = (key, params) => {
  const message = englishMessages[key];
  assert.ok(message, `${key} has English words (the plan asks for a key the pack does not have)`);
  return String(message).replace(/\{(\w+)\}/g, (match, name) => (params?.[name] === undefined ? match : String(params[name])));
};

const outcome = (over = {}) => ({
  status: "rebased",
  currentBranch: "feature/x",
  targetBranch: "main",
  conflicts: [],
  message: "Successfully rebased and updated refs/heads/feature/x.",
  headCommit: "a1b2c3d",
  upstream: "origin/feature/x",
  pushed: true,
  pushError: null,
  ...over,
});

/** The pair's outcome: `feature/x` checked out and replayed onto `main`. */
const pair = (over = {}) => outcome({ cwd: "/repo", baseBranch: "main", ...over });

test("the level is the repository's L2 Significant, and it travels in the prompt the row promises", () => {
  assert.equal(AI_REBASE_LEVEL, "significant", "a rebased branch is L2: more than one file, and its full diff is read");
  const plan = planAiRebase({
    outcome: pair({ status: "conflicts", conflicts: ["src/a.ts", "src/b.ts"], message: "CONFLICT (content)" }),
    displayRef: "main",
    cwd: "/repo",
    t,
  });
  const prompt = plan.session.prompt;
  assert.equal(AI_REBASE_LEVEL_KEYS.short, "git.aiMergeLevelL2", "the level's words come from the same key set AI Merge uses, so the two cannot drift");
  assert.match(prompt, /L2 Significant/, "the prompt says the level the row promised");
  assert.match(prompt, /focused tests/i, "the level's own checks are written into the prompt, so the row cannot promise less");
  assert.match(prompt, /[Nn]ever run the full unit suite/, "the repository's own rule travels with the level: no level unlocks `npm test` — CI carries the whole-tree result");
  assert.equal(plan.notice.params.level, "L2 Significant", "the notice says how hard the session will check");
});

test("a clean rebase is a notice, and never a session — pushed to its upstream, local without one", () => {
  const plan = planAiRebase({ outcome: pair(), displayRef: "main", cwd: "/repo", t });
  assert.equal(plan.kind, "rebased");
  assert.equal(plan.session, null, "git replayed the commits; a session for a finished rebase is a bill");
  assert.equal(plan.notice.kind, "success");
  // The sides of the sentence: the branch that moved is `{current}`, the base is
  // `{branch}`. The pair hands the plan its base, and this is where a swap shows.
  assert.match(t(plan.notice.key, plan.notice.params), /Rebased feature\/x onto main: now at a1b2c3d/);
  // The command publishes a clean rebase to the branch's own upstream with a
  // **plain** push (never a force push) before answering, so `pushed` is the news.
  assert.match(t(plan.notice.key, plan.notice.params), /Pushed to its upstream/);
  assert.ok(!("push" in plan), "the push already happened in the command; the plan carries no push of its own");
  const local = planAiRebase({ outcome: pair({ upstream: null, pushed: false }), displayRef: "main", cwd: "/repo", t });
  assert.match(t(local.notice.key, local.notice.params), /unpushed/, "a branch with no upstream stays local, and the notice says so");
  // A push git refused (the non-fast-forward over the history the remote still
  // holds) is its own news: the rebase finished, the publish did not.
  const refusedPush = planAiRebase({
    outcome: pair({ pushed: false, pushError: "! [rejected] feature/x -> origin/feature/x (non-fast-forward)" }),
    displayRef: "main",
    cwd: "/repo",
    t,
  });
  assert.equal(refusedPush.kind, "rebased", "the rebase itself completed; only the publish failed");
  assert.equal(refusedPush.notice.kind, "warning", "a refused push is not success");
  assert.equal(refusedPush.notice.key, "git.aiRebasePushFailed");
  assert.match(t(refusedPush.notice.key, refusedPush.notice.params), /non-fast-forward/, "git's refusal is said, not swallowed");
  assert.ok(!t(refusedPush.notice.key, refusedPush.notice.params).includes("{message}"), "no placeholder leaks into the UI");
});

test("git's \"up to date\" answer is named as that, not as a rebase that rewrote commits", () => {
  assert.ok(isRebaseUpToDate("Current branch feature/x is up to date."));
  assert.ok(!isRebaseUpToDate("Successfully rebased and updated refs/heads/feature/x."));
  const plan = planAiRebase({
    outcome: pair({ message: "Current branch feature/x is up to date." }),
    displayRef: "main",
    cwd: "/repo",
    t,
  });
  assert.equal(plan.kind, "upToDate");
  assert.equal(plan.session, null);
  assert.equal(plan.notice.kind, "info");
  assert.match(t(plan.notice.key, plan.notice.params), /feature\/x is already based on main/);
});

test("a refusal starts nothing: there is no rebase in progress to finish", () => {
  for (const [reason, words] of [
    ["rebaseInProgress", "A rebase is already in progress and owns the checkout."],
    ["uncommittedChanges", "The working tree has uncommitted changes."],
    ["detachedHead", "A detached HEAD has no branch to rebase onto."],
    ["refGone", "There is no local branch main in this repository."],
  ]) {
    const plan = planAiRebase({
      outcome: pair({ status: "failed", reason, message: words, cwd: "/other/checkout" }),
      displayRef: "main",
      cwd: "/repo",
      t,
    });
    assert.equal(plan.kind, "failed", `${reason} is a refusal`);
    assert.equal(plan.session, null, `${reason}: no session for a state this press did not create`);
    assert.equal(plan.notice.kind, "warning");
    assert.match(t(plan.notice.key, plan.notice.params), new RegExp(words.replace(/[.]/g, "\\.")), "git's/the app's own words, not a paraphrase");
  }
  const bare = planAiRebase({ outcome: pair({ status: "failed", reason: "other", message: "  " }), displayRef: "main", cwd: "/repo", t });
  assert.equal(bare.notice.key, "git.aiRebaseFailedNoReason", "a refusal with no words is the short sentence, not a key with {message} left in it");
  assert.ok(!t(bare.notice.key, bare.notice.params).includes("{message}"));
});

test("a stopped rebase with no checkout of its own opens one session in the panel's project", () => {
  const plan = planAiRebase({
    outcome: outcome({ status: "conflicts", conflicts: ["src/a.ts"], message: "CONFLICT (content): Merge conflict in src/a.ts" }),
    displayRef: "origin/main",
    cwd: "/repo",
    t,
  });
  assert.equal(plan.kind, "conflicts");
  assert.equal(plan.notice.key, "git.aiRebaseConflicts");
  assert.equal(plan.session.cwd, "/repo");
  assert.match(plan.session.prompt, /Rebase `feature\/x` onto `origin\/main` in this repository \(\/repo\)/);
  assert.match(plan.session.prompt, /- src\/a\.ts/, "the conflicted paths are the prompt's list");
  assert.doesNotMatch(plan.session.prompt, /worktree/, "no worktree sentence when the rebase is in the panel's own checkout");
  assert.match(plan.session.prompt, /git rebase --continue/);
  assert.match(plan.session.prompt, /never `git rebase --abort`/);
  assert.match(plan.session.prompt, /plain push/, "the session publishes the finished rebase: a plain `git push` to the branch's upstream");
  assert.match(plan.session.prompt, /[Nn]ever `--force` and never `--force-with-lease`/, "the force push stays blocked in the prompt, exactly as it is in the service");
  assert.doesNotMatch(plan.session.prompt, /Do not push/, "the publish rule is a plain push, not silence — the rebase is finished, so it is pushed");
});

test("a worktree's stopped rebase hands the session to the worktree, and says so in both places", () => {
  const plan = planAiRebase({
    outcome: pair({
      status: "conflicts",
      conflicts: ["src/a.ts"],
      message: "CONFLICT (content): Merge conflict in src/a.ts",
      cwd: "/repos/feature-x-wt",
      inLinkedWorktree: true,
    }),
    displayRef: "main",
    cwd: "/repos/feature-x-wt",
    t,
  });

  // The project the session opens in is the folder the rebase is in.
  assert.equal(plan.session.cwd, "/repos/feature-x-wt");
  // The news the reader gets names the folder: "a session is running" over a rebase
  // in a checkout they are not looking at is half the news.
  assert.equal(plan.notice.key, "git.aiRebaseConflictsWorktree");
  assert.equal(plan.notice.params.folder, "feature-x-wt");
  assert.match(t(plan.notice.key, plan.notice.params), /in the worktree feature-x-wt/);
  assert.ok(!t(plan.notice.key, plan.notice.params).includes("{folder}"), "no placeholder leaks into the UI");

  // The prompt is told where to run git, and where the rebase's own state lives.
  assert.match(plan.session.prompt, /linked worktree `feature-x-wt` \(\/repos\/feature-x-wt\)/);
  assert.match(plan.session.prompt, /git -C \/repos\/feature-x-wt/);
  assert.match(plan.session.prompt, /\.git\/worktrees/);
  assert.match(plan.session.prompt, /leave the repository's other checkouts alone/);
  // The general half of the prompt is still there, and still names both sides.
  assert.match(plan.session.prompt, /Rebase `feature\/x` onto `main` in this repository/);
  assert.match(plan.session.prompt, /- src\/a\.ts/);
});

test("the pair's sentences name the branch that moved and the base, in that order", () => {
  // The row pressed is `feature/x`; the base is `main`, read before the checkout
  // moved. Handing the plan the clicked row as the display ref would print the pair
  // backwards ("Rebased main onto feature/x").
  const plan = planAiRebase({ outcome: pair(), displayRef: pair().baseBranch, cwd: "/repo", t });
  const sentence = t(plan.notice.key, plan.notice.params);
  assert.match(sentence, /Rebased feature\/x onto main/);
  assert.doesNotMatch(sentence, /Rebased main onto feature\/x/);
});
