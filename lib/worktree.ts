import { execFile } from "child_process";
import { existsSync, mkdirSync, readFileSync, realpath, realpathSync } from "fs";
import { access, lstat } from "fs/promises";
import { basename, dirname, join, normalize, resolve, sep } from "path";
import { promisify } from "util";
import { allowFileRoot } from "./allowed-roots";
import { parseWorktreeBlocks, readRebaseBranchName } from "./git/worktree-head-branch";
import { samePath, toNativePath } from "./paths";
import { errorMessage } from "./errors.ts";
import { userHome } from "./user-home";
import { moveFolderToTrash } from "./trash.ts";

const execFileAsync = promisify(execFile);

// ============================================================================
// Project resolution: cwd → { projectRoot, branch }
//
// A worktree's `git rev-parse --git-common-dir` points at the *main* repo's
// .git directory, so its parent is the project root shared by all worktrees
// (a bare clone is its own root). Non-git directories resolve to themselves.
// Results are cached on globalThis (hot-reload safe) with a short TTL;
// add/remove worktree invalidates eagerly.
// ============================================================================

export interface ProjectInfo {
  projectRoot: string;
  /** Current branch of the cwd, null for non-git dirs or detached HEAD */
  branch: string | null;
  /** True when cwd is a linked worktree (not the main checkout) */
  isWorktree: boolean;
  /** True when cwd is the top-level directory of a checkout (main or linked).
   *  False for repo subdirectories and non-git dirs — the worktree switcher
   *  is only meaningful at the top level. */
  isTopLevel: boolean;
  /** True when `cwd` is a *removed* worktree: the repo this folder branched from
   *  is the project, and `cwd` itself is not a checkout. Set for a folder that is
   *  gone and for one that still stands as a husk git does not know (`removedWorktree()`
   *  is the one rule). Callers that read project state from a folder (models) or run
   *  in it (a prompt) take the repo, or refuse, on this fact. */
  removed?: boolean;
}

export interface WorktreeInfo {
  path: string;
  branch: string | null;
  isMain: boolean;
}

declare global {
  var __piProjectCache: Map<string, { info: ProjectInfo; expiresAt: number }> | undefined;
  var __piProjectRefresh: Map<string, Promise<ProjectInfo>> | undefined;
  var __piProjectCacheGeneration: number | undefined;
}

const PROJECT_CACHE_TTL_MS = 60_000;

function getProjectCache(): Map<string, { info: ProjectInfo; expiresAt: number }> {
  if (!globalThis.__piProjectCache) globalThis.__piProjectCache = new Map();
  return globalThis.__piProjectCache;
}

export function invalidateProjectCache(): void {
  globalThis.__piProjectCache?.clear();
  globalThis.__piProjectCacheGeneration = (globalThis.__piProjectCacheGeneration ?? 0) + 1;
  globalThis.__piProjectRefresh?.clear();
}

async function git(cwd: string, args: string[], timeoutMs = 10_000): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    // Pin the message locale so error-text matching (e.g. the dirty-worktree
    // detection in the DELETE route) works regardless of system language.
    // GIT_TERMINAL_PROMPT=0 makes credential-hungry network commands (fetch)
    // fail fast instead of blocking the timeout on an invisible prompt.
    env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout.trim();
}

/** Spawn failures that clear up on their own: out of fds, processes or memory. */
const TRANSIENT_SPAWN_CODES = new Set(["EMFILE", "ENFILE", "EAGAIN", "ENOMEM"]);

/**
 * A git run that never gave its answer: the spawn failed for want of
 * resources, or git was killed (the timeout). Anything git itself exits with
 * (outside a repository, at a mount point, dubious ownership, a broken .git)
 * and a missing git binary are the folder's answer for now, cached like a
 * resolved repo; caching them also keeps a permanently broken cwd from
 * spawning git and logging on every session list.
 */
function isTransientGitError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code, killed, signal } = error as { code?: unknown; killed?: unknown; signal?: unknown };
  return killed === true || (typeof signal === "string" && signal !== "")
    || (typeof code === "string" && TRANSIENT_SPAWN_CODES.has(code));
}

/**
 * git's own answer that a folder is not a checkout at all ("not a git repository",
 * "not a git repository: (null)" for a `.git` file whose `.git/worktrees/<name>` record is
 * gone). `git()` pins `LC_ALL=C`, so the text is matchable. This is the only git failure
 * that says anything about a *removed* worktree: a `safe.directory` refusal, a permissions
 * problem, or a locked index is a refusal to read a checkout that stands, and reading it as
 * a removal would hand a live worktree's sessions to another project and refuse to run in it.
 */
function isNotAGitRepositoryError(error: unknown): boolean {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const text = typeof stderr === "string" ? stderr : error instanceof Error ? error.message : "";
  return /not a git repository/i.test(text);
}

function realPathOrSelf(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

/**
 * The folder a repository's worktrees group under, from its common git dir.
 * A checkout's `.git` stands in that folder, and so does a bare repo that a
 * `.git` file beside it points at (`project/.bare`). Any other bare clone
 * (`parent/repo.git`) is its own root: its parent may hold other repositories,
 * whose worktrees would otherwise all land in one project.
 */
function repoRootFromCommonDir(commonDir: string): string {
  const parent = dirname(commonDir);
  if (basename(commonDir) === ".git") return parent;
  try {
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(join(parent, ".git"), "utf8"));
    if (match && samePath(realPathOrSelf(resolve(parent, match[1])), realPathOrSelf(commonDir))) return parent;
  } catch {
    // No `.git` file beside it (a `.git` directory belongs to another repo).
  }
  return commonDir;
}

const projectFallback = (cwd: string): ProjectInfo => ({
  projectRoot: cwd, branch: null, isWorktree: false, isTopLevel: false,
});

function pathExists(filePath: string): Promise<boolean> {
  return access(filePath).then(() => true, () => false);
}

const realpathAsync = promisify(realpath);

// Node's JS realpath, as `realpathSync`: `fs/promises.realpath` is the OS one, which on macOS
// rewrites a cwd's letter case and on Windows resolves `subst` drives, so a project would
// group differently from the sync path.
function realPathOrSelfAsync(filePath: string): Promise<string> {
  return realpathAsync(filePath).catch(() => filePath);
}

const inferredRepoChecks = new Map<string, Promise<string | null>>();

function checkInferredRepo(repoRoot: string): Promise<string | null> {
  const current = inferredRepoChecks.get(repoRoot);
  if (current) return current;
  const task = (async () => {
    const isRepo = await pathExists(join(repoRoot, ".git"))
      || (await Promise.all(["HEAD", "objects", "refs"].map((name) => pathExists(join(repoRoot, name))))).every(Boolean);
    return isRepo ? realPathOrSelfAsync(repoRoot) : null;
  })().finally(() => inferredRepoChecks.delete(repoRoot));
  inferredRepoChecks.set(repoRoot, task);
  return task;
}

// A repository's worktree folder is its own path plus this; `removedWorktreeRepo()` strips it back.
const DEFAULT_WORKTREE_BASE_SUFFIX = "-worktrees";

/** `PI_WEB_WORKTREE_BASE_SUFFIX`; blank falls back to the default. */
function worktreeBaseSuffix(): string {
  return process.env.PI_WEB_WORKTREE_BASE_SUFFIX?.trim() || DEFAULT_WORKTREE_BASE_SUFFIX;
}

async function inferRemovedWorktreeAsync(cwd: string): Promise<ProjectInfo | null> {
  const repoRoot = removedWorktreeRepo(cwd);
  const projectRoot = repoRoot && await checkInferredRepo(repoRoot);
  return projectRoot ? removedWorktree(projectRoot, cwd) : null;
}

/** The identity a removed worktree's folder carries: the repo, named by the dir. */
function removedWorktree(projectRoot: string, cwd: string): ProjectInfo {
  return { projectRoot, branch: basename(cwd), isWorktree: true, isTopLevel: true, removed: true };
}

function removedWorktreeRepo(cwd: string): string | null {
  // Spelled as `resolveWorktreeBaseDir()` resolves it: the platform's separators
  // (`/wt` is `\wt` on Windows) and no trailing one.
  const suffix = normalize(worktreeBaseSuffix()).replace(/[\\/]+$/, "");
  const parent = dirname(cwd);
  if (!suffix || !parent.endsWith(suffix)) return null;
  return parent.slice(0, -suffix.length) || null;
}

/**
 * addWorktree() places worktrees in `<repoRoot>-worktrees/<dir>`. When such a
 * directory no longer exists (worktree removed), group its sessions back
 * under the main repo instead of letting them dangle as a phantom project.
 * The dir name is the sanitized branch name — close enough for display.
 *
 * Inference is by that naming convention and a sibling that is a repository
 * (`<repoRoot>/.git`, or a bare clone), never by `git worktree list`: `git worktree remove`
 * deletes the directory *and* its admin entry, so nothing survives to ask. It names one
 * folder and nothing else — the parent of the cwd with `PI_WEB_WORKTREE_BASE_SUFFIX` stripped.
 * `/api/models`, which answers *for* such a cwd, takes the repo as just another cwd and
 * re-checks it against the allowed roots itself. `resolveProject()` asks the same
 * question without blocking (`inferRemovedWorktreeAsync()`).
 *
 * The folder being gone is the tidy half of the removal. The other half is a folder that
 * is still standing and is not a checkout: git deregisters the worktree, and the delete
 * only half finishes — the app moves the folder to the Trash and a move that fails leaves
 * it, a bulk delete in the file manager leaves the `.pi/tasks` folder the background-task
 * extension writes into, and a checkout whose `.git` file points at a pruned
 * `.git/worktrees/<name>` record answers git with "not a git repository". All of those
 * are asked of git and answered the same way (`resolveProjectUncached()`), so a half-
 * removed worktree is a project row of its own in the sidebar and a running folder for
 * its sessions, which is what `removed` exists to prevent.
 */
export function inferRemovedWorktree(cwd: string): ProjectInfo | null {
  const repoRoot = removedWorktreeRepo(cwd);
  if (!repoRoot) return null;
  // A bare clone has no `.git`; git takes HEAD, objects/ and refs/ for a git dir.
  const isRepo = existsSync(join(repoRoot, ".git"))
    || ["HEAD", "objects", "refs"].every((name) => existsSync(join(repoRoot, name)));
  if (!isRepo) return null;
  return removedWorktree(realPathOrSelf(repoRoot), cwd);
}

/**
 * True when `cwd` names a folder the user deleted: gone, or a removed worktree's
 * husk. `resolveProject()`'s cached answer decides it, so the answer costs no git
 * process per call once the folder has been resolved once, and a git that did not
 * answer (spawn starvation, the timeout) is never read as news about the folder.
 */
export async function cwdIsRemovedWorktree(cwd: string): Promise<boolean> {
  try {
    return (await resolveProject(cwd)).removed === true;
  } catch {
    return false;
  }
}

/**
 * Resolve a cwd's project identity with stale-while-revalidate caching.
 *
 * Within PROJECT_CACHE_TTL_MS the cached value is returned directly. After
 * that the stale value is still returned immediately while a background
 * refresh re-runs git; callers (chiefly the session list, which fans out over
 * every project cwd) therefore never wait on git subprocesses once a cwd has
 * been resolved once. Concurrent lookups for the same cwd, cold or stale, share one promise.
 * add/removeWorktree invalidate eagerly via invalidateProjectCache().
 *
 * Transient git failures are the exception: the caller gets a cwd-only
 * fallback for that request only, never cached, so a failing git cannot pin
 * a phantom project identity (and the error is logged).
 */
export async function resolveProject(cwd: string): Promise<ProjectInfo> {
  const cache = getProjectCache();
  const cached = cache.get(cwd);
  const now = Date.now();
  if (cached && cached.expiresAt > now) return cached.info;

  const task = refreshProject(cwd);
  if (cached) {
    void task.catch(() => undefined);
    return cached.info;
  }

  try {
    return await task;
  } catch (error) {
    // A transient failure must not pin a phantom project identity.
    console.error(`[pi-web] resolveProject: git failed for ${cwd}, not cached: ${errorMessage(error)}`);
    return projectFallback(cwd);
  }
}

function refreshProject(cwd: string): Promise<ProjectInfo> {
  const inflight = (globalThis.__piProjectRefresh ??= new Map<string, Promise<ProjectInfo>>());
  const current = inflight.get(cwd);
  if (current) return current;
  const generation = globalThis.__piProjectCacheGeneration ?? 0;
  const task = resolveProjectUncached(cwd)
    .then((info) => {
      if ((globalThis.__piProjectCacheGeneration ?? 0) === generation) {
        getProjectCache().set(cwd, { info, expiresAt: Date.now() + PROJECT_CACHE_TTL_MS });
      }
      return info;
    })
    .finally(() => {
      if (inflight.get(cwd) === task) inflight.delete(cwd);
    });
  inflight.set(cwd, task);
  return task;
}

async function resolveProjectUncached(cwd: string): Promise<ProjectInfo> {
  let info: ProjectInfo;
  try {
    if (!await pathExists(cwd)) {
      return (await inferRemovedWorktreeAsync(cwd)) ?? projectFallback(cwd);
    }
    const out = await git(cwd, [
      "rev-parse", "--path-format=absolute",
      "--git-common-dir", "--git-dir", "--show-toplevel",
      "--abbrev-ref", "HEAD",
    ]);
    const [commonDirRaw, gitDirRaw, toplevelRaw, ref] = out.split("\n").map((l) => l.trim());
    // Only the first three lines are paths — `ref` is a branch name and must
    // keep its forward slashes (`feature/foo`).
    const [commonDir, gitDir, toplevel] = [commonDirRaw, gitDirRaw, toplevelRaw].map(toNativePath);
    // git prints resolved (symlink-free) paths; normalize cwd the same way
    const realCwd = await realPathOrSelfAsync(cwd);
    // For a linked worktree, --git-dir differs from --git-common-dir.
    // Only collapse *worktree toplevels* into the main repo. A session whose
    // cwd is a subdirectory of a repo keeps its own project identity —
    // grouping subdirs under the repo root would change where new sessions
    // are created for existing users. samePath, never `===`: git prints POSIX
    // paths on Windows, where raw equality is always false and hides the
    // worktree switcher.
    const isTopLevel = samePath(toplevel, realCwd);
    const isWorktreeTopLevel = !samePath(gitDir, commonDir) && isTopLevel;
    const topLevelProjectRoot = isWorktreeTopLevel ? repoRootFromCommonDir(commonDir) : toplevel;
    // A detached HEAD answers the bare "HEAD", and a checkout mid-rebase is detached for
    // the length of the rebase. git records the branch it is rebasing in that checkout's
    // own gitdir, so the identity keeps naming it through a conflict — the same branch
    // the Git panel's "Rebasing …" label names, and the branch the composer's chip and
    // the picker need in order to be shown at all.
    const branch = ref && ref !== "HEAD" ? ref : readRebaseBranchName(gitDir);
    info = {
      projectRoot: isTopLevel ? await realPathOrSelfAsync(topLevelProjectRoot) : cwd,
      branch,
      isWorktree: isWorktreeTopLevel,
      isTopLevel,
    };
  } catch (error) {
    // A transient failure propagates so resolveProject keeps it out of the
    // cache; whatever git itself answered is this folder's identity for now.
    if (isTransientGitError(error)) throw error;
    // A folder that stands is not proof that git knows it. `git worktree remove`
    // deregisters the checkout and only then deletes it, so the removal leaves a
    // husk whenever the delete half does not finish: the app's move to the Trash
    // fails, a bulk delete in the file manager leaves the `.pi/tasks` folder the
    // background-task extension writes into, a checkout keeps a `.git` file whose
    // `.git/worktrees/<name>` record has been pruned. git answers that folder with
    // "not a git repository", so ask it the removal's question here as well: its
    // sessions belong to the repo they branched from, and `removed` tells the
    // routes and the prompt guard that this folder is a deleted project, not one
    // that can be run in. A plain non-git folder infers nothing and is its own
    // project, exactly as before; a git that refuses a checkout it can see (a
    // `safe.directory` refusal) says nothing about a removal.
    const inferred = isNotAGitRepositoryError(error) ? await inferRemovedWorktreeAsync(cwd) : null;
    info = inferred ?? projectFallback(cwd);
  }

  return info;
}

// ============================================================================
// Worktree operations
//
// These take any directory inside the repo (a worktree, the main checkout, or
// a subdirectory) and resolve the main repo root themselves via the git
// common dir, so callers can pass session cwds directly.
// ============================================================================

/** Main repo root (parent of the shared .git dir, or a bare clone), or throws for non-git dirs */
async function getRepoRoot(cwd: string): Promise<string> {
  const commonDir = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return realPathOrSelf(repoRootFromCommonDir(toNativePath(commonDir)));
}

/**
 * Every worktree git has registered, `missing` when it is prunable or its folder is gone.
 *
 * `branch` is git's `branch` line — and when HEAD is detached, the branch a rebase in
 * that checkout is operating on. git detaches HEAD for the whole duration of a rebase,
 * prints `detached` with no branch line, and does not print the worktree's gitdir for a
 * standard layout, so the branch is recovered from a short `rev-parse` on that checkout
 * plus git's own rebase record (`lib/git/worktree-head-branch.ts`). Without it a
 * worktree mid-rebase reports no branch, and every picker that reads this list paints
 * its branch as a plain branch with no worktree glyph, loses the current row, and lets
 * `git worktree add` be asked for a branch git is busy with.
 */
async function listRegisteredWorktrees(cwd: string): Promise<{ path: string; branch: string | null; isMain: boolean; missing: boolean }[]> {
  const out = await git(cwd, ["worktree", "list", "--porcelain"]);
  return Promise.all(parseWorktreeBlocks(out).map(async (block) => {
    const path = toNativePath(block.path);
    const missing = block.prunable || !existsSync(path);
    let branch = block.branch;
    if (!branch && !missing) {
      branch = readRebaseBranchName(block.gitdir ?? await registeredWorktreeGitDir(path));
    }
    return { path, branch, isMain: block.isMain, missing };
  }));
}

/** The gitdir of one listed worktree, for the detached blocks' rebase record. */
async function registeredWorktreeGitDir(path: string): Promise<string | null> {
  try {
    return (await git(path, ["rev-parse", "--absolute-git-dir"], 10_000)).trim() || null;
  } catch {
    // A folder git cannot answer for has no rebase record to read.
    return null;
  }
}

export async function listWorktrees(cwd: string): Promise<WorktreeInfo[]> {
  // Prunable worktrees point at missing/broken gitdirs and cannot be browsed
  // or selected usefully. Also skip vanished paths even if git has not marked
  // them prunable yet.
  return (await listRegisteredWorktrees(cwd))
    .filter((worktree) => !worktree.missing)
    .map(({ path, branch, isMain }) => ({ path, branch, isMain }));
}

function findWorktreeByPath(worktrees: readonly WorktreeInfo[], candidate: string): WorktreeInfo | undefined {
  return worktrees.find((worktree) => samePath(worktree.path, candidate));
}

export function findCurrentWorktreePath(worktrees: readonly WorktreeInfo[], cwd: string): string | null {
  return findWorktreeByPath(worktrees, realPathOrSelf(cwd))?.path ?? null;
}

/** The base folder for a repository's linked checkouts. */
export function resolveWorktreeBaseDir(repoRoot: string): string {
  return resolve(`${resolve(repoRoot)}${worktreeBaseSuffix()}`);
}

/** Exported for `lib/worktree-folder.ts`'s test: the client's copy of this rule is what
 *  the header's worktree glyph reads, and the two must name folders the same way. */
export function sanitizeBranchForDir(branch: string): string {
  return branch.replace(/[\/\\:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "");
}

/**
 * Local branch names for the branch picker, newest tip first.
 *
 * Not capped by default. The picker's list is the repository, and a silent cut at forty
 * names was a picker that showed a dozen of a project's ninety branches — and hid the
 * worktrees whose branch fell outside the cut, because the row set is built from this
 * list. The panel has a filter box and a folded tree for exactly the long case. A caller
 * that wants a short list passes `limit` and gets exactly that many.
 */
export async function listLocalBranches(cwd: string, limit?: number): Promise<string[]> {
  const repoRoot = await getRepoRoot(cwd);
  const out = await git(repoRoot, [
    "for-each-ref",
    "--sort=-committerdate",
    "--format=%(refname:short)",
    "refs/heads",
  ]);
  const branches: string[] = [];
  const seen = new Set<string>();
  for (const line of out.split("\n")) {
    const name = line.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    branches.push(name);
    if (limit !== undefined && branches.length >= limit) break;
  }
  return branches;
}

// ============================================================================
// Branch switching in the current checkout
//
// The worktree switcher covers branches that already have a checkout; these
// helpers cover switching the *current* checkout to another branch in place,
// including remote-only branches (checked out with a local tracking branch).
// ============================================================================

/** Strip the remote prefix from "<remote>/<branch>" ("origin/feature/x" → "feature/x"). */
export function stripRemotePrefix(ref: string): string | null {
  const slash = ref.indexOf("/");
  if (slash <= 0) return null;
  const name = ref.slice(slash + 1);
  // <remote>/HEAD is a symbolic pointer, not a checkoutable branch
  if (!name || name === "HEAD") return null;
  return name;
}

/** Remote-tracking refs (short "<remote>/<branch>" names) that end in `branch`.
 *  More than one match means the name is ambiguous across remotes. */
export function matchRemoteRefs(refs: string[], branch: string): string[] {
  return refs.filter((ref) => stripRemotePrefix(ref) === branch);
}

/**
 * Split raw local + remote ref lists into the switcher's two sections:
 * `local` as-is, and `remoteOnly` holding remote branches (prefix stripped)
 * with no local counterpart yet — those need `checkout -b --track`.
 */
export function partitionBranchList(
  local: string[],
  remote: string[],
): { local: string[]; remoteOnly: string[] } {
  const localSet = new Set(local);
  const remoteOnly: string[] = [];
  const seen = new Set<string>();
  for (const ref of remote) {
    const name = stripRemotePrefix(ref);
    if (!name || localSet.has(name) || seen.has(name)) continue;
    seen.add(name);
    remoteOnly.push(name);
  }
  return { local, remoteOnly };
}

async function listRemoteRefs(cwd: string): Promise<string[]> {
  const repoRoot = await getRepoRoot(cwd);
  const out = await git(repoRoot, [
    "for-each-ref",
    "--sort=-committerdate",
    "--format=%(refname:short)",
    "refs/remotes",
  ]);
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const line of out.split("\n")) {
    const name = line.trim();
    if (!name || name.endsWith("/HEAD") || seen.has(name)) continue;
    seen.add(name);
    refs.push(name);
  }
  return refs;
}

/** Remote-tracking branches ("<remote>/<branch>") for the switcher UI.
 *  Uncapped by default, for the same reason as `listLocalBranches`: the list the
 *  panel paints is the repository's, and a cut here hides branches whose names are
 *  one `git fetch` away. `limit` is honored when a caller passes one. */
export async function listRemoteBranches(cwd: string, limit?: number): Promise<string[]> {
  const refs = await listRemoteRefs(cwd);
  return limit === undefined ? refs : refs.slice(0, limit);
}

/**
 * Check out `branch` in the cwd's checkout. Local branches switch directly;
 * a branch that only exists on exactly one remote gets a local tracking
 * branch (`checkout -b --track`). Surfaces git's own errors (e.g. the branch
 * is checked out in another worktree, or uncommitted changes conflict).
 */
export async function switchBranch(cwd: string, branch: string): Promise<{ branch: string }> {
  const trimmed = branch.trim();
  // Branch names are passed as argv to git — never let one start with "-"
  // ("--upload-pack=…" would be parsed as an option, not a ref).
  if (!trimmed || trimmed.startsWith("-")) {
    throw new Error("Invalid branch name");
  }

  try {
    const repoRoot = await getRepoRoot(cwd);
    let branchExists = false;
    try {
      await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${trimmed}`]);
      branchExists = true;
    } catch {
      branchExists = false;
    }

    if (branchExists) {
      await git(cwd, ["checkout", trimmed]);
    } else {
      const matches = matchRemoteRefs(await listRemoteRefs(repoRoot), trimmed);
      if (matches.length === 0) throw new Error(`Branch not found: ${trimmed}`);
      if (matches.length > 1) {
        throw new Error(`Branch exists on multiple remotes: ${matches.join(", ")}`);
      }
      await git(cwd, ["checkout", "-b", trimmed, "--track", matches[0]]);
    }
  } catch (error) {
    // extractGitError passes through plain Error messages (no stderr), so the
    // "not found" / "ambiguous" errors above surface unchanged. A checkout
    // refused over dirty files is rewritten by checkoutOverwriteRefusal: the
    // raw stderr is three lines of git boilerplate, and the row the reader
    // pressed needs the files and the way out, not the verbatim refusal.
    const message = extractGitError(error);
    throw new Error(checkoutOverwriteRefusal(message, trimmed) ?? message);
  }

  invalidateProjectCache();
  return { branch: trimmed };
}

/**
 * The branch checked out in `cwd`, from one short git call. The conversation
 * header polls this every few seconds so a branch switched outside pi-desk (a
 * terminal, another agent) shows up by itself — `resolveProject` answers from a
 * 60-second cache, which is far too stale for a label the user watches.
 *
 * Null for a detached HEAD, a non-git folder, or a read that failed; the header
 * shows nothing in every case — except mid-rebase, where the branch under rebase is
 * named from git's own record: a conflicted rebase detaches HEAD, and a composer with no
 * branch has no branch chip, which leaves the user with no branch picker to open at all
 * while the rebase they are watching is the reason the row exists.
 */
export async function readCurrentBranch(cwd: string): Promise<string | null> {
  try {
    const out = await git(cwd, [
      "rev-parse", "--absolute-git-dir",
      "--abbrev-ref", "--symbolic-full-name", "HEAD",
    ], 5_000);
    const [gitDir, ref] = out.split("\n").map((line) => line.trim());
    // `--abbrev-ref` answers the bare "HEAD" for a detached checkout.
    return ref && ref !== "HEAD" ? ref : readRebaseBranchName(gitDir);
  } catch {
    return null;
  }
}

/** `git fetch --prune` so newly pushed branches show up in the switcher. */
export async function fetchRemote(cwd: string): Promise<void> {
  const repoRoot = await getRepoRoot(cwd);
  try {
    await git(repoRoot, ["fetch", "--prune"], 90_000);
  } catch (error) {
    throw new Error(extractGitError(error));
  }
}

/**
 * A branch git will not check out twice: it is the branch of another worktree.
 * `missing`: that worktree's folder is gone, and git keeps the branch until
 * `git worktree prune` clears the entry (never run here).
 */
export class WorktreeBranchInUseError extends Error {
  readonly branch: string;
  readonly worktreePath: string;
  readonly missing: boolean;

  constructor(branch: string, worktreePath: string, missing: boolean) {
    super(missing
      ? `Branch '${branch}' belongs to a worktree whose folder is gone: ${worktreePath}; git worktree prune clears it`
      : `Branch '${branch}' is already checked out at ${worktreePath}`);
    this.branch = branch;
    this.worktreePath = worktreePath;
    this.missing = missing;
  }
}

/**
 * Creates `<repo>` + `PI_WEB_WORKTREE_BASE_SUFFIX` (`-worktrees` by default) `/<branch>`
 * and checks `branch` out there.
 *
 * `baseBranch` (optional) is the branch a *new* branch starts from: picking
 * "new worktree from find-icons" and naming the branch `test-upload` makes
 * `test-upload` at find-icons' tip, while the caller's own checkout keeps
 * sitting on whatever it was on. When `branch` already exists there is nothing
 * to base, so `baseBranch` is ignored and the existing branch is checked out.
 * A base name that resolves to neither a local branch nor exactly one
 * remote-tracking branch is an error — git's own "starts from HEAD" fallback
 * would silently build the worktree on the wrong commit.
 */
export async function addWorktree(
  cwd: string,
  branch: string,
  baseBranch?: string,
): Promise<{ path: string; branch: string }> {
  const trimmed = branch.trim();
  if (!trimmed) throw new Error("Branch name is required");
  // Names go to git as argv, never through a shell: "-b"-style names must not pass.
  const base = baseBranch?.trim();
  if (base && base.startsWith("-")) throw new Error("Invalid base branch name");

  const dirName = sanitizeBranchForDir(trimmed);
  if (!dirName) throw new Error(`Invalid branch name: ${branch}`);

  const repoRoot = await getRepoRoot(cwd);
  // Before the folder check: a branch pi-web already made a worktree for also
  // has its folder, and the answer is where that checkout is, not the folder.
  // Missing entries too: a deleted folder's entry still holds the branch.
  const holder = (await listRegisteredWorktrees(repoRoot)).find((worktree) => worktree.branch === trimmed);
  if (holder) throw new WorktreeBranchInUseError(trimmed, holder.path, holder.missing);
  const baseDir = resolveWorktreeBaseDir(repoRoot);
  const worktreePath = join(baseDir, dirName);
  if (existsSync(worktreePath)) {
    throw new Error(`Directory already exists: ${worktreePath}`);
  }
  mkdirSync(baseDir, { recursive: true });

  // Reuse the branch if it already exists, otherwise create it (from the
  // already-fetched remote tip when available, else local HEAD). We do not
  // fetch here: worktree creation must stay a local, offline-safe operation.
  let branchExists = false;
  try {
    await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${trimmed}`]);
    branchExists = true;
  } catch {
    branchExists = false;
  }

  try {
    // Large repos (30k+ files) can take minutes to checkout.
    const WORKTREE_TIMEOUT = 5 * 60_000;
    if (branchExists) {
      await git(repoRoot, ["worktree", "add", "--", worktreePath, trimmed], WORKTREE_TIMEOUT);
    } else {
      // New branch. An explicit base wins: the worktree belongs to that branch.
      // Otherwise prefer the remote-tracking tip (refs/remotes/origin/<branch>)
      // over local HEAD when the user already fetched it; fall back to HEAD.
      let startFrom: string | undefined;
      if (base) {
        startFrom = await resolveBranchStartPoint(repoRoot, base);
      } else {
        try {
          await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${trimmed}`]);
          startFrom = `refs/remotes/origin/${trimmed}`;
        } catch {
          startFrom = undefined;
        }
      }
      const addArgs = ["worktree", "add", "-b", trimmed, "--", worktreePath];
      if (startFrom) addArgs.push(startFrom);
      await git(repoRoot, addArgs, WORKTREE_TIMEOUT);
    }
  } catch (error) {
    throw new Error(extractGitError(error));
  }

  allowFileRoot(worktreePath);
  invalidateProjectCache();
  return { path: worktreePath, branch: trimmed };
}

/**
 * The ref a new branch starts from `name`: the local branch, else exactly one
 * remote-tracking branch of that name. Throws when nothing matches (a name the
 * user typed out of a list that has since changed) and when several remotes
 * carry it, where git's own choice would be a guess.
 */
async function resolveBranchStartPoint(repoRoot: string, name: string): Promise<string> {
  try {
    await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]);
    return `refs/heads/${name}`;
  } catch {
    // Not a local branch: look for a remote-tracking ref of that name.
  }
  const matches = matchRemoteRefs(await listRemoteRefs(repoRoot), name);
  if (matches.length === 0) throw new Error(`Branch not found: ${name}`);
  if (matches.length > 1) {
    throw new Error(`Branch exists on multiple remotes: ${matches.join(", ")}`);
  }
  return matches[0];
}

export async function removeWorktree(cwd: string, worktreePath: string, force = false): Promise<void> {
  const worktrees = await listWorktrees(cwd);
  // Git reports worktrees by their real path; the caller's may run through a link
  // (macOS's /var and /tmp are links to /private/...).
  const wanted = realPathOrSelf(worktreePath);
  const target = findWorktreeByPath(worktrees, wanted);
  if (!target) {
    // `listWorktrees` hides a checkout whose folder is gone (git marks the entry
    // `prunable`), and that is the case here: the folder was moved to the Trash by hand, or
    // left by a removal the file system finished, and the record in `.git/worktrees/` is the
    // only thing left — the record being what still holds the branch. `git worktree remove`
    // refuses a path that is not a working tree, so a removal asked of this checkout could
    // never answer at all; `git worktree prune` clears exactly the records whose folders are
    // gone and never touches a checkout that is standing, so here that prune *is* the
    // removal. (The refusal in `addWorktree` stays: there the user is being told a checkout
    // they meant to reuse is held by a record, and pruning it is theirs to decide.)
    const holder = (await listRegisteredWorktrees(cwd))
      .find((worktree) => worktree.missing && samePath(worktree.path, wanted));
    if (!holder) throw new Error(`Not a worktree of this repository: ${worktreePath}`);
    await pruneWorktrees(cwd);
    return;
  }
  if (target.isMain) throw new Error("Cannot remove the main worktree");

  try {
    await git(cwd, ["worktree", "remove", ...(force ? ["--force"] : []), target.path]);
  } catch (error) {
    throw new Error(extractGitError(error));
  }
  invalidateProjectCache();
}

/**
 * `git worktree prune` — drop git's records of checkouts whose folders are gone.
 *
 * Every reader of the app asks git which checkouts exist (`worktree list`), and a
 * checkout whose folder was removed by hand — or removed by the app and then moved
 * to the Trash — keeps its record in `.git/worktrees/` until git prunes it. So the
 * prune is the last half of a removal: it is what makes the branch picker's rows,
 * the Worktrees list, and the sidebar's project groups agree with the disk about
 * which checkouts exist, on the very next read. It is cheap, and it never touches
 * a checkout that is standing.
 */
export async function pruneWorktrees(cwd: string): Promise<void> {
  await git(cwd, ["worktree", "prune"]);
  invalidateProjectCache();
}

/**
 * Take a removed worktree's folder away: the system Trash, never an erase.
 *
 * `git worktree remove` deletes the folder it removes — measured, a clean
 * checkout and one carrying an ignored `node_modules` both leave nothing on
 * disk. What it does not do is guarantee that when the folder is bulk a running
 * dev server has open: git deregisters the worktree first and then dies with
 * "failed to delete ...: Directory not empty", so the news the user gets is a
 * worktree gone from `git worktree list` and a 5 GB folder still in the file
 * manager (the shape of this repository's `pi-desk-worktrees` pile). So every
 * successful removal is followed by this, and what is left goes to the Trash
 * through `lib/trash.ts` — the rule every removed folder in the app follows, so
 * the folder is still retrievable.
 *
 * Callers: only a path `removeWorktree` has just accepted as a non-main worktree
 * of this repository and deregistered. A failure here is reported, never retried
 * and never escalated into a git call: the checkout is already gone from git, and
 * nothing here deletes a folder outright.
 */
export async function trashRemovedWorktreeFolder(
  worktreePath: string,
  options: Parameters<typeof moveFolderToTrash>[1] = {},
): Promise<{ moved: boolean; target: string | null; error: string | null }> {
  try {
    await lstat(worktreePath);
  } catch (error) {
    // git deleted the folder: the common case, and the removal is finished.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { moved: false, target: null, error: null };
    return { moved: false, target: null, error: `The worktree is removed; its folder could not be read to move it to the Trash: ${errorMessage(error)}` };
  }
  if (!trashableFolder(worktreePath)) {
    return { moved: false, target: null, error: "The worktree is removed; its folder is a root, so it was left where it is" };
  }
  try {
    const target = await moveFolderToTrash(worktreePath, options);
    return { moved: true, target, error: null };
  } catch (error) {
    return {
      moved: false,
      target: null,
      error: `The worktree is removed, but its folder could not be moved to the Trash (it is still at ${worktreePath}): ${errorMessage(error)}`,
    };
  }
}

/** The folders this is ever allowed to move: a named folder, not a root and not
 *  the user's home. A worktree path is neither, and this is the guard that keeps a
 *  wrong path from ever reaching a rename. */
export function trashableFolder(path: string): boolean {
  const absolute = resolve(path);
  const parent = dirname(absolute);
  // `dirname` of a root is itself ("/", "C:\", "\\host\share"), and of "/" is "/".
  if (parent === absolute || absolute === sep) return false;
  if (basename(absolute) === "") return false;
  const home = userHome();
  if (home && samePath(absolute, resolve(home))) return false;
  return true;
}

/**
 * Git refuses to remove a dirty worktree, or one containing initialized
 * submodules, without --force. A locked worktree needs a double force and is
 * deliberately not matched: offering a single force there would just fail.
 */
export function worktreeRemovalRequiresForce(message: string): boolean {
  return worktreeHasUncommittedFiles(message) || /containing submodules/i.test(message);
}

/** The refusal is about modified or untracked files, not initialized submodules. */
export function worktreeHasUncommittedFiles(message: string): boolean {
  return /contains modified or untracked files|is dirty/i.test(message);
}

function extractGitError(error: unknown): string {
  const stderr = (error as { stderr?: string }).stderr;
  if (typeof stderr === "string" && stderr.trim()) return stderr.trim();
  return errorMessage(error);
}

/**
 * The one-line form of git's "would be overwritten by checkout" refusal, naming
 * the files that block the switch. Git's stderr lists them indented under the
 * refusal (tracked changes) or quoted in the refusal itself (untracked files);
 * both shapes are read here. Returns null for any other failure, which keeps
 * git's own words. A refused switch must never look like a click that did
 * nothing: the branch menu shows this at the top of the page, and the files
 * named are the ones the reader has to commit or stash first.
 */
export function checkoutOverwriteRefusal(stderr: string, branch: string): string | null {
  if (!/would be overwritten by (checkout|merge)/.test(stderr)) return null;
  const files: string[] = [];
  let listing = false;
  for (const line of stderr.split("\n")) {
    if (/following files would be overwritten/.test(line)) { listing = true; continue; }
    if (listing) {
      const name = line.trim();
      if (name && !/^(Please|Aborting|error:)/.test(name)) { files.push(name); continue; }
      listing = false;
    }
    for (const match of line.matchAll(/'([^']+)' would be overwritten by (checkout|merge)/g)) {
      if (!files.includes(match[1])) files.push(match[1]);
    }
  }
  const named = files.length ? `: ${files.join(", ")}` : "";
  return `Cannot switch to ${branch}: uncommitted changes${named} would be overwritten. Commit or stash them first.`;
}
