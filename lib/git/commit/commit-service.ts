import type { GitExecutor } from "../core/git-executor.ts";
import type { GitOperationResult } from "../core/operation-result.ts";
import { BranchShiftError, BranchShiftErrorCode } from "../errors.ts";
import type { CommitRequest, WorkingTreeFile } from "../types.ts";
import type { WorkingTreeService } from "../working-tree/working-tree-service.ts";
import type { IndexTransaction } from "./index-transaction.ts";
import type { CommitPathSelection } from "./types.ts";

export class CommitService {
  private readonly git: GitExecutor;
  private readonly workingTree: WorkingTreeService;
  private readonly indexTransaction: IndexTransaction;

  constructor(
    git: GitExecutor,
    workingTree: WorkingTreeService,
    indexTransaction: IndexTransaction,
  ) {
    this.git = git;
    this.workingTree = workingTree;
    this.indexTransaction = indexTransaction;
  }

  async commitSelected(
    request: CommitRequest,
  ): Promise<GitOperationResult<void>> {
    if (!request.message.trim()) {
      return this.failure(
        BranchShiftErrorCode.COMMIT_REJECTED,
        "A commit message is required.",
        "Enter a commit message and retry.",
      );
    }
    if (request.selections.length === 0) {
      return this.failure(
        BranchShiftErrorCode.COMMIT_REJECTED,
        "At least one change must be selected.",
        "Select one or more staged or unstaged changes and retry.",
      );
    }

    const selections = this.groupSelections(request);
    const partialFailure = await this.rejectPartialSelection(selections);
    if (partialFailure) return partialFailure;

    try {
      await this.indexTransaction.withPreparedIndex(selections, async () => {
        try {
          const args = ["commit", "-m", request.message];
          if (request.amend) args.push("--amend");
          await this.git.buffer(args);
        } catch (error) {
          if (this.isCancellation(error)) {
            throw new BranchShiftError(
              BranchShiftErrorCode.OPERATION_CANCELLED,
              "The commit was cancelled.",
              "No changes were committed. Retry when ready.",
            );
          }
          if (error instanceof BranchShiftError) throw error;
          throw new BranchShiftError(
            BranchShiftErrorCode.COMMIT_REJECTED,
            `Git rejected the commit. ${this.errorMessage(error)}`,
            "Review the commit output and repository hooks, then retry.",
          );
        }
      });
      return { ok: true, value: undefined };
    } catch (error) {
      if (error instanceof BranchShiftError) {
        return this.failure(error.code, error.message, error.recovery, error);
      }
      return this.failure(
        BranchShiftErrorCode.INDEX_PREPARE_FAILED,
        "Could not prepare the selected changes in the index.",
        "Inspect the repository index and retry.",
        error,
      );
    }
  }

  private groupSelections(request: CommitRequest): CommitPathSelection[] {
    const grouped = new Map<string, CommitPathSelection>();
    for (const item of request.selections) {
      const existing = grouped.get(item.path);
      if (existing) {
        existing.includeIndex ||= item.staged;
        existing.includeWorkingTree ||= !item.staged;
        if (!existing.oldPath && item.oldPath) existing.oldPath = item.oldPath;
        continue;
      }
      grouped.set(item.path, {
        path: item.path,
        ...(item.oldPath ? { oldPath: item.oldPath } : {}),
        includeIndex: item.staged,
        includeWorkingTree: !item.staged,
      });
    }
    return [...grouped.values()];
  }

  private async rejectPartialSelection(
    selections: readonly CommitPathSelection[],
  ): Promise<GitOperationResult<void> | undefined> {
    let current: WorkingTreeFile[];
    try {
      current = await this.workingTree.getWorkingTreeChanges();
    } catch (error) {
      return this.failure(
        BranchShiftErrorCode.INDEX_PREPARE_FAILED,
        "Could not inspect the current staged changes.",
        "Refresh the working tree and retry.",
        error,
      );
    }
    const stagedPaths = new Set(
      current.filter((item) => item.staged).map((item) => item.path),
    );
    const partial = selections.find(
      (item) =>
        item.includeWorkingTree &&
        !item.includeIndex &&
        stagedPaths.has(item.path),
    );
    if (!partial) return undefined;
    return this.failure(
      BranchShiftErrorCode.PARTIAL_FILE_SELECTION_UNSUPPORTED,
      `Cannot select only the working-tree change for "${partial.path}" while excluding its staged change.`,
      "Include both changes, commit the staged change first, or unstage it before retrying.",
    );
  }

  private isCancellation(error: unknown): boolean {
    return (
      (error instanceof BranchShiftError &&
        error.code === BranchShiftErrorCode.OPERATION_CANCELLED) ||
      (error instanceof Error &&
        (error.name === "AbortError" || error.name === "CancellationError"))
    );
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private failure(
    code: (typeof BranchShiftErrorCode)[keyof typeof BranchShiftErrorCode],
    message: string,
    recovery?: string,
    cause?: unknown,
  ): GitOperationResult<void> {
    return {
      ok: false,
      code,
      message,
      ...(recovery !== undefined ? { recovery } : {}),
      ...(cause !== undefined ? { cause } : {}),
    };
  }
}
