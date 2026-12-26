import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type BlameResult, parseGitBlame } from "./blame.ts";
import { GitCache, type ReachabilityCacheEntry } from "./cache.ts";
import { CommitService } from "./commit/commit-service.ts";
import { IndexTransaction } from "./commit/index-transaction.ts";
import type { CommitPathSelection } from "./commit/types.ts";
import { GIT_NETWORK_TIMEOUT_MS, GitCommandError, GitExecutor } from "./core/git-executor.ts";
import type { GitRunOptions } from "./core/git-executor.ts";
import { githubBlameUrl, parseRepositoryRemote, type GitHubBlameTarget } from "./github-url.ts";
import { branchRef, readWorktreeBranchCheckouts } from "./worktree-head-branch.ts";
import type { GitOperationResult } from "./core/operation-result.ts";
import { BranchShiftError, BranchShiftErrorCode } from "./errors.ts";
import { computeGraphLayout } from "./graph-layout.ts";
import type {
  AgentMergeFailureReason,
  AgentMergeOutcome,
  AgentRebaseFailureReason,
  AgentRebaseOutcome,
  BranchInfo,
  CherryPickState,
  CommitNode,
  CommitRequest,
  DiffFile,
  FileStatus,
  GraphLayoutResult,
  IdeaShelfEntry,
  LaneSnapshot,
  LogOptions,
  LogRevision,
  MergeState,
  RefInfo,
  RemoteBranchGroup,
  TagInfo,
} from "./types.ts";

// For parsing git output (actual null byte)
const FIELD_SEP = "\x00";
const RECORD_SEP = "\x00\x00\x01";
// For git log --format (pretty-format): %x00 produces null byte
const FMT_FIELD_SEP = "%x00";
const FMT_RECORD_SEP = "%x00%x00%x01";
// For git branch/tag --format (ref-format / for-each-ref): %00 produces null byte
const REF_FMT_FIELD_SEP = "%00";
const MAX_BUFFER = 10 * 1024 * 1024; // 10MB
/** Network commands get the long timeout; a local command should never run for minutes. */
const NETWORK_OPTIONS: GitRunOptions = { timeoutMs: GIT_NETWORK_TIMEOUT_MS };

const LOG_FORMAT = [
  "%H", // hash
  "%h", // shortHash
  "%P", // parents (space separated)
  "%aN", // authorName (mailmap resolved)
  "%aE", // authorEmail (mailmap resolved)
  "%aI", // authorDate ISO 8601
  "%s", // subject
  "%b", // body
  "%D", // refs
].join(FMT_FIELD_SEP);

/**
 * Every log read passes `--format=<LOG_FORMAT>` and `--decorate=full`.
 *
 * The decoration is read by `parseRefs`, and the **full refname** is the only thing
 * that says what a name *is*: `%D`'s default short form prints a local
 * `test-merge/test-merge-x` and a remote `origin/test-merge/test-merge-x` in the
 * same shape, so the old guess-by-first-path-segment list called the local branch a
 * remote one. That is the pair the commits list draws as one fact — a branch and its
 * remote on one checkpoint is a single `origin & test-merge/test-merge-x` chip in
 * the synced colour — and a misread type split it into two chips, the branch chip
 * wearing the remote's dashed border.
 */
const LOG_FORMAT_ARGS = `--format=${LOG_FORMAT}${FMT_RECORD_SEP}`;
const LOG_DECORATE_FULL = "--decorate=full";
/**
 * The refs the commits log walks when the panel asks for the whole repository.
 *
 * `--all` is the obvious argument and the wrong one: git means *every* ref under
 * `refs/`, and `refs/stash` is one of them. The commit panel's Shelve is
 * `git stash push`, and git writes **two commits** per shelf — the stash commit
 * (`On <branch>: Shelve: tsconfig.json`) and its index parent
 * (`index on <branch>: …`). With `--all` that pair lands at the **top** of the
 * commits log, above the checked-out branch, as rows nobody made and no row
 * menu can act on. Measured here after a fast-forward merge of a worktree
 * branch: `git rev-list --all --count` 2515 against
 * `git rev-list --branches --remotes --tags --count` 2513, and the two extra
 * rows were exactly the shelf pair — which read as "the merge added two
 * commits" to the reader who only pressed Merge.
 *
 * A shelf is the commit workflow's own page (`getShelves`), where its rows
 * belong; the history page is a graph of branches, remotes and tags. Scoping the
 * walk also keeps a `refs/bisect/*` step and a `refs/original/` backup out of it.
 */
const LOG_REF_SCOPES = ["--branches", "--remotes", "--tags"];

import { RefService } from "./refs/ref-service.ts";
import type { RepositoryPaths } from "./repo-registry.ts";
import { NativeShelfService } from "./shelf/native-shelf-service.ts";
import { PatchShelfService } from "./shelf/patch-shelf-service.ts";
import { WorkingTreeService } from "./working-tree/working-tree-service.ts";

export class GitService {
  readonly cache = new GitCache();
  private reachabilityCache: ReachabilityCacheEntry | null = null;

  private readonly executor: GitExecutor;
  private readonly refService: RefService;
  private readonly workingTreeService: WorkingTreeService;
  private readonly commitService: CommitService;
  private readonly nativeShelfService: NativeShelfService;
  private readonly patchShelfService: PatchShelfService;
  readonly paths: RepositoryPaths;

  constructor(paths: RepositoryPaths) {
    this.paths = paths;
    this.executor = new GitExecutor(paths.workTreeRoot);
    this.refService = new RefService(this.executor);
    this.workingTreeService = new WorkingTreeService(this.executor);
    const indexTransaction = new IndexTransaction(this.executor);
    this.commitService = new CommitService(
      this.executor,
      this.workingTreeService,
      indexTransaction,
    );
    this.nativeShelfService = new NativeShelfService(
      this.executor,
      this.workingTreeService,
      indexTransaction,
    );
    this.patchShelfService = new PatchShelfService(
      this.executor,
      this.workingTreeService,
    );
  }

  get rootPath(): string {
    return this.paths.workTreeRoot;
  }

  private async execGit(
    args: string[],
    maxBuffer = MAX_BUFFER,
    options?: GitRunOptions,
  ): Promise<string> {
    return this.executor.text(args, { maxBuffer, ...options });
  }

  async checkGitAvailable(): Promise<boolean> {
    try {
      await this.execGit(["rev-parse", "--is-inside-work-tree"]);
      return true;
    } catch {
      return false;
    }
  }

  private async validateRef(ref: string): Promise<void> {
    if (ref === "HEAD") {
      return;
    }
    // A detached comparison is pinned to the full object id resolved when the
    // panel opens. Full SHA-1/SHA-256 ids are safe argv values and cannot be
    // interpreted as options or revision expressions.
    if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(ref)) {
      return;
    }
    if (!ref.startsWith("refs/")) {
      throw new Error(`Invalid Git ref: ${ref}`);
    }
    try {
      await this.execGit(["check-ref-format", ref]);
    } catch {
      throw new Error(`Invalid Git ref: ${ref}`);
    }
  }

  private async validateBranch(branch: string): Promise<void> {
    try {
      // The legacy log protocol still accepts a plain branch field. Validate
      // it as a branch/ref name before appending it to argv so values beginning
      // with '-' cannot be reinterpreted as Git options.
      await this.execGit(["check-ref-format", "--branch", branch]);
    } catch {
      throw new Error(`Invalid Git branch: ${branch}`);
    }
  }

  private async appendRevision(
    args: string[],
    revision: LogRevision | undefined,
    branch: string | undefined,
  ): Promise<void> {
    if (!revision) {
      if (branch) {
        await this.validateBranch(branch);
        args.push(branch);
      } else {
        args.push(...LOG_REF_SCOPES);
      }
      return;
    }

    switch (revision.kind) {
      case "all":
        args.push(...LOG_REF_SCOPES);
        return;
      case "ref":
        await this.validateRef(revision.ref);
        args.push(revision.ref);
        return;
      case "range":
        await this.validateRef(revision.excludeRef);
        await this.validateRef(revision.includeRef);
        args.push(`${revision.excludeRef}..${revision.includeRef}`);
        return;
    }
  }

  /**
   * The commits whose hash starts with `prefix`, from git's own object store.
   *
   * The Log's page is a window over the history, so a hash that lives deeper
   * than the window is not in it and the box would answer "nothing matches".
   * `git rev-parse --disambiguate=<prefix>` is git's own prefix lookup: every
   * object that starts with the prefix, one per line. A prefix shorter than
   * four digits is not disambiguable, and an ambiguous prefix names more than
   * one commit, which is what the list then shows.
   */
  private async resolveHashPrefix(prefix: string): Promise<CommitNode[]> {
    if (prefix.length < 4) return [];
    const found = await this.execGit(["rev-parse", `--disambiguate=${prefix}`]).catch(() => "");
    const oids = found.split("\n").filter((line) => /^[0-9a-f]{40}$/.test(line.trim())).map((line) => line.trim());
    const commits: CommitNode[] = [];
    for (const oid of oids.slice(0, 10)) {
      const text = await this.execGit(["log", "-1", LOG_FORMAT_ARGS, LOG_DECORATE_FULL, oid]).catch(() => "");
      const parsed = parseLogOutput(text);
      if (parsed[0]) commits.push(parsed[0]);
    }
    return commits;
  }

  async getLog(options: LogOptions = {}): Promise<CommitNode[]> {
    const cacheKey = `log:${JSON.stringify(options)}`;
    const cached = this.cache.get<CommitNode[]>(cacheKey);
    if (cached) {
      return cached;
    }

    const args = [
      "log",
      LOG_FORMAT_ARGS,
      LOG_DECORATE_FULL,
      "--date-order",
    ];

    // A word in the panel's search box is a **message** search, and a word made
    // of hex digits is also a **hash**: the user pastes the short hash they just
    // read in the row. git's `--grep` matches the message only, so a hash query
    // reads a wider page and the rows are picked here (message substring, case
    // insensitive, or the hash starting with the word) and cut back to the page.
    const pageMax = options.maxCount ?? 200;
    const searchWord = options.search?.trim() ?? "";
    // Three is the shortest word a reader copies from a row: the row shows the
    // short hash, and a hand stops typing when the list has narrowed to one.
    const hashQuery = /^[0-9a-f]{3,40}$/i.test(searchWord) ? searchWord.toLowerCase() : null;
    args.push(`--max-count=${hashQuery ? Math.min(pageMax * 4, 2000) : pageMax}`);
    if (options.skip) {
      args.push(`--skip=${options.skip}`);
    }
    if (options.author) {
      args.push(`--author=${options.author}`);
    }
    if (options.search && !hashQuery) {
      // Case-insensitive: a search box is not a shell, and `Memory` and `memory`
      // are the same search to a reader.
      args.push("-i", `--grep=${options.search}`);
    }
    if (options.since) {
      args.push(`--since=${options.since}`);
    }
    if (options.until) {
      args.push(`--until=${options.until}`);
    }
    await this.appendRevision(args, options.revision, options.branch);
    if (options.file) {
      args.push("--", options.file);
    }

    const output = await this.execGit(args);
    let commits = parseLogOutput(output);
    if (hashQuery) {
      // A hash-shaped word names a commit, not a sentence: matching the subject
      // and the body as well turned `8ab2` into a full-text search and surfaced
      // commits whose message happened to contain it. Only the hash prefix is
      // matched, and the page is widened because the commit is usually deeper
      // in the history than the page.
      const word = hashQuery;
      const byHash = commits.filter((commit) =>
        commit.hash.startsWith(word) || commit.shortHash.startsWith(word),
      );
      commits = byHash.length > 0
        ? byHash
        : [...(await this.resolveHashPrefix(word)), ...commits.filter((commit) =>
          commit.subject.toLowerCase().includes(word) || commit.body.toLowerCase().includes(word),
        )];
    }
    commits = commits.slice(0, pageMax);
    this.cache.set(cacheKey, commits);
    return commits;
  }

  async getLogWithReachability(
    options: LogOptions,
    currentRef: string,
  ): Promise<CommitNode[]> {
    const [commits, reachableHashes] = await Promise.all([
      this.getLog(options),
      this.getReachableHashes(currentRef),
    ]);
    return commits.map((commit) => ({
      ...commit,
      reachableFromCurrent: reachableHashes.has(commit.hash),
    }));
  }

  async getGraphTopology(
    options: LogOptions = {},
    prevSnapshot?: LaneSnapshot,
    currentRef?: string,
  ): Promise<GraphLayoutResult> {
    const commits = currentRef
      ? await this.getLogWithReachability(options, currentRef)
      : await this.getLog(options);
    const breakHiddenParents = !!options.search;
    return computeGraphLayout(commits, prevSnapshot, breakHiddenParents);
  }

  async resolveCommitRef(ref: string): Promise<string | null> {
    await this.validateRef(ref);
    try {
      return (
        await this.execGit([
          "rev-parse",
          "--verify",
          "--quiet",
          `${ref}^{commit}`,
        ])
      ).trim();
    } catch (error) {
      if (error instanceof GitCommandError && error.exitCode === 1) {
        return null;
      }
      throw error;
    }
  }

  private async getReachableHashes(ref: string): Promise<Set<string>> {
    const tip = await this.resolveCommitRef(ref);
    if (!tip) {
      // Reachability only decorates log rows. If the checked-out ref vanishes
      // between the handler's availability check and this second resolution,
      // keep the log usable and temporarily render every commit as unreachable.
      return new Set();
    }

    const cached = this.reachabilityCache;
    if (cached?.tip === tip) {
      if (cached.hashes) {
        return cached.hashes;
      }
      if (cached.pending) {
        return cached.pending;
      }
    }

    const entry: ReachabilityCacheEntry = { tip };
    const pending = this.loadReachableHashes(tip).then(
      (hashes) => {
        if (this.reachabilityCache === entry) {
          entry.hashes = hashes;
          entry.pending = undefined;
        }
        return hashes;
      },
      (error) => {
        if (this.reachabilityCache === entry) {
          this.reachabilityCache = null;
        }
        throw error;
      },
    );
    entry.pending = pending;
    this.reachabilityCache = entry;
    return pending;
  }

  protected loadReachableHashes(tip: string): Promise<Set<string>> {
    return this.executor
      .lines(["rev-list", tip])
      .then(
        (lines) => new Set(lines.map((line) => line.trim()).filter(Boolean)),
      );
  }

  async getBranches(): Promise<BranchInfo[]> {
    const cacheKey = "branches";
    const cached = this.cache.get<BranchInfo[]>(cacheKey);
    if (cached) {
      return cached;
    }

    const branches = await this.refService.getBranches();

    this.cache.set(cacheKey, branches);
    return branches;
  }

  async getRemoteBranches(): Promise<RemoteBranchGroup[]> {
    const cacheKey = "remoteBranches";
    const cached = this.cache.get<RemoteBranchGroup[]>(cacheKey);
    if (cached) {
      return cached;
    }

    // Get the actual configured remotes (not inferred from tracking branches)
    const remoteOutput = await this.execGit(["remote"]).catch(() => "");
    const configuredRemotes = new Set(
      remoteOutput
        .trim()
        .split("\n")
        .map((r) => r.trim())
        .filter(Boolean),
    );

    if (configuredRemotes.size === 0) {
      this.cache.set(cacheKey, []);
      return [];
    }

    const allBranches = await this.getBranches();
    const remoteBranches = allBranches.filter((b) => b.isRemote);

    const groups = new Map<string, string[]>();
    for (const branch of remoteBranches) {
      const slashIdx = branch.name.indexOf("/");
      if (slashIdx === -1) continue;
      const remote = branch.name.substring(0, slashIdx);
      // Only include branches for remotes that still exist
      if (!configuredRemotes.has(remote)) continue;
      const branchName = branch.name.substring(slashIdx + 1);
      if (!groups.has(remote)) {
        groups.set(remote, []);
      }
      groups.get(remote)?.push(branchName);
    }

    // Ensure all configured remotes appear even if they have no tracking branches yet
    for (const remote of configuredRemotes) {
      if (!groups.has(remote)) {
        groups.set(remote, []);
      }
    }

    // Sort branches alphabetically within each group (case-insensitive)
    const result: { remote: string; branches: string[] }[] = [];
    for (const [remote, branchList] of groups) {
      branchList.sort((a, b) =>
        a.localeCompare(b, undefined, { sensitivity: "base" }),
      );
      result.push({ remote, branches: branchList });
    }

    this.cache.set(cacheKey, result);
    return result;
  }

  async getTags(): Promise<TagInfo[]> {
    const cacheKey = "tags";
    const cached = this.cache.get<TagInfo[]>(cacheKey);
    if (cached) {
      return cached;
    }

    const tagFormat = [
      "%(refname:short)",
      "%(refname)",
      "%(objectname)",
      "%(*objectname)",
      "%(objecttype)",
      "%(contents:subject)",
    ].join(REF_FMT_FIELD_SEP);

    const output = await this.execGit([
      "tag",
      "-l",
      `--format=${tagFormat}`,
    ]).catch(() => "");

    const tags: TagInfo[] = [];
    for (const line of output.trim().split("\n")) {
      if (!line.trim()) {
        continue;
      }
      const fields = line.split(FIELD_SEP);
      const hash = fields[2]?.trim() ?? "";
      const peeledHash = fields[3]?.trim() ?? "";
      tags.push({
        name: fields[0]?.trim() ?? "",
        fullRef: fields[1]?.trim() ?? `refs/tags/${fields[0]?.trim() ?? ""}`,
        hash,
        targetCommitHash: peeledHash || hash,
        isAnnotated: fields[4]?.trim() === "tag",
        message: fields[5]?.trim() || undefined,
      });
    }

    this.cache.set(cacheKey, tags);
    return tags;
  }

  async getDiff(ref1: string, ref2: string, file?: string): Promise<string> {
    const args = ["diff", ref1, ref2];
    if (file) {
      args.push("--", file);
    }
    return this.execGit(args);
  }

  async getFileContent(ref: string, filePath: string): Promise<string> {
    if (!ref) {
      return "";
    }
    try {
      return await this.execGit(["show", `${ref}:${filePath}`]);
    } catch {
      return "";
    }
  }

  async getFileContentBuffer(ref: string, filePath: string): Promise<Buffer> {
    if (!ref) {
      return Buffer.alloc(0);
    }
    try {
      return await this.executor.buffer(["show", `${ref}:${filePath}`], {
        maxBuffer: MAX_BUFFER,
      });
    } catch {
      return Buffer.alloc(0);
    }
  }

  readFileContent(ref: string, filePath: string): Promise<Buffer> {
    if (!ref) {
      throw new Error("A revision is required to read file content");
    }
    return this.executor.buffer(["show", `${ref}:${filePath}`], {
      maxBuffer: MAX_BUFFER,
    });
  }

  async getCommitFiles(hash: string): Promise<DiffFile[]> {
    return this.workingTreeService.getCommitFiles(hash);
  }

  async getCommitRangeFiles(hashes: string[]): Promise<DiffFile[]> {
    if (hashes.length === 0) return [];
    if (hashes.length === 1) return this.getCommitFiles(hashes[0]);

    // Cherry-pick style: get diff-tree for each commit individually, then merge
    const perCommitFiles = await Promise.all(
      hashes.map((h) => this.getCommitFiles(h)),
    );

    const merged = new Map<string, DiffFile>();
    for (const files of perCommitFiles) {
      for (const f of files) {
        const key = f.newPath || f.oldPath;
        if (!merged.has(key)) {
          merged.set(key, f);
        }
      }
    }
    return Array.from(merged.values());
  }

  async getGitBlame(filePath: string): Promise<BlameResult> {
    // Reuse the same safety pattern as the other file-scoped reads: no
    // leading "-", no absolute paths, no traversal out of the work tree.
    const trimmed = filePath.trim();
    if (!trimmed || trimmed.startsWith("-")) {
      throw new Error(`Invalid file path: ${filePath}`);
    }
    if (path.isAbsolute(trimmed)) {
      throw new Error(`Invalid file path: ${filePath}`);
    }
    const segments = trimmed.split(/[\\/]+/);
    if (segments.includes("..")) {
      throw new Error(`Invalid file path: ${filePath}`);
    }
    const output = await this.execGit([
      "blame",
      "--line-porcelain",
      "--",
      trimmed,
    ]);
    return parseGitBlame(output, trimmed);
  }

  /**
   * The GitHub blame page for one file of this checkout, built from the remote, the
   * ref the remote knows this work under, and the file's repository-relative path.
   *
   * Nothing is fetched: git is asked three local questions and the URL is assembled
   * (`lib/git/github-url.ts`). `url` is null — and the caller says so in its own words
   * — when the checkout has no remote that names a GitHub repository, because then
   * there is no page to open. A checkout on a branch that was never pushed is not that
   * case: its upstream branch is the ref GitHub answers for.
   */
  async getGitHubBlameUrl(filePath: string): Promise<GitHubBlameTarget> {
    // The same argv boundary `getGitBlame` enforces: this path reaches `git` as an
    // argument for the remote's page, and an option smuggled in `--` position is the
    // one thing a path parameter must never become.
    const trimmed = filePath.trim();
    const segments = trimmed.split(/[\\/]+/).filter(Boolean);
    if (
      !trimmed ||
      trimmed.startsWith("-") ||
      path.isAbsolute(trimmed) ||
      segments.length === 0 ||
      segments.includes("..") ||
      segments.includes(".git")
    ) {
      throw new Error(`Invalid file path: ${filePath}`);
    }
    const file = segments.join("/");
    const remote = await this.getBlameRemote();
    const repository = remote ? parseRepositoryRemote(remote.url) : null;
    const ref = await this.getBlameRef();
    return {
      url: repository && ref ? githubBlameUrl(repository, ref, file) : null,
      ref,
      repository: repository?.repository ?? null,
      remote: remote?.name ?? null,
    };
  }

  /**
   * The ref GitHub shows this file at.
   *
   * The upstream branch first, and it is first for a reason: a local branch that
   * tracks `origin/pi-desk-main` under the name `test-merge/test-merge-pi-desk-main`
   * has no page under its own name, because that name was never pushed. With no
   * upstream, the local branch is the best the remote can be asked for (a branch
   * pushed with the same name answers; one never pushed is the reader's own news, and
   * GitHub says so on its own page). Detached HEAD is a commit, and GitHub's blame page
   * answers for a commit id.
   */
  private async getBlameRef(): Promise<string | null> {
    const upstream = await this.getUpstreamBranch();
    if (upstream) {
      const slash = upstream.indexOf("/");
      const branch = slash > 0 ? upstream.slice(slash + 1) : upstream;
      if (branch && branch !== "HEAD") return branch;
    }
    const branch = await this.getCurrentBranch();
    if (branch) return branch;
    const commit = await this.execGit(["rev-parse", "HEAD"]).catch(() => "");
    return commit.trim() || null;
  }

  /**
   * The remote whose page this checkout's files live on: the upstream's remote, then
   * `origin`, then the first configured remote that reports a URL. Asked in that order
   * because a fork's checkout pushes to the fork: the tracking remote is the repository
   * the branch is on, and `origin` is only the shape most checkouts have.
   */
  private async getBlameRemote(): Promise<{ name: string; url: string } | null> {
    const names: string[] = [];
    const upstream = await this.getUpstreamBranch();
    if (upstream && upstream.includes("/")) {
      names.push(upstream.slice(0, upstream.indexOf("/")));
    }
    names.push("origin");
    const branch = await this.getCurrentBranch();
    if (branch) names.push(await this.getDefaultRemote(branch));
    const configured = (await this.execGit(["remote"]).catch(() => ""))
      .split("\n")
      .map((name) => name.trim())
      .filter(Boolean);
    names.push(...configured);

    const asked = new Set<string>();
    for (const name of names) {
      if (!name || asked.has(name)) continue;
      asked.add(name);
      const url = (await this.execGit(["remote", "get-url", name]).catch(() => "")).trim();
      if (url) return { name, url };
    }
    return null;
  }

  async findFileRange(
    hashes: string[],
    filePath: string,
  ): Promise<{ oldest: string; newest: string } | null> {
    // From hashes (newest first), find commits that touch this file
    const touching: string[] = [];
    for (const h of hashes) {
      const files = await this.getCommitFiles(h);
      if (files.some((f) => f.newPath === filePath || f.oldPath === filePath)) {
        touching.push(h);
      }
    }
    if (touching.length === 0) return null;
    return { newest: touching[0], oldest: touching[touching.length - 1] };
  }

  async getStatus(): Promise<FileStatus[]> {
    return this.workingTreeService.getStatus();
  }

  getIndexFileContent(path: string): Promise<Buffer> {
    return this.workingTreeService.getIndexFileContent(path);
  }

  async getCommitParents(hash: string): Promise<string[]> {
    const output = await this.execGit(["rev-parse", `${hash}^@`]).catch(
      () => "",
    );
    return output
      .trim()
      .split("\n")
      .filter((s) => s.length > 0);
  }

  async getMergeState(): Promise<MergeState> {
    try {
      const mergeHead = (
        await fs.readFile(path.join(this.paths.gitDir, "MERGE_HEAD"), "utf-8")
      ).trim();
      let mergeMsg = "";
      try {
        mergeMsg = (
          await fs.readFile(path.join(this.paths.gitDir, "MERGE_MSG"), "utf-8")
        ).trim();
      } catch {}
      return { isMerging: true, mergeHead, mergeMsg };
    } catch {
      return { isMerging: false };
    }
  }

  async getCherryPickState(): Promise<CherryPickState> {
    try {
      const cherryPickHead = (
        await fs.readFile(
          path.join(this.paths.gitDir, "CHERRY_PICK_HEAD"),
          "utf-8",
        )
      ).trim();
      return { isCherryPicking: true, cherryPickHead };
    } catch {
      return { isCherryPicking: false };
    }
  }

  async cherryPickAction(action: "continue" | "abort" | "skip"): Promise<void> {
    if (action === "continue") {
      // Stage all resolved files before continuing.
      await this.execGit(["add", "-u"]);
      // Use --allow-empty to handle the case where cherry-pick becomes empty after conflict resolution
      try {
        await this.execGit(["cherry-pick", "--continue"]);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("allow-empty")) {
          await this.execGit(["commit", "--allow-empty"]);
        } else {
          throw err;
        }
      }
    } else if (action === "skip") {
      await this.execGit(["cherry-pick", "--skip"]);
    } else {
      await this.execGit(["cherry-pick", "--abort"]);
    }
    this.invalidateCache();
  }

  async getRebaseState(): Promise<{
    isRebasing: boolean;
    branchName?: string;
    step?: number;
    totalSteps?: number;
  }> {
    const rebaseMergePath = path.join(this.paths.gitDir, "rebase-merge");
    const rebaseApplyPath = path.join(this.paths.gitDir, "rebase-apply");
    try {
      await fs.access(rebaseMergePath);
      let branchName = "";
      let step = 0;
      let totalSteps = 0;
      try {
        const headName = await fs.readFile(
          path.join(rebaseMergePath, "head-name"),
          "utf-8",
        );
        branchName = headName.trim().replace("refs/heads/", "");
      } catch {}
      try {
        const msgnum = await fs.readFile(
          path.join(rebaseMergePath, "msgnum"),
          "utf-8",
        );
        step = Number.parseInt(msgnum.trim(), 10);
      } catch {}
      try {
        const end = await fs.readFile(
          path.join(rebaseMergePath, "end"),
          "utf-8",
        );
        totalSteps = Number.parseInt(end.trim(), 10);
      } catch {}
      return { isRebasing: true, branchName, step, totalSteps };
    } catch {}
    try {
      await fs.access(rebaseApplyPath);
      let branchName = "";
      let step = 0;
      let totalSteps = 0;
      try {
        const headName = await fs.readFile(
          path.join(rebaseApplyPath, "head-name"),
          "utf-8",
        );
        branchName = headName.trim().replace("refs/heads/", "");
      } catch {}
      try {
        const next = await fs.readFile(
          path.join(rebaseApplyPath, "next"),
          "utf-8",
        );
        step = Number.parseInt(next.trim(), 10);
      } catch {}
      try {
        const last = await fs.readFile(
          path.join(rebaseApplyPath, "last"),
          "utf-8",
        );
        totalSteps = Number.parseInt(last.trim(), 10);
      } catch {}
      return { isRebasing: true, branchName, step, totalSteps };
    } catch {}
    return { isRebasing: false };
  }

  async getConflictFiles(): Promise<string[]> {
    const output = await this.execGit([
      "diff",
      "--name-only",
      "--diff-filter=U",
    ]);
    return output
      .trim()
      .split("\n")
      .filter((s) => s.length > 0);
  }

  async getFileVersions(
    filePath: string,
  ): Promise<{ base: string; ours: string; theirs: string }> {
    const [base, ours, theirs] = await Promise.all([
      this.getFileContent(":1", filePath),
      this.getFileContent(":2", filePath),
      this.getFileContent(":3", filePath),
    ]);
    return { base, ours, theirs };
  }

  async saveMergedContent(filePath: string, content: string): Promise<void> {
    await fs.writeFile(path.join(this.rootPath, filePath), content, "utf-8");
  }

  async stageFile(filePath: string): Promise<void> {
    await this.execGit(["add", filePath]);
  }

  async acceptOurs(filePath: string): Promise<void> {
    await this.execGit(["checkout", "--ours", filePath]);
    await this.execGit(["add", filePath]);
  }

  async acceptTheirs(filePath: string): Promise<void> {
    await this.execGit(["checkout", "--theirs", filePath]);
    await this.execGit(["add", filePath]);
  }

  async checkout(branchName: string): Promise<void> {
    await this.execGit(["checkout", branchName]);
    this.invalidateCache();
  }

  async createBranch(
    newBranchName: string,
    startPoint: string,
    force = false,
  ): Promise<void> {
    const args = force
      ? ["branch", "-f", newBranchName, startPoint]
      : ["branch", newBranchName, startPoint];
    await this.execGit(args);
    this.invalidateCache();
  }

  /**
   * Delete one local ref (a branch, or a tag, which the tree always forces).
   *
   * `worktreeRemoved` says the delete follows a **linked checkout the app removed in the same
   * press** (2026-08, by request: a branch a worktree holds is deleted together with its
   * checkout, and `git branch -d` refuses a branch a standing checkout holds). Git's safe-delete
   * guard compares the ref against **this** checkout's HEAD, and for that branch HEAD is some
   * unrelated branch: the ordinary finished feature branch answers `not fully merged`, and the
   * pair the reader picked lands half-done — folder in the Trash, ref on the tree, the row
   * quoting only git's sentence about a mergedness the press was never about. So when the
   * checkout is already gone the ref goes the safe way: `-D`, and only when its tip provably
   * lives elsewhere (`isTipHeldElsewhere`). A tip that lives on no other ref is not destroyed in
   * silence: the refusal is a code of its own, naming that the worktree went, the branch stayed,
   * and Force is the press that answers it.
   */
  async deleteBranch(
    branchName: string,
    force = false,
    options: { worktreeRemoved?: boolean } = {},
  ): Promise<void> {
    const flag = force ? "-D" : "-d";
    try {
      await this.execGit(["branch", flag, branchName]);
    } catch (error) {
      const detail = gitErrorText(error);
      if (!force && /not fully merged/i.test(detail)) {
        if (options.worktreeRemoved && (await this.isTipHeldElsewhere(branchName))) {
          // The commits survive the ref, so the pair the reader picked goes complete.
          await this.execGit(["branch", "-D", branchName]);
          this.invalidateCache();
          return;
        }
        throw new BranchShiftError(
          options.worktreeRemoved
            ? BranchShiftErrorCode.BRANCH_WORKTREE_UNMERGED
            : BranchShiftErrorCode.BRANCH_NOT_FULLY_MERGED,
          options.worktreeRemoved
            ? `Branch '${branchName}' is not fully merged, and its worktree is already removed`
            : `Branch '${branchName}' is not fully merged`,
          options.worktreeRemoved
            ? "Its commits are on no other ref. Turn on Force (git's -D) to delete the branch."
            : "Review its exclusive commits or force delete it.",
        );
      }
      throw error;
    }
    this.invalidateCache();
  }

  /**
   * Whether a ref's tip is reachable from somewhere other than the ref itself: merged into its
   * upstream, contained in a remote-tracking ref, or contained in another local branch. Git's own
   * `-d` guard accepts the first two; widening to every remote-tracking ref costs nothing, because
   * each answer means the commits stay reachable after this ref is gone.
   */
  private async isTipHeldElsewhere(branchName: string): Promise<boolean> {
    const upstream = await this.execGit([
      "rev-parse",
      "--symbolic-full-name",
      `${branchName}@{upstream}`,
    ]).catch(() => "");
    if (upstream.trim() && (await this.isAncestorOf(branchName, upstream.trim()))) {
      return true;
    }
    const containedIn = async (args: string[]): Promise<string[]> => {
      const out = await this
        .execGit(["branch", ...args, "--contains", branchName])
        .catch(() => "");
      return out
        .split("\n")
        .map((line) => line.trim().replace(/^\*\s*/, ""))
        .filter(Boolean);
    };
    const local = await containedIn(["--format=%(refname:short)"]);
    if (local.some((name) => name !== branchName)) return true;
    return (await containedIn(["-r", "--format=%(refname:short)"])).length > 0;
  }

  /** Git's own reachability test, answered as a boolean and never as a thrown command. */
  private async isAncestorOf(ref: string, target: string): Promise<boolean> {
    try {
      await this.execGit(["merge-base", "--is-ancestor", ref, target]);
      return true;
    } catch {
      return false;
    }
  }

  async deleteRemoteBranch(_remoteBranch: string): Promise<void> {
    throw new Error("pi-desk Git policy: deleting remote branches is blocked");
  }

  async renameBranch(oldName: string, newName: string): Promise<void> {
    await this.execGit(["branch", "-m", oldName, newName]);
    this.invalidateCache();
  }

  async merge(branchName: string): Promise<void> {
    // --no-edit: a server has no editor to open for the merge message.
    await this.execGit(["merge", "--no-edit", branchName]);
    this.invalidateCache();
  }

  /**
   * The merge the branch menu's `AI Merge` asks for: git's own merge first, and
   * when git stops on conflicts the repository is **left mid-merge** and the
   * state is handed back, because the reader who finishes it is an agent
   * session, not this request.
   *
   * Every refusal is checked **before** git runs, and each one names its reason:
   * a detached HEAD, a merge, rebase or cherry-pick already in progress, an
   * uncommitted working tree, a source ref that is gone, a source that is the
   * branch already checked out. All five used to reach git and come back as "a
   * non-zero exit", and the old code then asked "is `MERGE_HEAD` present?" to
   * tell a conflicted merge from a refused one. That question cannot answer
   * itself for the case that matters: clicking `AI Merge` **while a merge is
   * already in progress** leaves `MERGE_HEAD` on disk (from the merge the user
   * started earlier), git refuses the new one, and the answer read as
   * "conflicts" — so the app opened an agent session, prompted to finish "the
   * merge git just started", inside a merge it did not start, in a tree the user
   * never asked to touch. A pre-flight answer cannot be confused: nothing has
   * run, so there is nothing to finish.
   *
   * A merge git *did* run and refused for a reason outside that list is `failed`
   * with git's own words, and leaves no `MERGE_HEAD` behind.
   */
  async mergeWithAgentHandoff(branchName: string): Promise<AgentMergeOutcome> {
    const currentBranch = await this.getCurrentBranch();
    const refused = (reason: AgentMergeFailureReason, message: string): AgentMergeOutcome => ({
      status: "failed",
      currentBranch,
      targetBranch: branchName,
      conflicts: [],
      message,
      reason,
    });
    if (branchName === currentBranch || branchName.endsWith(`/${currentBranch}`)) {
      return refused("sameBranch", "This is the branch that is checked out — a branch is merged into another branch.");
    }

    // A sequence already in progress owns the index and the checkout. Starting a
    // merge inside it is how the two get entangled, and finishing "the merge" by
    // commit would commit the other sequence's staged work. These come **before**
    // the detached HEAD: a rebase that stopped on a conflict is detached by
    // design, and "check out a branch first" is the wrong advice for a repository
    // in the middle of a rebase.
    const mergeState = await this.getMergeState().catch(() => ({ isMerging: false } as MergeState));
    if (mergeState.isMerging) {
      return refused("mergeInProgress", "A merge is already in progress. Finish it, or run Git → Abort merge, then ask for AI Merge.");
    }
    const rebaseState = await this.getRebaseState().catch(() => ({ isRebasing: false }));
    if (rebaseState.isRebasing) {
      return refused("rebaseInProgress", "A rebase is in progress. Finish or abort it first.");
    }
    const cherryPick = await this.getCherryPickState().catch(() => ({ isCherryPicking: false }));
    if (cherryPick.isCherryPicking) {
      return refused("cherryPickInProgress", "A cherry-pick is in progress. Finish or abort it first.");
    }
    if (!currentBranch) {
      return refused("detachedHead", "A detached HEAD has no branch to merge into. Check out a branch first.");
    }

    // A ref that is not there is not a merge that failed: the branch was deleted,
    // or it is a remote-tracking ref that a fetch has since pruned. `--verify`
    // answers for the exact name the menu passed, so a `refs/remotes/...` row is
    // checked as the ref it names.
    const refExists = await this.execGit(["rev-parse", "--verify", "--quiet", `${branchName}^{object}`])
      .then(() => true)
      .catch(() => false);
    if (!refExists) {
      return refused("refGone", `There is no ${branchName} in this repository — it was deleted, or it has not been fetched.`);
    }

    // git refuses to merge into a tree with tracked modifications (it would
    // silently lose them). Asking git is a wall of text; the count is the news,
    // and nothing has been touched, so "commit or stash" is a real instruction.
    const dirty = await this.hasTrackedChanges();
    if (dirty) {
      return refused("uncommittedChanges", "The working tree has uncommitted changes. Commit or stash them first — a merge never discards them.");
    }

    try {
      // The same merge the menu's plain item runs (`--no-edit`: a server has no
      // editor for the merge message). git's own words come back, so the shell
      // can tell "Already up to date." from a merge commit it made.
      const output = await this.execGit(["merge", "--no-edit", branchName]);
      this.invalidateCache();
      // "Verify the resulting repository state", not "git said 0". A merge
      // commit has two parents; a fast-forward has one and moves the branch
      // without one, which the notice says plainly. The upstream is what the
      // shell pushes afterwards.
      const mergeCommit = await this.headMergeCommit().catch(() => null);
      const upstream = await this.getUpstreamBranch().catch(() => null);
      return {
        status: "merged",
        currentBranch,
        targetBranch: branchName,
        conflicts: [],
        message: output.trim(),
        mergeCommit,
        upstream,
      };
    } catch (error) {
      const message = error instanceof GitCommandError
        ? (error.stderr.trim() || error.message)
        : (error instanceof Error ? error.message : String(error));
      // git exits non-zero for a conflicted merge *and* for a merge it refused.
      // `MERGE_HEAD` is what separates them: it exists only while a merge is
      // in progress, so the conflicted branch is the one worth handing over.
      const merging = await this.getMergeState().catch(() => ({ isMerging: false } as MergeState));
      if (!merging.isMerging) {
        return refused("other", message);
      }
      const conflicts = await this.getConflictFiles().catch(() => []);
      return { status: "conflicts", currentBranch, targetBranch: branchName, conflicts, message };
    }
  }

  /**
   * The rebase the branch menu's **AI Rebase the current branch onto it** asks
   * for: git's own rebase first, and when git stops on a conflict the repository
   * is **left mid-rebase** (`.git/rebase-merge` on disk, the conflicted paths
   * unstaged) and the state is handed back, because the reader who finishes the
   * sequence is an agent session, not this request.
   *
   * The rules are `mergeWithAgentHandoff`'s, and for the same reason: every
   * refusal is checked **before** git runs and names its reason. A rebase is
   * long-lived state that survives the request — a sequence the user started
   * themselves answers `isRebasing`, so asking git and reading its exit code
   * would report somebody else's stopped rebase as "the rebase this row started"
   * and open a session told to finish it. Nothing is touched, so nothing is left
   * to finish, when the pre-flight refuses.
   *
   * A clean rebase **is** published: the branch's own upstream gets a **plain**
   * push (never a force push — the Git safety policy blocks the force and the app
   * never overwrites history the remote holds), and git's refusal rides back as
   * `pushError`. The branch's upstream is **not** pulled: `rebase()` (the menu's
   * plain item) pulls it afterwards, a choice for the reader watching git in a
   * terminal, and merging the pre-rebase upstream back in is not this row's job.
   */
  async rebaseWithAgentHandoff(branchName: string): Promise<AgentRebaseOutcome> {
    const currentBranch = await this.getCurrentBranch();
    const refused = (reason: AgentRebaseFailureReason, message: string): AgentRebaseOutcome => ({
      status: "failed",
      currentBranch,
      targetBranch: branchName,
      conflicts: [],
      message,
      reason,
    });
    if (branchName === currentBranch || branchName.endsWith(`/${currentBranch}`)) {
      return refused("sameBranch", "This is the branch that is checked out — a branch is rebased onto another branch.");
    }

    // A sequence already in progress owns the index, the checkout and HEAD. A
    // stopped rebase is detached by design, so these checks come **before** the
    // detached HEAD, exactly as they do for a merge.
    const mergeState = await this.getMergeState().catch(() => ({ isMerging: false } as MergeState));
    if (mergeState.isMerging) {
      return refused("mergeInProgress", "A merge is already in progress. Finish it, or run Git → Abort merge, then ask for AI Rebase.");
    }
    const rebaseState = await this.getRebaseState().catch(() => ({ isRebasing: false }));
    if (rebaseState.isRebasing) {
      return refused("rebaseInProgress", "A rebase is already in progress and owns the checkout. Finish it in the Git panel, or run Git → Abort rebase, then ask for AI Rebase.");
    }
    const cherryPick = await this.getCherryPickState().catch(() => ({ isCherryPicking: false }));
    if (cherryPick.isCherryPicking) {
      return refused("cherryPickInProgress", "A cherry-pick is in progress. Finish it, or run Git → Abort cherry-pick, then ask for AI Rebase.");
    }
    // `git rebase` moves the checked-out branch's own commits, so a detached HEAD
    // has nothing to move.
    if (!currentBranch) {
      return refused("detachedHead", "A detached HEAD has no branch to rebase. Check out a branch first.");
    }

    const refExists = await this.execGit(["rev-parse", "--verify", "--quiet", `${branchName}^{object}`])
      .then(() => true)
      .catch(() => false);
    if (!refExists) {
      return refused("refGone", `There is no ${branchName} in this repository — it was deleted, or it has not been fetched.`);
    }

    // git refuses to rebase over tracked modifications, and it is right to: the
    // rewrites land on a tree that already differs from the commit it is standing
    // on. The count is the news, and nothing has been touched.
    const dirty = await this.hasTrackedChanges();
    if (dirty) {
      return refused("uncommittedChanges", "The working tree has uncommitted changes. Commit or stash them first — a rebase never discards them.");
    }

    try {
      // git's own rebase, the same one the menu's plain item runs. A
      // non-interactive rebase opens no editor, so there is nothing to suppress.
      const output = await this.execGit(["rebase", branchName]);
      this.invalidateCache();
      const headCommit = await this.headShortHash().catch(() => null);
      const upstream = await this.getUpstreamBranch().catch(() => null);
      // The rebase finished, so publish it: a plain push to the branch's own
      // upstream, exactly as the plain merge publishes a clean merge. A push git
      // refused (the non-fast-forward over the history the remote still holds) is
      // the news the reader acts on, so it comes back as `pushError` — the rebase
      // itself completed and is not undone.
      const push = await this.pushAfterCleanOperation(currentBranch, false);
      return {
        status: "rebased",
        currentBranch,
        targetBranch: branchName,
        conflicts: [],
        message: output.trim(),
        headCommit,
        upstream,
        pushed: push.pushed,
        pushError: push.error,
      };
    } catch (error) {
      const message = error instanceof GitCommandError
        ? (error.stderr.trim() || error.message)
        : (error instanceof Error ? error.message : String(error));
      // git exits non-zero for a stopped rebase *and* for a rebase it refused, and
      // the rebase directory is what separates them: it exists only while a rebase
      // is in progress, so the conflicted answer is the one worth handing over.
      const rebasing = await this.getRebaseState().catch(() => ({ isRebasing: false }));
      if (!rebasing.isRebasing) {
        return refused("other", message);
      }
      const conflicts = await this.getConflictFiles().catch(() => []);
      return { status: "conflicts", currentBranch, targetBranch: branchName, conflicts, message };
    }
  }

  /**
   * True when the index or the working tree carries tracked changes. Untracked
   * files are not counted: git merges around them, and refusing on every new
   * scratch file would make the item useless.
   */
  private async hasTrackedChanges(): Promise<boolean> {
    const unstaged = await this.execGit(["diff", "--quiet", "--ignore-submodules=none"])
      .then(() => false)
      .catch((error) => (error instanceof GitCommandError && error.exitCode === 1 ? true : false));
    if (unstaged) return true;
    const staged = await this.execGit(["diff", "--cached", "--quiet", "--ignore-submodules=none"])
      .then(() => false)
      .catch((error) => (error instanceof GitCommandError && error.exitCode === 1 ? true : false));
    return staged;
  }

  /**
   * The short hash of HEAD **only when HEAD is a merge commit** (two parents).
   * A fast-forward leaves a one-parent commit, so the shell can say "the branch
   * moved, no merge commit" instead of inventing a commit that git did not make.
   */
  private async headMergeCommit(): Promise<string | null> {
    const parents = (await this.execGit(["rev-list", "--parents", "-n", "1", "HEAD"])).trim().split(/\s+/);
    if (parents.length < 3) return null;
    return (await this.execGit(["rev-parse", "--short", "HEAD"])).trim() || null;
  }

  /** HEAD's short hash, read from the repository — never parsed out of command output. */
  private async headShortHash(): Promise<string | null> {
    return (await this.execGit(["rev-parse", "--short", "HEAD"])).trim() || null;
  }

  /** The checked-out branch's upstream (`origin/main`), or null. */
  private async getUpstreamBranch(): Promise<string | null> {
    const name = await this.execGit([
      "rev-parse",
      "--abbrev-ref",
      "--symbolic-full-name",
      "@{upstream}",
    ]).catch(() => "");
    const trimmed = name.trim();
    return trimmed && trimmed !== "HEAD" ? trimmed : null;
  }

  async rebase(onto: string): Promise<void> {
    await this.runRebase(onto, { pullUpstream: true });
  }

  /**
   * `git rebase <onto>` over this checkout's current branch, with git's own output
   * returned so the caller can tell "up to date" from a replay.
   *
   * `pullUpstream` is the menu's **plain** rebase only. It pulls the rebased
   * branch's upstream after the replay, which is the news the reader watching git
   * wants for the branch they are standing on. It is the wrong thing for the pair
   * `Checkout and rebase onto the current branch` runs: there the branch was just
   * rewritten on top of a *sibling* branch, and `git pull` merges its upstream —
   * the **pre-rebase** branch — straight back in, so the merge commit undoes the
   * replay the row asked for. Same reason `AI Rebase` never pulls.
   */
  private async runRebase(onto: string, options: { pullUpstream: boolean }): Promise<string> {
    const branch = (await this.execGit(["branch", "--show-current"])).trim();
    if (!branch) {
      throw new Error("Rebase requires a checked-out local branch.");
    }

    const output = await this.execGit(["rebase", onto]);
    this.invalidateCache();
    if (!options.pullUpstream) return output;

    // Rebase rewrites branch A; pull its upstream so the local branch is
    // synchronized before returning to the UI. Only when it has one: a local
    // branch with no remote is normal (and a failed pull there would report the
    // rebase itself as failed, since the rebase already finished).
    const hasUpstream = await this.execGit([
      "rev-parse",
      "--abbrev-ref",
      "--symbolic-full-name",
      "@{upstream}",
    ])
      .then(() => true)
      .catch(() => false);
    if (hasUpstream) await this.pull(branch);
    return output;
  }

  async rebaseAction(action: "continue" | "abort" | "skip"): Promise<void> {
    if (action === "continue") {
      // Stage all resolved files before continuing
      await this.execGit(["add", "-u"]);
    }
    await this.execGit(["rebase", `--${action}`]);
    this.invalidateCache();
  }

  async mergeAbort(): Promise<void> {
    await this.execGit(["merge", "--abort"]);
    this.invalidateCache();
  }

  async mergeContinue(): Promise<void> {
    // Stage all resolved files before committing
    await this.execGit(["add", "-u"]);
    await this.execGit(["commit", "--no-edit"]);
    this.invalidateCache();
  }

  /**
   * The branch menu's `Checkout and rebase onto the current branch`, the plain row:
   * the pair runs, and anything that is not a clean rebase comes back as git's own
   * words in the panel's error row.
   *
   * A stopped rebase is reported **as** a stopped rebase. The plain row has no
   * session to hand it to (only `AI Checkout and rebase` does), so the sentence has
   * to name the state the reader is now standing in — a checkout that moved and a
   * sequence that did not finish — rather than a bare exit code.
   */
  async checkoutAndRebase(branchToCheckout: string, requestedBase = ""): Promise<AgentRebaseOutcome> {
    const outcome = await this.runCheckoutAndRebase(branchToCheckout, requestedBase);
    if (outcome.status !== "rebased") {
      const moved = outcome.currentBranch ?? branchToCheckout;
      const state = outcome.status === "conflicts"
        ? `${moved} is checked out and left mid-rebase onto ${outcome.targetBranch}: finish it in the Git panel, or run Git → Abort rebase.`
        : `${moved} is checked out, and the rebase onto ${outcome.targetBranch} did not run.`;
      const reason = outcome.message.trim();
      throw new Error(reason ? `${state}\n${reason}` : state);
    }
    // The clean answer comes back so the command can publish the checkout the pair
    // moved — a worktree branch is rebased in its own checkout, and that checkout's
    // panels have to redraw as much as the one the row was pressed in.
    return outcome;
  }

  /**
   * The branch menu's `AI Checkout and rebase onto the current branch`: the same
   * pair, and git's answer handed back untouched, because a rebase it stopped on a
   * conflict is finished by an agent session the client starts. The rules are
   * `rebaseWithAgentHandoff`'s for the same reason — every refusal is decided
   * **before** anything moves and names its reason — plus the two this pair adds:
   * the base is read before the checkout, and the checkout that owns the branch
   * runs the sequence.
   */
  async checkoutAndRebaseWithAgentHandoff(
    branchToCheckout: string,
    requestedBase = "",
  ): Promise<AgentRebaseOutcome> {
    return this.runCheckoutAndRebase(branchToCheckout, requestedBase);
  }

  /**
   * The pair the two rows run: check out `branchToCheckout`, then rebase **it** onto
   * the branch this checkout stood on at the press.
   *
   * **The base is resolved before the checkout**, and that is the whole bug this row
   * had: it passed git the literal `HEAD` as the base, and by the time
   * `git rebase HEAD` ran the checkout had already moved, so `HEAD` named the branch
   * that had just been checked out. git answered "already up to date", the row
   * reported success, and the reader was left on a branch that had been checked out
   * and never rebased. `HEAD` and an empty string therefore mean "the branch current
   * at the press", which only this method can still know at that point; a caller that
   * names a real base is honoured.
   *
   * **The worktree rule.** A branch checked out in a linked worktree cannot be
   * checked out a second time here — git refuses with "already checked out at …" —
   * and it does not need to be: the branch is already current **in its own folder**.
   * So the pair runs in the checkout that owns it, and the answer names that folder
   * (`cwd`, `inLinkedWorktree`): the session that finishes a conflicted rebase
   * belongs to the project the rebase is standing in, and a session opened in the
   * folder the row was pressed in would be told to finish a rebase its own checkout
   * is not in.
   */
  private async runCheckoutAndRebase(
    branchToCheckout: string,
    requestedBase: string,
  ): Promise<AgentRebaseOutcome> {
    const currentBranch = (await this.execGit(["branch", "--show-current"])).trim();
    const named = requestedBase.trim();
    const base = named && named !== "HEAD" ? named : currentBranch;
    const refused = (reason: AgentRebaseFailureReason, message: string, cwd = this.rootPath): AgentRebaseOutcome => ({
      status: "failed",
      currentBranch,
      targetBranch: base,
      conflicts: [],
      message,
      reason,
      cwd,
      baseBranch: base || null,
    });

    // A sequence already in progress owns the index, the checkout and HEAD, and it is
    // checked **before** the base is read: a stopped rebase detaches HEAD by design, so
    // asking for the current branch first would answer "check out a branch" to a
    // repository sitting in the middle of a rebase the user started themselves.
    const selfRefusal = await this.sequenceRefusal(this);
    if (selfRefusal) return refused(selfRefusal.reason, selfRefusal.message);

    // The pair has no meaning without a base branch, and a detached HEAD has none: the
    // base is the branch this checkout stands on, and it is the branch the row means.
    if (!base) {
      return refused("detachedHead", "This checkout has no branch to rebase onto — its HEAD is detached. Check out a branch first.");
    }
    if (branchToCheckout === base) {
      return refused("sameBranch", "This is the branch that is checked out — the row rebases the branch you click onto the branch you are on.");
    }
    // Both sides must be **local branches**. A remote-tracking ref passed to
    // `git checkout` lands the reader on a detached HEAD, and a rebase there has no
    // branch to move; the menu's row is a local row, and the pre-flight keeps an API
    // call from becoming that.
    const isLocalBranch = async (branch: string) => this.execGit(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{object}`])
      .then(() => true)
      .catch(() => false);
    if (!(await isLocalBranch(base))) {
      return refused("refGone", `There is no local branch ${base} to rebase onto — it was deleted, or this checkout is not standing on it.`);
    }
    if (!(await isLocalBranch(branchToCheckout))) {
      return refused("refGone", `There is no local branch ${branchToCheckout} in this repository — it was deleted, or the row names a remote branch.`);
    }

    const target = await this.checkoutOwningBranch(branchToCheckout);
    const cwd = target.service.rootPath;

    // The same rules read **in the checkout that will run the rebase**: a rebase stopped
    // in a linked worktree is invisible from here, and it is somebody else's state — the
    // reason `rebaseWithAgentHandoff` refuses a rebase already in progress at all.
    if (target.service !== this) {
      const targetRefusal = await this.sequenceRefusal(target.service);
      if (targetRefusal) return refused(targetRefusal.reason, targetRefusal.message, cwd);
    }

    if (target.needsCheckout) {
      try {
        await target.service.checkout(branchToCheckout);
      } catch (error) {
        // The checkout is the pair's only step that has run, so the words say what
        // moved and that nothing else did.
        const message = gitErrorText(error).trim();
        return refused("other", `Checking out ${branchToCheckout} failed: ${message}`, cwd);
      }
    }

    try {
      const output = await target.service.runRebase(base, { pullUpstream: false });
      target.service.invalidateCache();
      this.invalidateCache();
      const headCommit = await target.service.headShortHash().catch(() => null);
      const upstream = await target.service.getUpstreamBranch().catch(() => null);
      // The rebase finished, so publish it: a plain push to the branch's own
      // upstream, run **in the checkout that owns the branch** — a linked worktree's
      // push is that worktree's, asked of that worktree's service. Never a force
      // push; git's refusal (the non-fast-forward over the history the remote still
      // holds) rides back as `pushError` and the rebase itself stays completed.
      const push = await target.service.pushAfterCleanOperation(branchToCheckout, false);
      return {
        status: "rebased",
        currentBranch: branchToCheckout,
        targetBranch: base,
        conflicts: [],
        message: output.trim(),
        headCommit,
        upstream,
        pushed: push.pushed,
        pushError: push.error,
        cwd,
        baseBranch: base,
        inLinkedWorktree: target.linked,
      };
    } catch (error) {
      const message = error instanceof GitCommandError
        ? (error.stderr.trim() || error.message)
        : gitErrorText(error);
      // git exits non-zero for a stopped rebase *and* for a rebase it refused. The
      // rebase directory of **the checkout that ran it** separates them: it exists
      // only while a rebase is in progress, so the conflicted answer is the one
      // worth handing to a session.
      const rebasing = await target.service.getRebaseState().catch(() => ({ isRebasing: false }));
      if (!rebasing.isRebasing) {
        // The checkout moved, so the sentence says so: a reader told only "the
        // rebase failed" would look at a checkout that is not where they started.
        return {
          status: "failed",
          currentBranch: branchToCheckout,
          targetBranch: base,
          conflicts: [],
          message: `${branchToCheckout} is checked out, and the rebase onto ${base} did not run: ${message}`.trim(),
          reason: "other",
          cwd,
          baseBranch: base,
          inLinkedWorktree: target.linked,
        };
      }
      const conflicts = await target.service.getConflictFiles().catch(() => []);
      return {
        status: "conflicts",
        currentBranch: branchToCheckout,
        targetBranch: base,
        conflicts,
        message,
        cwd,
        baseBranch: base,
        inLinkedWorktree: target.linked,
      };
    }
  }

  /**
   * The states of one checkout that mean "somebody else is working here", in the app's
   * own words, or null when the checkout is idle. A stopped rebase is detached HEAD by
   * design, so its refusal names the rebase and never "check out a branch".
   *
   * Called for the panel's checkout and, when the branch lives elsewhere, for the
   * worktree that holds it: the pair must not start a rebase inside another checkout's
   * sequence, and only that checkout can answer for its own index and HEAD.
   */
  private async sequenceRefusal(
    checkout: GitService,
  ): Promise<{ reason: AgentRebaseFailureReason; message: string } | null> {
    const where = checkout === this ? "" : ` in ${path.basename(checkout.rootPath)}`;
    const mergeState = await checkout.getMergeState().catch(() => ({ isMerging: false } as MergeState));
    if (mergeState.isMerging) {
      return { reason: "mergeInProgress", message: `A merge is already in progress${where}. Finish it, or run Git → Abort merge, then ask again.` };
    }
    const rebaseState = await checkout.getRebaseState().catch(() => ({ isRebasing: false }));
    if (rebaseState.isRebasing) {
      return { reason: "rebaseInProgress", message: `A rebase is already in progress${where} and owns the checkout. Finish it in the Git panel, or run Git → Abort rebase, then ask again.` };
    }
    const cherryPick = await checkout.getCherryPickState().catch(() => ({ isCherryPicking: false }));
    if (cherryPick.isCherryPicking) {
      return { reason: "cherryPickInProgress", message: `A cherry-pick is in progress${where}. Finish it, or run Git → Abort cherry-pick, then ask again.` };
    }
    // git refuses to move a checkout with tracked modifications, and it is right to: the
    // rewrites would land on a tree that already differs from its commit. Untracked
    // files do not count — git moves around those.
    if (await checkout.hasTrackedChanges()) {
      return { reason: "uncommittedChanges", message: `The working tree${where} has uncommitted changes. Commit or stash them first — a rebase never discards them.` };
    }
    return null;
  }

  /**
   * The checkout that can run a rebase of `branchName`, and what it has to do first.
   *
   * `needsCheckout` is false only for a checkout that is **already standing on** the
   * branch: a linked worktree that holds it. `linked` says whether that folder is a
   * linked worktree, which is what the session's prompt is told — the worktree's
   * rebase state lives under `.git/worktrees/<name>/`, not the path the prompt's
   * general sentence names.
   */
  private async checkoutOwningBranch(
    branchName: string,
  ): Promise<{ service: GitService; linked: boolean; needsCheckout: boolean }> {
    const checkouts = await readWorktreeBranchCheckouts(
      await this.execGit(["worktree", "list", "--porcelain"]),
      (worktreePath) => detachedWorktreeGitDir(this.executor, worktreePath),
    ).catch(() => null);
    const holder = checkouts?.get(branchRef(branchName));
    if (!holder || holder.path === this.rootPath) {
      return { service: this, linked: false, needsCheckout: true };
    }
    const gitDir = await detachedWorktreeGitDir(this.executor, holder.path);
    if (!gitDir) {
      // Without that checkout's own gitdir there is no service for it — no rebase
      // state to read, no index to check. Run here and let git say the refusal in
      // its own words; inventing a target would be a guess at a checkout.
      return { service: this, linked: false, needsCheckout: true };
    }
    return {
      // A worktree is its own checkout: its own index, HEAD and operation state,
      // sharing the object database (and so every branch, including the base).
      service: new GitService({ workTreeRoot: holder.path, gitDir, commonDir: this.paths.commonDir }),
      linked: !holder.isMain,
      needsCheckout: false,
    };
  }

  async push(
    branchName: string,
    force = false,
    remote = "origin",
    targetBranch?: string,
    setUpstream = false,
  ): Promise<string> {
    if (force) throw new Error("pi-desk Git policy: force pushes are blocked");
    const isAllowedPushRef = (ref: string) =>
      !ref.startsWith("-")
      && !ref.startsWith("+")
      && !ref.startsWith(":")
      && !ref.includes(":")
      && !["*","?","[","]"].some((character) => ref.includes(character))
      && (!ref.startsWith("refs/") || ref.startsWith("refs/heads/") || ref.startsWith("refs/tags/"));
    if (remote.startsWith("-") || !isAllowedPushRef(branchName) || (targetBranch && !isAllowedPushRef(targetBranch))) {
      throw new Error("pi-desk Git policy: pushes are limited to branch and tag refs");
    }
    const args = ["push"];
    // A branch the remote has never seen is pushed **with its tracking ref**. Plain
    // `git push origin new-branch` moves the remote's ref and leaves the local branch with no
    // upstream: the panel keeps listing it as untracked and the next "Push" asks the same
    // question again. `-u` is the half of "New branch and Push" that makes it a setup.
    if (setUpstream) args.push("--set-upstream");
    args.push(remote, `${branchName}:${targetBranch || branchName}`);
    const output = await this.execGit(args, MAX_BUFFER, NETWORK_OPTIONS);
    this.invalidateCache();
    return output;
  }

  /**
   * Publish a clean operation to its own upstream, when one exists. Ordinary
   * fast-forward pushes are allowed. Rebase rewrites history, so publishing it
   * would require a force push; the Git safety policy intentionally blocks that
   * follow-up and returns the policy reason without changing the remote.
   */
  async pushAfterCleanOperation(
    branch: string | null,
    force = false,
  ): Promise<{ pushed: boolean; error: string | null }> {
    if (!branch) return { pushed: false, error: null };
    const upstream = await this.getUpstreamBranch().catch(() => null);
    if (!upstream) return { pushed: false, error: null };
    if (force) {
      return { pushed: false, error: "pi-desk Git policy: force pushes are blocked" };
    }
    try {
      const remote = await this.getDefaultRemote(branch);
      await this.push(branch, false, remote);
      return { pushed: true, error: null };
    } catch (error) {
      return { pushed: false, error: gitErrorText(error).trim() || String(error) };
    }
  }

  /**
   * Get commits that are ahead of the remote tracking branch.
   * Returns commits in newest-first order.
   */
  async getAheadCommits(
    branchName: string,
    remote?: string,
  ): Promise<CommitNode[]> {
    const remoteName = remote || (await this.getDefaultRemote(branchName));
    const upstream = `${remoteName}/${branchName}`;
    // Check if upstream exists
    try {
      await this.execGit(["rev-parse", "--verify", upstream]);
    } catch {
      // No upstream — all local commits are "ahead"
      const args = [
        "log",
        LOG_FORMAT_ARGS,
        LOG_DECORATE_FULL,
        branchName,
        "--max-count=50",
      ];
      const output = await this.execGit(args);
      return parseLogOutput(output);
    }
    const args = [
      "log",
      LOG_FORMAT_ARGS,
      LOG_DECORATE_FULL,
      `${upstream}..${branchName}`,
    ];
    const output = await this.execGit(args);
    return parseLogOutput(output);
  }

  async pull(branchName?: string): Promise<void> {
    const args = ["pull", "--autostash"];
    if (branchName) {
      args.push("origin", branchName);
    }
    await this.execGit(args, MAX_BUFFER, NETWORK_OPTIONS);
    this.invalidateCache();
  }

  async updateBranch(branchName: string): Promise<void> {
    const localRef = `refs/heads/${branchName}`;
    const trackingOutput = await this.execGit([
      "for-each-ref",
      `--format=%(refname)${REF_FMT_FIELD_SEP}%(upstream:remotename)${REF_FMT_FIELD_SEP}%(upstream:remoteref)`,
      localRef,
    ]);
    const [resolvedRef, remote, remoteRef] = trackingOutput
      .trim()
      .split(FIELD_SEP);
    if (resolvedRef !== localRef) {
      throw new BranchShiftError(
        BranchShiftErrorCode.BRANCH_NOT_FOUND,
        `Local branch '${branchName}' does not exist`,
      );
    }
    if (!remote || !remoteRef) {
      throw new BranchShiftError(
        BranchShiftErrorCode.BRANCH_NO_UPSTREAM,
        `Branch '${branchName}' has no configured upstream`,
      );
    }

    const currentBranch = (
      await this.execGit(["branch", "--show-current"])
    ).trim();
    if (currentBranch === branchName) {
      await this.pull();
      return;
    }

    const checkedOutPath = (
      await readWorktreeBranchCheckouts(
        await this.execGit(["worktree", "list", "--porcelain"]),
        (worktreePath) => detachedWorktreeGitDir(this.executor, worktreePath),
      )
    ).get(localRef)?.path;
    if (checkedOutPath) {
      throw new BranchShiftError(
        BranchShiftErrorCode.BRANCH_CHECKED_OUT_IN_WORKTREE,
        `Branch '${branchName}' is checked out in worktree '${checkedOutPath}'`,
      );
    }

    try {
      await this.execGit(["fetch", remote, `${remoteRef}:${localRef}`], MAX_BUFFER, NETWORK_OPTIONS);
    } catch (error) {
      const detail = gitErrorText(error);
      if (/non-fast-forward|\[rejected\]/i.test(detail)) {
        throw new BranchShiftError(
          BranchShiftErrorCode.BRANCH_NON_FAST_FORWARD,
          `Branch '${branchName}' cannot be fast-forwarded from its upstream`,
        );
      }
      throw error;
    }
    this.invalidateCache();
  }

  async pullRebase(branchName?: string): Promise<void> {
    const args = ["pull", "--rebase", "--autostash"];
    if (branchName) {
      args.push("origin", branchName);
    }
    await this.execGit(args, MAX_BUFFER, NETWORK_OPTIONS);
    this.invalidateCache();
  }

  async fetch(remote = "origin"): Promise<void> {
    await this.execGit(["fetch", remote], MAX_BUFFER, NETWORK_OPTIONS);
    this.invalidateCache();
  }

  /**
   * Fetch **every** configured remote, and drop the tracking refs the remote no longer has.
   *
   * This is the fetch the panel's "read again" press runs first, and the last step of the
   * presses that move a ref **outward** (delete a local branch, delete a remote branch, reset
   * a branch): all three change facts the view can only report from the remote-tracking refs
   * — ahead/behind, and whether the branch is gone upstream at all — so re-reading what git
   * knows **locally** after them just repeats the stale answer the press was meant to fix.
   *
   * `--prune` is the half that keeps the branch tree honest: a branch deleted on the remote
   * leaves its tracking ref behind without it, and its row stays in the list for good.
   * A checkout with no remote is not an error: `git fetch --all` fetches nothing and succeeds.
   */
  async fetchRemotes(): Promise<void> {
    await this.execGit(["fetch", "--all", "--prune"], MAX_BUFFER, NETWORK_OPTIONS);
    this.invalidateCache();
  }

  async cherryPick(hash: string): Promise<void> {
    await this.execGit(["cherry-pick", hash]);
    this.invalidateCache();
  }

  /** Cherry-pick selected commits in chronological order (oldest first). */
  async cherryPickMany(hashes: string[]): Promise<void> {
    this.validateCommitHashList(hashes, 2);
    const [rebaseState, mergeState, cherryPickState] = await Promise.all([
      this.getRebaseState(),
      this.getMergeState(),
      this.getCherryPickState(),
    ]);
    if (
      rebaseState.isRebasing ||
      mergeState.isMerging ||
      cherryPickState.isCherryPicking
    ) {
      throw new Error(
        "Cannot cherry-pick multiple commits while another Git operation is in progress.",
      );
    }
    const status = await this.execGit(["status", "--porcelain"]);
    if (status.trim())
      throw new Error(
        "Multiple cherry-pick requires a clean working tree. Commit, stash, or discard your changes first.",
      );
    await this.execGit(["cherry-pick", ...hashes]);
    this.invalidateCache();
  }

  /** Squash consecutive non-merge commits at HEAD. Hashes are oldest-to-newest. */
  async squashCommits(hashes: string[], message: string): Promise<void> {
    this.validateCommitHashList(hashes, 2);
    const commitMessage = message.trim();
    if (!commitMessage)
      throw new Error("A commit message is required to squash commits.");
    const currentBranch = (
      await this.execGit(["branch", "--show-current"])
    ).trim();
    if (!currentBranch)
      throw new Error(
        "Git Squash requires a checked-out local branch; HEAD is detached.",
      );
    const [rebaseState, mergeState, cherryPickState] = await Promise.all([
      this.getRebaseState(),
      this.getMergeState(),
      this.getCherryPickState(),
    ]);
    if (
      rebaseState.isRebasing ||
      mergeState.isMerging ||
      cherryPickState.isCherryPicking
    ) {
      throw new Error(
        "Cannot squash commits while another Git operation is in progress.",
      );
    }
    const status = await this.execGit(["status", "--porcelain"]);
    if (status.trim())
      throw new Error(
        "Git Squash requires a clean working tree. Commit, stash, or discard your changes first.",
      );
    const head = (await this.execGit(["rev-parse", "HEAD"])).trim();
    if (hashes[hashes.length - 1] !== head) {
      throw new Error(
        "Git Squash can only combine consecutive commits that end at the current HEAD. Select the latest commit and its consecutive ancestors.",
      );
    }
    for (let index = 0; index < hashes.length; index += 1) {
      const parents = await this.getCommitParents(hashes[index]);
      if (parents.length !== 1)
        throw new Error(
          "Git Squash currently supports consecutive non-merge commits only.",
        );
      if (index === 0) {
        if (!parents[0])
          throw new Error(
            "The initial commit cannot be included in Git Squash.",
          );
      } else if (parents[0] !== hashes[index - 1]) {
        throw new Error(
          "Selected commits are not consecutive in oldest-to-newest order. Select the complete commit sequence and try again.",
        );
      }
    }
    try {
      await this.execGit(["reset", "--soft", `${hashes[0]}^`]);
      await this.executor.withInput(["commit", "-F", "-"], commitMessage);
    } finally {
      this.invalidateCache();
    }
  }

  private validateCommitHashList(hashes: string[], minimumCount: number): void {
    if (!Array.isArray(hashes) || hashes.length < minimumCount)
      throw new Error(`Select at least ${minimumCount} commits.`);
    if (hashes.some((hash) => !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(hash))) {
      throw new Error(
        "One or more selected commit IDs are invalid. Refresh Git Log and try again.",
      );
    }
    if (new Set(hashes).size !== hashes.length)
      throw new Error("The same commit was selected more than once.");
  }

  async checkoutCommit(hash: string): Promise<void> {
    await this.execGit(["checkout", hash]);
    this.invalidateCache();
  }

  async checkoutFileFromCommit(hash: string, filePath: string): Promise<void> {
    await this.execGit(["checkout", hash, "--", filePath]);
    this.invalidateCache();
  }

  async checkoutFileFromParent(
    hash: string,
    filePath: string,
    status?: string,
  ): Promise<void> {
    if (status === "added") {
      // File was newly added in this commit, revert means removing it
      // Use --cached to handle case where file may not exist on disk
      try {
        await this.execGit(["rm", "-f", "--", filePath]);
      } catch {
        // File might not exist in working tree or index, try removing from index only
        try {
          await this.execGit(["rm", "-f", "--cached", "--", filePath]);
        } catch {
          // File doesn't exist at all - nothing to revert
        }
        // Also try to remove the physical file if it exists
        try {
          await fs.unlink(path.join(this.rootPath, filePath));
        } catch {
          // File already doesn't exist on disk
        }
      }
    } else if (status === "deleted") {
      // File was deleted in this commit, revert means restoring it from parent
      await this.execGit(["checkout", `${hash}~1`, "--", filePath]);
    } else {
      // File was modified/renamed/copied, revert to parent state
      await this.execGit(["checkout", `${hash}~1`, "--", filePath]);
    }
    this.invalidateCache();
  }

  async resetToCommit(
    hash: string,
    mode: "soft" | "mixed" | "hard",
  ): Promise<void> {
    await this.execGit(["reset", `--${mode}`, hash]);
    this.invalidateCache();
  }

  async revertCommit(hash: string): Promise<void> {
    await this.execGit(["revert", "--no-edit", hash]);
    this.invalidateCache();
  }

  async dropCommit(hash: string): Promise<void> {
    const headHash = (await this.execGit(["rev-parse", "HEAD"])).trim();
    const isHead = hash === headHash;

    if (isHead) {
      await this.dropHeadCommit(hash);
    } else {
      await this.dropNonHeadCommit(hash);
    }
    this.invalidateCache();
  }

  private async dropHeadCommit(hash: string): Promise<void> {
    // Verify commit has a parent
    const parents = await this.getCommitParents(hash);
    if (parents.length === 0) {
      throw new Error("Cannot drop the initial commit (no parent)");
    }
    await this.execGit(["reset", "--mixed", "HEAD~1"]);
  }

  private async dropNonHeadCommit(hash: string): Promise<void> {
    // 1. Capture the target commit's diff BEFORE rebase
    const diff = await this.execGit(["diff-tree", "-p", hash]);

    // 2. Check working directory status
    const status = await this.execGit(["status", "--porcelain"]);
    const isDirty = status.trim().length > 0;

    // 3. Stash if dirty
    if (isDirty) {
      await this.execGit([
        "stash",
        "push",
        "-u",
        "-m",
        "drop-commit-autostash",
      ]);
    }

    // 4. Execute rebase to remove the commit
    try {
      await this.execGit(["rebase", "--onto", `${hash}^`, hash]);
    } catch (rebaseErr) {
      // Abort rebase on failure
      try {
        await this.execGit(["rebase", "--abort"]);
      } catch {
        // ignore abort errors
      }

      // Restore stash if it was used
      if (isDirty) {
        try {
          await this.execGit(["stash", "pop"]);
        } catch {
          // stash pop failure is secondary
        }
      }

      throw rebaseErr;
    }

    // 5. Restore stashed changes on success
    if (isDirty) {
      await this.execGit(["stash", "pop"]);
    }

    // 6. Apply dropped commit's diff to working directory via temp file
    if (diff.trim()) {
      const tmpFile = path.join(os.tmpdir(), `drop-commit-${hash}.patch`);
      try {
        await fs.writeFile(tmpFile, diff, "utf-8");
        await this.execGit(["apply", "--3way", tmpFile]);
      } catch {
        throw new Error(
          "Commit was removed from history but its changes could not be applied to the working directory",
        );
      } finally {
        try {
          await fs.unlink(tmpFile);
        } catch {
          // ignore cleanup errors
        }
      }
    }
  }

  async createBranchFromCommit(
    branchName: string,
    hash: string,
    force = false,
  ): Promise<void> {
    const args = force
      ? ["branch", "-f", branchName, hash]
      : ["branch", branchName, hash];
    await this.execGit(args);
    this.invalidateCache();
  }

  async createTag(
    tagName: string,
    hash: string,
    message?: string,
  ): Promise<void> {
    if (message) {
      await this.execGit(["tag", "-a", tagName, hash, "-m", message]);
    } else {
      await this.execGit(["tag", tagName, hash]);
    }
    this.invalidateCache();
  }

  // ─── Commit Panel Operations ───────────────────────────────────────

  async getWorkingTreeChanges(): Promise<import("./types").WorkingTreeFile[]> {
    return this.workingTreeService.getWorkingTreeChanges();
  }

  async stageFiles(filePaths: string[]): Promise<void> {
    if (filePaths.length === 0) return;
    await this.execGit(["add", "--", ...filePaths]);
  }

  async unstageFile(filePath: string): Promise<void> {
    await this.execGit(["reset", "HEAD", "--", filePath]);
  }

  async unstageAll(): Promise<void> {
    await this.execGit(["reset", "HEAD"]);
  }

  async stageAll(): Promise<void> {
    await this.execGit(["add", "-A"]);
  }

  async commit(message: string, amend = false): Promise<void> {
    const args = ["commit", "-m", message];
    if (amend) args.push("--amend");
    await this.execGit(args);
    this.invalidateCache();
  }

  async commitSelected(
    request: CommitRequest,
  ): Promise<GitOperationResult<void>> {
    const result = await this.commitService.commitSelected(request);
    if (result.ok) this.invalidateCache();
    return result;
  }

  async commitAndPush(message: string, amend = false): Promise<void> {
    await this.commit(message, amend);
    await this.pushCurrentBranch(amend);
  }

  async pushCurrentBranch(force = false): Promise<void> {
    const branch = await this.getCurrentBranch();
    if (branch) {
      await this.push(branch, force);
    }
  }

  async getCurrentBranch(): Promise<string | null> {
    try {
      const output = await this.execGit(["rev-parse", "--abbrev-ref", "HEAD"]);
      const branch = output.trim();
      return branch === "HEAD" ? null : branch;
    } catch {
      return null;
    }
  }

  /**
   * Get the default remote for the current branch.
   * Tries the upstream tracking remote first, then falls back to the first configured remote.
   */
  async getDefaultRemote(branch?: string): Promise<string> {
    // Try to get the upstream remote for the given branch
    if (branch) {
      try {
        const output = await this.execGit([
          "config",
          `branch.${branch}.remote`,
        ]);
        const remote = output.trim();
        if (remote) return remote;
      } catch {
        // No upstream configured
      }
    }

    // Fall back to first configured remote
    try {
      const output = await this.execGit(["remote"]);
      const remotes = output
        .trim()
        .split("\n")
        .map((r) => r.trim())
        .filter(Boolean);
      if (remotes.length > 0) {
        // Prefer "origin" if it exists, otherwise first remote
        return remotes.includes("origin") ? "origin" : remotes[0];
      }
    } catch {
      // ignore
    }

    return "origin";
  }

  async getLastCommitMessage(): Promise<string> {
    try {
      const output = await this.execGit(["log", "-1", "--format=%B"]);
      return output.trim();
    } catch {
      return "";
    }
  }

  async getRecentCommitMessages(count = 20): Promise<string[]> {
    try {
      const output = await this.execGit(["log", `-${count}`, "--format=%s"]);
      return output
        .trim()
        .split("\n")
        .filter((msg) => msg.length > 0);
    } catch {
      return [];
    }
  }

  async rollbackFile(filePath: string): Promise<void> {
    // Check if file exists in HEAD (i.e., was previously committed)
    let existsInHead = false;
    try {
      await this.execGit(["cat-file", "-e", `HEAD:${filePath}`]);
      existsInHead = true;
    } catch {
      existsInHead = false;
    }

    if (existsInHead) {
      // File exists in HEAD - restore to HEAD version (handles both staged and unstaged changes)
      await this.execGit(["checkout", "HEAD", "--", filePath]);
    } else {
      // File is new (not in HEAD) - remove from index and delete from disk
      try {
        await this.execGit(["rm", "-f", "--cached", "--", filePath]);
      } catch {
        // Not in index either, nothing to unstage
      }
      const fullPath = path.join(this.rootPath, filePath);
      try {
        await fs.unlink(fullPath);
      } catch {
        // File already doesn't exist on disk
      }
    }
  }

  // ─── Shelf (Stash-based) Operations ───────────────────────────────

  async getShelves(): Promise<import("./types").ShelveEntry[]> {
    try {
      const output = await this.execGit([
        "stash",
        "list",
        "--format=%gd%x00%s%x00%aI%x00%D",
      ]);
      if (!output.trim()) return [];

      const entries: import("./types").ShelveEntry[] = [];
      for (const line of output.trim().split("\n")) {
        if (!line.trim()) continue;
        const parts = line.split("\x00");
        const id = parts[0] ?? "";
        const message = (parts[1] ?? "").replace(/^(WIP on|On) [^:]+:\s*/, "");
        const date = parts[2] ?? "";
        const _refs = parts[3] ?? "";
        // Extract branch from refs or message
        const branchMatch = (parts[1] ?? "").match(/^(?:WIP on|On) ([^:]+)/);
        const branch = branchMatch?.[1] ?? "";

        entries.push({ id, message, date, branch, files: [] });
      }

      // Load files for each stash
      for (const entry of entries) {
        try {
          const filesOutput = await this.execGit([
            "stash",
            "show",
            entry.id,
            "--name-only",
          ]);
          entry.files = filesOutput.trim().split("\n").filter(Boolean);
        } catch {
          // ignore
        }
      }

      return entries;
    } catch {
      return [];
    }
  }

  async shelveChanges(message: string, filePaths?: string[]): Promise<void> {
    const selections = filePaths
      ? await this.resolveShelfPaths(filePaths)
      : undefined;
    const result = await this.nativeShelfService.create({
      message,
      ...(selections !== undefined ? { selections } : {}),
    });
    this.unwrapShelfResult(result);
    this.invalidateCache();
  }

  async unshelveChanges(stashId: string, drop = true): Promise<void> {
    if (drop) {
      await this.execGit(["stash", "pop", stashId]);
    } else {
      await this.execGit(["stash", "apply", stashId]);
    }
    this.invalidateCache();
  }

  async deleteShelve(stashId: string): Promise<void> {
    await this.execGit(["stash", "drop", stashId]);
  }

  // ─── IDEA Shelf (patch-file based) Operations ─────────────────────

  async getIdeaShelves(): Promise<IdeaShelfEntry[]> {
    const shelfDir = path.join(this.rootPath, ".idea", "shelf");
    try {
      await fs.access(shelfDir);
    } catch {
      return [];
    }

    const entries: IdeaShelfEntry[] = [];
    const dirContents = await fs.readdir(shelfDir);

    for (const item of dirContents) {
      if (!item.endsWith(".xml")) continue;
      const xmlPath = path.join(shelfDir, item);
      try {
        const xmlContent = await fs.readFile(xmlPath, "utf-8");
        const entry = await this.parseIdeaShelfXml(xmlContent, shelfDir);
        if (entry) entries.push(entry);
      } catch {
        // skip malformed entries
      }
    }

    // Sort by date descending (newest first)
    entries.sort(
      (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime(),
    );
    return entries;
  }

  private async parseIdeaShelfXml(
    xmlContent: string,
    shelfDir: string,
  ): Promise<IdeaShelfEntry | null> {
    // Parse: <changelist name="..." date="..." recycled="...">
    const nameMatch = xmlContent.match(/changelist\s+name="([^"]*)"/);
    const dateMatch = xmlContent.match(/\bdate="(\d+)"/);
    const pathMatch = xmlContent.match(
      /option\s+name="PATH"\s+value="([^"]*)"/,
    );
    const descMatch = xmlContent.match(
      /option\s+name="DESCRIPTION"\s+value="([^"]*)"/,
    );

    if (!nameMatch || !pathMatch) return null;

    const name = nameMatch[1];
    const dateMs = dateMatch ? Number.parseInt(dateMatch[1], 10) : Date.now();
    const date = new Date(dateMs).toISOString();
    const description = descMatch?.[1] ?? "";

    // Resolve $PROJECT_DIR$ to workspace root
    const patchRelative = pathMatch[1].replace(
      /\$PROJECT_DIR\$/g,
      this.rootPath,
    );
    const patchPath = path.isAbsolute(patchRelative)
      ? patchRelative
      : path.join(shelfDir, patchRelative);

    // Parse files from patch
    return { name, description, date, patchPath, files: await this.parseFilesFromPatchPath(patchPath) };
  }

  private async parseFilesFromPatchPath(patchPath: string): Promise<string[]> {
    try {
      const content = await fs.readFile(patchPath, "utf-8");
      return this.parseFilesFromPatch(content);
    } catch {
      return [];
    }
  }

  private parseFilesFromPatch(patchContent: string): string[] {
    const files: string[] = [];
    const lines = patchContent.split("\n");
    for (const line of lines) {
      // Match: diff --git a/path b/path
      const diffMatch = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      if (diffMatch) {
        files.push(diffMatch[2]);
        continue;
      }
      // Match: Index: path
      const indexMatch = line.match(/^Index:\s+(.+)$/);
      if (indexMatch) {
        files.push(indexMatch[1]);
      }
    }
    return [...new Set(files)];
  }

  async ideaShelveChanges(
    message: string,
    filePaths?: string[],
  ): Promise<void> {
    const selections = filePaths
      ? await this.resolveShelfPaths(filePaths)
      : undefined;
    const result = await this.patchShelfService.create({
      message,
      ...(selections !== undefined ? { selections } : {}),
    });
    this.unwrapShelfResult(result);
    this.invalidateCache();
  }

  async ideaUnshelveChanges(shelfName: string, drop?: boolean): Promise<void> {
    const shelfDir = path.join(this.rootPath, ".idea", "shelf");
    const patchPath = path.join(shelfDir, shelfName, "shelved.patch");

    try {
      const patchContent = await fs.readFile(patchPath, "utf-8");
      if (patchContent.trim()) {
        // Apply patch using git apply
        try {
          await this.execGit(["apply", "--3way", patchPath]);
        } catch {
          // Try without --3way as fallback
          await this.execGit(["apply", patchPath]);
        }
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to apply shelf "${shelfName}": ${message}`);
    }

    if (drop) {
      await this.deleteIdeaShelf(shelfName);
    }

    this.invalidateCache();
  }

  async deleteIdeaShelf(shelfName: string): Promise<void> {
    const shelfDir = path.join(this.rootPath, ".idea", "shelf");
    const entryDir = path.join(shelfDir, shelfName);
    const xmlPath = path.join(shelfDir, `${shelfName}.xml`);

    // Delete directory
    try {
      await fs.rm(entryDir, { recursive: true, force: true });
    } catch {
      // ignore
    }

    // Delete XML file
    try {
      await fs.unlink(xmlPath);
    } catch {
      // ignore
    }
  }

  private sanitizeShelfName(name: string): string {
    return name
      .replace(/[<>:"/\\|?*]/g, "_")
      .replace(/\s+/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_|_$/g, "")
      .substring(0, 100);
  }

  async importPatchAsShelf(name: string, patchContent: string): Promise<void> {
    const shelfDir = path.join(this.rootPath, ".idea", "shelf");
    await fs.mkdir(shelfDir, { recursive: true });

    const sanitized = this.sanitizeShelfName(name || "Imported");
    const shelfName = await this.getUniqueShelfName(shelfDir, sanitized);

    // Create shelf directory and write patch
    const entryDir = path.join(shelfDir, shelfName);
    await fs.mkdir(entryDir, { recursive: true });
    await fs.writeFile(
      path.join(entryDir, "shelved.patch"),
      patchContent,
      "utf-8",
    );

    // Write XML metadata
    const now = Date.now();
    const xml = `<changelist name="${shelfName}" date="${now}" recycled="false">\n  <option name="PATH" value="$PROJECT_DIR$/.idea/shelf/${shelfName}/shelved.patch" />\n  <option name="DESCRIPTION" value="${shelfName}" />\n</changelist>\n`;
    await fs.writeFile(path.join(shelfDir, `${shelfName}.xml`), xml, "utf-8");
  }

  private async getUniqueShelfName(
    shelfDir: string,
    baseName: string,
  ): Promise<string> {
    let candidate = baseName;
    let counter = 1;
    while (true) {
      const xmlPath = path.join(shelfDir, `${candidate}.xml`);
      try {
        await fs.access(xmlPath);
        // File exists, try next
        candidate = `${baseName}${counter}`;
        counter++;
      } catch {
        // File doesn't exist, use this name
        return candidate;
      }
    }
  }

  private async resolveShelfPaths(
    filePaths: readonly string[],
  ): Promise<CommitPathSelection[]> {
    const changes = await this.workingTreeService.getWorkingTreeChanges();
    return filePaths.map((filePath) => {
      const matching = changes.filter(
        (change) => change.path === filePath || change.oldPath === filePath,
      );
      const oldPath = matching.find((change) => change.oldPath)?.oldPath;
      return {
        path: filePath,
        ...(oldPath ? { oldPath } : {}),
        includeIndex: matching.some((change) => change.staged),
        includeWorkingTree: matching.some((change) => !change.staged),
      };
    });
  }

  private unwrapShelfResult<T>(result: GitOperationResult<T>): T {
    if (result.ok) return result.value;
    throw new BranchShiftError(result.code, result.message, result.recovery);
  }

  invalidateCache(pattern?: string): void {
    this.cache.invalidate(pattern);
  }
}

function gitErrorText(error: unknown): string {
  if (error && typeof error === "object") {
    const stderr = "stderr" in error ? String(error.stderr ?? "") : "";
    const message = "message" in error ? String(error.message ?? "") : "";
    return `${message}\n${stderr}`;
  }
  return String(error);
}

/**
 * The gitdir of a detached worktree, so the branch its rebase is running on can be read
 * from that checkout's own record (git detaches HEAD for the whole rebase and prints no
 * `branch` line for it). A detached checkout is rare and usually one, so this runs only
 * then, and a folder git cannot answer for has no record to read.
 */
async function detachedWorktreeGitDir(executor: GitExecutor, worktreePath: string): Promise<string | null> {
  if (!worktreePath) return null;
  try {
    return (await executor.text(["-C", worktreePath, "rev-parse", "--absolute-git-dir"])).trim() || null;
  } catch {
    return null;
  }
}

function parseLogOutput(output: string): CommitNode[] {
  const commits: CommitNode[] = [];
  const records = output.split(RECORD_SEP);

  for (const record of records) {
    const trimmed = record.trim();
    if (!trimmed) {
      continue;
    }
    const fields = trimmed.split(FIELD_SEP);
    if (fields.length < 9) {
      continue;
    }

    const refsStr = fields[8]?.trim() ?? "";
    const refs = parseRefs(refsStr);

    commits.push({
      hash: fields[0] ?? "",
      shortHash: fields[1] ?? "",
      parents: (fields[2] ?? "").split(" ").filter((s) => s.length > 0),
      authorName: fields[3] ?? "",
      authorEmail: fields[4] ?? "",
      authorDate: fields[5] ?? "",
      subject: fields[6] ?? "",
      body: fields[7] ?? "",
      refs,
    });
  }
  return commits;
}

/**
 * The `%D` field of a log row, as git prints it with `--decorate=full` (every log
 * read in this service passes that flag):
 *
 *   `HEAD -> refs/heads/feat/x, tag: refs/tags/v1, refs/remotes/origin/feat/x, refs/heads/feat/x`
 *
 * The refname is what says what a name **is**: under `refs/heads/` is a local
 * branch, under `refs/remotes/<remote>/` is that remote's branch, under
 * `refs/tags/` is a tag, and `HEAD ->` names the branch the checkout sits on. That
 * is what the commits list's pairing rule needs — a branch and its remote on one
 * checkpoint is one fact, drawn as one `origin & feat/x` chip in the synced colour —
 * and what `%D`'s default short form cannot answer: it prints a local
 * `test-merge/test-merge-x` and a remote `origin/test-merge/test-merge-x` in the
 * same shape, so the first-path-segment guess this parser used to run (`feat`,
 * `test`, `chore`, …) called a local `test-merge/x` a remote branch and the pair
 * drew two chips, the branch one wearing the remote's dashed border.
 *
 * The short form is still understood, for a caller that asks for it; a remote's
 * `HEAD` marker (`refs/remotes/origin/HEAD`, short `origin/HEAD`) is skipped, since
 * it marks where the remote points and is not a branch the reader can locate.
 */
function parseRefs(refsStr: string): RefInfo[] {
  if (!refsStr) {
    return [];
  }
  const refs: RefInfo[] = [];
  const seen = new Set<string>();
  const push = (type: RefInfo["type"], name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const key = `${type}:${trimmed}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({ type, name: trimmed });
  };

  for (const raw of refsStr.split(",").map((s) => s.trim())) {
    if (!raw) {
      continue;
    }
    // A symref is printed as `<from> -> <to>`: `HEAD -> refs/heads/feat/x` is the
    // checkout, `refs/remotes/origin/HEAD -> refs/remotes/origin/main` is a remote's
    // default branch. Both are read for their **target**; the marker is not a ref of
    // its own, and naming it as one put a phantom `origin/HEAD` chip on the row.
    const arrow = raw.indexOf(" -> ");
    const from = arrow >= 0 ? raw.slice(0, arrow).trim() : raw;
    const target = arrow >= 0 ? raw.slice(arrow + 4).trim() : "";
    if (from === "HEAD") {
      push("HEAD", "HEAD");
      const ref = refFromName(target);
      if (ref) push(ref.type, ref.name);
      continue;
    }
    if (target && isRemoteHeadMarker(from)) {
      const ref = refFromName(target);
      if (ref) push(ref.type, ref.name);
      continue;
    }
    const ref = refFromName(from);
    if (ref) push(ref.type, ref.name);
  }
  return refs;
}

/** `refs/remotes/origin/HEAD` / `origin/HEAD` — a remote's default-branch marker. */
function isRemoteHeadMarker(name: string): boolean {
  return name.includes("/") && name.endsWith("/HEAD");
}

/**
 * One decoration name → the ref it is, by its full refname; `null` for a namespace
 * that is not a row's chip (notes, `refs/bisect/…`, the remote's `HEAD` marker).
 */
function refFromName(name: string): RefInfo | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  // git keeps the `tag: ` prefix in the full form too: `tag: refs/tags/v1`.
  const tag = trimmed.startsWith("tag: ") ? trimmed.slice("tag: ".length).trim() : trimmed;
  if (tag !== trimmed || tag.startsWith("refs/tags/")) {
    return tag.startsWith("refs/tags/")
      ? { type: "tag", name: tag.slice("refs/tags/".length) }
      : { type: "tag", name: tag };
  }
  if (trimmed.startsWith("refs/heads/")) {
    return { type: "branch", name: trimmed.slice("refs/heads/".length) };
  }
  if (trimmed.startsWith("refs/remotes/")) {
    const short = trimmed.slice("refs/remotes/".length);
    return isRemoteHeadMarker(short) || short === "HEAD" ? null : { type: "remote-branch", name: short };
  }
  if (trimmed.startsWith("refs/")) return null;
  // Short form. The full form is what the panel asks for; this path only answers a
  // caller that asks for `%D`'s default, where a name carries no namespace and a
  // slash is ambiguous. The old list of local first segments (`feat`, `test`, …) is
  // kept here and nowhere else: it is a guess, and the full refname makes it
  // unnecessary. A short remote `HEAD` marker is skipped by the caller.
  if (isRemoteHeadMarker(trimmed)) return null;
  const slash = trimmed.indexOf("/");
  if (slash > 0 && !SHORT_FORM_LOCAL_PREFIXES.has(trimmed.slice(0, slash).toLowerCase())) {
    return { type: "remote-branch", name: trimmed };
  }
  return { type: "branch", name: trimmed };
}

/** First path segments that read as a local branch namespace in git's short form. */
const SHORT_FORM_LOCAL_PREFIXES = new Set([
  "feat",
  "feature",
  "fix",
  "bugfix",
  "hotfix",
  "release",
  "chore",
  "docs",
  "refactor",
  "test",
  "ci",
  "build",
  "perf",
  "style",
  "revert",
  "wip",
  "dependabot",
]);
