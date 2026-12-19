import { existsSync } from "node:fs";
import path from "node:path";
import { resolveExistingPath } from "../paths";
import { getGitDashboardStore } from "./dashboard-store";
import { GitCommandError, GIT_NETWORK_TIMEOUT_MS, type GitRunOptions } from "./core/git-executor";
import { BranchShiftError, BranchShiftErrorCode } from "./errors";
import { emitGitStateChanged } from "./events";
import type { GitService } from "./git-service";
import { queryGraphPage, type LogQueryParams } from "./log-queries";
import type { RepoRuntime } from "./repo-registry";
import { discoverWorkspaceRepos, invalidateGitWorkspace, repoLabel, resolveRepoRuntime } from "./workspace";
import type { CommitRequest, CommitSelection } from "./types";

/**
 * The Git command surface the panel calls, replacing Branchshift's VS Code
 * message router.
 *
 * Branchshift's webview posted `{ type: "request", command, params, repoId }` to
 * the extension host, which resolved `repoId` to a `GitService` and dispatched to
 * a handler. Here the same command names and parameters are dispatched in the
 * Next.js server process, and every request is bound to a repository discovered
 * from an authorized project cwd (see lib/git/workspace.ts).
 *
 * Two invariants:
 * - Only the commands in `COMMANDS` can run. No command takes a shell string,
 *   an argv array, or a repository path from the client.
 * - Refs, hashes and file paths are validated before they reach git, so a
 *   request cannot smuggle an option (`--uploadpack`, `--exec`) or a path that
 *   leaves the checkout.
 */

const REPO_AGNOSTIC_COMMANDS = new Set<string>(["getRepos"]);

/** Commands that change repository state; each publishes a refresh scope. */
const MUTATION_SCOPES: Record<string, "all" | "branches" | "status" | "mergeState" | "log"> = {
  checkoutBranch: "all",
  createBranch: "branches",
  createBranchFromCommit: "branches",
  createBranchAndPush: "branches",
  deleteBranch: "branches",
  deleteRemoteBranch: "branches",
  renameBranch: "branches",
  mergeBranch: "all",
  mergeBranchForAgent: "all",
  rebaseBranchForAgent: "all",
  mergeAction: "all",
  rebaseBranch: "all",
  rebaseAction: "all",
  checkoutAndRebase: "all",
  checkoutAndRebaseBranchForAgent: "all",
  pushBranch: "branches",
  executePush: "branches",
  updateBranch: "branches",
  pullBranch: "all",
  pullRebase: "all",
  pullMerge: "all",
  fetchBranch: "branches",
  fetchAll: "branches",
  commitChanges: "all",
  commitAndPush: "all",
  amendCommit: "all",
  stageFile: "status",
  unstageFile: "status",
  stageAll: "status",
  unstageAll: "status",
  rollbackFile: "status",
  rollbackFiles: "status",
  deleteFiles: "status",
  shelveChanges: "all",
  unshelveChanges: "all",
  unshelveFile: "all",
  deleteShelve: "all",
  ideaShelveChanges: "all",
  ideaUnshelveChanges: "all",
  deleteIdeaShelf: "all",
  importPatches: "all",
  checkoutCommit: "all",
  cherryPick: "all",
  cherryPickAction: "all",
  cherryPickFileChanges: "status",
  createTag: "branches",
  resetToCommit: "all",
  revertCommit: "all",
  revertFileChanges: "status",
  dropCommit: "all",
  acceptOurs: "mergeState",
  acceptTheirs: "mergeState",
  saveMergedContent: "mergeState",
  setFavorite: "branches",
};

type CommandHandler = (params: Record<string, unknown>, context: CommandContext) => Promise<unknown>;

/**
 * One piece of the initial snapshot: an answer, or git's own words about why not.
 * A slice that failed is reported by the view that reads it, with its own retry;
 * one broken read is not a panel that shows nothing.
 */
export type GitSlice<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string; recovery?: string } };

interface CommandContext {
  cwd: string;
  runtime: RepoRuntime;
  git: GitService;
  rootPath: string;
}

/** A failure the route renders as `{ code, message, recovery }`, like the bridge did. */
export class GitCommandFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly recovery?: string,
  ) {
    super(message);
    this.name = "GitCommandFailure";
  }
}

/**
 * Publish a mutation that ran in a **checkout other than the one the row was pressed
 * in** — the branch of a `Checkout and rebase` pair that is checked out in a linked
 * worktree is rebased in that worktree, and its panels have to redraw. A repository's
 * id is its checkout's root, so the common case (the pair ran here) answers nothing.
 */
function publishMovedCheckout(context: CommandContext, cwd: string | undefined): void {
  if (cwd && cwd !== context.runtime.descriptor.id) emitGitStateChanged(cwd, "all");
}

// ─── Parameter validation ────────────────────────────────────────────

function requiredString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new GitCommandFailure(BranchShiftErrorCode.UNKNOWN, `${key} is required.`);
  }
  return value;
}

function optionalString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function optionalBoolean(params: Record<string, unknown>, key: string): boolean {
  return params[key] === true;
}

function stringArray(params: Record<string, unknown>, key: string): string[] {
  const value = params[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

/**
 * A branch, tag or ref name handed to git as one argv entry.
 *
 * Git's rev-parse grammar accepts a name that also reads as an option
 * (`--help`, `-b`), a placeholder (`@{u}`), or a range; the range forms and the
 * option-prefixed names are the ones that turn a single ref argument into a
 * second instruction. Only the safe character set is allowed through.
 */
function refName(params: Record<string, unknown>, key: string): string {
  const value = typeof params[key] === "string" ? params[key] : "";
  if (!value.trim()) {
    throw new GitCommandFailure(BranchShiftErrorCode.INVALID_REF, `${key} is required.`);
  }
  assertRefName(value, key);
  return value;
}

function assertRefName(value: string, key: string): void {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._\/+-]*$/.test(value) ||
    value.includes("..") ||
    value.includes("@{") ||
    value.includes("//") ||
    value.endsWith("/") ||
    value.endsWith(".") ||
    value.endsWith(".lock") ||
    value.includes(" ")
  ) {
    throw new GitCommandFailure(
      BranchShiftErrorCode.INVALID_REF,
      `"${value}" is not a usable Git ref name.`,
      `Give ${key} a plain branch or tag name.`,
    );
  }
}

/**
 * A revision: a ref or hash, optionally followed by git's ancestry suffixes
 * (`HEAD^`, `<hash>~3`, `<hash>^0`). The panel builds these to diff a commit
 * against its parent, so the suffixes are part of the grammar — and only them:
 * ranges, `@{…}` placeholders and anything option-shaped stay out of argv.
 */
function revisionArg(params: Record<string, unknown>, key: string): string {
  const value = typeof params[key] === "string" ? params[key].trim() : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._\/-]*(?:\^\d*|~\d+)*$/.test(value) || value.includes("..")) {
    throw new GitCommandFailure(
      BranchShiftErrorCode.INVALID_REF,
      `"${value}" is not a usable Git revision.`,
      `Give ${key} a commit hash or a ref name.`,
    );
  }
  return value;
}

/**
 * An Idea Shelf name. Shelves are a directory under `.idea/shelf/`, so a name
 * with a separator would reach outside the shelf folder — and unshelving runs
 * `git apply` on the patch found there.
 */
function shelfName(params: Record<string, unknown>, key = "shelfName"): string {
  const value = typeof params[key] === "string" ? params[key].trim() : "";
  if (
    !value ||
    value.length > 200 ||
    value === "." ||
    value === ".." ||
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("\0")
  ) {
    throw new GitCommandFailure(
      BranchShiftErrorCode.INVALID_REF,
      `"${value}" is not a usable shelf name.`,
      `Give ${key} a plain name without a path.`,
    );
  }
  return value;
}

function commitHash(params: Record<string, unknown>, key = "hash"): string {
  const value = typeof params[key] === "string" ? params[key].trim() : "";
  if (!/^[0-9a-fA-F]{4,64}$/.test(value)) {
    throw new GitCommandFailure(
      BranchShiftErrorCode.INVALID_REF,
      `${key} must be a commit hash.`,
      "Pick a commit in the graph and retry.",
    );
  }
  return value;
}

/**
 * A stash reference. The panel carries the id git's own `git stash list` format
 * reports (`stash@{3}`); a bare index is accepted too, and anything else —
 * including the `stash@{0}; git init` shape — is refused, because the id is
 * passed to git inside `stash@{…}` expressions.
 */
function stashRef(params: Record<string, unknown>, key = "stashId"): string {
  const value = typeof params[key] === "string" ? params[key].trim() : "";
  const match = value.match(/^(?:stash@\{(\d+)\}|(\d+))$/);
  const index = match?.[1] ?? match?.[2];
  if (index === undefined) {
    throw new GitCommandFailure(
      BranchShiftErrorCode.INVALID_REF,
      `${key} must be a stash reference (stash@{0}).`,
    );
  }
  return `stash@{${index}}`;
}

/**
 * A file path inside the checkout, relative to its root. Git refuses paths
 * outside a repository, but the panel also writes files through plain
 * filesystem calls (`saveMergedContent`, `deleteFiles`), so the boundary is
 * enforced here for every path parameter.
 */
function repoPath(context: CommandContext, value: string, key: string): string {
  const unified = value.replace(/\\/g, "/");
  const segments = unified.split("/").filter(Boolean);
  if (
    !unified ||
    unified.startsWith("/") ||
    /^[a-zA-Z]:/.test(unified) ||
    segments.length === 0 ||
    segments.some((segment) => segment === ".." || segment === ".") ||
    segments[0] === ".git"
  ) {
    throw new GitCommandFailure(
      BranchShiftErrorCode.FILE_NOT_FOUND,
      `"${value}" is outside the repository.`,
      `Pick ${key} from the repository's own file list.`,
    );
  }
  const joined = path.resolve(context.rootPath, ...segments);
  const anchored = resolveExistingPath(path.dirname(joined));
  const realName = path.basename(joined);
  const realFull = path.resolve(anchored, realName);
  const rootReal = resolveExistingPath(context.rootPath);
  const relative = path.relative(rootReal, realFull);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new GitCommandFailure(
      BranchShiftErrorCode.FILE_NOT_FOUND,
      `"${value}" resolves outside the repository.`,
      `Pick ${key} from the repository's own file list.`,
    );
  }
  return segments.join("/");
}

/**
 * `repoPath` for a file path the client knows as an **absolute** path.
 *
 * The Git panel's rows carry repository-relative paths, and `repoPath` is built for
 * them. The file tree and the editor's context menu know the absolute path the shell
 * opened, and a folder the panel shows is not always the repository's own root (a
 * subfolder, a linked worktree of it), so rewriting a prefix off `cwd` would name the
 * wrong file. An absolute value is therefore resolved and required to land inside the
 * checkout — the containment `repoPath` enforces, by the same real-path rule — and is
 * answered repository-relative, the form every file-scoped git read takes.
 */
function clientRepoPath(context: CommandContext, value: string, key: string): string {
  const unified = value.replace(/\\/g, "/");
  const absolute = unified.startsWith("/") || /^[a-zA-Z]:\//.test(unified);
  if (!absolute) return repoPath(context, value, key);
  const realFull = resolveExistingPath(path.resolve(unified));
  const rootReal = resolveExistingPath(context.rootPath);
  const relative = path.relative(rootReal, realFull);
  const segments = relative.split(path.sep).filter(Boolean);
  if (
    !relative ||
    path.isAbsolute(relative) ||
    relative.startsWith("..") ||
    segments.includes("..") ||
    segments.includes(".git")
  ) {
    throw new GitCommandFailure(
      BranchShiftErrorCode.FILE_NOT_FOUND,
      `"${value}" resolves outside the repository.`,
      `Pick ${key} from a file inside the repository.`,
    );
  }
  return segments.join("/");
}

function repoPaths(context: CommandContext, key: string, params: Record<string, unknown>): string[] {
  return stringArray(params, key).map((value) => repoPath(context, value, key));
}

const COMMIT_STATUSES = new Set<CommitSelection["status"]>([
  "added",
  "modified",
  "deleted",
  "renamed",
  "untracked",
  "conflicted",
]);

/**
 * The panel sends the working-tree rows it selected (path, staged flag, status).
 * The paths go through the repository boundary like every other path parameter;
 * the status is re-read from the client's row, which is the only place the
 * index/worktree split is known.
 */
function commitSelections(
  context: CommandContext,
  params: Record<string, unknown>,
): CommitSelection[] {
  const raw = Array.isArray(params.selections) ? params.selections : [];
  return raw.map((entry) => {
    const selection = (entry ?? {}) as Record<string, unknown>;
    const status = String(selection.status ?? "") as CommitSelection["status"];
    if (!COMMIT_STATUSES.has(status)) {
      throw new GitCommandFailure(
        BranchShiftErrorCode.COMMIT_REJECTED,
        "A selected change has an unknown status.",
        "Refresh the change list and select the files again.",
      );
    }
    return {
      path: repoPath(context, String(selection.path ?? ""), "selections[].path"),
      ...(typeof selection.oldPath === "string" && selection.oldPath
        ? { oldPath: repoPath(context, selection.oldPath, "selections[].oldPath") }
        : {}),
      staged: selection.staged === true,
      status,
    };
  });
}

function network(): GitRunOptions {
  return { timeoutMs: GIT_NETWORK_TIMEOUT_MS };
}

/**
 * Fetch the remotes as the **last step of a mutation**, so the re-read the dispatcher
 * publishes the moment the handler returns is a read of the repository as the remote has it,
 * not a re-read of the tracking refs the press left behind.
 *
 * Three presses need it, and the user asked for them by name: **delete a local branch**,
 * **delete a remote branch**, **reset a branch**. Each moves a ref outward, and everything the
 * panel reports about the pair (`ahead`/`behind`, whether the branch survives upstream, which
 * remote-tracking rows are left) is a fact about the remote-tracking refs. Without the fetch
 * the panel redraws from the local cache a beat later and answers with the numbers the press
 * was meant to change — the report that the tree "didn't update" after a delete.
 *
 * **Best effort, always.** The mutation already happened, so a remote that wants a credential,
 * an offline machine, or a checkout with no remote is never reported as a failed delete: the
 * panel's own "read again" press and the file watcher stay the way to see the remote's news.
 *
 * `skipFetch` is the batch's opt-out (a boolean, never a value that reaches git): the branches
 * tree's bulk delete runs one command per ref, and one fetch per ref is ten round trips for a
 * batch of ten. The batch runs a single fetch after its last ref, before its single re-read.
 */
async function fetchRemotesAfterMutation(
  params: Record<string, unknown>,
  context: CommandContext,
): Promise<void> {
  if (params.skipFetch === true) return;
  await context.git.fetchRemotes().catch(() => undefined);
}

// ─── Commands ────────────────────────────────────────────────────────

const COMMANDS: Record<string, CommandHandler> = {
  // Repository switching -------------------------------------------------
  async getRepos(params, context) {
    const workspace = await discoverWorkspaceRepos(context.cwd);
    return {
      repos: workspace.repos.map((repo) => ({
        ...repo,
        label: repoLabel(repo, workspace.repos),
      })),
      activeId: workspace.currentId,
    };
  },

  // Log and graph --------------------------------------------------------
  /**
   * The panel's opening state, in one answer.
   *
   * The panel used to ask for its six pieces of state in six `POST
   * /api/git/execute` requests, and every one of them went through the same
   * repository resolution — a `realpath` and a `git rev-parse` each, times six,
   * times two in React's development double effect — on a page whose six
   * HTTP/1.1 connections are already held by the session's stream, the app's
   * live set, the terminals and the repository's git watcher.
   *
   * What is in here is what the panel shows before the reader touches anything:
   * the branch list with its ahead/behind, the remote groups, and the four
   * pieces of work-tree state (merge, rebase, cherry-pick, conflicts). Nothing
   * in it touches the network: no `git fetch`, no remote round trip. The history
   * (`getGraphData`), the tags, the worktrees and the working-tree changes belong
   * to the view that asks for them, and stay there — a snapshot that waited on
   * a 5 000-commit graph walk would make the header slower, not faster.
   *
   * Each slice answers for itself. A slice that failed carries git's own words,
   * and the view that reads it shows its own failure row with its own retry, as
   * it did with six requests.
   */
  async getGitInitialState(_params, context) {
    const slice = async <T,>(read: () => Promise<T>): Promise<GitSlice<T>> => {
      try {
        return { ok: true, data: await read() };
      } catch (error) {
        const failure = normalizeCommandError(error);
        return { ok: false, error: { code: failure.code, message: failure.message, recovery: failure.recovery } };
      }
    };
    const [branches, remoteBranches, mergeState, rebaseState, cherryPickState, conflicts] = await Promise.all([
      slice(() => context.git.getBranches()),
      slice(() => context.git.getRemoteBranches()),
      slice(() => context.git.getMergeState()),
      slice(() => context.git.getRebaseState()),
      slice(() => context.git.getCherryPickState()),
      slice(() => context.git.getConflictFiles()),
    ]);
    return {
      at: Date.now(),
      repoId: context.runtime.descriptor.id,
      branches,
      remoteBranches,
      mergeState,
      rebaseState,
      cherryPickState,
      conflicts,
    };
  },
  async getGraphData(params, context) {
    return queryGraphPage(context.git, params as LogQueryParams, "first");
  },
  async loadMoreLog(params, context) {
    return queryGraphPage(context.git, params as LogQueryParams, "more");
  },
  async getLog(params, context) {
    return context.git.getLog(params as { maxCount?: number });
  },
  async getCommitFiles(params, context) {
    return context.git.getCommitFiles(commitHash(params));
  },
  async getCommitRangeFiles(params, context) {
    const hashes = stringArray(params, "hashes").map((hash) => {
      if (!/^[0-9a-fA-F]{4,64}$/.test(hash)) throw new GitCommandFailure(BranchShiftErrorCode.INVALID_REF, "hashes must be commit hashes.");
      return hash;
    });
    return context.git.getCommitRangeFiles(hashes);
  },
  async getAheadCommits(params, context) {
    return context.git.getAheadCommits(
      refName(params, "branch"),
      optionalString(params, "remote"),
    );
  },
  async getDiff(params, context) {
    const ref1 = revisionArg(params, "ref1");
    const ref2 = revisionArg(params, "ref2");
    const file = optionalString(params, "file");
    return context.git.getDiff(ref1, ref2, file ? repoPath(context, file, "file") : undefined);
  },
  async getFileContent(params, context) {
    const ref = revisionArg(params, "ref");
    return context.git.getFileContent(ref, repoPath(context, requiredString(params, "filePath"), "filePath"));
  },
  async openFileAtRevision(params, context) {
    // The panel asks for the bytes at a revision; the client opens them as a tab.
    const ref = revisionArg(params, "ref");
    const filePath = repoPath(context, requiredString(params, "filePath"), "filePath");
    const content = await context.git.getFileContent(ref, filePath);
    return { filePath, ref, content };
  },
  async getFileHistory(params, context) {
    const filePath = repoPath(context, requiredString(params, "filePath"), "filePath");
    const maxCount = typeof params.maxCount === "number" ? Math.min(params.maxCount, 500) : 200;
    return context.git.getLog({ maxCount, file: filePath });
  },
  async getGitBlame(params, context) {
    return context.git.getGitBlame(repoPath(context, requiredString(params, "filePath"), "filePath"));
  },
  async getGitHubBlameUrl(params, context) {
    return context.git.getGitHubBlameUrl(
      clientRepoPath(context, requiredString(params, "filePath"), "filePath"),
    );
  },

  // Refs -----------------------------------------------------------------
  async getBranches(_params, context) {
    return context.git.getBranches();
  },
  async getRemoteBranches(_params, context) {
    return context.git.getRemoteBranches();
  },
  async getTags(_params, context) {
    return context.git.getTags();
  },
  async checkoutBranch(params, context) {
    await context.git.checkout(refName(params, "branch"));
    return null;
  },
  async createBranch(params, context) {
    const name = refName(params, "name");
    const startPoint = requiredString(params, "startPoint");
    assertRefName(startPoint, "startPoint");
    await context.git.createBranch(name, startPoint, optionalBoolean(params, "force"));
    if (optionalBoolean(params, "checkout")) await context.git.checkout(name);
    return null;
  },
  async createBranchFromCommit(params, context) {
    const name = refName(params, "name");
    const hash = commitHash(params);
    await context.git.createBranchFromCommit(name, hash, optionalBoolean(params, "force"));
    if (optionalBoolean(params, "checkout")) await context.git.checkout(name);
    return null;
  },
  /**
   * `New branch and Push` (the branches panel's row menu): the branch, then the push that
   * **sets its upstream** (`-u`), so the panel stops showing the new branch as untracked and a
   * later "Push" is a plain push. The push is asked of the branch just made, never of the row's
   * start point: a branch cut from `origin/feature` publishes its own local name.
   *
   * The order matters and the failure is worth naming: if git refuses the push (no remote, no
   * permission, a rejected ref) the branch is already created and the panel's error row says the
   * push failed. Nothing is rolled back — a created branch is work the reader can push by hand,
   * and silently deleting the ref the press just made would destroy what they asked for.
   */
  async createBranchAndPush(params, context) {
    const name = refName(params, "name");
    const startPoint = requiredString(params, "startPoint");
    assertRefName(startPoint, "startPoint");
    const remote = optionalString(params, "remote") ?? "origin";
    assertRefName(remote, "remote");
    await context.git.createBranch(name, startPoint, optionalBoolean(params, "force"));
    if (optionalBoolean(params, "checkout")) await context.git.checkout(name);
    return context.git.push(name, false, remote, undefined, true);
  },
  async deleteBranch(params, context) {
    const remote = optionalString(params, "remote");
    if (remote) {
      throw new GitCommandFailure("GIT_POLICY_BLOCKED", "Deleting remote branches is blocked by the Git safety policy.");
    }
    const name = refName(params, "branch");
    await context.git.deleteBranch(name, optionalBoolean(params, "force"), {
      // Not a git option: the app's own fact about the press — the linked checkout that held
      // this branch was removed in the same press (the branches panel's bulk delete, and the
      // worktree row's own Delete). The service needs it because git's `-d` guard compares the
      // ref against this checkout's HEAD, which for that branch is an unrelated branch, and the
      // reader picked the pair. A boolean, never a string that reaches git.
      worktreeRemoved: optionalBoolean(params, "worktreeRemoved"),
    });
    // Remote deletion is blocked before any local branch mutation; this command only removes
    // the local ref. The row's own news is the branch's, and it is already true; the fetch is what makes the
    // re-read that follows say the **rest** of it — the remote-tracking ref under the branch,
    // the ahead/behind of every row that shared the remote.
    await fetchRemotesAfterMutation(params, context);
    return null;
  },
  async deleteRemoteBranch(params, context) {
    /**
     * One remote branch, and **only** the remote branch.
     *
     * `deleteBranch`'s optional `remote` field deletes the local ref *and* its remote, which
     * is the right thing for a local row and the wrong thing for a remote-tracking one: the
     * remote row's name in git's mouth is the **short** name (`remote-rows.ts`), so asking
     * that pair for `origin/feature` runs `git branch -d feature` first and deletes a local
     * branch the reader never picked. This command takes the pair and touches the remote
     * half alone: `git push <remote> --delete <branch>`, then the tracking ref under it.
     */
    const remote = optionalString(params, "remote") ?? "origin";
    assertRefName(remote, "remote");
    const branch = refName(params, "branch");
    await context.git.deleteRemoteBranch(`${remote}/${branch}`);
    // `git push --delete` moves the remote, and the tracking ref under it goes with the press's
    // own `update-ref -d`; the fetch is the half that brings the **other** rows in that remote
    // up to date, and prunes the tracking refs the remote deleted while the app was quiet.
    await fetchRemotesAfterMutation(params, context);
    return null;
  },
  async renameBranch(params, context) {
    await context.git.renameBranch(refName(params, "oldName"), refName(params, "newName"));
    return null;
  },
  async createTag(params, context) {
    await context.git.createTag(
      refName(params, "tagName"),
      commitHash(params),
      optionalString(params, "message"),
    );
    return null;
  },
  async setFavorite(params, context) {
    const store = await getGitDashboardStore();
    const type = params.type === "remote" || params.type === "tag" ? params.type : "local";
    const name = requiredString(params, "name");
    await store.setFavorite(context.runtime.descriptor.id, type, name, params.favorite === true);
    return store.getPreferences();
  },
  async getBranchDashboardPreferences(_params, context) {
    const store = await getGitDashboardStore();
    return {
      preferences: store.getPreferences(),
      favorites: store.favoritesFor(context.runtime.descriptor.id),
    };
  },
  async setBranchDashboardPreferences(params, context) {
    const store = await getGitDashboardStore();
    return store.updatePreferences({
      showTags: params.showTags !== false,
      singleClickAction: params.singleClickAction === "navigate" ? "navigate" : "filter",
    });
  },

  // Network ------------------------------------------------------------
  async pushBranch(params, context) {
    const branch = refName(params, "branch");
    const remote = optionalString(params, "remote");
    const target = optionalString(params, "targetBranch");
    if (remote) assertRefName(remote, "remote");
    if (target) assertRefName(target, "targetBranch");
    return context.git.push(branch, optionalBoolean(params, "force"), remote ?? "origin", target);
  },
  async executePush(params, context) {
    return COMMANDS.pushBranch?.(params, context);
  },
  async updateBranch(params, context) {
    await context.git.updateBranch(refName(params, "branch"));
    return null;
  },
  async pullBranch(params, context) {
    const branch = optionalString(params, "branch");
    if (branch) assertRefName(branch, "branch");
    await context.git.pull(branch);
    return null;
  },
  async pullRebase(params, context) {
    const branch = optionalString(params, "branch");
    if (branch) assertRefName(branch, "branch");
    await context.git.pullRebase(branch);
    return null;
  },
  async pullMerge(params, context) {
    return COMMANDS.pullBranch?.(params, context);
  },
  async fetchBranch(params, context) {
    // `git fetch` takes a remote, not a branch: Branchshift's "fetch this
    // branch" fetches the remote that owns it and leaves the rest alone.
    const remote = optionalString(params, "remote") ?? optionalString(params, "branch") ?? "origin";
    assertRefName(remote, "remote");
    await context.git.fetch(remote);
    return null;
  },
  async fetchAll(params, context) {
    return COMMANDS.fetchBranch?.({ remote: params.remote ?? "origin" }, context);
  },

  // Merge / rebase / cherry-pick ----------------------------------------
  async mergeBranch(params, context) {
    await context.git.merge(refName(params, "branch"));
    // The merge finished cleanly: the branch it landed in is pushed to its own
    // upstream, so the remote carries what the merge just wrote.
    const push = await context.git.pushAfterCleanOperation(await context.git.getCurrentBranch(), false);
    if (push.error) {
      throw new GitCommandFailure("PUSH_FAILED", `The merge completed, but pushing it failed: ${push.error}`);
    }
    return null;
  },
  async mergeBranchForAgent(params, context) {
    // `AI Merge` from the branch menu: git's own merge first. When git stops on
    // conflicts the checkout is left mid-merge and the conflicted paths come
    // back, because the reader that finishes the merge is an agent session the
    // client starts — nothing here knows about sessions.
    return context.git.mergeWithAgentHandoff(refName(params, "branch"));
  },
  async mergeAction(params, context) {
    if (params.action === "abort") await context.git.mergeAbort();
    else await context.git.mergeContinue();
    return null;
  },
  async rebaseBranch(params, context) {
    await context.git.rebase(requiredString(params, "onto"));
    // The rebase finished cleanly: the branch is pushed to its own upstream with
    // --force-with-lease, the only form that fits rewritten history.
    const push = await context.git.pushAfterCleanOperation(await context.git.getCurrentBranch(), true);
    if (push.error) {
      throw new GitCommandFailure("PUSH_FAILED", `The rebase completed, but pushing it failed: ${push.error}`);
    }
    return null;
  },
  async rebaseBranchForAgent(params, context) {
    // `AI Rebase the current branch onto it` from the branch menu: git's own rebase
    // first. When git stops on a conflict the repository is left mid-rebase and the
    // conflicted paths come back, because the reader that finishes the sequence is an
    // agent session the client starts — nothing here knows about sessions. The plain
    // `rebaseBranch` pulls the upstream afterwards; this one does not. A clean rebase
    // is pushed to the branch's own upstream with --force-with-lease — the only form
    // that fits rewritten history; a branch with no upstream stays local.
    const outcome = await context.git.rebaseWithAgentHandoff(refName(params, "branch"));
    if (outcome.status === "rebased") {
      const push = await context.git.pushAfterCleanOperation(outcome.currentBranch, true);
      if (push.error) {
        throw new GitCommandFailure("PUSH_FAILED", `The rebase completed, but pushing it failed: ${push.error}`);
      }
    }
    return outcome;
  },
  async checkoutAndRebase(params, context) {
    // The pair the branch menu's `Checkout and rebase onto the current branch` runs.
    // The base is **not** the caller's `onto`: at the press the panel names its own
    // current branch, and by the time git rebases, the checkout has moved to the
    // branch that was clicked — which is what made the row a no-op rebase once, with
    // `HEAD` as the parameter. The service reads the base from the checkout before it
    // moves; `onto` travels as the running row's words only.
    const outcome = await context.git.checkoutAndRebase(refName(params, "branch"));
    // A branch checked out in a sibling worktree is rebased **there**, so that
    // checkout's panels redraw too and not only the one the row was pressed in.
    publishMovedCheckout(context, outcome.cwd);
    if (outcome.pushError) {
      throw new GitCommandFailure("PUSH_FAILED", `The rebase completed, but pushing ${outcome.currentBranch ?? "the branch"} failed: ${outcome.pushError}`);
    }
    return null;
  },
  async checkoutAndRebaseBranchForAgent(params, context) {
    // `AI Checkout and rebase onto the current branch`: the same pair, and git's
    // answer comes back whole, because a rebase git stopped on a conflict is finished
    // by an agent session the client starts — in the checkout the rebase is in.
    const outcome = await context.git.checkoutAndRebaseWithAgentHandoff(refName(params, "branch"));
    publishMovedCheckout(context, outcome.cwd);
    if (outcome.pushError) {
      throw new GitCommandFailure("PUSH_FAILED", `The rebase completed, but pushing ${outcome.currentBranch ?? "the branch"} failed: ${outcome.pushError}`);
    }
    return outcome;
  },
  async rebaseAction(params, context) {
    const action = params.action === "abort" || params.action === "skip" ? params.action : "continue";
    await context.git.rebaseAction(action);
    return null;
  },
  async getMergeState(_params, context) {
    return context.git.getMergeState();
  },
  async getRebaseState(_params, context) {
    return context.git.getRebaseState();
  },
  async getCherryPickState(_params, context) {
    return context.git.getCherryPickState();
  },
  async getConflictFiles(_params, context) {
    return context.git.getConflictFiles();
  },
  async getFileVersions(params, context) {
    return context.git.getFileVersions(repoPath(context, requiredString(params, "filePath"), "filePath"));
  },
  async saveMergedContent(params, context) {
    const filePath = repoPath(context, requiredString(params, "filePath"), "filePath");
    const content = typeof params.content === "string" ? params.content : "";
    await context.git.saveMergedContent(filePath, content);
    return null;
  },
  async acceptOurs(params, context) {
    await context.git.acceptOurs(repoPath(context, requiredString(params, "filePath"), "filePath"));
    return null;
  },
  async acceptTheirs(params, context) {
    await context.git.acceptTheirs(repoPath(context, requiredString(params, "filePath"), "filePath"));
    return null;
  },
  async cherryPick(params, context) {
    await context.git.cherryPick(commitHash(params));
    return null;
  },
  async cherryPickAction(params, context) {
    const action = params.action === "abort" || params.action === "skip" ? params.action : "continue";
    await context.git.cherryPickAction(action);
    return null;
  },
  async cherryPickFileChanges(params, context) {
    const hash = commitHash(params);
    for (const filePath of repoPaths(context, "filePaths", params)) {
      await context.git.checkoutFileFromCommit(hash, filePath);
    }
    return null;
  },
  async checkoutCommit(params, context) {
    await context.git.checkoutCommit(commitHash(params));
    return null;
  },
  async resetToCommit(params, context) {
    const mode = params.mode === "soft" || params.mode === "hard" ? params.mode : "mixed";
    await context.git.resetToCommit(commitHash(params), mode);
    // A reset moves the branch off the checkpoint the remote has, and the panel's ahead/behind
    // for that row is a comparison against the tracking ref: fetch, so the re-read that follows
    // says where the branch now stands against the remote rather than against its last cache.
    await fetchRemotesAfterMutation(params, context);
    return null;
  },
  async revertCommit(params, context) {
    await context.git.revertCommit(commitHash(params));
    return null;
  },
  async dropCommit(params, context) {
    await context.git.dropCommit(commitHash(params));
    return null;
  },
  async revertFileChanges(params, context) {
    const hash = commitHash(params);
    const files = await context.git.getCommitFiles(hash);
    for (const filePath of repoPaths(context, "filePaths", params)) {
      const file = files.find((candidate) => candidate.newPath === filePath);
      await context.git.checkoutFileFromParent(hash, filePath, file?.status);
    }
    return null;
  },

  // Working tree and commit --------------------------------------------
  async getStatus(_params, context) {
    return context.git.getStatus();
  },
  async getWorkingTreeChanges(_params, context) {
    return context.git.getWorkingTreeChanges();
  },
  async stageFile(params, context) {
    await context.git.stageFile(repoPath(context, requiredString(params, "filePath"), "filePath"));
    return null;
  },
  async unstageFile(params, context) {
    await context.git.unstageFile(repoPath(context, requiredString(params, "filePath"), "filePath"));
    return null;
  },
  async stageAll(_params, context) {
    await context.git.stageAll();
    return null;
  },
  async unstageAll(_params, context) {
    await context.git.unstageAll();
    return null;
  },
  async commitChanges(params, context) {
    const request: CommitRequest = {
      message: requiredString(params, "message"),
      amend: optionalBoolean(params, "amend"),
      selections: commitSelections(context, params),
    };
    const result = await context.git.commitSelected(request);
    if (!result.ok) {
      throw new GitCommandFailure(result.code, result.message, result.recovery);
    }
    return null;
  },
  async commitAndPush(params, context) {
    const message = requiredString(params, "message");
    const amend = optionalBoolean(params, "amend");
    const selections = commitSelections(context, params);
    if (selections.length) {
      // The panel picks files, and its checkbox no longer stages them, so a push that
      // committed the index would publish files the reader never picked (and skip the ones
      // they did). Send the selection through the same transaction "Commit" uses — it
      // prepares the index around the commit and restores it after — then move the branch.
      // With no selection, this is the old whole-index commit.
      const result = await context.git.commitSelected({ message, amend, selections });
      if (!result.ok) {
        throw new GitCommandFailure(result.code, result.message, result.recovery);
      }
      await context.git.pushCurrentBranch(amend);
      return null;
    }
    await context.git.commitAndPush(message, amend);
    return null;
  },
  async amendCommit(params, context) {
    await context.git.commit(requiredString(params, "message"), true);
    return null;
  },
  async getAmendMessage(_params, context) {
    return context.git.getLastCommitMessage();
  },
  async getRecentCommitMessages(params, context) {
    return context.git.getRecentCommitMessages(
      typeof params.count === "number" ? Math.min(params.count, 100) : 20,
    );
  },
  async rollbackFile(params, context) {
    await context.git.rollbackFile(repoPath(context, requiredString(params, "filePath"), "filePath"));
    return null;
  },
  async rollbackFiles(params, context) {
    for (const filePath of repoPaths(context, "filePaths", params)) {
      await context.git.rollbackFile(filePath);
    }
    return null;
  },
  async deleteFiles(params, context) {
    // Branchshift deleted through the VS Code file service; here the same
    // boundary is the checkout: every path is repo-relative, and a path inside
    // the repository's own object store is refused.
    const { rm } = await import("node:fs/promises");
    for (const filePath of repoPaths(context, "filePaths", params)) {
      if (!existsSync(path.join(context.rootPath, filePath))) {
        throw new GitCommandFailure(BranchShiftErrorCode.FILE_NOT_FOUND, `${filePath} does not exist.`);
      }
      await rm(path.join(context.rootPath, filePath), { recursive: true, force: true });
    }
    return null;
  },

  // Shelf (native stash) and Idea Shelf (.idea/shelf) -------------------
  async getShelves(_params, context) {
    return context.git.getShelves();
  },
  async shelveChanges(params, context) {
    const message = requiredString(params, "message");
    const filePaths = stringArray(params, "filePaths").map((value) => repoPath(context, value, "filePaths"));
    await context.git.shelveChanges(message, filePaths.length ? filePaths : undefined);
    return null;
  },
  async unshelveChanges(params, context) {
    await context.git.unshelveChanges(stashRef(params), params.drop !== false);
    return null;
  },
  async unshelveFile(params, context) {
    // Unshelve the whole entry, then drop every other file's change so the
    // result is the one file the panel asked for.
    const stashId = stashRef(params);
    const filePath = repoPath(context, requiredString(params, "filePath"), "filePath");
    const shelves = await context.git.getShelves();
    const shelf = shelves.find((entry) => entry.id === stashId);
    await context.git.unshelveChanges(stashId, params.drop !== false);
    for (const other of shelf?.files ?? []) {
      if (other === filePath) continue;
      await context.git.rollbackFile(other);
    }
    return null;
  },
  async deleteShelve(params, context) {
    await context.git.deleteShelve(stashRef(params));
    return null;
  },
  async showShelfFileDiff(params, context) {
    const stashId = stashRef(params);
    const filePath = repoPath(context, requiredString(params, "filePath"), "filePath");
    return context.git.getDiff(stashId, "HEAD", filePath);
  },
  async showDiffForWorkingFile(params, context) {
    const filePath = repoPath(context, requiredString(params, "filePath"), "filePath");
    const staged = params.staged === true;
    return context.git.getDiff(staged ? "HEAD" : "", "INDEX", filePath);
  },
  async getIdeaShelves(_params, context) {
    return context.git.getIdeaShelves();
  },
  async ideaShelveChanges(params, context) {
    await context.git.ideaShelveChanges(
      shelfName(params, "name"),
      stringArray(params, "filePaths").map((value) => repoPath(context, value, "filePaths")),
    );
    return null;
  },
  async ideaUnshelveChanges(params, context) {
    await context.git.ideaUnshelveChanges(shelfName(params), params.drop === true);
    return null;
  },
  async deleteIdeaShelf(params, context) {
    await context.git.deleteIdeaShelf(shelfName(params));
    return null;
  },
  async showIdeaShelfFileDiff(params, context) {
    // The Idea Shelf is a patch file on disk (Branchshift's shelfArtifact
    // layout); the panel shows the section for one file, so the patch is read
    // and split here.
    const name = shelfName(params);
    const entries = await context.git.getIdeaShelves();
    const entry = entries.find((candidate) => candidate.name === name);
    if (!entry) {
      throw new GitCommandFailure(BranchShiftErrorCode.FILE_NOT_FOUND, `Shelf "${name}" does not exist.`);
    }
    const { readFile } = await import("node:fs/promises");
    const patch = await readFile(entry.patchPath, "utf8");
    const filePath = params.filePath === undefined ? undefined : repoPath(context, String(params.filePath), "filePath");
    if (!filePath) return patch;
    const sections = patch.split(/(?=^diff --git )/m).filter((section) =>
      section.includes(`/b/${filePath}`) || section.includes(`b/${filePath}`));
    return sections.join("\n");
  },
  async importPatches(params, context) {
    const name = shelfName(params, "name");
    const patchContent = requiredString(params, "patchContent");
    await context.git.importPatchAsShelf(name, patchContent);
    return null;
  },
  async createPatchFromShelf(params, context) {
    const stashId = stashRef(params);
    return context.git.getDiff(`${stashId}^`, stashId);
  },
  async refreshGitState(_params, context) {
    context.git.invalidateCache();
    invalidateGitWorkspace(context.cwd);
    emitGitStateChanged(context.runtime.descriptor.id, "all");
    return null;
  },
};

export type GitCommandName = keyof typeof COMMANDS;

export function isGitCommand(command: string): command is GitCommandName {
  return Object.prototype.hasOwnProperty.call(COMMANDS, command);
}

export function listGitCommands(): string[] {
  return Object.keys(COMMANDS).sort();
}

// ─── Dispatch ────────────────────────────────────────────────────────

export interface GitCommandRequest {
  cwd: string;
  repoId?: string | null;
  command: string;
  params?: Record<string, unknown>;
}

/**
 * Run one Git command. Throws `GitCommandFailure` for anything the panel should
 * show: an unknown command, a repository that is not part of the workspace, a
 * rejected ref/path, or a git error.
 */
export async function runGitCommand(request: GitCommandRequest): Promise<unknown> {
  const command = request.command;
  const handler = COMMANDS[command];
  if (!handler) {
    throw new GitCommandFailure(BranchShiftErrorCode.UNKNOWN, `Unknown Git command "${command}".`);
  }

  const runtime = await resolveRepoRuntime(request.cwd, request.repoId);
  if (!runtime && !REPO_AGNOSTIC_COMMANDS.has(command)) {
    throw new GitCommandFailure(
      BranchShiftErrorCode.REPO_NOT_FOUND,
      "The selected folder is not a Git repository, or it is not an allowed project folder.",
      "Open a project whose folder is a Git checkout.",
    );
  }

  const context: CommandContext = {
    cwd: request.cwd,
    runtime: runtime as RepoRuntime,
    git: (runtime as RepoRuntime).gitService,
    rootPath: (runtime as RepoRuntime).descriptor.rootPath,
  };

  try {
    const result = await handler(request.params ?? {}, context);
    const scope = MUTATION_SCOPES[command];
    if (scope) {
      invalidateGitWorkspace(request.cwd);
      emitGitStateChanged(context.runtime.descriptor.id, scope);
    }
    return result;
  } catch (error) {
    throw normalizeCommandError(error);
  }
}

function normalizeCommandError(error: unknown): GitCommandFailure {
  if (error instanceof GitCommandFailure) return error;
  if (error instanceof BranchShiftError) {
    return new GitCommandFailure(error.code, error.message, error.recovery);
  }
  if (error instanceof GitCommandError) {
    return new GitCommandFailure(
      BranchShiftErrorCode.GIT_COMMAND_FAILED,
      error.stderr.trim() || error.message,
      "Check the repository state and retry.",
    );
  }
  return new GitCommandFailure(
    BranchShiftErrorCode.UNKNOWN,
    error instanceof Error ? error.message : String(error),
  );
}
