import { scrubGitShimFromPath } from "../../../scripts/test-git.mjs";
scrubGitShimFromPath();

// Ported from Branchshift's src/test/git/gitServiceBranchMutations.test.ts: the suites that already
// cover this backend. mocha's global describe/it become node:test imports.
import { describe, it } from "node:test";
import * as assert from "node:assert";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { BranchShiftError, BranchShiftErrorCode } from "../../git/errors.ts";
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

describe("GitService branch mutations", () => {
  it("blocks remote branch deletion and preserves the remote and tracking refs", async () => {
    const repo = await fs.mkdtemp(
      path.join(os.tmpdir(), "branchshift-delete-remote-"),
    );
    const remote = path.join(repo, "remote.git");
    const worktree = path.join(repo, "worktree");
    try {
      await fs.mkdir(worktree);
      await git(repo, "init", "--bare", remote);
      await git(worktree, "init", "-b", "main");
      await git(worktree, "config", "user.name", "BranchShift Test");
      await git(worktree, "config", "user.email", "branchshift@example.com");
      await fs.writeFile(path.join(worktree, "README.md"), "initial\n");
      await git(worktree, "add", "README.md");
      await git(worktree, "commit", "-m", "initial");
      await git(worktree, "remote", "add", "origin", remote);
      await git(worktree, "push", "-u", "origin", "main");
      await git(worktree, "checkout", "-b", "topic");
      await fs.writeFile(path.join(worktree, "topic.txt"), "topic\n");
      await git(worktree, "add", "topic.txt");
      await git(worktree, "commit", "-m", "topic");
      await git(worktree, "push", "-u", "origin", "topic");
      await git(worktree, "checkout", "main");

      assert.strictEqual(
        await git(
          worktree,
          "rev-parse",
          "--verify",
          "refs/remotes/origin/topic",
        ),
        await git(worktree, "rev-parse", "--verify", "refs/heads/topic"),
      );

      await assert.rejects(
        serviceFor(worktree).deleteRemoteBranch("origin/topic"),
        /deleting remote branches is blocked/i,
      );

      assert.notStrictEqual(
        await git(
          worktree,
          "ls-remote",
          "--heads",
          "origin",
          "refs/heads/topic",
        ),
        "",
        "the remote branch remains untouched",
      );
      assert.strictEqual(
        await git(worktree, "rev-parse", "--verify", "refs/remotes/origin/topic"),
        await git(worktree, "rev-parse", "--verify", "refs/heads/topic"),
        "the local remote-tracking ref remains untouched",
      );
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });

  it("blocks force pushes before starting a Git process", async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "branchshift-force-push-"));
    try {
      await assert.rejects(
        serviceFor(repo).push("main", true),
        /force pushes are blocked/i,
      );
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });

  it("blocks push refspecs outside branches/tags and option-like remotes", async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "branchshift-push-ref-policy-"));
    try {
      await assert.rejects(
        serviceFor(repo).push("main", false, "origin", "refs/notes/unsafe"),
        /pushes are limited to branch and tag refs/i,
      );
      await assert.rejects(
        serviceFor(repo).push("main", false, "origin", ":refs/heads/main"),
        /pushes are limited to branch and tag refs/i,
      );
      await assert.rejects(
        serviceFor(repo).push("main", false, "--delete"),
        /pushes are limited to branch and tag refs/i,
      );
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });

  it("reports an unmerged branch as a typed safe-delete rejection", async () => {
    const repo = await fs.mkdtemp(
      path.join(os.tmpdir(), "branchshift-delete-"),
    );
    try {
      await git(repo, "init", "-b", "main");
      await git(repo, "config", "user.name", "BranchShift Test");
      await git(repo, "config", "user.email", "branchshift@example.com");
      await fs.writeFile(path.join(repo, "README.md"), "initial\n");
      await git(repo, "add", "README.md");
      await git(repo, "commit", "-m", "initial");
      await git(repo, "checkout", "-b", "topic");
      await fs.writeFile(path.join(repo, "topic.txt"), "topic\n");
      await git(repo, "add", "topic.txt");
      await git(repo, "commit", "-m", "topic");
      const topicHash = await git(repo, "rev-parse", "HEAD");
      await git(repo, "checkout", "main");

      await assert.rejects(
        serviceFor(repo).deleteBranch("topic", false),
        (error: unknown) =>
          error instanceof BranchShiftError &&
          error.code === BranchShiftErrorCode.BRANCH_NOT_FULLY_MERGED,
      );
      assert.strictEqual(
        await git(repo, "rev-parse", "--verify", "topic"),
        topicHash,
      );

      await serviceFor(repo).deleteBranch("topic", true);
      await assert.rejects(git(repo, "rev-parse", "--verify", "topic"));
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });

  // The pair the branches panel deletes: a branch a **linked worktree** holds goes together with
  // its checkout, because `git branch -d` refuses a branch a standing checkout holds. Once the
  // checkout is removed the guard answers `not fully merged` — measured against this checkout's
  // HEAD, an unrelated branch — and the reader's pair lands half-done: folder in the Trash, ref
  // kept. So the delete carries `worktreeRemoved` and the service finishes the pair **only** when
  // the tip is provably reachable from elsewhere.
  it("deletes a worktree branch the app removed the checkout of, when its tip lives on another ref", async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "branchshift-worktree-delete-"));
    const checkout = path.join(repo, "wt-topic");
    try {
      await git(repo, "init", "-b", "main");
      await git(repo, "config", "user.name", "BranchShift Test");
      await git(repo, "config", "user.email", "branchshift@example.com");
      await fs.writeFile(path.join(repo, "README.md"), "initial\n");
      await git(repo, "add", "README.md");
      await git(repo, "commit", "-m", "initial");
      await git(repo, "checkout", "-b", "topic");
      await fs.writeFile(path.join(repo, "topic.txt"), "topic\n");
      await git(repo, "add", "topic.txt");
      await git(repo, "commit", "-m", "topic");
      const topicHash = await git(repo, "rev-parse", "HEAD");
      // The tip survives the ref: another local branch carries the same commit.
      await git(repo, "branch", "carrier", "topic");
      await git(repo, "checkout", "main");
      await git(repo, "worktree", "add", checkout, "topic");
      await git(repo, "worktree", "remove", checkout);

      // Git's own -d guard refuses this (topic is not merged into main), so the assertion below
      // proves the pair completed through the reachability test and not through git's HEAD check.
      await assert.rejects(git(repo, "branch", "-d", "topic"));

      await serviceFor(repo).deleteBranch("topic", false, { worktreeRemoved: true });

      await assert.rejects(git(repo, "rev-parse", "--verify", "refs/heads/topic"));
      assert.strictEqual(
        await git(repo, "rev-parse", "--verify", "carrier"),
        topicHash,
        "the commits are still reachable, which is the whole licence for the -D",
      );
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });

  it("refuses the worktree pair in words when the branch's commits live on no other ref", async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "branchshift-worktree-keep-"));
    const checkout = path.join(repo, "wt-topic");
    try {
      await git(repo, "init", "-b", "main");
      await git(repo, "config", "user.name", "BranchShift Test");
      await git(repo, "config", "user.email", "branchshift@example.com");
      await fs.writeFile(path.join(repo, "README.md"), "initial\n");
      await git(repo, "add", "README.md");
      await git(repo, "commit", "-m", "initial");
      await git(repo, "checkout", "-b", "topic");
      await fs.writeFile(path.join(repo, "topic.txt"), "topic\n");
      await git(repo, "add", "topic.txt");
      await git(repo, "commit", "-m", "topic");
      const topicHash = await git(repo, "rev-parse", "HEAD");
      await git(repo, "checkout", "main");
      await git(repo, "worktree", "add", checkout, "topic");
      await git(repo, "worktree", "remove", checkout);

      await assert.rejects(
        serviceFor(repo).deleteBranch("topic", false, { worktreeRemoved: true }),
        (error: unknown) =>
          error instanceof BranchShiftError &&
          error.code === BranchShiftErrorCode.BRANCH_WORKTREE_UNMERGED,
      );
      assert.strictEqual(
        await git(repo, "rev-parse", "--verify", "topic"),
        topicHash,
        "a tip on no other ref is never destroyed by a press that did not force it",
      );

      // Force is the press that says so, and it answers.
      await serviceFor(repo).deleteBranch("topic", true, { worktreeRemoved: true });
      await assert.rejects(git(repo, "rev-parse", "--verify", "refs/heads/topic"));
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });
});
