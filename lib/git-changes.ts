import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { promisify } from "util";
import { TEXT_PREVIEW_MAX_BYTES } from "./file-types";
import type {
  GitFileDiffResponse,
  GitFileStatus,
  GitFileStatusKind,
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
    const text = await runGit(repositoryRoot, [...gitConfig, "show", spec], DIFF_SIDE_MAX_BYTES + 1024);
    // A NUL byte is a binary file, and binary bytes painted as text are a pane of
    // mojibake the reader reads as a diff. No side, and no text patch for it
    // either: the answer says there is nothing to show.
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

/**
 * The working-tree diff's left side: the file as **HEAD** has it.
 *
 * The panel's own words are "compare the working tree with HEAD", and the patch in
 * the same answer is `git diff HEAD`. Reading the left side from the *index* (the
 * shape this replaces) put the two halves of one answer on two bases, and it broke
 * the case a Git-view row opens: stage a change and the index copy equals the
 * disk copy, so the pane painted two identical columns — "no changes" — under a
 * row the panel listed as changed, with the real patch sitting unused in the same
 * answer. A staged deletion was worse: the index has no copy at all, so the answer
 * carried no sides.
 *
 * The empty string is the honest side for a file that entered the repository in
 * this change (HEAD has no copy), and the index stays the last witness for a path
 * HEAD does not name and git calls modified.
 */
async function readWorkingOriginalSide(
  repositoryRoot: string,
  relativePath: string,
  oldPath: string | null,
  status: GitFileStatusKind,
  gitConfig: readonly string[],
): Promise<string | null> {
  const specPath = toGitPath(oldPath ?? relativePath);
  const atHead = await readSideBlob(repositoryRoot, `HEAD:${specPath}`, gitConfig);
  if (atHead !== null) return atHead;
  if (status === "added" || status === "untracked") return "";
  return await readSideBlob(repositoryRoot, `:${specPath}`, gitConfig);
}

/**
 * git's status letter for a file, as one commit's `--name-status` prints it.
 *
 * The twin of `NAME_STATUS_KINDS` in `lib/git-log.ts`, kept here because the
 * dependency runs the other way (git-log imports git-changes, and its header
 * documents that direction): the file panel's vocabulary is `GitFileStatusKind`,
 * and a copy is a rename for it, exactly as there.
 */
const COMMIT_RECORD_KIND: Record<string, GitFileStatusKind> = {
  M: "modified",
  A: "added",
  D: "deleted",
  R: "renamed",
  C: "renamed",
  T: "modified",
  U: "conflict",
};

/** How many parents a commit has: 0 is a root commit, 2 is a merge. */
async function readCommitParentCount(repositoryRoot: string, sha: string): Promise<number> {
  try {
    const line = await runGit(repositoryRoot, ["rev-list", "--parents", "-n", "1", sha]);
    return line.trim().split(/\s+/).slice(1).filter(Boolean).length;
  } catch {
    // A commit git will not describe has no diff to show; the calls that follow
    // answer for themselves.
    return 1;
  }
}

/**
 * What one commit did to one path: the letter, and the two paths a rename names.
 *
 * This is the authority on a historical commit's change. The working tree's
 * status — the shape this file used — says nothing about a commit three hundred
 * commits back: it cannot name a file the commit deleted (it is not on disk), and
 * a rename's earlier side lives at the **old** path, which the working tree no
 * The record is read for the whole commit and matched in code, because a pathspec
 * filters *before* rename detection: `show --name-status -M <sha> -- notes-v2.md`
 * answers `A` and `-- notes.md` answers `D`, and the pair the reader needs is
 * never named (measured). Matching in code on either side of a rename is what
 * lets the reader open the path that no longer survives and still see the rename.
 * `-c core.quotepath=false` keeps a non-ASCII path in the form a git argument takes.
 */
async function readCommitRecordForPath(
  repositoryRoot: string,
  sha: string,
  parentCount: number,
  relative: string,
): Promise<{ status: GitFileStatusKind; oldPath: string | null; newPath: string } | null> {
  // A merge has no diff of its own; the first parent is the base the merge was
  // made against, the way a hosting site shows one file of one merge.
  const args = parentCount > 1
    ? ["diff", "--find-renames", "--name-status", "--end-of-options", `${sha}^1`, sha]
    : ["show", "--format=", "--name-status", "--find-renames", "--end-of-options", sha];
  let out: string;
  try {
    out = await runGit(repositoryRoot, ["-c", "core.quotepath=false", ...args]);
  } catch {
    return null;
  }
  for (const row of out.split(/\r?\n/)) {
    const line = row.trim();
    if (!line) continue;
    const fields = line.split("\t");
    const letter = fields[0]?.[0];
    const status = letter ? COMMIT_RECORD_KIND[letter] : undefined;
    if (!status) continue;
    if (status === "renamed") {
      const oldPath = fields[1] ?? "";
      const newPath = fields[2] ?? "";
      if (!newPath) continue;
      if (newPath === relative || oldPath === relative) {
        return { status, oldPath: oldPath || null, newPath };
      }
      continue;
    }
    const only = fields[1] ?? "";
    if (only && only === relative) return { status, oldPath: null, newPath: only };
  }
  return null;
}

/**
 * The commit's patch for one path, scoped by pathspec.
 *
 * Scope is the whole point: the shape this file used asked for the commit's
 * patch unscoped as a fallback, so a file the commit did not touch got the whole
 * commit's patch — every other file's change painted under one file's name.
 * A rename's scope names **both** paths, because a pathspec of one side of a pair
 * switches git's rename detection off for it and prints every line as added.
 * `null` means no text hunks: a pure rename, a binary file, or nothing changed.
 */
async function runCommitPatch(
  repositoryRoot: string,
  sha: string,
  parentCount: number,
  pathspecs: readonly string[],
): Promise<string | null> {
  const scoped = pathspecs.filter((spec, index) => spec.length > 0 && pathspecs.indexOf(spec) === index);
  const range = parentCount > 0
    ? ["--end-of-options", `${sha}^`, sha]
    : ["--format=", "--end-of-options", sha];
  try {
    const stdout = await runGit(repositoryRoot, [
      parentCount > 0 ? "diff" : "show",
      "--no-color", "--no-ext-diff", "--find-renames", "--unified=3", ...range,
      ...(scoped.length > 0 ? ["--", ...scoped] : []),
    ]);
    return stdout.includes("@@") ? stdout : null;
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

/**
 * A shelf's file diff names its stash entry, not a commit hash: `stash@{n}` as
 * the panel lists it. The shape is the gate — the ref reaches git as one
 * argument of `rev-parse`, and only the resolved hash continues into the
 * commit machinery, so a typed string can never become a revision range, a
 * ref name, or an option.
 */
const STASH_FILE_REF = /^stash@\{\d+\}$/;

export function isStashFileRef(value: string): boolean {
  return STASH_FILE_REF.test(value);
}

/** The stash commit for `stash@{n}`: a real commit whose first parent is HEAD
 *  at the shelve, so the existing one-file commit machinery reads it as any
 *  merge is read — against the first parent. `null` is a gone entry. */
async function resolveStashCommit(repositoryRoot: string, ref: string): Promise<string | null> {
  if (!STASH_FILE_REF.test(ref)) return null;
  try {
    const out = await runGit(repositoryRoot, ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"]);
    const sha = out.trim();
    return /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}
export async function getGitFileDiff(cwd: string, filePath: string, ref?: string): Promise<GitFileDiffResponse> {
  const repositoryRoot = await findFileRepositoryRoot(cwd, filePath);
  if (!repositoryRoot) return { supported: false };
  if (ref) {
    // One file of one commit: the commit's own record for the path is what
    // decides — added, deleted, renamed, modified — and its two sides are the
    // commit's blob and its first parent's. The working tree's status is not the
    // question: it cannot see a file the commit deleted, and a rename's earlier
    // side lives at the old path.
    const relative = toGitPath(path.relative(resolveExistingPath(repositoryRoot), resolveExistingPath(filePath)));
    if (!relative || relative.startsWith("..")) return { supported: false };
    const requested = ref.trim();
    // A shelf row asks for `stash@{n}`; a commit row asks for a hash. The stash
    // entry resolves to its commit before anything reads it, so every call
    // below receives a hash it can put in `${sha}^` ranges.
    const sha = isStashFileRef(requested)
      ? await resolveStashCommit(repositoryRoot, requested)
      : requested;
    if (!sha) return { supported: false };
    const parentCount = await readCommitParentCount(repositoryRoot, sha);
    const record = await readCommitRecordForPath(repositoryRoot, sha, parentCount, relative);
    // A commit that did not touch this file has no diff of this file. The shape
    // this replaced asked for the commit's patch unscoped when the path-scoped
    // call found nothing, so the reader got the whole commit — every other file's
    // change — painted under one file's name.
    if (!record) return { supported: false };
    const parentPath = record.oldPath ?? relative;
    const patch = await runCommitPatch(
      repositoryRoot,
      sha,
      parentCount,
      record.status === "renamed" && record.oldPath ? [record.oldPath, record.newPath] : [relative],
    );

    if (record.status === "deleted") {
      // The file is gone from the commit, and usually from the working tree, and
      // it is still displayable: the parent's blob is the whole left side, and the
      // right side is empty. Reading the commit's own blob for it (the shape this
      // replaced did) answers "no side", and the pane lost the deletion.
      const original = await readSideBlob(repositoryRoot, `${sha}^:${parentPath}`, []);
      if (original !== null) {
        return { supported: true, status: "deleted", ...(patch ? { patch } : {}), original, modified: "" };
      }
      return patch
        ? { supported: true, status: "deleted", patch }
        : { supported: false };
    }

    const modified = await readSideBlob(repositoryRoot, `${sha}:${record.newPath}`, []);
    if (modified === null) {
      // A side that cannot be carried — over the size cap, or binary. The patch is
      // the answer then, and a binary change has no text patch either, so the
      // answer says there is nothing to show rather than painting bytes as text.
      return patch
        ? { supported: true, status: record.status, patch }
        : { supported: false };
    }
    const original = record.status === "added"
      // A file the commit added has no earlier side: the empty string is the
      // honest answer, and it is what paints the file as wholly added.
      ? ""
      : (await readSideBlob(repositoryRoot, `${sha}^:${parentPath}`, [])) ?? "";
    return patch
      ? { supported: true, status: record.status, patch, original, modified }
      // A pure rename has no hunks: `similarity index 100%` is git's whole patch,
      // and the pair — the old path's text beside the new path's — is the diff.
      : { supported: true, status: record.status, original, modified };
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
    // A deletion's Monaco sides: the copy HEAD has, and nothing as it is now.
    const oldSide = await readWorkingOriginalSide(repositoryRoot, relativePath, entry.originalPath ?? null, status, gitConfig);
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
    const oldPath = entry.originalPath && entry.originalPath !== relativePath ? entry.originalPath : null;
    const original = await readWorkingOriginalSide(repositoryRoot, relativePath, oldPath, status, gitConfig);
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
  // The tracked file's earlier side, from HEAD (a rename's is the old path's). A
  // side that cannot be read leaves the pair out of the answer, and the panel
  // paints the patch as it always did.
  const oldPath = entry.originalPath && entry.originalPath !== relativePath ? entry.originalPath : null;
  const original = await readWorkingOriginalSide(repositoryRoot, relativePath, oldPath, status, gitConfig);
  return original === null
    ? { supported: true, status, patch }
    : { supported: true, status, patch, original, modified: newContent };
}
