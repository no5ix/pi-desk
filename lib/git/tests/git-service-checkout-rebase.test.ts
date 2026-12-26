import { scrubGitShimFromPath } from "../../../scripts/test-git.mjs";
scrubGitShimFromPath();

/**
 * The branch menu's `Checkout and rebase onto the current branch`, in both of its
 * forms: the plain pair (`checkoutAndRebase`) and the pair that hands a stopped
 * rebase to an agent session (`checkoutAndRebaseWithAgentHandoff`).
 *
 * The first test is the report that started this. On branch `A`, pressing the row
 * for branch `B` checked `B` out and then ran `git rebase HEAD` — and by the time
 * git ran, the checkout had moved: `HEAD` **was** `B`. git answered "already up to
 * date", the row reported success, and `B` had been checked out and never rebased.
 * The base of this pair is the branch the checkout stood on at the press, and only
 * the service can read it in time, so a caller cannot name it wrongly.
 *
 * The rest is the pair's other half, and the worktree rule it carries: the sequence
 * runs in the checkout that **owns** the branch. A branch checked out in a linked
 * worktree is already current there, cannot be checked out twice, and its rebase
 * state lives in that checkout — so the rebase runs there and the answer names that
 * folder (`cwd`, `inLinkedWorktree`), which is where the session that finishes a
 * conflicted rebase has to be opened.
 *
 * Every case runs against real git in a temp directory, because the answers are
 * git's: a stopped rebase, a mid-rebase checkout, a refusal, a pull that must not
 * happen.
 */
import { describe, it } from "node:test";
import * as assert from "node:assert";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { GitService } from "../../git/git-service.ts";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout.trim();
}

function serviceFor(repo: string): GitService {
  return new GitService({
    workTreeRoot: repo,
    gitDir: path.join(repo, ".git"),
    commonDir: path.join(repo, ".git"),
  });
}

/** A repository on `main`, one commit, a clean tree. Paths are realpath'd so they
 *  match what `git worktree list` prints. */
async function initRepo(name: string): Promise<string> {
  const created = await fs.mkdtemp(path.join(os.tmpdir(), `pi-checkout-rebase-${name}-`));
  const root = await fs.realpath(created);
  await git(root, "init", "-b", "main");
  await git(root, "config", "user.name", "Pi Pair Test");
  await git(root, "config", "user.email", "pair-test@example.com");
  await git(root, "config", "commit.gpgsign", "false");
  await fs.writeFile(path.join(root, "shared.txt"), "one\n");
  await git(root, "add", "shared.txt");
  await git(root, "commit", "-m", "initial");
  return root;
}

/** One commit of `files` on the branch the checkout is standing on. */
async function commitFiles(root: string, files: Record<string, string>, message: string): Promise<string> {
  for (const [name, contents] of Object.entries(files)) {
    const target = path.join(root, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents);
  }
  await git(root, "add", "-A");
  await git(root, "commit", "-m", message);
  return git(root, "rev-parse", "HEAD");
}

const currentBranch = (root: string) => git(root, "branch", "--show-current");
const rev = (root: string, what: string) => git(root, "rev-parse", what);
const parents = async (root: string): Promise<string[]> =>
  (await git(root, "rev-list", "--parents", "-n", "1", "HEAD")).trim().split(/\s+/);
const isAncestor = (root: string, ancestor: string, descendant: string) =>
  git(root, "merge-base", "--is-ancestor", ancestor, descendant);
const clean = async (root: string) => (await git(root, "status", "--porcelain")).trim() === "";

/**
 * The branch an open rebase belongs to. A stopped rebase leaves its checkout on a
 * detached HEAD, so the branch is not the checkout's current one: git records it
 * inside that checkout, under `rebase-merge/head-name` (or `rebase-apply` for the
 * apply backend). This is what says the rebase is **that branch's**, in **that**
 * checkout.
 */
async function rebasingBranch(checkout: string): Promise<string | null> {
  const gitDir = await git(checkout, "rev-parse", "--absolute-git-dir");
  for (const rel of [["rebase-merge", "head-name"], ["rebase-apply", "head-name"]] as const) {
    try {
      const match = (await fs.readFile(path.join(gitDir, ...rel), "utf8")).trim().match(/^refs\/heads\/(.+)$/);
      if (match) return match[1];
    } catch {
      // Only one backend's record exists; ask for the other.
    }
  }
  return null;
}

/** `A` and `B` diverged: each has one commit of its own since the branch point. */
async function divergedRepo(name: string): Promise<string> {
  const root = await initRepo(name);
  await git(root, "checkout", "-b", "feature");
  await commitFiles(root, { "feature.txt": "feature work\n" }, "feature work");
  await git(root, "checkout", "main");
  await commitFiles(root, { "notes.md": "# notes\n" }, "main work");
  return root;
}

describe("GitService.checkoutAndRebase", () => {
  it("rebases the checked-out branch onto the branch the press started on", async () => {
    const root = await divergedRepo("pair");
    try {
      const mainBefore = await rev(root, "main");
      const featureBefore = await rev(root, "feature");

      await serviceFor(root).checkoutAndRebase("feature");

      // The checkout moved…
      assert.strictEqual(await currentBranch(root), "feature");
      // …and the branch was really rebased: `main` is now an ancestor of
      // `feature`. This is the assertion the row used to pass silently — with
      // `HEAD` as the base, git rebased `feature` onto itself and said "up to
      // date", so `main` stayed outside the branch's history.
      await isAncestor(root, "main", "HEAD");
      // The replay is one commit of its own on top of `main`, not a merge of it.
      assert.strictEqual(await git(root, "rev-list", "--count", "main..HEAD"), "1");
      assert.strictEqual((await parents(root)).length, 2, "a replayed commit has one parent, not a merge");
      assert.notStrictEqual(await rev(root, "HEAD"), featureBefore, "the branch's commit was rewritten onto the base");
      // The base is the branch the reader was on, and a rebase never moves it.
      assert.strictEqual(await rev(root, "main"), mainBefore);
      assert.ok(await clean(root), "a clean rebase leaves a clean tree");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("does not pull the rebased branch's upstream, which would merge the pre-rebase branch back in", async () => {
    const root = await divergedRepo("upstream");
    const bare = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-checkout-rebase-remote-")));
    try {
      await git(bare, "init", "--bare", "--initial-branch=main", bare);
      await git(root, "remote", "add", "origin", bare);
      await git(root, "push", "-u", "--quiet", "origin", "main");
      await git(root, "checkout", "feature");
      await git(root, "push", "-u", "--quiet", "origin", "feature");
      await git(root, "checkout", "main");
      const pushedFeature = await rev(root, "origin/feature");

      await serviceFor(root).checkoutAndRebase("feature");

      assert.strictEqual(await currentBranch(root), "feature");
      await isAncestor(root, "main", "HEAD");
      // `rebase()` pulls the upstream, and for this pair the pull is the wrong
      // half: `git pull` merges the branch's upstream — the **pre-rebase** commits
      // the remote still holds — straight back in, so the merge commit undoes the
      // replay the row asked for.
      assert.strictEqual((await parents(root)).length, 2, "no merge commit from a pull");
      await assert.rejects(
        () => isAncestor(root, pushedFeature, "HEAD"),
        "the pre-rebase branch the remote holds is not merged back in",
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(bare, { recursive: true, force: true });
    }
  });

  it("refuses the branch that is already checked out, and touches nothing", async () => {
    const root = await divergedRepo("same");
    try {
      const mainBefore = await rev(root, "main");
      await assert.rejects(
        () => serviceFor(root).checkoutAndRebase("main"),
        /branch that is checked out/,
      );
      assert.strictEqual(await currentBranch(root), "main");
      assert.strictEqual(await rev(root, "main"), mainBefore);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a detached HEAD, because the pair has no base branch to name", async () => {
    const root = await divergedRepo("detached");
    try {
      await git(root, "checkout", "--detach", "HEAD");
      await assert.rejects(
        () => serviceFor(root).checkoutAndRebase("feature"),
        /detached/,
      );
      assert.strictEqual(await currentBranch(root), "", "the refusal did not check the branch out");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a branch that is not there, and a remote-tracking ref, which has no branch to check out", async () => {
    const root = await divergedRepo("gone");
    const bare = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-checkout-rebase-remote2-")));
    try {
      await assert.rejects(() => serviceFor(root).checkoutAndRebase("no-such-branch"), /no local branch/);
      assert.strictEqual(await currentBranch(root), "main");

      await git(bare, "init", "--bare", "--initial-branch=main", bare);
      await git(root, "remote", "add", "origin", bare);
      await git(root, "push", "--quiet", "-u", "origin", "main");
      await git(root, "push", "--quiet", "origin", "feature:feature");
      await git(root, "fetch", "--quiet", "origin");
      // `origin/feature` is a ref, not a branch: checking it out lands the reader on
      // a detached HEAD, where a rebase has no branch to move.
      await assert.rejects(() => serviceFor(root).checkoutAndRebase("origin/feature"), /no local branch/);
      assert.strictEqual(await currentBranch(root), "main");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(bare, { recursive: true, force: true });
    }
  });

  it("refuses uncommitted work and leaves the checkout exactly where it was", async () => {
    const root = await divergedRepo("dirty");
    try {
      const mainBefore = await rev(root, "main");
      const featureBefore = await rev(root, "feature");
      await fs.writeFile(path.join(root, "shared.txt"), "one\nedited by hand\n");
      await assert.rejects(
        () => serviceFor(root).checkoutAndRebase("feature"),
        /uncommitted changes/,
      );
      assert.strictEqual(await currentBranch(root), "main", "the pair never started: the checkout did not move");
      assert.strictEqual(await rev(root, "main"), mainBefore);
      assert.strictEqual(await rev(root, "feature"), featureBefore, "and the branch it would have moved did not move");
      assert.strictEqual(
        await fs.readFile(path.join(root, "shared.txt"), "utf8"),
        "one\nedited by hand\n",
        "the reader's edit survives a refusal",
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a rebase already in progress instead of reading its detached HEAD", async () => {
    const root = await initRepo("midself");
    try {
      await git(root, "checkout", "-b", "feature");
      await commitFiles(root, { "shared.txt": "one\nfeature side\n" }, "feature side");
      await commitFiles(root, { "other.txt": "committed on feature\n" }, "a second feature commit");
      await git(root, "checkout", "main");
      await commitFiles(root, { "shared.txt": "one\nmain side\n" }, "main side");
      // A rebase the reader started themselves, stopped on a conflict: HEAD is
      // detached by design, so "check out a branch first" is the wrong advice and
      // the state is the news.
      await git(root, "checkout", "feature");
      await execFileAsync("git", ["rebase", "main"], { cwd: root, env: { ...process.env, LC_ALL: "C" } })
        .then(() => undefined, () => undefined);
      assert.strictEqual(await git(root, "status", "--porcelain").then((out) => out.includes("UU shared.txt")), true);

      const outcome = await serviceFor(root).checkoutAndRebaseWithAgentHandoff("feature");
      assert.strictEqual(outcome.status, "failed");
      assert.strictEqual(outcome.reason, "rebaseInProgress", "the reader's own rebase is named as that");
      assert.match(outcome.message, /rebase is already in progress/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("reports a stopped rebase as a checkout that moved and a sequence left open", async () => {
    const root = await initRepo("conflict");
    try {
      await git(root, "checkout", "-b", "feature");
      await commitFiles(root, { "shared.txt": "one\nfeature side\n" }, "feature side");
      await git(root, "checkout", "main");
      await commitFiles(root, { "shared.txt": "one\nmain side\n" }, "main side");

      // The plain row has no session, so the sentence carries the state: the
      // checkout moved, and the rebase is sitting there unfinished.
      await assert.rejects(
        () => serviceFor(root).checkoutAndRebase("feature"),
        (error: Error) => {
          assert.match(error.message, /mid-rebase onto main/);
          return true;
        },
      );
      assert.strictEqual(await currentBranch(root), "", "a stopped rebase sits on a detached HEAD");
      assert.match(await git(root, "status", "--porcelain"), /UU shared.txt/);
      assert.strictEqual(await rebasingBranch(root), "feature", "the plain row leaves the rebase open for the panel");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("GitService.checkoutAndRebaseWithAgentHandoff", () => {
  /** The panel's checkout plus a linked worktree that holds `feature`. */
  async function worktreeRepo(name: string, featureContents: string): Promise<{ root: string; worktree: string }> {
    const root = await initRepo(name);
    const worktree = path.join(path.dirname(root), `${path.basename(root)}-wt`);
    await git(root, "worktree", "add", "--quiet", worktree, "-b", "feature", "main");
    await commitFiles(worktree, { "shared.txt": featureContents }, "feature side");
    return { root, worktree: await fs.realpath(worktree) };
  }

  it("rebases a worktree branch in its own checkout and names that folder", async () => {
    const { root, worktree } = await worktreeRepo("wt-clean", "one\nfeature work\nfeature more\n");
    try {
      await commitFiles(root, { "notes.md": "# notes\n" }, "main work");
      const mainBefore = await rev(root, "main");

      const outcome = await serviceFor(root).checkoutAndRebaseWithAgentHandoff("feature");

      assert.strictEqual(outcome.status, "rebased");
      // The folder the rebase is in, which is the folder the session belongs to.
      assert.strictEqual(outcome.cwd, worktree);
      assert.strictEqual(outcome.inLinkedWorktree, true);
      assert.strictEqual(outcome.currentBranch, "feature", "the branch that moved");
      assert.strictEqual(outcome.targetBranch, "main", "the base read before anything moved");
      assert.strictEqual(outcome.baseBranch, "main");
      assert.ok(outcome.headCommit, "the new HEAD is named from the repository, not from git's output");

      // It ran there: the branch in the worktree is now on top of `main`.
      await isAncestor(worktree, "main", "HEAD");
      assert.strictEqual(await currentBranch(worktree), "feature");
      // And the checkout the row was pressed in stayed where it was.
      assert.strictEqual(await currentBranch(root), "main");
      assert.strictEqual(await rev(root, "main"), mainBefore);
      assert.ok(await clean(root), "the press did not touch the panel's own checkout");
    } finally {
      await git(root, "worktree", "remove", "--force", worktree).catch(() => undefined);
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(worktree, { recursive: true, force: true });
    }
  });

  it("hands a worktree's conflicted rebase over mid-rebase, with the paths and the folder", async () => {
    const { root, worktree } = await worktreeRepo("wt-conflict", "one\nfeature side\n");
    try {
      await commitFiles(root, { "shared.txt": "one\nmain side\n" }, "main side");

      const outcome = await serviceFor(root).checkoutAndRebaseWithAgentHandoff("feature");

      assert.strictEqual(outcome.status, "conflicts");
      assert.strictEqual(outcome.cwd, worktree);
      assert.strictEqual(outcome.inLinkedWorktree, true);
      assert.strictEqual(outcome.currentBranch, "feature");
      assert.strictEqual(outcome.targetBranch, "main");
      assert.ok(outcome.conflicts.includes("shared.txt"), `the conflicted path is listed: ${outcome.conflicts.join(", ")}`);

      // The rebase is open **in the worktree**, which is where a session has to be
      // opened to finish it.
      assert.match(await git(worktree, "status", "--porcelain"), /UU shared.txt/);
      assert.strictEqual(
        await rebasingBranch(worktree),
        "feature",
        "the open rebase belongs to feature, in that checkout — a detached HEAD is where a stopped rebase sits",
      );
      assert.strictEqual(await currentBranch(worktree), "", "a stopped rebase detaches HEAD by design");
      // The checkout the row was pressed in is untouched: not mid-rebase, still on
      // its own branch, clean.
      assert.ok(await clean(root), "the panel's checkout is clean");
      assert.strictEqual(await currentBranch(root), "main");
    } finally {
      await git(root, "worktree", "remove", "--force", worktree).catch(() => undefined);
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(worktree, { recursive: true, force: true });
    }
  });

  it("refuses a rebase that the linked worktree already has in progress, and leaves it alone", async () => {
    const { root, worktree } = await worktreeRepo("wt-busy", "one\nfeature side\n");
    try {
      await commitFiles(root, { "shared.txt": "one\nmain side\n" }, "main side");
      // The reader's own rebase, stopped in the worktree.
      await execFileAsync("git", ["-C", worktree, "rebase", "main"], {
        cwd: root,
        env: { ...process.env, LC_ALL: "C" },
      }).then(() => undefined, () => undefined);
      assert.match(await git(worktree, "status", "--porcelain"), /UU shared.txt/);
      const worktreeHead = await rev(worktree, "HEAD");

      const outcome = await serviceFor(root).checkoutAndRebaseWithAgentHandoff("feature");

      assert.strictEqual(outcome.status, "failed");
      assert.strictEqual(outcome.reason, "rebaseInProgress");
      assert.strictEqual(outcome.cwd, worktree, "the refusal names the checkout that is busy");
      assert.match(outcome.message, /rebase is already in progress/);
      // Nothing was started on top of the reader's sequence.
      assert.strictEqual(await rev(worktree, "HEAD"), worktreeHead);
      assert.match(await git(worktree, "status", "--porcelain"), /UU shared.txt/);
      assert.strictEqual(await rebasingBranch(worktree), "feature", "the reader's own rebase is left as it was");
      assert.ok(await clean(root));
    } finally {
      await git(root, "worktree", "remove", "--force", worktree).catch(() => undefined);
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(worktree, { recursive: true, force: true });
    }
  });

  it("refuses with the checkout intact when the rebase cannot even be asked", async () => {
    const root = await divergedRepo("refuse");
    try {
      const featureBefore = await rev(root, "feature");
      // A base that is not a branch: the pre-flight answers before the checkout.
      const outcome = await serviceFor(root).checkoutAndRebaseWithAgentHandoff("feature", "HEAD~2");
      assert.strictEqual(outcome.status, "failed");
      assert.strictEqual(outcome.reason, "refGone");
      assert.strictEqual(await currentBranch(root), "main", "the refusal touched no checkout");
      assert.strictEqual(await rev(root, "feature"), featureBefore);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
