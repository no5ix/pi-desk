import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { toNativePath } from "../paths.ts";

// Fork-owned: the branch a checkout is standing on, mid-rebase included.
//
// Every reader of `git worktree list --porcelain` learns a checkout's branch from its
// `branch refs/heads/…` line, and git prints `detached` with **no branch line** while
// the checkout's HEAD is detached. A rebase detaches HEAD for its whole duration —
// including the state the app is built around, the rebase that stops on a conflict and
// sits there — so every one of those readers loses the branch exactly while the rebase
// is open. Measured in the app: a worktree mid-rebase answered no branch, so its branch
// lost the worktree glyph in the composer's picker and in the Git panel's branch rows,
// the picker's current row fell back to the same-named `origin/…` row, and the composer
// chip (which refuses to render without a branch) disappeared, leaving no branch picker
// to open at all.
//
// git records the branch under rebase inside the checkout's own gitdir —
// `rebase-merge/head-name` (the merge backend, the default) or `rebase-apply/head-name`
// (`--apply`) — as `refs/heads/<branch>`. That is the same two files
// `GitService.getRebaseState()` reads for the panel's "Rebasing <branch> — step 1 of 6"
// label, so this module keeps the label and the pickers naming one branch.
//
// The recovery is scoped to a rebase on purpose. A detached checkout in any other state
// (a bare detached HEAD, a cherry-pick, a bisect) records no branch, and inventing one
// would be a guess at the user's HEAD.

/** One `worktree …` block of `git worktree list --porcelain`. */
export interface WorktreeBlock {
  /** The checkout's folder, as git printed it (POSIX separators on Windows). */
  path: string;
  /** The checkout's own gitdir, which is where its operation state lives. */
  gitdir: string | null;
  /** The branch from the `branch` line, git's short form. Null while HEAD is detached. */
  branch: string | null;
  /** True for the block git prints first — the repository's main checkout. */
  isMain: boolean;
  /** True when git marked the entry prunable (its folder is gone). */
  prunable: boolean;
}

/**
 * The porcelain blocks, in git's order, with the main checkout flagged.
 *
 * `isMain` is git's first block, never "the first block that survived a filter": a linked
 * worktree that happens to be listed first is not the project's own folder, and the
 * callers read `isMain` as "this checkout can be removed" / "this branch is not
 * deletable".
 */
export function parseWorktreeBlocks(output: string): WorktreeBlock[] {
  const blocks: WorktreeBlock[] = [];
  let current: WorktreeBlock | null = null;
  const flush = () => {
    if (current?.path) blocks.push(current);
    current = null;
  };
  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      flush();
      current = {
        path: line.slice("worktree ".length).trim(),
        gitdir: null,
        branch: null,
        isMain: blocks.length === 0,
        prunable: false,
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("branch ")) {
      current.branch = shortBranchName(line.slice("branch ".length).trim());
    } else if (line.startsWith("gitdir ")) {
      current.gitdir = line.slice("gitdir ".length).trim();
    } else if (line.startsWith("prunable")) {
      current.prunable = true;
    } else if (!line.trim()) {
      flush();
    }
  }
  flush();
  return blocks;
}

/** `refs/heads/fix/wt/x` → `fix/wt/x`. A name with slashes keeps them. */
export function shortBranchName(ref: string): string | null {
  const name = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
  const trimmed = name.trim();
  // A rebase that started from a detached HEAD records the bare `HEAD`, which names no
  // branch, and git's `branch` line never carries a non-`refs/heads/` ref.
  if (!trimmed || trimmed === "HEAD") return null;
  return trimmed;
}

/** git's two rebase state directories, in the order git writes them. */
export const REBASE_HEAD_NAME_FILES: readonly string[][] = [
  ["rebase-merge", "head-name"],
  ["rebase-apply", "head-name"],
];

/** The branch recorded in a `head-name` file's contents. */
export function branchFromHeadName(contents: string): string | null {
  return shortBranchName(contents.trim());
}

/**
 * The branch this checkout is rebasing, read from its own gitdir, or null when it is not
 * mid-rebase.
 *
 * A rebase is one tiny file in a directory that already exists, read at most once per
 * listed worktree, so this is cheap where it answers and free where it does not (the
 * `existsSync` guard means a normal checkout costs no read).
 */
export function readRebaseBranchName(gitdir: string | null | undefined): string | null {
  if (!gitdir) return null;
  const dir = toNativePath(gitdir);
  for (const parts of REBASE_HEAD_NAME_FILES) {
    const file = join(dir, ...parts);
    try {
      if (!existsSync(file)) continue;
      const branch = branchFromHeadName(readFileSync(file, "utf-8"));
      if (branch) return branch;
    } catch {
      // A gitdir we cannot read answers "no branch", exactly what git's `detached` says.
    }
  }
  return null;
}

/**
 * The branch a listed worktree holds: git's `branch` line, and when HEAD is detached,
 * the branch a rebase in that checkout is operating on.
 *
 * This is the rule every branch picker reads to decide that a branch "is a worktree
 * branch" (the glyph, the row's folder, the checkout that makes `git worktree add`
 * refuse), so it must be one rule, not a parser per caller.
 */
export function branchOfWorktreeBlock(block: Pick<WorktreeBlock, "branch" | "gitdir">): string | null {
  return block.branch ?? readRebaseBranchName(block.gitdir);
}

/** The full ref a branch name maps to, for callers keyed by ref (`refs/heads/fix/x`). */
export function branchRef(name: string): string {
  return `refs/heads/${name}`;
}

/** The checkout that holds a branch: where it is, and whether it is the repository's **main** one. */
export interface WorktreeBranchCheckout {
  path: string;
  isMain: boolean;
}

/**
 * Ask a checkout for its own gitdir, for the detached blocks whose rebase record is read.
 *
 * git prints the `gitdir` line only for a non-standard layout, so the reader is the
 * portable way to reach `<worktree gitdir>/rebase-merge/head-name`. It is called for a
 * detached block only — normally zero times, and once for the worktree a rebase is running in.
 */
export type WorktreeGitDirReader = (worktreePath: string) => Promise<string | null>;

/**
 * Every branch a checkout holds, keyed by its full ref (`refs/heads/<branch>`), detached
 * rebase included.
 *
 * The one reading of `git worktree list --porcelain` that every caller keyed by ref should
 * use, so the picker's glyph, the "checked out in <folder>" row and the delete/update
 * guards all agree about which branch belongs to which checkout — during a rebase too.
 */
export async function readWorktreeBranchCheckouts(
  output: string,
  readGitDir: WorktreeGitDirReader,
): Promise<Map<string, WorktreeBranchCheckout>> {
  const result = new Map<string, WorktreeBranchCheckout>();
  for (const block of parseWorktreeBlocks(output)) {
    if (!block.path) continue;
    const entry: WorktreeBranchCheckout = { path: block.path, isMain: block.isMain };
    if (block.branch) {
      result.set(branchRef(block.branch), entry);
      continue;
    }
    const branch = readRebaseBranchName(block.gitdir ?? (await readGitDir(block.path)));
    if (branch) result.set(branchRef(branch), entry);
  }
  return result;
}
