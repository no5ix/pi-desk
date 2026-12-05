import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { promisify } from "util";
import { TEXT_PREVIEW_MAX_BYTES } from "./file-types";
import type {
  GitFileDiffResponse,
  GitFileStatus,
  GitStatusResponse,
} from "./git-types";
import {
  classifyGitStatus,
  parseGitPorcelainV1,
  type GitPorcelainEntry,
} from "./git-status";
import { resolveExistingPath } from "./paths";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 10_000;
const GIT_STATUS_MAX_BUFFER = 8 * 1024 * 1024;
const GIT_TIMEOUT_MAX_BUFFER = GIT_STATUS_MAX_BUFFER;

/**
 * How long an answer stays good.
 *
 * `status --porcelain --untracked-files=all` and `diff --numstat HEAD` are the
 * two reads the explorer's change marks cost, and a repository of this size runs
 * them in tens of milliseconds — every time the tree is opened, the project is
 * switched, the topbar asks for the branch, and every time React runs its effect
 * twice in development. Three panels asking in one tick is three walks of the
 * same tree.
 *
 * The windows are short on purpose: the marks lag a write by at most a second,
 * and the app invalidates the memo itself — a write through the file route, a
 * git mutation through the panel, a worktree added — so a change the app made is
 * visible on the next read, not a second later.
 */
const STATUS_MEMO_MS = 1_000;
/** A folder's repository root moves when a checkout moves, not under a hand. */
const REPO_ROOT_MEMO_MS = 30_000;

declare global {
  var __piGitStatusMemo: Map<string, { value: GitStatusResponse; expiresAt: number }> | undefined;
  var __piGitRepoRootMemo: Map<string, { value: string | null; expiresAt: number }> | undefined;
}

function statusMemo(): Map<string, { value: GitStatusResponse; expiresAt: number }> {
  if (!globalThis.__piGitStatusMemo) globalThis.__piGitStatusMemo = new Map();
  return globalThis.__piGitStatusMemo;
}

function repoRootMemo(): Map<string, { value: string | null; expiresAt: number }> {
  if (!globalThis.__piGitRepoRootMemo) globalThis.__piGitRepoRootMemo = new Map();
  return globalThis.__piGitRepoRootMemo;
}

/** What the memos saved, for the probes and the Debug panel. */
export function gitChangesCacheStats(): { statusHits: number; statusReads: number; rootHits: number; rootReads: number } {
  return { ...gitChangesCounters };
}

const gitChangesCounters = { statusHits: 0, statusReads: 0, rootHits: 0, rootReads: 0 };

/**
 * Forget the memo. `cwd` drops that folder's status; without it, everything.
 *
 * The app's own writes call this: the file route's PUT/DELETE/PATCH, every git
 * mutation behind `invalidateGitWorkspace`. A change the app made is on the tree
 * on the next read.
 */
export function invalidateGitChangesCache(cwd?: string): void {
  if (!cwd) {
    globalThis.__piGitStatusMemo = undefined;
    globalThis.__piGitRepoRootMemo = undefined;
    return;
  }
  const key = path.resolve(cwd);
  statusMemo().delete(key);
  repoRootMemo().delete(key);
}

/** One bounded `git` run, the app's only one. */
export async function runGit(cwd: string, args: string[], maxBuffer = GIT_TIMEOUT_MAX_BUFFER): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer,
    env: { ...process.env, LC_ALL: "C" },
  });
  return stdout;
}

/**
 * The repository the cwd belongs to, or null for a folder git does not know.
 *
 * Memoised: every entry point of this module — the status, a file's diff, blame,
 * the history — starts by asking git for the toplevel, one process per request
 * for an answer that moves when a checkout moves. `invalidateGitChangesCache`
 * clears it, and the window is short enough that a checkout added outside the
 * app is noticed.
 */
export async function findRepositoryRoot(cwd: string): Promise<string | null> {
  const key = path.resolve(cwd);
  const memo = repoRootMemo();
  const cached = memo.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    gitChangesCounters.rootHits += 1;
    return cached.value;
  }
  gitChangesCounters.rootReads += 1;
  let root: string | null = null;
  try {
    root = (await runGit(cwd, ["rev-parse", "--show-toplevel"])).trim() || null;
  } catch {
    root = null;
  }
  // A "yes" is memoised; a "no" never is. The answer to "is this folder in a work
  // tree" moves in the direction that matters — a checkout appears, a folder is
  // added to the allowed roots, `git init` runs — and a cached "no" is a silence
  // about a repository that exists. The app-write, upload and Git-mutation
  // invalidations can only clear a memo that was written, so the negative case is
  // left to be asked again: one `git rev-parse` for a folder that is not a
  // repository, which is what it cost before the memo existed.
  if (root) memo.set(key, { value: root, expiresAt: Date.now() + REPO_ROOT_MEMO_MS });
  return root;
}

function isWithinPath(parent: string, target: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(target));
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function toGitPath(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

async function readStatusEntries(
  repositoryRoot: string,
  gitConfig: readonly string[] = [],
): Promise<GitPorcelainEntry[]> {
  const output = await runGit(repositoryRoot, [
    ...gitConfig,
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  return parseGitPorcelainV1(output);
}

async function readTrackedLineStats(
  repositoryRoot: string,
  cwd: string,
): Promise<{ additions: number; deletions: number }> {
  const relativeCwd = toGitPath(path.relative(repositoryRoot, cwd));
  const pathspec = relativeCwd || ".";
  try {
    const output = await runGit(repositoryRoot, [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--numstat",
      "HEAD",
      "--",
      pathspec,
    ]);
    let additions = 0;
    let deletions = 0;
    for (const line of output.split(/\r?\n/)) {
      if (!line) continue;
      const [added, deleted] = line.split("\t", 2);
      const addedCount = Number(added);
      const deletedCount = Number(deleted);
      if (Number.isInteger(addedCount)) additions += addedCount;
      if (Number.isInteger(deletedCount)) deletions += deletedCount;
    }
    return { additions, deletions };
  } catch {
    return { additions: 0, deletions: 0 };
  }
}

function countUntrackedTextLines(filePath: string): number {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.size > TEXT_PREVIEW_MAX_BYTES) return 0;
    const content = fs.readFileSync(filePath);
    if (hasNullByte(content) || content.length === 0) return 0;
    const text = content.toString("utf8");
    return text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length;
  } catch {
    return 0;
  }
}

export async function getGitStatus(cwd: string, options: { fresh?: boolean } = {}): Promise<GitStatusResponse> {
  const key = path.resolve(cwd);
  const memo = statusMemo();
  if (options.fresh !== true) {
    const cached = memo.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      gitChangesCounters.statusHits += 1;
      return cached.value;
    }
  }
  gitChangesCounters.statusReads += 1;
  const repositoryRoot = await findRepositoryRoot(cwd);
  if (!repositoryRoot) {
    return {
      isGitRepository: false,
      repositoryRoot: null,
      files: [],
      additions: 0,
      deletions: 0,
    };
  }

  // Git names the repository by its real path, while the cwd may reach it through a
  // link (`/tmp` and `/var/folders/…` are links on macOS): compare real paths, and
  // report each file under the cwd as given, the way the file tree lists it.
  const realRoot = resolveExistingPath(repositoryRoot);
  const realCwd = resolveExistingPath(cwd);
  const [entries, trackedLineStats] = await Promise.all([
    readStatusEntries(repositoryRoot),
    readTrackedLineStats(realRoot, realCwd),
  ]);
  const files = entries.flatMap((entry): GitFileStatus[] => {
    const realFilePath = path.resolve(realRoot, entry.path);
    if (!isWithinPath(realCwd, realFilePath)) return [];
    const filePath = path.join(cwd, path.relative(realCwd, realFilePath));
    const classified = classifyGitStatus(entry);
    return [{
      filePath,
      ...classified,
      indexStatus: entry.indexStatus,
      worktreeStatus: entry.worktreeStatus,
    }];
  });
  const untrackedAdditions = files.reduce(
    (total, file) => total + (file.status === "untracked" ? countUntrackedTextLines(file.filePath) : 0),
    0,
  );

  const answer: GitStatusResponse = {
    isGitRepository: true,
    repositoryRoot,
    files,
    additions: trackedLineStats.additions + untrackedAdditions,
    deletions: trackedLineStats.deletions,
  };
  // Only a read that finished is memoised: a git that timed out throws past this
  // line, and a refused read must stay retryable.
  memo.set(key, { value: answer, expiresAt: Date.now() + STATUS_MEMO_MS });
  return answer;
}

function hasNullByte(content: Buffer): boolean {
  return content.includes(0);
}

function createAddedFilePatch(gitPath: string, content: string): string {
  const hasTrailingNewline = content.endsWith("\n");
  const lines = content.split("\n");
  if (hasTrailingNewline) lines.pop();
  const body = lines.map((line) => `+${line}`).join("\n");
  const noNewlineMarker = !hasTrailingNewline && lines.length > 0
    ? "\n\\ No newline at end of file"
    : "";
  return [
    `diff --git a/${gitPath} b/${gitPath}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${gitPath}`,
    `@@ -0,0 +1,${lines.length} @@`,
    `${body}${noNewlineMarker}`,
  ].join("\n");
}

async function createTrackedFilePatch(
  repositoryRoot: string,
  relativePath: string,
  originalPath?: string,
  gitConfig: readonly string[] = [],
): Promise<string | null> {
  const paths = originalPath && originalPath !== relativePath
    ? [originalPath, relativePath]
    : [relativePath];
  try {
    return await runGit(repositoryRoot, [
      ...gitConfig,
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--unified=3",
      "HEAD",
      "--",
      ...paths,
    ], TEXT_PREVIEW_MAX_BYTES * 4);
  } catch {
    return null;
  }
}

/** The cap on one side's bytes when the answer carries both sides for Monaco. */
const DIFF_SIDE_MAX_BYTES = TEXT_PREVIEW_MAX_BYTES * 4;

/**
 * A blob's text, as the diff's side of a file. `spec` is git's own
 * `<rev>:<path>` — a commit's copy, its parent's, or the index's (`:<path>`, a
 * new file's "before" is simply absent). The blob is sized before it is read, so
 * a generated bundle never becomes a response body; a path that is not there
 * answers `null`. A side that cannot be read is `null`, and the answer simply
 * stops carrying the pair, which is the patch view's story.
 */
async function readSideBlob(repositoryRoot: string, spec: string, gitConfig: readonly string[]): Promise<string | null> {
  try {
    const size = await runGit(repositoryRoot, [...gitConfig, "cat-file", "-s", spec]);
    if (Number(size.trim()) > DIFF_SIDE_MAX_BYTES) return null;
    return await runGit(repositoryRoot, [...gitConfig, "show", spec], DIFF_SIDE_MAX_BYTES + 1024);
  } catch {
    return null;
  }
}

// The file's own repository, not the cwd's: a session may start in a plain folder
// holding several repositories. A deleted file's folder may be gone too, so start
// from its nearest existing ancestor; fall back to the cwd.
async function findFileRepositoryRoot(cwd: string, filePath: string): Promise<string | null> {
  let directory = path.dirname(path.resolve(filePath));
  while (!fs.existsSync(directory)) {
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return (await findRepositoryRoot(directory)) ?? (await findRepositoryRoot(cwd));
}

export async function getGitFileDiff(cwd: string, filePath: string, ref?: string): Promise<GitFileDiffResponse> {
  const repositoryRoot = await findFileRepositoryRoot(cwd, filePath);
  if (!repositoryRoot) return { supported: false };
  if (ref) {
    // The commit's own change to this file: `ref` against its first parent, the
    // way a hosting site shows one file of one commit. A root commit has no
    // parent, and `git show` answers that case with the same patch shape.
    const relative = toGitPath(path.relative(resolveExistingPath(repositoryRoot), resolveExistingPath(filePath)));
    if (!relative || relative.startsWith("..")) return { supported: false };
    const run = async (range: string[]) => {
      try {
        const stdout = await runGit(repositoryRoot, ["--no-pager", "diff", "--no-color", "--no-ext-diff", "--unified=3", ...range, "--", relative]);
        return stdout.includes("@@") ? stdout : null;
      } catch {
        return null;
      }
    };
    const change = (await run([ref + "^", ref])) ?? (await run(["show", "--format=", ref]));
    if (!change) return { supported: false };
    // Both sides for Monaco's diff editor: the commit's copy and its parent's.
    // A file the commit adds has no parent side, and the empty string is that
    // answer — not a missing side. A side too large to carry leaves the patch
    // as the answer, which is the file panel's fallback.
    const modified = await readSideBlob(repositoryRoot, `${ref}:${relative}`, []);
    if (modified === null) return { supported: true, status: "modified", patch: change };
    const original = (await readSideBlob(repositoryRoot, `${ref}^:${relative}`, [])) ?? "";
    return { supported: true, status: "modified", patch: change, original, modified };
  }
  // Git names the repository by its real path, while the file and the cwd may be named
  // through a link: compare real paths. A file whose real path leaves the repository
  // stays out; the route has already checked that real path against the allowed roots.
  const realRoot = resolveExistingPath(repositoryRoot);
  const realFilePath = resolveExistingPath(filePath);
  if (!isWithinPath(realRoot, realFilePath)) return { supported: false };
  // Reading the index runs a repository-configured fsmonitor hook. Opening a
  // file in another checkout (one nested in the cwd, say) must not run its hook,
  // as expanding that folder in the file tree does not (lib/file-tree-visibility.ts);
  // the cwd's own repository keeps its fsmonitor.
  const gitConfig = isWithinPath(realRoot, resolveExistingPath(cwd)) ? [] : ["-c", "core.fsmonitor=false"];

  const resolvedFilePath = path.resolve(filePath);
  const relativePath = toGitPath(path.relative(realRoot, realFilePath));
  const entries = await readStatusEntries(repositoryRoot, gitConfig);
  const entry = entries.find((candidate) => candidate.path === relativePath);
  if (!entry) return { supported: false };

  const { status } = classifyGitStatus(entry);
  if (status === "deleted") {
    const patch = await createTrackedFilePatch(repositoryRoot, relativePath, entry.originalPath, gitConfig);
    if (!patch?.includes("\n@@ ")) return { supported: false };
    // A deletion's Monaco sides: the blob as it was, and nothing as it is now.
    // The revision is the index (`":"`); `readSideBlob` builds `<rev>:<path>`.
    const oldSide = (await readSideBlob(repositoryRoot, `:${entry.originalPath ?? relativePath}`, gitConfig))
      ?? (await readSideBlob(repositoryRoot, `:${relativePath}`, gitConfig));
    return oldSide === null
      ? { supported: true, status, patch }
      : { supported: true, status, patch, original: oldSide, modified: "" };
  }

  // The file as it is now, for the diff's right side. The cap is the side's own
  // (`DIFF_SIDE_MAX_BYTES`), not the text preview's: a file over the preview's
  // 256 KB used to answer `{ supported: false }` and never reach a diff at all —
  // the large file whose Diff tab "never loads" — while Monaco's diff editor is
  // virtualized and diffs a megabyte in its worker without batting an eye. A
  // binary (a NUL byte in the first chunk) still has no text diff.
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolvedFilePath);
  } catch {
    return { supported: false };
  }
  let newContent: string | null = null;
  if (stat.isFile() && stat.size <= DIFF_SIDE_MAX_BYTES) {
    const currentBuffer = fs.readFileSync(resolvedFilePath);
    if (!hasNullByte(currentBuffer)) newContent = currentBuffer.toString("utf8");
  }
  if (newContent === null) return { supported: false };

  if (status === "untracked") {
    // A new file has no earlier side: the empty string is the honest answer, and
    // it is what paints the file as wholly added in the Monaco diff. The patch
    // stays for the surfaces that read a patch as text, at any size.
    const patch = createAddedFilePatch(relativePath, newContent);
    return { supported: true, status, patch, original: "", modified: newContent };
  }

  // The patch is the small file's story: the patch renderer's DOM rows are what
  // a large file could never finish painting, so over the preview's cap the
  // answer carries the sides and no patch, and the panel hands them to Monaco.
  const patchFor = stat.size <= TEXT_PREVIEW_MAX_BYTES
    ? (await createTrackedFilePatch(repositoryRoot, relativePath, entry.originalPath, gitConfig)) ?? ""
    : "";
  if (patchFor && !patchFor.includes("\n@@ ")) return { supported: false };
  if (!patchFor && status !== "added" && stat.size > TEXT_PREVIEW_MAX_BYTES) {
    // The sides-only answer: git produced no patch (a large change, or none the
    // patch view could carry) and the file is over the cap, so the pair is the
    // whole answer. A file git says changed always has hunks for Monaco to find.
    const oldPath = entry.originalPath && entry.originalPath !== relativePath ? entry.originalPath : relativePath;
    const original = await readSideBlob(repositoryRoot, `:${oldPath}`, gitConfig);
    return original === null
      ? { supported: false }
      : { supported: true, status, original, modified: newContent };
  }

  let patch = patchFor;
  if (!patch) {
    const trackedPatch = await createTrackedFilePatch(repositoryRoot, relativePath, entry.originalPath, gitConfig);
    if (trackedPatch === null) {
      if (status !== "added") return { supported: false };
      patch = createAddedFilePatch(relativePath, newContent);
    } else {
      patch = trackedPatch;
    }
  }

  if (!patch.includes("\n@@ ")) return { supported: false };
  // The tracked file's earlier side, from the index (a rename's is the old
  // path's). A side that cannot be read leaves the pair out of the answer, and
  // the panel paints the patch as it always did.
  const oldPath = entry.originalPath && entry.originalPath !== relativePath ? entry.originalPath : relativePath;
  const original = await readSideBlob(repositoryRoot, `:${oldPath}`, gitConfig);
  return original === null
    ? { supported: true, status, patch }
    : { supported: true, status, patch, original, modified: newContent };
}
