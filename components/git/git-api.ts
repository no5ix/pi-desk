"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { openSharedEventStream } from "@/lib/scheduled-tasks/shared-stream";
import { fetchWithDeadline, isRequestTimeout } from "@/lib/fetch-timeout";
import { perf } from "@/lib/perf-marks";
import { useI18n } from "@/hooks/useI18n";
import { describeGitOperation, gitOperationErrorSummary, type GitOperationHint } from "@/lib/git/operation-labels";

/**
 * The caller's own words for a running operation, re-exported so a Git view can
 * name a press (a tag, an AI merge's level) from the module it already imports.
 */
export type { GitOperationHint };
import type { BranchInfo, CherryPickState, MergeState, RemoteBranchGroup } from "@/lib/git/types";

/**
 * One slice of the server's initial snapshot: an answer, or git's own words
 * about why not. `lib/git/commands.ts` builds these; the panel turns a failed
 * slice into the view's own failure row.
 */
export type GitSliceResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string; recovery?: string } };

/** `getRebaseState`'s answer, as the panel and the banner read it. */
export type GitRebaseState = {
  isRebasing: boolean;
  branchName?: string;
  step?: number;
  totalSteps?: number;
};

/**
 * The panel's transport: Branchshift's webview posted `{command, params,
 * repoId}` to the extension host, and this posts the same envelope to
 * `POST /api/git/execute`. One function, so every call in the panel goes
 * through the same envelope, the same error shape, and the same repository.
 */

export interface GitCommandFailureBody {
  message: string;
  code: string;
  recovery?: string;
}

export interface GitEnvelope<T> {
  ok: true;
  data: T;
}

export class GitRequestError extends Error {
  readonly code: string;
  readonly recovery?: string;
  readonly status: number;

  constructor(
    code: string,
    message: string,
    recovery?: string,
    status = 0,
  ) {
    super(message);
    this.name = "GitRequestError";
    this.code = code;
    this.recovery = recovery;
    this.status = status;
  }
}

export interface GitTarget {
  cwd: string;
  /** A repository discovered from `cwd` (its checkout, a sibling worktree). */
  repoId?: string | null;
}

/**
 * A read of the repository gets a deadline.
 *
 * Every panel read goes through this one envelope, and a browser gives a page about six
 * open connections per host over HTTP/1.1: a queued `fetch` — behind the session's
 * stream, the app's live set, a terminal, a file watcher, the Git watcher — never
 * answers, and the panel sits on "Reading the branches…" for minutes (measured: one to
 * three) while the server answers the same command in tens of milliseconds. A deadline
 * turns that silence into the panel's own failure row: named, with a retry.
 *
 * The classes are measured on a checkout with 98 branches and a real graph
 * (`POST /api/git/execute`, this project): `getBranches` 1.4 s, `refreshGitState` 0.75 s,
 * `getGraphData` 651 ms cold and 26 ms warm. Twenty seconds is fifteen times the slowest
 * of them, so a read that reaches it is a queue or a dead server, never work.
 */
export const GIT_COMMAND_DEADLINE_MS = 20_000;
/** The graph walk and a wide diff: the reads that legitimately touch the most history. */
export const GIT_LOG_DEADLINE_MS = 30_000;
/** A refresh signal needs no answer; it is fire-and-forget, so it must not hold a socket. */
export const GIT_STATE_DEADLINE_MS = 5_000;
/**
 * A remote is network, not a disk.
 *
 * The 20 s default is measured against local git (the file's own numbers); a
 * `git fetch` of a repository with many refs, over a VPN, on a machine that is
 * asleep, legitimately takes longer than that. Fetching is the panel's read that
 * reaches out, so it gets the long answer window — and it is the only thing the
 * panel's "read again" button does first.
 */
export const GIT_FETCH_DEADLINE_MS = 120_000;
/** Past this, the loading row says so: a read that answers in a second never shows it. */
export const GIT_SLOW_READ_MS = 8_000;

const SLOW_GIT_READS = new Set(["getGraphData", "loadMoreLog", "getLog", "getDiff", "getFileHistory", "getCommitFiles"]);
/** The commands that reach the remote: `git fetch`, in its two shapes. */
const NETWORK_GIT_READS = new Set(["fetchAll", "fetchBranch"]);

/**
 * The mutations that reach the network, and so get the fetch's patience.
 *
 * A `git push --delete` is a round trip to the remote: an ssh handshake and a ref update, on
 * a machine that may be far away. The 20 000 ms a local ref write gets is shorter than a
 * cold ssh connection to some hosts, and a batch that deletes ten remote branches is ten
 * round trips — a deadline that fires mid-batch leaves the reader with a partial delete and
 * a timeout for an answer.
 *
 * `deleteBranch` and `resetToCommit` are on the list because they end by fetching the remotes
 * (lib/git/commands.ts `fetchRemotesAfterMutation`), so the panel's re-read answers from the
 * remote rather than from the tracking refs the press left behind. The ref write is local; the
 * fetch that follows it is not, and a delete that the client has already given up on while the
 * fetch is still running is a red row over a branch that is really gone.
 */
const NETWORK_GIT_MUTATIONS = new Set(["deleteRemoteBranch", "deleteBranch", "resetToCommit"]);

export function defaultGitCommandDeadlineMs(command: string): number {
  if (NETWORK_GIT_READS.has(command) || NETWORK_GIT_MUTATIONS.has(command)) return GIT_FETCH_DEADLINE_MS;

  // The commit list's first page is `getGraphData` (components/git/log/LogPanel.tsx), not
  // `getLog`; naming only the latter would leave the panel's own longest read on the
  // default, and a 5 000-commit first page is real work.
  if (SLOW_GIT_READS.has(command)) return GIT_LOG_DEADLINE_MS;
  if (command === "refreshGitState") return GIT_STATE_DEADLINE_MS;
  return GIT_COMMAND_DEADLINE_MS;
}

export async function gitCommand<T>(
  target: GitTarget,
  command: string,
  params: Record<string, unknown> = {},
  signal?: AbortSignal,
  options: { timeoutMs?: number; deadlineMessage?: string } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? defaultGitCommandDeadlineMs(command);
  let response: Response;
  try {
    response = await fetchWithDeadline(
      "/api/git/execute",
      timeoutMs,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cwd: target.cwd,
          ...(target.repoId ? { repoId: target.repoId } : {}),
          command,
          params,
        }),
      },
      { signal, message: options.deadlineMessage },
    );
  } catch (error) {
    // The reader sees a named failure with a retry, not a panel that is forever reading.
    if (isRequestTimeout(error)) {
      throw new GitRequestError("TIMEOUT", (error as Error).message, undefined, 0);
    }
    throw error;
  }
  const payload = (await response.json().catch(() => null)) as
    | { ok?: boolean; data?: T; error?: GitCommandFailureBody }
    | null;
  if (response.ok && payload?.ok) return payload.data as T;
  const error = payload?.error;
  throw new GitRequestError(
    error?.code ?? (response.status === 403 ? "FORBIDDEN" : "UNKNOWN"),
    error?.message ?? `Git did not answer (HTTP ${response.status}).`,
    error?.recovery,
    response.status,
  );
}

/**
 * One file's GitHub blame page, and the facts it was built from (`lib/git/github-url.ts`).
 * `url` is null when this checkout has no remote that names a GitHub repository.
 */
export interface GitHubBlamePage {
  url: string | null;
  ref: string | null;
  repository: string | null;
  remote: string | null;
}

/**
 * Open one file's GitHub blame page in the browser (the desktop app asks the system
 * browser), for the repository the panel is reading.
 *
 * `filePath` is the absolute path the shell opened the file at — the server resolves it
 * against the checkout, so a panel showing a subfolder of a repository, or a linked
 * worktree of it, gets the file it named. `noRemote` is the caller's own sentence for
 * a repository with no GitHub page: the caller owns the words, this module owns the
 * transport, and a repository with no GitHub remote is a fact to say, not a stack to
 * print.
 */
export async function openGitHubBlamePage(
  target: GitTarget,
  filePath: string,
  noRemote: string,
): Promise<void> {
  const page = await gitCommand<GitHubBlamePage>(target, "getGitHubBlameUrl", { filePath });
  if (!page.url) {
    throw new GitRequestError("NO_GITHUB_REMOTE", noRemote, undefined, 0);
  }
  const { openExternal } = await import("@/lib/desktop-native");
  await openExternal(page.url);
}

export type GitScope = "all" | "branches" | "status" | "mergeState" | "log";

export interface GitEvent {
  scope: GitScope;
  at: number;
  reason?: string;
}

/**
 * The refresh signal. Branchshift watched the repository with the VS Code file
 * watcher and told the webview; here the server watches `gitDir`/`commonDir`
 * and streams the same scopes. A scope event means "read it again", never "the
 * answer is this" — the panel always re-reads through the command table.
 */
/**
 * The event names the server's Git watcher sends (`lib/git/events.ts`): a scope that
 * moved, and the repository list that changed. An `EventSource` delivers a named event
 * only to a listener for that name — listening for a name the server never sends leaves
 * the panel silent, and its own refresh button looking like the only way to see a commit.
 */
export const GIT_EVENT_NAMES = ["gitStateChanged", "reposChanged"] as const;

/**
 * One Git event stream per repository, per browser.
 *
 * The panel's stream is long-lived, and a browser allows about six open connections to
 * one host over HTTP/1.1: a Git panel, a terminal, an open session, a file watcher and
 * the app's own live set fill the pool, and the panel's own reads
 * (`POST /api/git/execute`) and the file tree's listing queue behind them with no
 * client-side deadline. So the tabs that show the same repository share one connection
 * (lib/scheduled-tasks/shared-stream.ts), the way the app's other page-wide streams do.
 */
export function gitEventsStreamName(target: GitTarget): string {
  return `pi-web:git-events:${target.cwd}\u0000${target.repoId ?? ""}`;
}

export function useGitEvents(
  target: GitTarget | null,
  onEvent: (event: GitEvent) => void,
  options: { batchMs?: number; active?: boolean } = {},
) {
  const handlerRef = useRef(onEvent);
  handlerRef.current = onEvent;
  const key = target ? `${target.cwd}\u0000${target.repoId ?? ""}` : null;
  const batchMs = options.batchMs ?? 220;
  // `GitPanelActiveContext` is rendered *around* the panel's views, so a view under the
  // panel learns "on screen" from the context. The panel's own hooks sit above its
  // provider and name it here: a hidden panel must not hold the watcher's connection.
  // The hook runs unconditionally; only the answer it is allowed to override is optional.
  const contextActive = useGitActive();
  const active = options.active ?? contextActive;
  useEffect(() => {
    // Hidden: the stream is released, not left open. It is a long-lived connection in
    // the browser's six, and a watcher burst that wakes a read behind a closed panel is
    // work nobody sees. What the panel already read stays on screen.
    if (!key || !active) return;
    const url = `/api/git/events?cwd=${encodeURIComponent(target!.cwd)}${target!.repoId ? `&repoId=${encodeURIComponent(target!.repoId)}` : ""}`;
    let pending: GitEvent[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      const burst = pending;
      pending = [];
      for (const event of burst) handlerRef.current(event);
    };
    const release = openSharedEventStream<GitEvent>({
      url,
      name: gitEventsStreamName(target!),
      eventNames: GIT_EVENT_NAMES,
      // A `git commit` touches a dozen files, and the watcher reports each of
      // them. One read per burst: the panel never polls, and it never re-reads
      // the repository a dozen times for one operation.
      onEvent: (event) => {
        pending.push(event);
        if (timer) return;
        timer = setTimeout(flush, batchMs);
      },
    });
    return () => {
      if (timer) clearTimeout(timer);
      release();
    };
    // `target` is rebuilt per render; `key` is the identity that matters, plus `active`
    // (the panel opening and closing is the stream's own open and close).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, active]);
}

/**
 * Whether the Git view is on screen.
 *
 * The view is kept mounted while the right sidebar is open, and hidden when its tab is
 * off, so a reopen is a look at the same repository and not a re-read (the report: every
 * open of the panel read the repository from disk again). Hiding must not stop the read
 * that was already made, and must not leave a watcher burning a connection, so the
 * mounted tree says "I am on screen" through this context and the transport obeys:
 * a query for a hidden view answers nothing and keeps the answer it had, and the event
 * stream closes.
 *
 * Default `true`, so a surface that never names one (a dialog, a test) reads as it did.
 * `components/GitPanel.tsx` owns the value; the panel's views never set it.
 */
export const GitPanelActiveContext = createContext(true);

export function useGitActive(): boolean {
  return useContext(GitPanelActiveContext);
}

/**
 * The surface that owns the "git is running" row.
 *
 * Every git **operation** the view runs reports here, from the hook that runs it
 * (`useGitMutation`) — not from the press. The row used to be fed by a label each
 * call site chose for itself: the words were that row's menu item (`Push it`,
 * `Delete`), so a second later they read as a fact about the repository, and the
 * operations whose call site passed no label at all (a conflict accept, a shelf
 * apply, a pin) printed nothing while git worked. One funnel means no operation
 * can be invisible.
 *
 * Reports are **counted**: two operations can be in flight (a push the commit
 * button chained, a watcher's read the panel reports), and the row shows the newest
 * one until the last of them answers. A surface that names no host (a dialog
 * outside the panel, a test) reports nothing, exactly as before.
 */
export interface GitOperationHost {
  /** An operation started, in the reader's words. Pass the id back to `settle`. */
  report(label: string): number;
  /** The operation answered (in any direction: success, git's words, a deadline). */
  settle(id: number): void;
}

const NOOP_GIT_OPERATION_HOST: GitOperationHost = {
  report: () => 0,
  settle: () => undefined,
};

export const GitOperationContext = createContext<GitOperationHost>(NOOP_GIT_OPERATION_HOST);

export function useGitOperationHost(): GitOperationHost {
  return useContext(GitOperationContext);
}

/**
 * The panel's foot row, as a funnel (2026-12, by request).
 *
 * A read git refused, or an operation git refused, used to be printed **where it happened**:
 * a red block in the branch column that unwrapped git's answer over six lines, said the thing
 * the reader acts on, and buried the rows they were reading. The view's foot row is already
 * where the panel says what it is doing (the running operation, the fetch's answer, a ref git
 * would not delete), so it is where the refusal belongs too: the warning triangle, git's news
 * on one line, the whole answer in the tip a hover or a tap opens, and the read-again press
 * beside it.
 *
 * Reports are **keyed**, one per surface, so the branch tree's failed read and the commit
 * page's failed read do not overwrite each other; the newest is the one the row wears. A
 * notice lives exactly as long as the surface that reported it — the hook clears its key on
 * every settle and on unmount, so the foot row never goes on accusing a repository that has
 * answered again.
 *
 * A surface that names no host — a dialog, a test — reports nothing and keeps its own failure
 * row: a dialog's message cannot go to a row behind its own backdrop.
 */
export interface GitStatusNotice {
  /** The row's one line: git's news, ellipsized by CSS. */
  text: string;
  /** What the tip prints. Defaults to `text` — the row's own words, read whole. */
  fullText?: string;
  /** The tip's label row: the words naming what the text below is. */
  title?: string;
  /** The press the row offers beside the words (read again, dismiss). */
  actionLabel?: string;
}

export interface GitStatusHost {
  /** Show `notice` under `id`, or take that notice away with `null`. */
  report(id: string, notice: GitStatusNotice | null, onAction?: () => void): void;
}

const NOOP_GIT_STATUS_HOST: GitStatusHost = {
  report: () => undefined,
};

export const GitStatusContext = createContext<GitStatusHost>(NOOP_GIT_STATUS_HOST);

export function useGitStatusHost(): GitStatusHost {
  return useContext(GitStatusContext);
}

/**
 * Report one surface's news to the panel's foot row, for exactly as long as it stands.
 *
 * The notice is compared on its **words**, never on the object's identity: a view builds the
 * notice inline, so a host keyed on identity would write the panel's state, re-render the
 * view, and be asked for the same sentence forever — the render loop every panel's status row
 * has to refuse. The press is read through a ref, so a new arrow per render moves no report.
 */
export function useGitStatusNotice(
  id: string,
  notice: GitStatusNotice | null,
  onAction?: () => void,
): void {
  const host = useGitStatusHost();
  const actionRef = useRef(onAction);
  useEffect(() => {
    actionRef.current = onAction;
  }, [onAction]);
  const { text, fullText, title, actionLabel } = notice ?? {};
  useEffect(() => {
    host.report(
      id,
      text ? { text, fullText, title, actionLabel } : null,
      () => actionRef.current?.(),
    );
    return () => host.report(id, null);
  }, [host, id, text, fullText, title, actionLabel]);
}

/** The words the foot row prints for a refusal, and the words its tip prints. */
export function gitStatusNoticeFromMessage(message: string, title: string, actionLabel: string): GitStatusNotice {
  return {
    text: gitOperationErrorSummary(message),
    fullText: message,
    title,
    actionLabel,
  };
}

/** The same, from a request's error: the row says git's news, the tip says it all, recovery included. */
export function gitStatusNoticeFromError(
  error: GitRequestError,
  title: string,
  actionLabel: string,
): GitStatusNotice {
  return gitStatusNoticeFromMessage(
    error.recovery ? `${error.message}\n${error.recovery}` : error.message,
    title,
    actionLabel,
  );
}

/**
 * A read git refused, said in the panel's foot row (2026-12, by request).
 *
 * Kept apart from an operation's refusal because the row's press is a different move: this one
 * asks for the read again.
 */
export function useGitReadStatusNotice(
  id: string,
  error: GitRequestError | null,
  reload: () => void,
): void {
  const { t } = useI18n();
  useGitStatusNotice(
    id,
    error ? gitStatusNoticeFromError(error, t("git.readErrorTitle"), t("gitPanel.reload")) : null,
    reload,
  );
}

/**
 * A read, with the panel's rules: one request in flight per key, a stale answer
 * dropped, no polling (the app's rule for this panel — the refresh comes from the event
 * stream and from an explicit reload), a deadline on the request, and one timer: the
 * `slow` flag that turns "Reading the branches…" into words that name a read which has
 * been sitting too long, with a retry. The timer lives here, in the transport, exactly
 * as the event burst's does — the panel's views run none (`components/git/hook-order.test.mjs`).
 *
 * The `active` context adds the panel's keep-in-memory rule: a read happens for a new
 * signature (repository, command, parameters, refresh bumps, `reload()`), never because
 * the view was merely shown again, and never while the view is hidden. A read that was
 * in flight when the view hid still lands, so coming back shows it.
 *
 * `seed` is the answer the caller already has; taking it is the point where a view mounts
 * under a panel that read the same thing in the same tick. `seedPaintOnly: true` keeps the
 * seed as the rows on the screen and runs the read anyway — for a page whose mount *is*
 * the reader asking to see the repository again (the Commit tab), where the answer on the
 * panel's shelf is stale by the length of the look away.
 */
export function useGitQuery<T>(
  target: GitTarget | null,
  command: string,
  params: Record<string, unknown> = {},
  options: { enabled?: boolean; deps?: readonly unknown[]; seed?: T | null; seedPaintOnly?: boolean } = {},
): {
  data: T | null;
  error: GitRequestError | null;
  loading: boolean;
  /** The read is still running and has been for longer than `GIT_SLOW_READ_MS`. */
  slow: boolean;
  reload: () => void;
  setData: (value: T) => void;
} {
  const { t } = useI18n();
  const [state, setState] = useState<{ data: T | null; error: GitRequestError | null; loading: boolean }>({
    data: options.seed ?? null,
    error: null,
    loading: options.seed == null && options.enabled !== false && Boolean(target),
  });
  const [slow, setSlow] = useState(false);
  const requestRef = useRef(0);
  /** A read the panel's snapshot already answered, per target + command + params. */
  const seededRef = useRef<Set<string>>(new Set());
  const [tick, setTick] = useState(0);
  const paramsKey = JSON.stringify(params);
  // Is the Git view on screen? The shell keeps it mounted while it is hidden, so a
  // hidden view must read nothing: `GitPanelActiveContext`, owned by
  // `components/GitPanel.tsx`.
  const active = useGitActive();
  const enabled = options.enabled !== false;
  const deps = options.deps ?? [];
  // What the last read answered — the repository, the command, its parameters, the
  // caller's refresh bumps, the explicit reloads. `readSignatureRef` remembers it, so an
  // effect that re-runs only because the view came back on screen keeps the answer it
  // has instead of reading the repository a second time.
  const readSignatureRef = useRef<string | null>(null);
  const readSignature = `${target?.cwd ?? ""}\u0000${target?.repoId ?? ""}\u0000${command}\u0000${paramsKey}\u0000${JSON.stringify(deps)}\u0000${tick}`;
  // The translated deadline words, read through a ref so a language change never
  // restarts a read.
  const translateRef = useRef(t);
  translateRef.current = t;

  useEffect(() => {
    if (!target || !enabled) {
      setState({ data: null, error: null, loading: false });
      setSlow(false);
      return;
    }
    if (!active) {
      // The view is hidden. Its answer stays on the shelf: closing the right sidebar,
      // or the panel's tab moving to a file, is not a reason to read the repository
      // again — and not a reason to forget what it read.
      setSlow(false);
      return;
    }
    if (readSignatureRef.current === readSignature) return;
    readSignatureRef.current = readSignature;
    const request = ++requestRef.current;
    const seedKey = `${target.cwd}\u0000${target.repoId ?? ""}\u0000${command}\u0000${paramsKey}`;
    if (options.seed != null && !seededRef.current.has(seedKey)) {
      // The panel's opening snapshot already answered this read. Taking it is the
      // point: a view that mounts under the panel would otherwise ask for the
      // same git answer a second time, in the same tick, behind the same six
      // connections. A later refresh is a real read.
      seededRef.current.add(seedKey);
      if (options.seedPaintOnly !== true) {
        setState({ data: options.seed, error: null, loading: false });
        setSlow(false);
        return;
      }
      // A **paint-only** seed is the rows, not the answer: the caller hands over what the
      // panel already read so the page never flashes empty, and the read below runs
      // anyway. The Commit page is that caller — its tab opens onto the working tree, and
      // the panel's shelf holds the tree as of the last read, not as of now.
    }
    setState((current) => ({ ...current, loading: true }));
    setSlow(false);
    const timeoutMs = defaultGitCommandDeadlineMs(command);
    const slowTimer = setTimeout(() => setSlow(true), GIT_SLOW_READ_MS);
    const deadlineMessage = translateRef.current("git.readTimedOut", { seconds: Math.round(timeoutMs / 1000) });
    void gitCommand<T>(target, command, JSON.parse(paramsKey) as Record<string, unknown>, undefined, { timeoutMs, deadlineMessage })
      .then((data) => {
        if (request !== requestRef.current) return;
        setState({ data, error: null, loading: false });
        setSlow(false);
      })
      .catch((error: unknown) => {
        if (request !== requestRef.current) return;
        setState({
          data: null,
          error: error instanceof GitRequestError ? error : new GitRequestError("UNKNOWN", String(error)),
          loading: false,
        });
        setSlow(false);
      });
    return () => clearTimeout(slowTimer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, target?.cwd, target?.repoId, command, paramsKey, enabled, readSignature, tick, ...deps]);

  const reload = useCallback(() => setTick((value) => value + 1), []);
  const setData = useCallback((value: T) => setState((current) => ({ ...current, data: value, error: null, loading: false })), []);
  return { ...state, slow, reload, setData };
}

/**
 * One answer for everything the panel shows before the reader touches anything.
 *
 * The panel used to fire six `POST /api/git/execute` requests on mount, each of
 * them resolving the repository again on the server. The snapshot is one request,
 * local git only — no `fetch`, no remote — and each slice keeps its own failure
 * row and its own retry, because one unreadable read is not a panel that shows
 * nothing. The history, the tags, the worktrees and the working-tree changes stay
 * with the view that asks for them: the header must not wait on a graph walk.
 *
 * The snapshot follows the panel's keep-in-memory rule (`lib/panel-read-rule.ts`): it is
 * read for a new signature — the repository, the caller's refresh bumps, `reload()` —
 * never because the view was shown again, and never while the view is hidden. The panel
 * renders `GitPanelActiveContext` around its views, so the panel's own hooks name
 * `active` as an option.
 */
export interface GitInitialState {
  at: number;
  repoId: string;
  branches: GitSliceResult<BranchInfo[]>;
  remoteBranches: GitSliceResult<RemoteBranchGroup[]>;
  mergeState: GitSliceResult<MergeState>;
  rebaseState: GitSliceResult<GitRebaseState>;
  cherryPickState: GitSliceResult<CherryPickState>;
  conflicts: GitSliceResult<string[]>;
}

export interface GitSliceView<T> {
  data: T | null;
  error: GitRequestError | null;
  loading: boolean;
  /** The panel's own refresh; a slice has no request of its own to retry. */
  reload: () => void;
  setData: (value: T) => void;
}

function sliceView<T>(slice: GitSliceResult<T> | undefined, loading: boolean, reload: () => void): GitSliceView<T> {
  if (!slice) return { data: null, error: null, loading, reload, setData: () => undefined };
  if (slice.ok) {
    return { data: slice.data, error: null, loading: false, reload, setData: () => undefined };
  }
  return {
    data: null,
    error: new GitRequestError(slice.error.code, slice.error.message, slice.error.recovery),
    loading: false,
    reload,
    setData: () => undefined,
  };
}

export function useGitInitialState(
  target: GitTarget | null,
  options: { deps?: readonly unknown[]; active?: boolean } = {},
): {
  data: GitInitialState | null;
  error: GitRequestError | null;
  loading: boolean;
  /** The read is still running and has been for longer than `GIT_SLOW_READ_MS`. */
  slow: boolean;
  reload: () => void;
  branches: GitSliceView<BranchInfo[]>;
  remoteBranches: GitSliceView<RemoteBranchGroup[]>;
  mergeState: GitSliceView<MergeState>;
  rebaseState: GitSliceView<GitRebaseState>;
  cherryPickState: GitSliceView<CherryPickState>;
  conflicts: GitSliceView<string[]>;
} {
  const { t } = useI18n();
  const [data, setData] = useState<GitInitialState | null>(null);
  const [error, setError] = useState<GitRequestError | null>(null);
  const [loading, setLoading] = useState(Boolean(target));
  const [slow, setSlow] = useState(false);
  const [tick, setTick] = useState(0);
  const requestRef = useRef(0);
  const deps = options.deps ?? [];
  // The panel's eyes, the same rule as `useGitQuery`: the panel renders its context
  // around its views, so it names `active` here (default: the context, for a surface
  // that has no shell above it). The hook is always called; only the override is optional.
  const contextActive = useGitActive();
  const active = options.active ?? contextActive;
  const translateRef = useRef(t);
  translateRef.current = t;
  const reload = useCallback(() => setTick((value) => value + 1), []);
  // What the last snapshot answered: the repository, the caller's refresh bumps, the
  // explicit reloads. A read happens for a new signature, never because the view was
  // shown again (`lib/panel-read-rule.ts` is this rule in plain data).
  const readSignatureRef = useRef<string | null>(null);
  // The repository on its own, apart from the refresh bumps: a new one is a new
  // answer, not a refresh of the old one.
  const targetSignature = `${target?.cwd ?? ""}\u0000${target?.repoId ?? ""}`;
  const lastTargetRef = useRef<string | null>(null);
  const readSignature = `${targetSignature}\u0000${JSON.stringify(deps)}\u0000${tick}`;

  useEffect(() => {
    if (!target) {
      setData(null);
      setError(null);
      setLoading(false);
      return;
    }
    if (!active) {
      // Hidden: the snapshot stays on the shelf. Closing the panel is not a reason to
      // walk the repository again, and not a reason to forget the one it read.
      setSlow(false);
      return;
    }
    if (readSignatureRef.current === readSignature) return;
    readSignatureRef.current = readSignature;
    const request = ++requestRef.current;
    setLoading(true);
    setSlow(false);
    setError(null);
    // The repository the panel was handed is a new read, and the last repository's
    // answers must not sit under it while that read is in flight. The views take this
    // snapshot as their **seed** (`BranchSidebar`'s `branchesSeed`), and a seed taken
    // for a repository that has not answered yet is the previous repository's branch
    // list: the panel's switcher moved to a new checkout, and the branch tree kept the
    // old one's names until the refresh button was pressed. A refresh bump keeps the
    // answer (the panel must not blank on every watcher burst); a new repository does not.
    if (lastTargetRef.current !== null && lastTargetRef.current !== targetSignature) {
      setData(null);
    }
    lastTargetRef.current = targetSignature;
    const timeoutMs = defaultGitCommandDeadlineMs("getBranches");
    const slowTimer = setTimeout(() => setSlow(true), GIT_SLOW_READ_MS);
    const deadlineMessage = translateRef.current("git.readTimedOut", { seconds: Math.round(timeoutMs / 1000) });
    const done = perf.start("git.snapshot");
    void gitCommand<GitInitialState>(target, "getGitInitialState", {}, undefined, { timeoutMs, deadlineMessage })
      .then((snapshot) => {
        done({ ok: true });
        if (request !== requestRef.current) return;
        setData(snapshot);
        setError(null);
        setLoading(false);
        setSlow(false);
      })
      .catch((snapshotError: unknown) => {
        done({ ok: false, timedOut: isRequestTimeout(snapshotError) });
        if (request !== requestRef.current) return;
        setData(null);
        setError(snapshotError instanceof GitRequestError
          ? snapshotError
          : new GitRequestError("UNKNOWN", String(snapshotError)));
        setLoading(false);
        setSlow(false);
      });
    return () => clearTimeout(slowTimer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, target?.cwd, target?.repoId, readSignature, tick, ...deps]);

  return {
    data,
    error,
    loading,
    slow,
    reload,
    branches: sliceView<BranchInfo[]>(data?.branches, loading, reload),
    remoteBranches: sliceView<RemoteBranchGroup[]>(data?.remoteBranches, loading, reload),
    mergeState: sliceView<MergeState>(data?.mergeState, loading, reload),
    rebaseState: sliceView<GitRebaseState>(data?.rebaseState, loading, reload),
    cherryPickState: sliceView<CherryPickState>(data?.cherryPickState, loading, reload),
    conflicts: sliceView<string[]>(data?.conflicts, loading, reload),
  };
}

/** Keys the foot row's mutation notices apart per hook instance (the tree, the commit page, the log). */
let gitMutationStatusSeq = 0;

/**
 * A mutation: the running operation named in the view's status row, the command
 * as this hook's own `busy` flag, and git's own words on failure.
 *
 * The status-row report is what makes the row say **any** operation: the words come
 * from `lib/git/operation-labels.ts` (the command and its subject), so a call site
 * cannot forget them or name the work with its menu item's label. A caller that
 * knows more than the command name says — a `deleteBranch` press on a **tag**, an AI
 * merge at some verification level — passes a `hint`.
 *
 * git's answer on failure is reported to the same row (2026-12, by request): the foot row is
 * the one place the Git view says what git did, and a refusal printed over the rows it was
 * pressed on hid those rows.
 */
export function useGitMutation(target: GitTarget | null) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<GitRequestError | null>(null);
  const mountedRef = useRef(true);
  const { t } = useI18n();
  const host = useGitOperationHost();
  const translateRef = useRef(t);
  translateRef.current = t;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const run = useCallback(
    async <T,>(
      command: string,
      params: Record<string, unknown> = {},
      hint?: GitOperationHint,
    ): Promise<T | null> => {
      if (!target) return null;
      // Reported before the request, settled in its `finally`: the row names the
      // operation for exactly as long as git has it, including the failure paths.
      const operation = host.report(describeGitOperation(translateRef.current, command, params, hint));
      setBusy(command);
      setError(null);
      try {
        const data = await gitCommand<T>(target, command, params);
        if (mountedRef.current) setBusy(null);
        return data;
      } catch (runError) {
        if (mountedRef.current) {
          setError(runError instanceof GitRequestError ? runError : new GitRequestError("UNKNOWN", String(runError)));
          setBusy(null);
        }
        return null;
      } finally {
        host.settle(operation);
      }
    },
    [target, host],
  );
  const clearError = useCallback(() => setError(null), []);
  /**
   * git's answer to the press, in the panel's foot row (2026-12, by request).
   *
   * The refusal used to be printed under the rows that ran it — in the branch tree that is a
   * red wall (`fatal: 'wt/…' is already used by worktree at '…'`) over the branches, with the
   * read-again press under it. The tree's rows are what the reader is looking at, so the
   * sentence goes to the row the panel already owns: the triangle, git's news on one line, the
   * whole answer in the tip, and the press that clears it. Reported by **this** hook — the one
   * funnel — so a call site cannot skip it, exactly as the running label is reported.
   *
   * The key is this hook's own, so the tree's refusal and the commit page's are two notices
   * and the newest is what the row wears.
   */
  const statusKeyRef = useRef<string | null>(null);
  if (!statusKeyRef.current) statusKeyRef.current = `git-mutation-${++gitMutationStatusSeq}`;
  useGitStatusNotice(
    statusKeyRef.current,
    error
      ? gitStatusNoticeFromError(error, t("git.operationErrorTitle"), t("git.statusDismiss"))
      : null,
    clearError,
  );
  return { busy, error, run, clearError, setError };
}

/** The repo list, for the panel's switcher. */
export interface GitRepoDescriptor {
  id: string;
  label: string;
  rootPath: string;
  branch: string | null;
  isWorktree: boolean;
  isMainWorktree: boolean;
  current: boolean;
}

/** A project of the app's own list, as the switcher reads it. */
export interface GitProjectEntry {
  path: string;
  name: string;
  branch: string | null;
  isWorktree: boolean;
}

export interface GitRepoList {
  repos: GitRepoDescriptor[];
  activeId: string;
  /** The repository's main checkout (see the route): a linked worktree's project is this folder. */
  mainWorktreeRoot?: string | null;
  /** The app's projects, asked for with `?projects=1`. Absent until they are asked for. */
  projects?: GitProjectEntry[];
}

/**
 * The switcher's list.
 *
 * `projects` is opt-in on purpose. The full project list means reading every
 * session record and probing every project folder for a repository — work the
 * panel has no use for until the reader opens the switcher, and the shell
 * already passes the sidebar's own project list as a prop. The panel's opening
 * request asks for this folder's checkouts, and the projects come with the
 * switcher.
 */
export async function fetchGitRepos(cwd: string, refresh = false, projects = false): Promise<GitRepoList> {
  const query = `cwd=${encodeURIComponent(cwd)}${refresh ? "&refresh=1" : ""}${projects ? "&projects=1" : ""}`;
  const response = await fetch(`/api/git/repos?${query}`);
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new GitRequestError("REPO_NOT_FOUND", (payload as { error?: string })?.error ?? "The repositories did not answer.", undefined, response.status);
  }
  return payload as GitRepoList;
}
