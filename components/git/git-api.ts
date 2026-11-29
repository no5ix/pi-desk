"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { openSharedEventStream } from "@/lib/scheduled-tasks/shared-stream";
import { fetchWithDeadline, isRequestTimeout } from "@/lib/fetch-timeout";
import { perf } from "@/lib/perf-marks";
import { useI18n } from "@/hooks/useI18n";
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
  constructor(
    readonly code: string,
    message: string,
    readonly recovery?: string,
    readonly status: number = 0,
  ) {
    super(message);
    this.name = "GitRequestError";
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
/** Past this, the loading row says so: a read that answers in a second never shows it. */
export const GIT_SLOW_READ_MS = 8_000;

const SLOW_GIT_READS = new Set(["getGraphData", "loadMoreLog", "getLog", "getDiff", "getFileHistory", "getCommitFiles"]);

export function defaultGitCommandDeadlineMs(command: string): number {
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
  options: { batchMs?: number } = {},
) {
  const handlerRef = useRef(onEvent);
  handlerRef.current = onEvent;
  const key = target ? `${target.cwd}\u0000${target.repoId ?? ""}` : null;
  const batchMs = options.batchMs ?? 220;
  useEffect(() => {
    if (!key) return;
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
    // `target` is rebuilt per render; `key` is the identity that matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}

/**
 * A read, with the panel's rules: one request in flight per key, a stale answer
 * dropped, no polling (the app's rule for this panel — the refresh comes from the event
 * stream and from an explicit reload), a deadline on the request, and one timer: the
 * `slow` flag that turns "Reading the branches…" into words that name a read which has
 * been sitting too long, with a retry. The timer lives here, in the transport, exactly
 * as the event burst's does — the panel's views run none (`components/git/hook-order.test.mjs`).
 */
export function useGitQuery<T>(
  target: GitTarget | null,
  command: string,
  params: Record<string, unknown> = {},
  options: { enabled?: boolean; deps?: readonly unknown[]; seed?: T | null } = {},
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
  const enabled = options.enabled !== false && Boolean(target);
  const deps = options.deps ?? [];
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
    const request = ++requestRef.current;
    const seedKey = `${target.cwd}\u0000${target.repoId ?? ""}\u0000${command}\u0000${paramsKey}`;
    if (options.seed != null && !seededRef.current.has(seedKey)) {
      // The panel's opening snapshot already answered this read. Taking it is the
      // point: a view that mounts under the panel would otherwise ask for the
      // same git answer a second time, in the same tick, behind the same six
      // connections. A later refresh is a real read.
      seededRef.current.add(seedKey);
      setState({ data: options.seed, error: null, loading: false });
      setSlow(false);
      return;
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
  }, [target?.cwd, target?.repoId, command, paramsKey, enabled, tick, ...deps]);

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
  options: { deps?: readonly unknown[] } = {},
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
  const translateRef = useRef(t);
  translateRef.current = t;
  const reload = useCallback(() => setTick((value) => value + 1), []);

  useEffect(() => {
    if (!target) {
      setData(null);
      setError(null);
      setLoading(false);
      return;
    }
    const request = ++requestRef.current;
    setLoading(true);
    setSlow(false);
    setError(null);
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
  }, [target?.cwd, target?.repoId, tick, ...deps]);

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

/** A mutation: busy flag, git's own words on failure, and a reload hook. */
export function useGitMutation(target: GitTarget | null) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<GitRequestError | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const run = useCallback(
    async <T,>(command: string, params: Record<string, unknown> = {}): Promise<T | null> => {
      if (!target) return null;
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
      }
    },
    [target],
  );
  const clearError = useCallback(() => setError(null), []);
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
