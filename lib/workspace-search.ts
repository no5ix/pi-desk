/**
 * The client side of workspace search and replace.
 *
 * The engine is `lib/text-search.ts`, the disk is `app/api/files/search/route.ts`,
 * and this file is the middle: what to send, what came back, and the sentence the
 * panel prints about it. The sentences live here so the panel and the strip under
 * it cannot tell two stories about one search — the count, the files skipped, and
 * the fact that a search stopped early are three different notices, and a panel
 * that folds them into "N results" hides the one that matters.
 */

import type { FileMatches, Match } from "./text-search";

/**
 * A file's matches, with what the caller needs on top of them: the absolute path
 * to open the file at, and its mtime to show next to a replacement's fingerprint.
 * The route answers with rows of this shape, the panel lists them.
 */
export type FileMatchRow = FileMatches & {
  /** The resolved absolute path, for opening the file in the panel. */
  absPath: string;
  /** The disk time the search read, handed back to a replace as its conflict guard. */
  mtimeMs: number;
};

export type SearchQueryOptions = {
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
  include: string;
  exclude: string;
};

export const DEFAULT_SEARCH_OPTIONS: SearchQueryOptions = {
  caseSensitive: false,
  wholeWord: false,
  regex: false,
  include: "",
  exclude: "",
};

/** A keystroke is not a workspace walk: the panel waits this long after typing. */
export const SEARCH_DEBOUNCE_MS = 320;

export type SearchResponse = {
  ok: true;
  files: (FileMatchRow & { absPath?: string })[];
  totalMatches: number;
  scannedFiles: number;
  skippedFiles: number;
  skippedBinary: number;
  truncated: boolean;
  listingTruncated: boolean;
  durationMs: number;
  pattern: string;
};

export type ReplaceTarget = { path: string; fingerprint: string; baseMtimeMs: number };

export type ReplaceResponse = {
  ok: true;
  written: { path: string; count: number }[];
  refused: { path: string; reason: string; message: string }[];
  totalReplacements: number;
};

export type SearchFailureCode = "EMPTY_QUERY" | "INVALID_REGEX" | "DENIED" | "NOT_FOUND" | "NOT_A_DIRECTORY" | "TOO_MANY_TARGETS" | "TIMEOUT" | "NETWORK" | "UNKNOWN";

/** The body the search request carries. One shape, so the panel and a test agree. */
export function searchBody(input: {
  cwd: string;
  query: string;
  options: SearchQueryOptions;
}): Record<string, unknown> {
  return {
    cwd: input.cwd,
    query: input.query,
    mode: "search",
    options: {
      caseSensitive: input.options.caseSensitive,
      wholeWord: input.options.wholeWord,
      regex: input.options.regex,
      include: input.options.include,
      exclude: input.options.exclude,
    },
  };
}

/**
 * The body a replace carries: the files, the fingerprints, and the dirty tabs.
 *
 * `firstOnly` is the single replacement: the route writes the first hit of each
 * target it was handed, and the panel hands it exactly one target — the top row of
 * the results — so one press is one occurrence. The guard is the same either way:
 * the fingerprint of the bytes the search read, and the dirty tabs refused by name.
 */
export function replaceBody(input: {
  cwd: string;
  query: string;
  options: SearchQueryOptions;
  replacement: string;
  targets: ReplaceTarget[];
  dirtyPaths: string[];
  firstOnly?: boolean;
}): Record<string, unknown> {
  return {
    ...searchBody({ cwd: input.cwd, query: input.query, options: input.options }),
    mode: "replace",
    replacement: input.replacement,
    targets: input.targets,
    dirtyPaths: input.dirtyPaths,
    ...(input.firstOnly ? { firstOnly: true } : {}),
  };
}

/** The targets a replace is allowed to send, from the rows the panel shows. */
export function targetsOf(response: SearchResponse | null): ReplaceTarget[] {
  if (!response) return [];
  return response.files.map((file) => ({ path: file.path, fingerprint: file.fingerprint, baseMtimeMs: file.mtimeMs }));
}

export type StatusNotice = { key: string; params?: Record<string, string | number> };

/**
 * What a search says about itself, as one row. `searchNotices` is the same news
 * in rows, which is what the panel renders — a count and a skip count are
 * different news, and a string built from translated text is a sentence rebuilt in
 * code, which the translators cannot see.
 */
export function describeSearch(response: SearchResponse): StatusNotice {
  const notices = searchNotices(response);
  return notices[0]!;
}

/** Every notice a search earns, in order, for the panel's status rows. */
export function searchNotices(response: SearchResponse): StatusNotice[] {
  const notices: StatusNotice[] = [];
  if (response.totalMatches === 0) {
    notices.push(response.scannedFiles === 0
      ? { key: "search.nothingToRead" }
      : { key: "search.noMatches", params: { files: response.scannedFiles } });
  } else {
    notices.push(response.truncated
      ? { key: "search.matchesTruncated", params: { matches: response.totalMatches, files: response.files.length } }
      : { key: "search.matches", params: { matches: response.totalMatches, files: response.files.length } });
  }
  if (response.skippedFiles > 0) notices.push({ key: "search.skippedFiles", params: { count: response.skippedFiles } });
  if (response.skippedBinary > 0) notices.push({ key: "search.skippedBinary", params: { count: response.skippedBinary } });
  if (response.listingTruncated) notices.push({ key: "search.listingTruncated" });
  if (response.truncated && response.totalMatches > 0) notices.push({ key: "search.narrowTheSearch" });
  return notices;
}

/**
 * What a replace says about itself. Refusals are the headline: a replace that
 * wrote 4 files and skipped 1 has to name the one, in the reason the file gave.
 */
export function describeReplace(response: ReplaceResponse, options: { single?: boolean } = {}): StatusNotice {
  if (response.written.length === 0 && response.refused.length === 0) return { key: "search.replaceNoHits" };
  if (response.refused.length === 0) {
    if (options.single && response.written.length === 1) {
      // One press, one occurrence: the sentence names the file, which is the fact
      // the reader needs after a press that touched exactly one place.
      return { key: "search.replaceOneDone", params: { file: response.written[0]!.path } };
    }
    return { key: "search.replaceDone", params: { files: response.written.length, replacements: response.totalReplacements } };
  }
  return {
    key: response.written.length === 0 ? "search.replaceAllRefused" : "search.replacePartial",
    params: {
      files: response.written.length,
      replacements: response.totalReplacements,
      refused: response.refused.length,
    },
  };
}

/** The refusal reasons the panel has words for; an unknown one shows the route's message. */
export const REFUSAL_KEYS: Record<string, string> = {
  stale: "search.refusal.stale",
  dirty: "search.refusal.dirty",
  missing: "search.refusal.missing",
  "too-large": "search.refusal.tooLarge",
  binary: "search.refusal.binary",
  denied: "search.refusal.denied",
};

export function refusalLabel(reason: string): string {
  return REFUSAL_KEYS[reason] ?? "search.refusal.other";
}

/** A code the route answers with, turned into the panel's own sentence. */
export function failureNotice(code: SearchFailureCode, message: string): StatusNotice {
  if (code === "INVALID_REGEX") return { key: "search.invalidRegex", params: { message } };
  if (code === "EMPTY_QUERY") return { key: "search.emptyQuery" };
  if (code === "DENIED") return { key: "search.denied" };
  if (code === "NOT_FOUND") return { key: "search.workspaceMissing" };
  if (code === "TOO_MANY_TARGETS") return { key: "search.tooManyTargets", params: { message } };
  if (code === "TIMEOUT") return { key: "search.timeout" };
  if (code === "NETWORK") return { key: "search.network" };
  return { key: "search.failed", params: { message } };
}

/** Route a failure code out of a response body or an exception. */
export function failureCodeOf(error: unknown, status?: number): SearchFailureCode {
  if (error instanceof Error && error.name === "AbortError") return "TIMEOUT";
  if (typeof error === "object" && error !== null && "code" in error && typeof (error as { code: unknown }).code === "string") {
    const code = (error as { code: string }).code;
    if (code === "TIMEOUT") return "TIMEOUT";
    if (["EMPTY_QUERY", "INVALID_REGEX", "DENIED", "NOT_FOUND", "NOT_A_DIRECTORY", "TOO_MANY_TARGETS"].includes(code)) {
      return code as SearchFailureCode;
    }
  }
  if (typeof status === "number") {
    if (status === 403) return "DENIED";
    if (status === 404) return "NOT_FOUND";
    if (status === 400) return "INVALID_REGEX";
  }
  return "UNKNOWN";
}

export type { Match };
