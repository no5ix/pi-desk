import type { GitExecutor } from "../core/git-executor.ts";
import { readWorktreeBranchCheckouts, type WorktreeBranchCheckout } from "../worktree-head-branch.ts";
import type { BranchInfo } from "../types.ts";
import { resolveDefaultBranchName } from "./default-branch.ts";
import { parseGitRef } from "./ref-parser.ts";

const FIELD_SEP = "\x00";
const REF_FMT_FIELD_SEP = "%00";

export class RefService {
  private readonly executor: GitExecutor;

  constructor(executor: GitExecutor) {
    this.executor = executor;
  }

  async getBranches(): Promise<BranchInfo[]> {
    const branchFormat = [
      "%(refname:short)",
      "%(refname)",
      "%(HEAD)",
      "%(upstream:short)",
      "%(upstream:track,nobracket)",
      "%(objectname)",
      "%(upstream:remotename)",
      "%(upstream:remoteref)",
    ].join(REF_FMT_FIELD_SEP);
    const worktreeCheckouts = await readWorktreeCheckouts(
      await this.executor
        .text(["worktree", "list", "--porcelain"])
        .catch(() => ""),
      this.executor,
    );
    const localOutput = await this.executor.text([
      "branch",
      `--format=${branchFormat}`,
    ]);
    const remoteOutput = await this.executor
      .text(["branch", "-r", `--format=${branchFormat}`])
      .catch(() => "");
    // The upstreams of every branch in two reads, not two per branch. The list of
    // names already came out of one `git branch --format`, and that line carries
    // the branch's configured upstream (`%(upstream:short)`) and how far it has
    // moved from it (`%(upstream:track)`). What is left to look up is the config
    // for a branch git does not show as tracked, and the counts for a branch whose
    // upstream was only *inferred* from the remote's names — one read each.
    const configuredUpstreams = await readConfiguredUpstreams(this.executor);

    const remoteNames = new Set(
      remoteOutput
        .trim()
        .split("\n")
        .map((line) => line.split(FIELD_SEP)[0]?.trim() ?? "")
        .filter(Boolean),
    );
    const localBranches = await parseBranchOutput(
      localOutput,
      false,
      worktreeCheckouts,
      this.executor,
      remoteNames,
      configuredUpstreams,
    );
    // Pin target for the branch tree: resolved after the names are known, and
    // only a name with a local branch is ever marked.
    const defaultName = await resolveDefaultBranchName(
      this.executor,
      localBranches.map((branch) => branch.name),
    );

    return [
      ...localBranches.map((branch) => ({
        ...branch,
        isDefault: branch.name === defaultName,
      })),
      ...(await parseBranchOutput(
        remoteOutput,
        true,
        worktreeCheckouts,
        this.executor,
      )),
    ];
  }
}

async function parseBranchOutput(
  output: string,
  isRemote: boolean,
  worktreeCheckouts: ReadonlyMap<string, WorktreeCheckout>,
  executor: GitExecutor,
  availableRemoteNames: ReadonlySet<string> = new Set(),
  configuredUpstreams: ReadonlyMap<string, { displayName: string; trackingRef: string }> = new Map(),
): Promise<BranchInfo[]> {
  const branches: BranchInfo[] = [];
  for (const line of output.trim().split("\n")) {
    if (!line.trim()) continue;
    const fields = line.split(FIELD_SEP);
    const name = fields[0]?.trim() ?? "";
    // A detached HEAD is listed as `(HEAD detached at <sha>)` in the name
    // fields. It is a status line, not a branch — the panel reports detachment
    // from HEAD — and a real `for-each-ref` refname always starts with `refs/`.
    const fullRef =
      fields[1]?.trim() ?? `refs/${isRemote ? "remotes" : "heads"}/${name}`;
    if (!fullRef.startsWith("refs/")) continue;
    const ref = parseGitRef(fullRef, name);
    if (
      ref.kind === "remote" &&
      ref.id.startsWith("refs/remotes/") &&
      ref.id.endsWith("/HEAD") &&
      ref.id.slice("refs/remotes/".length).split("/").length === 2
    ) {
      continue;
    }

    const trackedUpstream = isRemote ? "" : fields[3]?.trim() ?? "";
    let counts = isRemote
      ? { ahead: 0, behind: 0 }
      : parseTrack(fields[4]?.trim() ?? "");
    let upstream = trackedUpstream || undefined;

    if (!isRemote && !trackedUpstream) {
      // Git printed no upstream, so the branch is tracked by git's own rules and
      // the answer is already in the line that named the branch. The lookups here
      // are for the branches git printed bare: one whose config names an upstream
      // git does not show, and one whose upstream is only *inferred* from the
      // remote's branch names — and for the second, git has never compared the
      // two, so one read does it.
      const configured = configuredUpstreams.get(name) ?? null;
      const inferred = configured
        ? undefined
        : inferMatchingRemoteBranch(name, availableRemoteNames);
      const trackingRef = configured?.trackingRef ?? inferred?.trackingRef;
      upstream = configured?.displayName ?? inferred?.displayName ?? upstream;
      if (trackingRef) {
        counts = await countAheadBehind(executor, fullRef, trackingRef, counts);
      }
    }

    const checkout = isRemote ? undefined : worktreeCheckouts.get(ref.id);
    branches.push({
      name: ref.shortName,
      fullRef: ref.id,
      isRemote: ref.kind === "remote",
      isCurrent: !isRemote && fields[2]?.trim() === "*",
      upstream,
      checkedOutWorktreePath: checkout?.path,
      checkedOutWorktreeIsMain: checkout?.isMain,
      ahead: counts.ahead,
      behind: counts.behind,
      lastCommitHash: fields[5]?.trim() ?? "",
    });
  }
  return branches;
}

/**
 * How far a branch sits from its upstream, in one read.
 *
 * The four processes this replaces (`git rev-parse --verify` twice, then two
 * `git rev-list --count`) answered a question git had already answered for a
 * *tracked* branch in the `branch --format` line that listed it, and re-verified
 * two refs that the comparison below verifies by failing on them. A comparison
 * git cannot make — an upstream that has gone — fails here as it failed there,
 * and the branch keeps the counts from the listing.
 */
async function countAheadBehind(
  executor: { text(args: string[]): Promise<string> },
  localRef: string,
  upstreamRef: string,
  fallback: { ahead: number; behind: number },
): Promise<{ ahead: number; behind: number }> {
  try {
    const line = await executor.text([
      "rev-list",
      "--count",
      "--left-right",
      `${localRef}...${upstreamRef}`,
    ]);
    const [ahead, behind] = line.split(/\s+/);
    return {
      ahead: Number.parseInt(ahead, 10) || 0,
      behind: Number.parseInt(behind, 10) || 0,
    };
  } catch {
    return fallback;
  }
}

/**
 * Every branch's configured upstream, in two reads.
 *
 * `git config --get branch.<name>.remote` and `.merge` per branch is two
 * processes for every branch in the list — on a repository of a hundred branches,
 * two hundred processes to ask a question the repository answers at once.
 */
async function readConfiguredUpstreams(
  executor: GitExecutor,
): Promise<Map<string, { displayName: string; trackingRef: string }>> {
  const [remoteOutput, mergeOutput] = await Promise.all([
    executor.text(["config", "--get-regexp", "^branch\\..*\\.remote$"]).catch(() => ""),
    executor.text(["config", "--get-regexp", "^branch\\..*\\.merge$"]).catch(() => ""),
  ]);
  const remotes = parseConfigPairs(remoteOutput);
  const merges = parseConfigPairs(mergeOutput);
  const upstreams = new Map<string, { displayName: string; trackingRef: string }>();
  for (const [branchName, remote] of remotes) {
    const mergeRef = merges.get(branchName);
    if (!remote || !mergeRef || remote === ".") continue;
    const branch = mergeRef.startsWith("refs/heads/")
      ? mergeRef.slice("refs/heads/".length)
      : mergeRef;
    upstreams.set(branchName, {
      displayName: `${remote}/${branch}`,
      trackingRef: `refs/remotes/${remote}/${branch}`,
    });
  }
  return upstreams;
}

/** The lines of `git config --get-regexp`: `branch.main.remote origin`. */
function parseConfigPairs(output: string): Map<string, string> {
  const pairs = new Map<string, string>();
  for (const line of output.split("\n")) {
    const match = line.match(/^branch\.(.+)\.(?:remote|merge)\s+(.*)$/);
    if (!match) continue;
    pairs.set(match[1], match[2].trim());
  }
  return pairs;
}

function inferMatchingRemoteBranch(
  branchName: string,
  remoteNames: ReadonlySet<string>,
): { displayName: string; trackingRef: string } | null {
  const candidates = [...remoteNames].filter(
    (name) => name.slice(name.indexOf("/") + 1) === branchName,
  );
  const selected = candidates.includes(`origin/${branchName}`)
    ? `origin/${branchName}`
    : candidates.length === 1
      ? candidates[0]
      : undefined;
  if (!selected) return null;
  return {
    displayName: selected,
    trackingRef: `refs/remotes/${selected}`,
  };
}

function parseTrack(track: string): { ahead: number; behind: number } {
  const ahead = Number(track.match(/ahead (\d+)/)?.[1] ?? 0);
  const behind = Number(track.match(/behind (\d+)/)?.[1] ?? 0);
  return { ahead, behind };
}

/** A checkout that holds a branch: where it is, and whether it is the repository's **main** one. */
type WorktreeCheckout = WorktreeBranchCheckout;

/**
 * `branch ref` -> the checkout that holds it, read from `worktree list --porcelain`.
 *
 * The **main** checkout is the first block git prints (the rule `lib/git/workspace.ts`
 * reads the same output by, and what git's own documentation states). Naming it matters
 * to a delete: a linked worktree is a checkout the app can remove, so the branch it
 * holds is deletable — while the main checkout is the project's own folder, which is
 * never removable, so a branch it holds stays where it is.
 *
 * A checkout **mid-rebase** prints `detached` and no `branch` line: git detaches HEAD for
 * the whole rebase, so the naive read drops the branch's checkout for the length of the
 * operation the panel is showing a "Rebasing …" bar for. This map is where the branch row's
 * worktree glyph, its "checked out in <folder>" affordance and its delete guard come from,
 * so the branch is recovered from the checkout's own rebase record — the shared rule in
 * `lib/git/worktree-head-branch.ts`, the same files behind the panel's label.
 */
async function readWorktreeCheckouts(
  output: string,
  executor: GitExecutor,
): Promise<Map<string, WorktreeCheckout>> {
  return readWorktreeBranchCheckouts(output, (worktreePath) => detachedWorktreeGitDir(executor, worktreePath));
}

/**
 * The gitdir of a detached worktree, for its rebase record. git omits the `gitdir` line
 * for the standard layout, so it is asked of the checkout itself. A detached checkout is
 * rare and usually one, so this costs a process only in that case, and a folder git
 * cannot answer for is answered with no branch.
 */
async function detachedWorktreeGitDir(
  executor: GitExecutor,
  worktreePath: string,
): Promise<string | null> {
  if (!worktreePath) return null;
  try {
    return (await executor.text(["-C", worktreePath, "rev-parse", "--absolute-git-dir"])).trim() || null;
  } catch {
    return null;
  }
}
