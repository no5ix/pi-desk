"use client";

/**
 * The workspace search panel's state.
 *
 * A search of a workspace is a walk of a real project, so this hook owns the three
 * things that make a walk usable: it starts a short while after typing stops, it
 * drops a reply that arrives after a newer request went out, and it answers inside
 * a deadline (`lib/fetch-timeout.ts`) because the request is queued behind the
 * page's live streams and has no server-side timer.
 *
 * A replace goes through the same door with one extra passenger: the paths of the
 * tabs that hold unsaved edits. The panel does not write under an editor, and the
 * route refuses those files by name so the panel can say which.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { PANEL_READ_TIMEOUT_MS, fetchWithDeadline } from "@/lib/fetch-timeout";
import {
  DEFAULT_SEARCH_OPTIONS,
  SEARCH_DEBOUNCE_MS,
  describeReplace,
  failureCodeOf,
  failureNotice,
  replaceBody,
  searchBody,
  searchNotices,
  targetsOf,
  type ReplaceResponse,
  type ReplaceTarget,
  type SearchQueryOptions,
  type SearchResponse,
  type StatusNotice,
} from "@/lib/workspace-search";

export type SearchStatus = "idle" | "searching" | "ready" | "failed";

export type WorkspaceSearchState = {
  query: string;
  setQuery: (value: string) => void;
  options: SearchQueryOptions;
  toggleOption: (key: "caseSensitive" | "wholeWord" | "regex") => void;
  setInclude: (value: string) => void;
  setExclude: (value: string) => void;
  replacement: string;
  setReplacement: (value: string) => void;
  status: SearchStatus;
  /** The rows to draw, in the scope the explorer asked for. */
  files: SearchResponse["files"];
  notices: StatusNotice[];
  /** A query that cannot be compiled: said beside the field, not in the result list. */
  queryNotice: StatusNotice | null;
  failure: StatusNotice | null;
  response: SearchResponse | null;
  replace: { status: "idle" | "working" | "done"; notice: StatusNotice | null; refused: ReplaceResponse["refused"] };
  /** Replace every file the search found. The search is re-run afterwards. */
  replaceAll: () => Promise<void>;
  /**
   * Replace the first match of the top row: one press, one occurrence. The search
   * is re-run afterwards, so the row that just changed reads the disk again.
   */
  replaceOne: () => Promise<void>;
  searchNow: () => void;
};

export function useWorkspaceSearch(args: {
  cwd: string | null;
  /** A folder whose menu started the search: only what sits under it is listed. */
  scope: string | null;
  /** The paths of the tabs holding unsaved buffers, read when a replace starts. */
  getDirtyPaths: () => string[];
}): WorkspaceSearchState {
  const { cwd, scope, getDirtyPaths } = args;
  const [query, setQuery] = useState("");
  const [options, setOptions] = useState<SearchQueryOptions>(DEFAULT_SEARCH_OPTIONS);
  const [replacement, setReplacement] = useState("");
  const [status, setStatus] = useState<SearchStatus>("idle");
  const [response, setResponse] = useState<SearchResponse | null>(null);
  const [failure, setFailure] = useState<StatusNotice | null>(null);
  const [queryNotice, setQueryNotice] = useState<StatusNotice | null>(null);
  const [replace, setReplace] = useState<WorkspaceSearchState["replace"]>({ status: "idle", notice: null, refused: [] });
  const [runToken, setRunToken] = useState(0);

  /** A reply is only shown while the newest request is still the one it answers. */
  const requestIdRef = useRef(0);

  useEffect(() => {
    if (!cwd) {
      setResponse(null);
      setStatus("idle");
      return;
    }
    const trimmed = query.trim();
    if (!trimmed) {
      setResponse(null);
      setFailure(null);
      setQueryNotice(null);
      setStatus("idle");
      return;
    }
    const id = ++requestIdRef.current;
    setStatus("searching");
    const timer = setTimeout(() => {
      void fetchWithDeadline(
        "/api/files/search",
        PANEL_READ_TIMEOUT_MS,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(searchBody({ cwd, query: trimmed, options })),
        },
        { message: "search" },
      )
        .then(async (response) => {
          const payload = await response.json().catch(() => null) as (SearchResponse & { code?: string; error?: string }) | null;
          if (requestIdRef.current !== id) return;
          if (!response.ok || !payload || payload.ok !== true) {
            const code = failureCodeOf(payload ?? {}, response.status);
            const message = typeof payload?.error === "string" ? payload.error : "";
            // A query the engine refuses is the field's news, not the result list's.
            if (code === "INVALID_REGEX" || code === "EMPTY_QUERY") {
              setQueryNotice(failureNotice(code, message));
              setResponse(null);
              setStatus("ready");
              return;
            }
            setQueryNotice(null);
            setFailure(failureNotice(code, message));
            setResponse(null);
            setStatus("failed");
            return;
          }
          setQueryNotice(null);
          setFailure(null);
          setResponse(payload);
          setStatus("ready");
        })
        .catch((error: unknown) => {
          if (requestIdRef.current !== id) return;
          const code = failureCodeOf(error);
          setFailure(failureNotice(code, error instanceof Error ? error.message : String(error)));
          setResponse(null);
          setStatus("failed");
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [cwd, query, options, runToken]);

  const files = useMemo(() => {
    if (!response) return [];
    if (!scope || !cwd) return response.files;
    const prefix = scope.startsWith(cwd) ? scope.slice(cwd.length).replace(/^\/+/, "") : scope;
    const normalized = prefix.replace(/\\/g, "/").replace(/\/+$/, "");
    if (!normalized) return response.files;
    return response.files.filter((file) => {
      const path = file.path.replace(/\\/g, "/");
      return path === normalized || path.startsWith(`${normalized}/`);
    });
  }, [response, scope, cwd]);

  const notices = useMemo(() => (response ? searchNotices({ ...response, files }) : []), [response, files]);

  const toggleOption = useCallback((key: "caseSensitive" | "wholeWord" | "regex") => {
    setOptions((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);
  const setInclude = useCallback((value: string) => setOptions((prev) => ({ ...prev, include: value })), []);
  const setExclude = useCallback((value: string) => setOptions((prev) => ({ ...prev, exclude: value })), []);
  const searchNow = useCallback(() => setRunToken((token) => token + 1), []);

  /**
   * Send one replace. Every press carries the same guard — the fingerprint of the
   * bytes the search read, and the paths of the tabs with unsaved edits — and every
   * press re-runs the search, because the rows' fingerprints are history now.
   *
   * `firstOnly` is the single replacement: the write stops at the first hit, and the
   * caller hands the route the one file the reader is looking at.
   */
  const submitReplace = useCallback(async (targets: ReplaceTarget[], firstOnly: boolean) => {
    if (!cwd) return;
    setReplace({ status: "working", notice: null, refused: [] });
    try {
      const answer = await fetchWithDeadline(
        "/api/files/search",
        PANEL_READ_TIMEOUT_MS,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(replaceBody({
            cwd,
            query,
            options,
            replacement,
            targets,
            dirtyPaths: getDirtyPaths(),
            firstOnly,
          })),
        },
        { message: "replace" },
      );
      const payload = await answer.json().catch(() => null) as (ReplaceResponse & { code?: string; error?: string }) | null;
      if (!answer.ok || !payload || payload.ok !== true) {
        const code = failureCodeOf(payload ?? {}, answer.status);
        const message = typeof payload?.error === "string" ? payload.error : "";
        setReplace({ status: "idle", notice: failureNotice(code, message), refused: [] });
        return;
      }
      setReplace({
        status: "done",
        notice: describeReplace(payload, { single: firstOnly }),
        refused: payload.refused,
      });
      // The files changed on disk, so the rows and their fingerprints are the
      // previous ones. The search runs again against what is there now.
      setRunToken((token) => token + 1);
    } catch (error) {
      setReplace({
        status: "idle",
        notice: failureNotice(failureCodeOf(error), error instanceof Error ? error.message : String(error)),
        refused: [],
      });
    }
  }, [cwd, query, options, replacement, getDirtyPaths]);

  const replaceAll = useCallback(async () => {
    if (!response) return;
    const targets = targetsOf({ ...response, files });
    if (targets.length === 0) return;
    await submitReplace(targets, false);
  }, [response, files, submitReplace]);

  const replaceOne = useCallback(async () => {
    if (!response) return;
    // One target, the row the reader sees first: the press writes the first match of
    // that one file and touches nothing else.
    const [first] = targetsOf({ ...response, files });
    if (!first) return;
    await submitReplace([first], true);
  }, [response, files, submitReplace]);

  return {
    query,
    setQuery,
    options,
    toggleOption,
    setInclude,
    setExclude,
    replacement,
    setReplacement,
    status,
    files,
    notices,
    queryNotice,
    failure,
    response,
    replace,
    replaceAll,
    replaceOne,
    searchNow,
  };
}
