export const BranchShiftErrorCode = {
  GIT_NOT_FOUND: "GIT_NOT_FOUND",
  GIT_COMMAND_FAILED: "GIT_COMMAND_FAILED",
  NOT_A_GIT_REPO: "NOT_A_GIT_REPO",
  REPO_NOT_FOUND: "REPO_NOT_FOUND",
  FILE_NOT_FOUND: "FILE_NOT_FOUND",
  MERGE_CONFLICT: "MERGE_CONFLICT",
  UNKNOWN: "UNKNOWN",
  INVALID_REF: "INVALID_REF",
  BRANCH_NOT_FOUND: "BRANCH_NOT_FOUND",
  BRANCH_NO_UPSTREAM: "BRANCH_NO_UPSTREAM",
  BRANCH_CHECKED_OUT_IN_WORKTREE: "BRANCH_CHECKED_OUT_IN_WORKTREE",
  BRANCH_NON_FAST_FORWARD: "BRANCH_NON_FAST_FORWARD",
  BRANCH_NOT_FULLY_MERGED: "BRANCH_NOT_FULLY_MERGED",
  /** The safe-delete refusal for a branch whose **linked checkout the app removed in the same
   *  press**: the checkout is gone, the ref is not, and its commits live on no other ref. */
  BRANCH_WORKTREE_UNMERGED: "BRANCH_WORKTREE_UNMERGED",
  UNMERGED_PATHS: "UNMERGED_PATHS",
  INDEX_PREPARE_FAILED: "INDEX_PREPARE_FAILED",
  INDEX_RESTORE_FAILED: "INDEX_RESTORE_FAILED",
  PARTIAL_FILE_SELECTION_UNSUPPORTED: "PARTIAL_FILE_SELECTION_UNSUPPORTED",
  UNSUPPORTED_SHELF_CONTENT: "UNSUPPORTED_SHELF_CONTENT",
  COMMIT_REJECTED: "COMMIT_REJECTED",
  OPERATION_CANCELLED: "OPERATION_CANCELLED",
} as const;

export type BranchShiftErrorCode =
  (typeof BranchShiftErrorCode)[keyof typeof BranchShiftErrorCode];

export class BranchShiftError extends Error {
  readonly code: BranchShiftErrorCode;
  readonly recovery?: string;

  constructor(
    code: BranchShiftErrorCode,
    message: string,
    recovery?: string,
  ) {
    super(message);
    this.name = "BranchShiftError";
    this.code = code;
    this.recovery = recovery;
  }
}
