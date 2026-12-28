import { realpath } from "node:fs/promises";
import path from "node:path";
import { isCwdAllowed } from "../file-access.ts";
import { invalidateGitChangesCache } from "../git-changes.ts";
import { GitExecutor } from "./core/git-executor.ts";
import { GitService } from "./git-service.ts";
import { inspectGitRepo } from "./repo-discovery.ts";
import type { RepoDescriptor, RepoRuntime, RepositoryPaths } from "./repo-registry.ts";

/**
 * Repository resolution for the Git panel.
 *
 * Branchshift discovered repositories from the VS Code workspace folders and kept
 * them in a `RepoRegistry` the extension host owned. pi-desk has no workspace
 * folders: its unit of work is a project cwd, which may be a plain folder, the
 * main checkout, a linked worktree, a subdirectory of a checkout, or a folder
 * holding several repositories.
 *
 * Every repository the panel may act on is therefore discovered *from an
 * authorized cwd*: the checkout the cwd belongs to, every other worktree of that
 * same repository (a worktree is its own checkout with its own index and HEAD, so
 * it is its own repository for Git's purposes), and the repositories nested
 * directly under the cwd. A `repoId` from the browser is only accepted when it is
 * one of those, and its path must sit inside an allowed file root — the panel
 * cannot be pointed at an arbitrary repository.
 */

/** Repositories found under one cwd, in display order. */
export interface WorkspaceRepos {
  cwd: string;
  /** The checkout the cwd belongs to, null when the cwd is not inside one. */
  currentId: string | null;
  /**
   * The repository's **main** checkout (the primary worktree, git's own sense):
   * the main checkout itself when the cwd is inside one, and a linked worktree's
   * main checkout too. The Git switcher resolves a linked checkout's project
   * through this — a worktree folder is not a project of its own, even when the
   * sidebar lists it as one because sessions ran in it. Null when the cwd is not
   * inside a work-tree, and for a bare repository, whose main "checkout" is not
   * a folder.
   */
  mainWorktreeRoot: string | null;
  repos: (RepoDescriptor & { isWorktree: boolean; branch: string | null })[];
}

interface RegistryEntry {
  runtime: RepoRuntime;
  expiresAt: number;
}

declare global {
  var __piGitRepoRegistry: Map<string, RegistryEntry> | undefined;
  var __piGitWorkspaceCache: Map<string, { value: WorkspaceRepos; expiresAt: number }> | undefined;
  var __piGitResolvedRepos: Map<string, { value: RepoRuntime | null; expiresAt: number }> | undefined;
  var __piGitProjectRepos: Map<string, { value: ProjectRepoEntry[]; expiresAt: number }> | undefined;
  var __piGitNestedScan: Map<string, { value: string[]; expiresAt: number }> | undefined;
}

const REPO_TTL_MS = 5 * 60_000;
const WORKSPACE_TTL_MS = 5_000;
/**
 * The switcher's project list. The panel's own list is the sidebar's (the shell
 * passes it), so the server's copy is the fallback a surface with no sidebar
 * reads; scanning every session folder and probing each one for a repository is
 * the expensive part, and the answer moves when a session starts, not per keystroke.
 */
const PROJECT_TTL_MS = 60_000;
/** A plain folder may hold many repositories; the switcher lists a bounded set. */
const MAX_NESTED_REPOS = 40;
const SKIPPED_DIRECTORY_NAMES = new Set([
  ".git",
  ".hg",
  ".svn",
  ".next",
  ".next-desktop",
  ".turbo",
  ".cache",
  ".venv",
  ".gradle",
  ".idea",
  ".vscode",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "target",
  "test-results",
  "vendor",
]);

function repoRegistry(): Map<string, RegistryEntry> {
  if (!globalThis.__piGitRepoRegistry) globalThis.__piGitRepoRegistry = new Map();
  return globalThis.__piGitRepoRegistry;
}

function workspaceCache(): Map<string, { value: WorkspaceRepos; expiresAt: number }> {
  if (!globalThis.__piGitWorkspaceCache) globalThis.__piGitWorkspaceCache = new Map();
  return globalThis.__piGitWorkspaceCache;
}

/**
 * A resolved repository, keyed by the `cwd` + `repoId` pair the panel asks with.
 *
 * Every Git command goes through `resolveRepoRuntime`, and each pass cost a
 * `realpath` and a `git rev-parse` for the same answer: the panel's opening
 * burst asked six times in one tick. A mutation clears it, as it clears the rest.
 */
function resolvedRepoCache(): Map<string, { value: RepoRuntime | null; expiresAt: number }> {
  if (!globalThis.__piGitResolvedRepos) globalThis.__piGitResolvedRepos = new Map();
  return globalThis.__piGitResolvedRepos;
}

/** Drop the memo of the app's project list (a project was added, archived, removed). */
export function invalidateProjectRepos(): void {
  globalThis.__piGitProjectRepos = undefined;
}

/**
 * A folder's child checkouts, kept for a moment.
 *
 * Scanning a folder for the repositories directly inside it is the expensive part
 * of a discovery — a readdir and, outside a work tree, a `git rev-parse` per child
 * — and it answers a *list*: the switcher's rows. The per-command answer the panel
 * must never be lied about is its own `cwd`'s status, and that one is never cached
 * as a refusal (see `resolveRepoRuntime` and `discoverWorkspaceRepos`). A list can
 * afford a short window, the same class of staleness the project list already
 * carries, and `invalidateGitWorkspace()` clears it with the rest.
 */
const NESTED_SCAN_TTL_MS = 2_000;

function nestedScanCache(): Map<string, { value: string[]; expiresAt: number }> {
  if (!globalThis.__piGitNestedScan) globalThis.__piGitNestedScan = new Map();
  return globalThis.__piGitNestedScan;
}

async function findNestedRepoRootsCached(cwd: string, options: { onlyWithGitEntry: boolean }): Promise<string[]> {
  const key = `${cwd}\u0000${options.onlyWithGitEntry ? "git" : "all"}`;
  const memo = nestedScanCache();
  const hit = memo.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.value;
  const roots = await findNestedRepoRoots(cwd, options);
  memo.set(key, { value: roots, expiresAt: Date.now() + NESTED_SCAN_TTL_MS });
  return roots;
}

/**
 * The project list, per session root.
 *
 * The list is a read of the session records, so it belongs to the root those
 * records live under: keyed by the root, a test that points the app at its own
 * throwaway session folder never reads the previous root's answer, and a running
 * app keeps one entry.
 */
function projectReposCache(): Map<string, { value: ProjectRepoEntry[]; expiresAt: number }> {
  if (!globalThis.__piGitProjectRepos) globalThis.__piGitProjectRepos = new Map();
  return globalThis.__piGitProjectRepos;
}

/** Drop cached repositories (after a worktree is added/removed, or on demand). */
export function invalidateGitWorkspace(cwd?: string): void {
  // The explorer's change marks read the same tree through `lib/git-changes.ts`;
  // a git mutation that cleared the panel's caches and left the tree's status memo
  // behind would show the old marks in a refreshed panel.
  invalidateGitChangesCache(cwd);
  if (!cwd) {
    repoRegistry().clear();
    workspaceCache().clear();
    resolvedRepoCache().clear();
    nestedScanCache().clear();
    invalidateProjectRepos();
    return;
  }
  workspaceCache().delete(path.resolve(cwd));
  repoRegistry().clear();
  for (const key of [...nestedScanCache().keys()]) {
    // A child scan is keyed by the folder it walked, and a mutation inside a
    // checkout can move the children of the folder above it.
    if (key.startsWith(`${path.resolve(cwd)}\u0000`) || path.resolve(key.split("\u0000")[0]).startsWith(`${path.resolve(cwd)}${path.sep}`)) {
      nestedScanCache().delete(key);
    }
  }
  // The project list is a repository read too: a mutation, a new worktree, a
  // `?refresh=1` on the panel — the switcher's list reloads with the rest, so a
  // reload never leaves a stale project list behind. It is only asked when the
  // switcher opens, so the reload is nearly free.
  invalidateProjectRepos();
  for (const key of [...resolvedRepoCache().keys()]) {
    if (key.startsWith(`${path.resolve(cwd)}\u0000`)) resolvedRepoCache().delete(key);
  }
}

function getGitService(paths: RepositoryPaths): RepoRuntime {
  const registry = repoRegistry();
  const id = paths.workTreeRoot;
  const cached = registry.get(id);
  if (cached && cached.expiresAt > Date.now()) return cached.runtime;
  const runtime: RepoRuntime = {
    descriptor: { id, name: path.basename(id), rootPath: id },
    paths,
    gitService: new GitService(paths),
  };
  registry.set(id, { runtime, expiresAt: Date.now() + REPO_TTL_MS });
  return runtime;
}

interface WorktreeEntry {
  path: string;
  branch: string | null;
  isMain: boolean;
  detached: boolean;
}

/** `git worktree list --porcelain` of the repository the cwd belongs to. */
export async function listRepositoryWorktrees(workTreeRoot: string): Promise<WorktreeEntry[]> {
  const executor = new GitExecutor(workTreeRoot);
  const output = await executor.text(["worktree", "list", "--porcelain"]);
  const entries: WorktreeEntry[] = [];
  let current: { path?: string; branch?: string; detached: boolean; bare: boolean } | null = null;
  const flush = () => {
    if (current?.path && !current.bare) {
      entries.push({
        path: current.path,
        branch: current.branch ? current.branch.replace(/^refs\/heads\//, "") : null,
        isMain: entries.length === 0,
        detached: current.detached,
      });
    }
    current = null;
  };
  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      flush();
      current = { path: line.slice("worktree ".length), detached: false, bare: false };
    } else if (!current) {
      continue;
    } else if (line === "detached") {
      current.detached = true;
    } else if (line === "bare") {
      current.bare = true;
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length);
    }
  }
  flush();
  return entries;
}

/** The child probes of a container folder run this many at a time. */
const NESTED_PROBE_CONCURRENCY = 8;

/** Does `directory` carry a Git directory of its own (a checkout, a worktree, a submodule)? */
async function hasGitEntry(directory: string): Promise<boolean> {
  try {
    await (await import("node:fs/promises")).lstat(path.join(directory, ".git"));
    return true;
  } catch {
    return false;
  }
}

/**
 * The repositories directly inside `cwd`, in directory order.
 *
 * `onlyWithGitEntry` is the whole cost of this function, so it is said out loud.
 * When `cwd` is *itself* the root of a work tree, every child of it is inside
 * that work tree: a `git rev-parse --is-inside-work-tree` run in a child with no
 * `.git` of its own answers the parent's root, which `discoverWorkspaceRepos`
 * already has and deduplicates by work-tree root. So on a repository root the
 * probe of a plain child folder is a git process spent to agree with what is
 * already known — and a project root of this size is fifteen of them, spawned
 * one after another, on the panel's first paint. A nested checkout always carries
 * a `.git` entry: a directory for a normal clone, a gitdir link for a worktree
 * or a submodule.
 *
 * Outside a work tree (`cwd` a plain folder, a workspace container) every child
 * is asked, exactly as before: that is the monorepo-with-nested-checkouts case
 * the switcher exists for.
 */
async function findNestedRepoRoots(cwd: string, options: { onlyWithGitEntry: boolean }): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  let names: string[];
  try {
    names = await readdir(cwd);
  } catch {
    return [];
  }
  const candidates = names
    .filter((name) => !SKIPPED_DIRECTORY_NAMES.has(name) && !name.startsWith("."))
    .sort();
  const asked: string[] = [];
  for (const name of candidates) {
    const candidate = path.join(cwd, name);
    if (options.onlyWithGitEntry && !(await hasGitEntry(candidate))) continue;
    asked.push(candidate);
    if (asked.length >= MAX_NESTED_REPOS) break;
  }

  // The probes are independent: run them a few at a time, in a fixed order, so a
  // folder of nested checkouts costs the slowest probe and not their sum.
  const found: string[] = [];
  const queue = [...asked];
  const workers = Array.from({ length: Math.min(NESTED_PROBE_CONCURRENCY, queue.length) }, async () => {
    for (let candidate = queue.shift(); candidate !== undefined; candidate = queue.shift()) {
      try {
        const probe = new GitExecutor(candidate);
        await probe.text(["rev-parse", "--is-inside-work-tree"]);
        found.push(candidate);
      } catch {
        // Not a repository: a plain folder of a container.
      }
    }
  });
  await Promise.all(workers);
  return found
    .sort((left, right) => asked.indexOf(left) - asked.indexOf(right))
    .slice(0, MAX_NESTED_REPOS);
}

/** Every repository the panel can act on, discovered from `cwd`. */
export async function discoverWorkspaceRepos(cwd: string): Promise<WorkspaceRepos> {
  const cacheKey = path.resolve(cwd);
  const cached = workspaceCache().get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const empty: WorkspaceRepos = { cwd: cacheKey, currentId: null, mainWorktreeRoot: null, repos: [] };
  if (!(await isCwdAllowed(cacheKey))) return empty;

  const repos: WorkspaceRepos["repos"] = [];
  const seen = new Set<string>();
  const add = async (candidate: string, isWorktree: boolean) => {
    try {
      const paths = await inspectGitRepo(candidate);
      if (seen.has(paths.workTreeRoot)) return;
      seen.add(paths.workTreeRoot);
      const runtime = getGitService(paths);
      let branch: string | null = null;
      try {
        branch = await runtime.gitService.getCurrentBranch();
      } catch {
        branch = null;
      }
      repos.push({ ...runtime.descriptor, isWorktree, branch });
    } catch {
      // Not a checkout: the cwd may be a plain folder.
    }
  };

  let currentId: string | null = null;
  let mainWorktreeRoot: string | null = null;
  try {
    const paths = await inspectGitRepo(cacheKey);
    currentId = paths.workTreeRoot;
    // The cwd's own checkout first, then its sibling worktrees of the same repo.
    await add(cacheKey, false);
    let worktrees: WorktreeEntry[] = [];
    try {
      worktrees = await listRepositoryWorktrees(paths.workTreeRoot);
    } catch {
      worktrees = [];
    }
    // The list's first entry is the repository's main checkout, so a linked
    // worktree's cwd can be answered with the checkout the project lives in.
    mainWorktreeRoot = worktrees.find((worktree) => worktree.isMain)?.path ?? null;
    for (const worktree of worktrees) {
      if (worktree.path === paths.workTreeRoot) continue;
      await add(worktree.path, true);
    }
  } catch {
    currentId = null;
    mainWorktreeRoot = null;
  }
  // A folder that only contains repositories: list the ones directly inside it.
  // Inside a work tree, only the children that carry a `.git` of their own are
  // asked — see `findNestedRepoRoots`.
  for (const nested of await findNestedRepoRootsCached(cacheKey, { onlyWithGitEntry: currentId !== null })) {
    await add(nested, false);
  }

  const value: WorkspaceRepos = { cwd: cacheKey, currentId, mainWorktreeRoot, repos };
  // The memo keeps a discovery that found something. An answer of "no repository
  // here" is never stored: a checkout appears in a folder the app cannot see —
  // `git init` in a terminal, a worktree added, a folder moved into the allowed
  // roots — and a memoised "no repositories" is a panel that keeps answering
  // `REPO_NOT_FOUND` about a checkout sitting in front of it, for the whole
  // window. Re-reading a plain folder costs the one `git rev-parse` it cost before
  // the memo existed; the win is the warm repository, which is the answer kept.
  if (currentId !== null || repos.length > 0) {
    workspaceCache().set(cacheKey, { value, expiresAt: Date.now() + WORKSPACE_TTL_MS });
  }
  return value;
}

/** The Git service for one repository of a workspace, or null when it is not part of it. */
export async function resolveRepoRuntime(
  cwd: string,
  repoId?: string | null,
): Promise<RepoRuntime | null> {
  const cacheKey = `${path.resolve(cwd)}\u0000${repoId ?? ""}`;
  const memo = resolvedRepoCache().get(cacheKey);
  if (memo && memo.expiresAt > Date.now()) return memo.value;

  const resolved = await resolveRepoRuntimeUncached(cwd, repoId);
  // Only a resolution is memoised, never a refusal. A folder becomes a repository
  // the app cannot see — `git init` in a terminal, a project added, a folder moved
  // into the allowed roots — and a memoised `null` is a `REPO_NOT_FOUND` that
  // outlives the reason: the panel keeps answering "not a repository" for a
  // checkout that is sitting right there, for the whole window.
  if (resolved) resolvedRepoCache().set(cacheKey, { value: resolved, expiresAt: Date.now() + WORKSPACE_TTL_MS });
  return resolved;
}

async function resolveRepoRuntimeUncached(
  cwd: string,
  repoId?: string | null,
): Promise<RepoRuntime | null> {
  if (!(await isCwdAllowed(cwd))) return null;
  const workspace = await discoverWorkspaceRepos(cwd);
  const wanted = repoId ?? workspace.currentId;
  if (!wanted) return null;
  // A browser-supplied repoId is only honoured when discovery reached it from the
  // authorized cwd: the same repository's worktrees, or a checkout nested in it.
  if (!workspace.repos.some((repo) => repo.id === wanted)) return null;
  let target: string;
  try {
    target = await realpath(path.resolve(wanted));
  } catch {
    return null;
  }
  try {
    const paths = await inspectGitRepo(target);
    if (paths.workTreeRoot !== target) return null;
    return getGitService(paths);
  } catch {
    return null;
  }
}

/** A project the app knows, as the Git panel's switcher reads it. */
export interface ProjectRepoEntry {
  path: string;
  name: string;
  branch: string | null;
  isWorktree: boolean;
  /**
   * False for a folder with no repository in it. The switcher is the app's
   * project list, so such a folder is listed like every other one — the panel
   * simply has nothing to read there, and says so.
   */
  isRepo: boolean;
}

/**
 * The projects of the app's own list — the folders the sessions live in.
 *
 * Branchshift's repo switcher listed the IDE's open projects, and that was the
 * point of it: the Git view switched between the same folders the editor was
 * working in. pi-desk has no IDE: its project list is the session sidebar's, so
 * the panel reads the same list — the same folders, the same display names, and
 * all of them. The list is the project list, not a list of repositories: a
 * project without a repository is answered with `isRepo: false` and is left in,
 * because leaving it out makes the panel's list disagree with the sidebar's.
 * A folder that no longer exists, or that the app is not allowed to read, is
 * the exception: there is nothing to switch to, and nothing to say about it.
 */
export async function listProjectRepos(): Promise<ProjectRepoEntry[]> {
  // Keyed by the agent directory the session records live under, the same root
  // the scanner reads: a test that points the app at a throwaway agent directory
  // never reads the previous root's list, and a running app keeps one entry.
  const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
  const key = path.resolve(getAgentDir());
  const cache = projectReposCache();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const entries = await readProjectRepos();
  cache.set(key, { value: entries, expiresAt: Date.now() + PROJECT_TTL_MS });
  return entries;
}

async function readProjectRepos(): Promise<ProjectRepoEntry[]> {
  const { listSessionsIncremental } = await import("../session-list-scanner");
  const sessions = await listSessionsIncremental({ deferDetails: true });
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const session of sessions) {
    const cwd = session.cwd;
    if (typeof cwd !== "string" || !cwd.startsWith("/") || seen.has(cwd)) continue;
    seen.add(cwd);
    roots.push(cwd);
  }

  // The sidebar's names: a bare basename, with parent segments only where two
  // projects share one. The switcher and the sidebar must say the same word for
  // the same folder, so the shared rule is used here too (lib/project-display.ts).
  const { getProjectDisplayNames } = await import("../project-display");
  const displayNames = getProjectDisplayNames(roots);

  const { execFile } = await import("node:child_process");
  const { stat } = await import("node:fs/promises");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  // A read-only probe: never prompt, never page, and the user's own git config
  // stays in force (safe.directory and the like live there).
  const probeEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", GIT_PAGER: "cat" };

  const entries = await Promise.all(roots.map(async (root): Promise<ProjectRepoEntry | null> => {
    if (!(await isCwdAllowed(root))) return null;
    try {
      if (!(await stat(root)).isDirectory()) return null;
    } catch {
      return null;
    }
    const name = displayNames.get(root) ?? path.basename(root);
    let paths;
    try {
      paths = await inspectGitRepo(root);
    } catch {
      // No repository here. The project is still a project.
      return { path: root, name, branch: null, isWorktree: false, isRepo: false };
    }
    let branch: string | null = null;
    try {
      const { stdout } = await run("git", ["-C", root, "rev-parse", "--abbrev-ref", "HEAD"], {
        env: probeEnv,
        maxBuffer: 1024 * 1024,
      });
      branch = stdout.trim() || null;
      if (branch === "HEAD") branch = null;
    } catch {
      branch = null;
    }
    return {
      path: root,
      name,
      branch,
      isWorktree: paths.gitDir !== paths.commonDir,
      isRepo: true,
    };
  }));

  return entries
    .filter((entry): entry is ProjectRepoEntry => entry !== null)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

/** Label list for the switcher: disambiguate same-named repos by their parent folder. */
export function repoLabel(
  target: RepoDescriptor,
  all: RepoDescriptor[],
): string {
  const sameName = all.filter((repo) => repo.name === target.name).length;
  if (sameName <= 1) return target.name;
  return `${target.name} (${path.basename(path.dirname(target.rootPath))}/${target.name})`;
}
