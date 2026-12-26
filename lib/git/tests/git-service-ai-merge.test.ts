import { scrubGitShimFromPath } from "../../../scripts/test-git.mjs";
scrubGitShimFromPath();

/**
 * `AI Merge`'s git half (`mergeWithAgentHandoff`).
 *
 * The answers the branch menu's item is built on, run against real git
 * repositories in a temp directory: a merge git finishes (and the commit it
 * made, verified), a merge git fast-forwards (which made no commit), a merge git
 * stops on (and must leave **mid-merge** for the session that finishes it), and
 * the refusals — uncommitted changes, a merge, rebase or cherry-pick already in
 * progress, a source branch that is gone, a detached HEAD, the branch that is
 * already checked out. Each refusal is checked **before** git runs, and each one
 * leaves the repository exactly as it was: `AI Merge` must never be the reason a
 * user's state changed.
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

/** A repository on `main`, one commit, clean tree. */
async function initRepo(name: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `pi-ai-merge-${name}-`));
  await git(root, "init", "-b", "main");
  await git(root, "config", "user.name", "Pi Merge Test");
  await git(root, "config", "user.email", "merge-test@example.com");
  await fs.writeFile(path.join(root, "shared.txt"), "one\n");
  await git(root, "add", "shared.txt");
  await git(root, "commit", "-m", "initial");
  return root;
}

async function commitOn(root: string, branch: string, contents: string): Promise<void> {
  await git(root, "checkout", "-b", branch);
  await fs.writeFile(path.join(root, "shared.txt"), contents);
  await git(root, "add", "shared.txt");
  await git(root, "commit", "-m", `${branch} change`);
  await git(root, "checkout", "main");
}

describe("GitService.mergeWithAgentHandoff", () => {
  it("merges cleanly and reports the merge, leaving no merge state", async () => {
    const root = await initRepo("clean");
    try {
      await commitOn(root, "feature", "one\nfeature\n");
      // Both sides moved, so git runs a real three-way merge and **makes a merge
      // commit**. With only the branch ahead, git fast-forwards and creates none —
      // a separate case below, because the notice names the commit it claims. The
      // two sides touch different files: same line, same file, and git is right to
      // call it a conflict, which is the case below.
      await fs.writeFile(path.join(root, "notes.md"), "# notes\n");
      await git(root, "add", "notes.md");
      await git(root, "commit", "-m", "main change");
      const outcome = await serviceFor(root).mergeWithAgentHandoff("feature");

      assert.strictEqual(outcome.status, "merged");
      assert.strictEqual(outcome.currentBranch, "main");
      assert.strictEqual(outcome.targetBranch, "feature");
      assert.deepStrictEqual(outcome.conflicts, []);
      // The branch is in: its commit is an ancestor of HEAD and its content is
      // in the working tree, and there is nothing left to finish.
      await git(root, "merge-base", "--is-ancestor", "feature", "HEAD");
      assert.strictEqual(await fs.readFile(path.join(root, "shared.txt"), "utf8"), "one\nfeature\n");
      await assert.rejects(() => execFileAsync("git", ["rev-parse", "--verify", "MERGE_HEAD"], { cwd: root }));
      assert.strictEqual((await git(root, "status", "--porcelain")).trim(), "", "a clean merge leaves a clean tree");
      // The shell pushes after a merge, and says which commit landed. "git exited
      // 0" is not the verification: the commit has to be the two-parent one git
      // is claimed to have made.
      assert.ok(outcome.mergeCommit, "a real merge names its commit");
      assert.match(String(outcome.mergeCommit), /^[0-9a-f]{6,}$/);
      const parents = (await git(root, "rev-list", "--parents", "-n", "1", "HEAD")).trim().split(/\s+/);
      assert.strictEqual(parents.length, 3, "HEAD is a merge commit: two parents");
      assert.strictEqual((await git(root, "rev-parse", "--short", "HEAD")).trim(), outcome.mergeCommit);
      assert.strictEqual(outcome.upstream, null, "this repo has no remote, and the shell says so instead of pushing");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("names no merge commit for a fast-forward, which made none", async () => {
    const root = await initRepo("fastforward");
    try {
      // `main` has not moved since the branch point, so git fast-forwards: the
      // branch pointer moves and **no commit is created**. A notice naming a
      // merge commit here would describe something the repository does not have.
      await git(root, "checkout", "-b", "feature");
      await fs.writeFile(path.join(root, "later.txt"), "later\n");
      await git(root, "add", "later.txt");
      await git(root, "commit", "-m", "later");
      await git(root, "checkout", "main");

      const outcome = await serviceFor(root).mergeWithAgentHandoff("feature");
      assert.strictEqual(outcome.status, "merged");
      assert.strictEqual(outcome.mergeCommit, null, "a fast-forward makes no merge commit");
      assert.ok(await fs.readFile(path.join(root, "later.txt"), "utf8"));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("reports the upstream the clean merge can be pushed to", async () => {
    const root = await initRepo("upstream");
    const bare = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-merge-remote-"));
    try {
      await git(bare, "init", "--bare", "--initial-branch=main", bare);
      await git(root, "remote", "add", "origin", bare);
      await git(root, "push", "-u", "origin", "main");
      await commitOn(root, "feature", "one\nfeature\n");
      const outcome = await serviceFor(root).mergeWithAgentHandoff("feature");
      assert.strictEqual(outcome.status, "merged");
      assert.strictEqual(outcome.upstream, "origin/main");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(bare, { recursive: true, force: true });
    }
  });


  it("leaves a conflicted merge mid-merge, with the conflicted paths", async () => {
    const root = await initRepo("conflict");
    try {
      await commitOn(root, "feature", "one\nfeature side\n");
      await fs.writeFile(path.join(root, "shared.txt"), "one\nmain side\n");
      await git(root, "add", "shared.txt");
      await git(root, "commit", "-m", "main change");

      const outcome = await serviceFor(root).mergeWithAgentHandoff("feature");

      assert.strictEqual(outcome.status, "conflicts");
      assert.strictEqual(outcome.currentBranch, "main");
      assert.deepStrictEqual(outcome.conflicts, ["shared.txt"]);
      // The handoff is the point: the session that finishes the merge needs the
      // state git stopped in, so the merge is not aborted behind the reader's back.
      assert.strictEqual(await git(root, "rev-parse", "--verify", "MERGE_HEAD").then(() => "merging"), "merging");
      assert.match(outcome.message, /CONFLICT|error/i);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a working tree with uncommitted changes, and touches nothing", async () => {
    const root = await initRepo("refused");
    try {
      await commitOn(root, "feature", "one\nfeature\n");
      // An uncommitted change to the very file the merge would write. The old
      // code let git start and reported git's wall of text; the pre-flight names
      // the same situation as the app's own sentence, and the tree is untouched
      // because nothing ran.
      await fs.writeFile(path.join(root, "shared.txt"), "one\nworking tree\n");

      const outcome = await serviceFor(root).mergeWithAgentHandoff("feature");

      assert.strictEqual(outcome.status, "failed");
      assert.strictEqual(outcome.reason, "uncommittedChanges");
      assert.deepStrictEqual(outcome.conflicts, []);
      assert.match(outcome.message, /uncommitted/i);
      await assert.rejects(() => execFileAsync("git", ["rev-parse", "--verify", "MERGE_HEAD"], { cwd: root }));
      assert.strictEqual(await fs.readFile(path.join(root, "shared.txt"), "utf8"), "one\nworking tree\n", "the user's uncommitted work is untouched");
      assert.strictEqual((await git(root, "rev-parse", "--abbrev-ref", "HEAD")).trim(), "main", "still on the target branch, with nothing started");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  /**
   * The case that made `AI Merge` dangerous. The old answer asked "is
   * `MERGE_HEAD` present?" to tell a conflicted merge from a refused one, and a
   * merge that was **already in progress** answers yes: git refuses the new
   * merge, the code reads "conflicts", and the app opens an agent session
   * prompted to finish "the merge git just started" — inside somebody else's
   * merge. The pre-flight answers before git runs, and the running merge is left
   * exactly as it was.
   */
  it("refuses while a merge is in progress, and leaves that merge alone", async () => {
    const root = await initRepo("merge-in-progress");
    try {
      await commitOn(root, "feature", "one\nfeature side\n");
      await fs.writeFile(path.join(root, "shared.txt"), "one\nmain side\n");
      await git(root, "add", "shared.txt");
      await git(root, "commit", "-m", "main change");
      // Start a merge and leave it conflicted: the state the user is working in.
      await execFileAsync("git", ["merge", "--no-edit", "feature"], { cwd: root }).catch(() => null);
      const mergeHeadBefore = await git(root, "rev-parse", "MERGE_HEAD");

      const outcome = await serviceFor(root).mergeWithAgentHandoff("feature");

      assert.strictEqual(outcome.status, "failed");
      assert.strictEqual(outcome.reason, "mergeInProgress");
      assert.strictEqual(outcome.conflicts.length, 0, "a refusal names no conflicts of its own");
      assert.match(outcome.message, /already in progress/i);
      assert.strictEqual(await git(root, "rev-parse", "MERGE_HEAD"), mergeHeadBefore, "the running merge is not touched");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a source branch that is gone, as a missing branch and not a failed merge", async () => {
    const root = await initRepo("ref-gone");
    try {
      await commitOn(root, "feature", "one\nfeature\n");
      await git(root, "branch", "-D", "feature");
      const outcome = await serviceFor(root).mergeWithAgentHandoff("feature");
      assert.strictEqual(outcome.status, "failed");
      assert.strictEqual(outcome.reason, "refGone");
      assert.match(outcome.message, /no feature in this repository/i);
      await assert.rejects(() => execFileAsync("git", ["rev-parse", "--verify", "MERGE_HEAD"], { cwd: root }));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a detached HEAD: there is no branch to merge into", async () => {
    const root = await initRepo("detached");
    try {
      await commitOn(root, "feature", "one\nfeature\n");
      const head = await git(root, "rev-parse", "HEAD");
      await git(root, "checkout", head);
      const outcome = await serviceFor(root).mergeWithAgentHandoff("feature");
      assert.strictEqual(outcome.status, "failed");
      assert.strictEqual(outcome.reason, "detachedHead");
      assert.strictEqual(outcome.currentBranch, null);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("refuses the branch that is already checked out", async () => {
    const root = await initRepo("same-branch");
    try {
      const outcome = await serviceFor(root).mergeWithAgentHandoff("main");
      assert.strictEqual(outcome.status, "failed");
      assert.strictEqual(outcome.reason, "sameBranch");
      assert.strictEqual((await git(root, "status", "--porcelain")).trim(), "");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a rebase in progress", async () => {
    const root = await initRepo("rebase-in-progress");
    try {
      await commitOn(root, "feature", "one\nfeature\n");
      await fs.writeFile(path.join(root, "shared.txt"), "one\nmain side\n");
      await git(root, "add", "shared.txt");
      await git(root, "commit", "-m", "main change");
      // A rebase that stopped on a conflict owns the checkout the same way.
      await execFileAsync("git", ["rebase", "feature"], { cwd: root }).catch(() => null);
      const outcome = await serviceFor(root).mergeWithAgentHandoff("feature");
      assert.strictEqual(outcome.status, "failed");
      assert.strictEqual(outcome.reason, "rebaseInProgress");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });


  it("says what git said when the branch was already in", async () => {
    const root = await initRepo("uptodate");
    try {
      await commitOn(root, "feature", "one\nfeature\n");
      await serviceFor(root).mergeWithAgentHandoff("feature");
      const second = await serviceFor(root).mergeWithAgentHandoff("feature");

      assert.strictEqual(second.status, "merged");
      assert.match(second.message, /Already up to date/i);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
