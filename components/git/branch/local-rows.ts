/**
 * The Local section's rows, in the shape the panel reads.
 *
 * `getBranches` answers **both** halves of the ref list in one call: every local
 * branch, then every remote-tracking branch, distinguished only by the
 * `isRemote` flag (`lib/git/refs/ref-service.ts`). Reading that answer as "the
 * local branches" — which is what the section's name invites — puts
 * `origin/main` in the Local tree, and the branch tree groups a `/`-separated
 * name into a folder. A repository with 89 branches and 58 remote ones therefore
 * drew a Local section of 146 rows with an `origin` folder of 58 in it, and the
 * Remote section below it listed the same 58 again: the same refs twice, one of
 * them under a heading that says they are local.
 *
 * The filter lives here, away from the component, so a test can read the rule
 * without a browser: **a Local row is a row git keeps under `refs/heads`.**
 */
import type { BranchInfo } from "@/lib/git/types";
import type { BranchRow } from "@/lib/branch-tree";

/** A Local row, with the `BranchInfo` the row's menu needs. */
export type GitLocalRow = BranchRow & { info: BranchInfo };

/**
 * The rows of the Local section, in the order the server sent them (git's own
 * recency, the current branch first).
 *
 * `isRemote` is the whole rule. A remote-tracking ref is not a branch this
 * checkout can be moved to, it lives under `refs/remotes/`, and the panel has a
 * Remote section for it — with the operations a remote ref actually has
 * (checkout-as-tracking-branch, merge by its full ref), not the ones a local
 * branch has (rename, delete, update, push).
 */
export function localBranchRows(branches: BranchInfo[] | null | undefined): GitLocalRow[] {
  const rows: GitLocalRow[] = [];
  for (const branch of branches ?? []) {
    if (!branch || typeof branch.name !== "string" || !branch.name) continue;
    // The remote-tracking refs are in this same answer; the Remote section owns
    // them. Dropping them here is what removes the `origin` folder from Local.
    if (branch.isRemote) continue;
    rows.push({
      name: branch.name,
      remote: false,
      kind: branch.isCurrent ? "current" : branch.checkedOutWorktreePath ? "worktree" : "branch",
      holderPath: branch.checkedOutWorktreePath ?? null,
      holderIsMain: false,
      info: branch,
    });
  }
  return rows;
}
