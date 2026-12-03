import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const {
  branchFromHeadName,
  branchOfWorktreeBlock,
  branchRef,
  parseWorktreeBlocks,
  readRebaseBranchName,
  readWorktreeBranchCheckouts,
  shortBranchName,
} = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./worktree-head-branch.ts");

/**
 * git 2.54's own output for a repository whose linked worktree is stopped on a rebase
 * conflict: the linked block prints `detached` with no `branch` line, and the `gitdir`
 * line is not printed for the standard layout. This is the shape that made a worktree
 * branch lose its worktree mark for the length of the rebase.
 */
const REBASE_IN_PROGRESS = [
  "worktree /repo",
  "HEAD 9558653cd9bd5923cb9a1556a7b0a1cddeb4d38a",
  "branch refs/heads/main",
  "",
  "worktree /repo-worktrees/feat",
  "HEAD 9558653cd9bd5923cb9a1556a7b0a1cddeb4d38a",
  "detached",
  "",
].join("\n");

test("the porcelain blocks keep git's order and flag the main checkout", () => {
  const blocks = parseWorktreeBlocks(REBASE_IN_PROGRESS);
  assert.deepEqual(blocks, [
    { path: "/repo", gitdir: null, branch: "main", isMain: true, prunable: false },
    { path: "/repo-worktrees/feat", gitdir: null, branch: null, isMain: false, prunable: false },
  ], "the detached block answers no branch, exactly as git printed it");
  assert.equal(branchOfWorktreeBlock(blocks[0]), "main");
  assert.equal(branchOfWorktreeBlock(blocks[1]), null, "detached with no gitdir to read is no branch, not a guess");
});

test("a gitdir and a prunable reason are read when git prints them", () => {
  const [block] = parseWorktreeBlocks([
    "worktree /linked",
    "HEAD 0000000000000000000000000000000000000000",
    "detached",
    "gitdir /repo/.git/worktrees/linked",
    "prunable gitdir file points to non-existent location",
    "",
  ].join("\n"));
  assert.equal(block.gitdir, "/repo/.git/worktrees/linked");
  assert.equal(block.prunable, true);
  assert.equal(block.branch, null);
});

test("a branch name keeps its slashes and a bare HEAD names nothing", () => {
  assert.equal(shortBranchName("refs/heads/fix/wt/x"), "fix/wt/x");
  assert.equal(shortBranchName("HEAD"), null);
  assert.equal(shortBranchName("   "), null);
  assert.equal(branchRef("fix/wt/x"), "refs/heads/fix/wt/x");
  assert.equal(branchFromHeadName("refs/heads/feat\n"), "feat");
  assert.equal(branchFromHeadName("HEAD\n"), null, "a rebase that started from a detached HEAD records no branch");
});

test("the branch under rebase is read from the checkout's own record", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-web-rebase-head-"));
  try {
    // A normal checkout: no rebase state at all.
    const plain = join(base, "plain-git");
    await mkdir(plain, { recursive: true });
    assert.equal(readRebaseBranchName(plain), null);
    assert.equal(readRebaseBranchName(null), null, "a worktree with no gitdir to read answers no branch");

    // The merge backend, the default `git rebase`.
    const merge = join(base, "merge-git");
    await mkdir(join(merge, "rebase-merge"), { recursive: true });
    await writeFile(join(merge, "rebase-merge", "head-name"), "refs/heads/feat\n");
    assert.equal(readRebaseBranchName(merge), "feat");

    // The am backend (`git rebase --apply`).
    const apply = join(base, "apply-git");
    await mkdir(join(apply, "rebase-apply"), { recursive: true });
    await writeFile(join(apply, "rebase-apply", "head-name"), "refs/heads/fix/wt/x\n");
    assert.equal(readRebaseBranchName(apply), "fix/wt/x");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a worktree mid-rebase still holds its branch, so the pickers keep the worktree mark", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-web-worktree-checkouts-"));
  try {
    const gitdir = join(base, "wt-feat-git");
    await mkdir(join(gitdir, "rebase-merge"), { recursive: true });
    await writeFile(join(gitdir, "rebase-merge", "head-name"), "refs/heads/feat\n");

    const asked = [];
    const checkouts = await readWorktreeBranchCheckouts(REBASE_IN_PROGRESS, async (path) => {
      asked.push(path);
      return path === "/repo-worktrees/feat" ? gitdir : null;
    });

    assert.deepEqual([...asked], ["/repo-worktrees/feat"], "only the detached block is asked for its gitdir");
    assert.deepEqual(checkouts.get("refs/heads/main"), { path: "/repo", isMain: true });
    assert.deepEqual(
      checkouts.get("refs/heads/feat"),
      { path: "/repo-worktrees/feat", isMain: false },
      "the rebasing branch is still held by its linked worktree",
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
