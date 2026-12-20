export interface CommitNode {
  hash: string;
  shortHash: string;
  parents: string[];
  authorName: string;
  authorEmail: string;
  authorDate: string; // ISO 8601
  subject: string;
  body: string;
  refs: RefInfo[];
  reachableFromCurrent?: boolean;
}

export interface RefInfo {
  type: "branch" | "remote-branch" | "tag" | "HEAD";
  name: string;
}

/** postMessage 传输用 Record（Map 不可 JSON 序列化） */
export interface GraphData {
  commits: CommitNode[];
  lanes: Record<string, LaneInfo>;
}

export interface LaneInfo {
  column: number;
  color: number;
  lines: LaneLine[];
}

export interface LaneLine {
  fromColumn: number;
  toColumn: number;
  toCommit: string;
  type: "straight" | "merge-left" | "merge-right" | "fork-left" | "fork-right";
  /** Parent is hidden by current filter window; keep relation for later pages. */
  hiddenParent?: boolean;
}

export interface LaneSnapshot {
  activeLanes: (string | null)[];
  laneColors: (number | null)[];
  nextColorIndex: number;
  /** legacy field for backward compatibility when reading old snapshots */
  colorIndex?: number;
}

export interface GraphLayoutResult {
  graphData: GraphData;
  snapshot: LaneSnapshot;
}

export interface BranchInfo {
  name: string;
  fullRef: string;
  isRemote: boolean;
  isCurrent: boolean;
  /** Repository default branch (origin/HEAD, init.defaultBranch, main/master). */
  isDefault?: boolean;
  upstream?: string;
  checkedOutWorktreePath?: string;
  /**
   * True when `checkedOutWorktreePath` names the repository's **main** checkout (git lists
   * it first in `worktree list --porcelain`). It matters to anything that deletes a branch
   * that another checkout holds: a *linked* worktree is removable, the main checkout is the
   * project's own folder, so a branch it holds cannot be deleted by removing its checkout.
   */
  checkedOutWorktreeIsMain?: boolean;
  ahead: number;
  behind: number;
  lastCommitHash: string;
}

/**
 * `getRemoteBranches` answers per remote, because that is what the name carries:
 * `origin/feature` is the branch `feature` under the remote `origin`. A client
 * that reads this as a flat list of `BranchInfo` finds no `name` at all, and the
 * branch tree crashes on it — which is why the shape is named here.
 */
export interface RemoteBranchGroup {
  remote: string;
  branches: string[];
}

export interface TagInfo {
  name: string;
  fullRef: string;
  hash: string;
  targetCommitHash: string;
  isAnnotated: boolean;
  message?: string;
}

export interface FileStatus {
  path: string;
  oldPath?: string;
  indexStatus: string;
  workTreeStatus: string;
}

export interface DiffFile {
  oldPath: string;
  newPath: string;
  status: "added" | "deleted" | "modified" | "renamed" | "copied";
  isBinary: boolean;
}

export type LogRevision =
  | { kind: "all" }
  | { kind: "ref"; ref: string }
  | { kind: "range"; excludeRef: string; includeRef: string };

export interface LogOptions {
  maxCount?: number; // default 200
  skip?: number;
  revision?: LogRevision;
  branch?: string; // specific branch, default every branch, remote and tag
  author?: string;
  search?: string; // --grep
  file?: string;
  since?: string;
  until?: string;
}

export interface MergeState {
  isMerging: boolean;
  mergeHead?: string;
  mergeMsg?: string;
}

export interface CherryPickState {
  isCherryPicking: boolean;
  cherryPickHead?: string;
}

export interface FileVersions {
  base: string;
  ours: string;
  theirs: string;
  language: string;
}

export interface MergeResult {
  merged: string;
  conflicts: ConflictRegion[];
  hasConflict: boolean;
}

export interface ConflictRegion {
  index: number;
  oursStart: number;
  oursEnd: number;
  theirsStart: number;
  theirsEnd: number;
  baseStart: number;
  baseEnd: number;
  oursContent: string;
  theirsContent: string;
  baseContent: string;
  mergedStart: number;
  mergedEnd: number;
}

/** Working tree file change for the commit panel */
export interface WorkingTreeFile {
  path: string;
  oldPath?: string;
  status:
    | "added"
    | "modified"
    | "deleted"
    | "renamed"
    | "untracked"
    | "conflicted";
  staged: boolean;
}

export interface CommitSelection {
  path: string;
  oldPath?: string;
  staged: boolean;
  status: WorkingTreeFile["status"];
}

export interface CommitRequest {
  message: string;
  amend: boolean;
  selections: readonly CommitSelection[];
}

/** Shelf entry (git stash based) */
export interface ShelveEntry {
  id: string; // stash@{n}
  message: string;
  date: string;
  branch: string;
  files: string[];
}

/** IDEA-compatible shelf entry (patch-file based in .idea/shelf/) */
export interface IdeaShelfEntry {
  name: string;
  description: string;
  date: string; // ISO date
  patchPath: string;
  files: string[];
}

/**
 * The answer the branch menu's `AI Merge` gets back from git.
 *
 * `merged` is a working tree with the merge commit in it. `conflicts` is a
 * repository left **mid-merge** (`MERGE_HEAD` present) with the conflicted paths
 * listed — the state an agent session is started to finish. `failed` is git
 * refusing to merge at all, with its own words in `message` and nothing left
 * behind to finish.
 *
 * `failed` names its reason (`reason`), because the shell answers each one
 * differently and the shell must not read git's exit code: git exits non-zero for
 * a conflicted merge, for a merge it refused, **and** for a merge that was
 * already in progress when the item was clicked. Telling those apart from the
 * exit code is what left the user with an agent session pointed at somebody
 * else's merge.
 */
export interface AgentMergeOutcome {
  status: "merged" | "conflicts" | "failed";
  /** The branch checked out when the merge was asked for. */
  currentBranch: string | null;
  /** The branch that was asked to come in. */
  targetBranch: string;
  /** The conflicted paths, repository-relative. Empty unless `conflicts`. */
  conflicts: string[];
  /** git's own words, when it had any. */
  message: string;
  /** Why the merge was refused. Only present on `status: "failed"`. */
  reason?: AgentMergeFailureReason;
  /**
   * The short hash of the commit a clean merge created, verified after the fact
   * (two parents). Null when git reported success without making a commit —
   * a fast-forward, which moves the branch without a merge commit.
   */
  mergeCommit?: string | null;
  /** The target branch's upstream (`origin/main`), when it has one. */
  upstream?: string | null;
}

/**
 * The refusals `AI Merge` distinguishes. Each is checked **before** git runs, so
 * the answer is the app's sentence and not git's, and so the working tree is
 * never touched by a merge that was going to be refused anyway.
 */
export type AgentMergeFailureReason =
  | "mergeInProgress"
  | "rebaseInProgress"
  | "cherryPickInProgress"
  | "uncommittedChanges"
  | "refGone"
  | "detachedHead"
  | "sameBranch"
  | "other";

/**
 * The answer the branch menu's `AI Rebase the current branch onto it` gets back
 * from git. The shape is `AI Merge`'s, because the two questions are the same
 * question asked of a different git command: run it, and when it stops on a
 * conflict hand the half-finished sequence to a reader.
 *
 * `rebased` is a branch whose commits git replayed cleanly. `conflicts` is a
 * repository left **mid-rebase** (`.git/rebase-merge` or `.git/rebase-apply`
 * present) with the conflicted paths listed — the state an agent session is
 * started to finish. `failed` is git refusing to rebase at all, with its own
 * words in `message` and nothing left behind to finish.
 *
 * The refusals are checked **before** git runs, for the same reason `AI Merge`
 * checks them: git exits non-zero for a conflicted rebase, for a rebase it
 * refused, **and** for a rebase that was already in progress when the row was
 * clicked. Reading the exit code is what would open a session told to finish
 * "the rebase the app just started" inside a rebase the user started an hour ago.
 */
export interface AgentRebaseOutcome {
  status: "rebased" | "conflicts" | "failed";
  /** The branch that was rebased (the one checked out when the row was pressed). */
  currentBranch: string | null;
  /** The ref the branch was replayed onto. */
  targetBranch: string;
  /** The conflicted paths, repository-relative. Empty unless `conflicts`. */
  conflicts: string[];
  /** git's own words, when it had any. */
  message: string;
  /** Why the rebase was refused. Only present on `status: "failed"`. */
  reason?: AgentRebaseFailureReason;
  /**
   * The short hash of HEAD after a clean rebase, read from the repository rather
   * than parsed out of git's output. Null when git would not answer.
   */
  headCommit?: string | null;
  /** The branch's upstream (`origin/feature`), when it has one. */
  upstream?: string | null;
  /**
   * True when the finished rebase was published — a **plain** push to the branch's
   * own upstream, never a force push. Absent/false when there was no upstream, and
   * when the push ran and git refused it (see `pushError`).
   */
  pushed?: boolean;
  /**
   * git's sentence when the push was attempted and refused (the classic
   * non-fast-forward over the history the remote still holds). Only present when a
   * push ran and failed; the rebase itself completed and is not undone by it.
   */
  pushError?: string | null;
  /**
   * The checkout the rebase ran in, for the pair the menu runs as
   * `AI Checkout and rebase onto the current branch`.
   *
   * A branch checked out in a **linked worktree** cannot be checked out a second time
   * in the checkout the row was pressed in, and it does not need to be: it is already
   * the current branch in its own folder, so the pair runs **there**. The session that
   * finishes a conflicted rebase then belongs to that folder — the project and the
   * branch the reader is told about are the ones the rebase is standing in. Absent
   * when the operation names no checkout of its own (`AI Rebase`).
   */
  cwd?: string;
  /** True when `cwd` is a linked worktree, not the checkout the request came from. */
  inLinkedWorktree?: boolean;
  /**
   * The branch the rebase replayed onto, read from the checkout **before** the pair
   * moved anything. `HEAD` cannot be asked after a checkout, because by then it names
   * the branch that was just checked out — the bug this menu row had.
   */
  baseBranch?: string | null;
}

/**
 * The refusals `AI Rebase` distinguishes. Identical to the merge's list — the
 * states a rebase must not enter are the states a merge must not enter, and one
 * list means the two items can never drift apart on which repository states they
 * refuse to touch.
 */
export type AgentRebaseFailureReason = AgentMergeFailureReason;
