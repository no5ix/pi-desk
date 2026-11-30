/**
 * The remote a branch row belongs to.
 *
 * `git fetch` takes a **remote**, never a branch, so a row's "Fetch its remote" is
 * only honest once the row can name the remote that owns it. Handing it the branch
 * name (`fetchBranch { branch: "feature" }`) asks git for a remote called `feature`
 * and the click does nothing the reader can see.
 *
 * A remote row carries the answer in its own ref (`refs/remotes/origin/feature`); a
 * local row's is the remote of its configured upstream (`origin/feature`); a branch
 * with no upstream is the repository's default remote, the one git reaches for first.
 */
import type { BranchInfo } from "@/lib/git/types";

const REMOTE_TRACKING_REF = /^refs\/remotes\/([^/]+)\//;

/** The remote name git accepts, for any branch row's `BranchInfo`. */
export function branchRemoteName(info: Pick<BranchInfo, "fullRef" | "upstream">): string {
  const tracking = REMOTE_TRACKING_REF.exec(info.fullRef ?? "");
  if (tracking?.[1]) return tracking[1];
  const upstream = typeof info.upstream === "string" ? info.upstream.trim() : "";
  const slash = upstream.indexOf("/");
  if (slash > 0) return upstream.slice(0, slash);
  return "origin";
}
