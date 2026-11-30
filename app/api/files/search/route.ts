/**
 * Search and replace across a workspace.
 *
 * `POST /api/files/search`
 *
 * ```jsonc
 * // search
 * { "cwd": "/abs/project", "query": "TODO",
 *   "options": { "caseSensitive": false, "wholeWord": false, "regex": false,
 *                "include": "src/**", "exclude": "*.test.ts" } }
 * // replace
 * { "cwd": "/abs/project", "query": "TODO", "mode": "replace",
 *   "replacement": "DONE",
 *   "targets": [{ "path": "src/a.ts", "fingerprint": "8-1-1", "baseMtimeMs": 1712… }],
 *   "dirtyPaths": ["/abs/project/src/b.ts"] }
 * // replace one — the same body, one target, and the write stops at the first hit
 * { ..., "firstOnly": true }
 * ```
 *
 * The engine is `lib/text-search.ts`; this route only touches the disk. What the
 * disk rules add are the four things a search of a real project needs: the file
 * API's allow-list (a search is a read, and a read is bounded by the browsable
 * roots), links resolved before the read, `.git` and credential stores out of the
 * listing, and files that are too big, binary, or unreadable counted and reported
 * rather than answered as "no matches".
 *
 * Replace answers only for the files it was handed, and only for text it can
 * vouch for. Each target carries the fingerprint of the bytes the search read; a
 * file that has changed on disk since is refused, and so is every file the app
 * listed as a **dirty tab** — a file whose editor is holding unsaved edits. Two
 * writers of one document is the failure mode, and the file being edited is the
 * one that must not be stepped on. The write itself is the app's one guarded
 * writer (`lib/file-write.ts`): allow-list, no credentials, no `.git`, atomic
 * rename, mode kept, mtime conflict refused.
 */

import { promises as fs } from "fs";
import path from "path";
import { NextRequest, NextResponse } from "next/server";
import {
  getAllowedFileRoots,
  isExistingFilePathAllowed,
  isFilePathAllowed,
  isWindowsAbsolutePath,
} from "@/lib/file-access";
import { isApiRequestAllowed, hasJsonContentType } from "@/lib/request-security";
import { isCredentialPath } from "@/lib/credential-paths";
import { writeProjectFile } from "@/lib/file-write";
import { listWorkspaceFiles } from "@/lib/workspace-file-list";
import {
  MAX_FILE_PREVIEW_MATCHES,
  MAX_SEARCH_FILE_BYTES,
  MAX_TOTAL_MATCHES,
  checkReplacementTarget,
  compileQuery,
  fileMatchesFilter,
  findMatches,
  fingerprint,
  parseGlobField,
  replaceMatches,
  type FileMatches,
  type FileFilter,
} from "@/lib/text-search";
import type { FileMatchRow, ReplaceResponse, SearchResponse } from "@/lib/workspace-search";

/** Files one replace may write in a press. Past this the caller must search again. */
const MAX_REPLACE_TARGETS = 500;
/** Reads in flight at once. More is a disk that spends the request seeking. */
const READ_CONCURRENCY = 16;

export type SearchRequestBody = {
  cwd?: unknown;
  query?: unknown;
  options?: {
    caseSensitive?: unknown;
    wholeWord?: unknown;
    regex?: unknown;
    include?: unknown;
    exclude?: unknown;
  } | null;
  mode?: unknown;
  replacement?: unknown;
  targets?: unknown;
  dirtyPaths?: unknown;
  /** A replace that stops at the first hit of each target it was handed. */
  firstOnly?: unknown;
};

/** The refusal codes the panel has words for. */
const REFUSAL_MESSAGE: Record<string, string> = {
  stale: "The file changed on disk after the search.",
  missing: "The file is no longer on disk.",
  dirty: "The editor holds unsaved changes to this file.",
  "too-large": "The file is too large to replace in.",
  binary: "A binary file has no text replacement.",
  denied: "The file is outside the folders Pi Desk may write.",
};

const json = (body: unknown, status = 200) => NextResponse.json(body, { status });
const refusal = (code: string, message: string, status: number) => json({ ok: false, code, error: message }, status);

function absolutePathOf(cwd: string, relative: string): string | null {
  const trimmed = relative.trim();
  if (!trimmed) return null;
  const joined = trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(cwd, trimmed);
  // The target must be inside the workspace the search ran in. A relative path
  // with `..` would let a search result write anywhere the roots allow, which is
  // a wider circle than the panel ever showed the reader.
  const inside = path.relative(cwd, joined);
  if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) return null;
  return joined;
}

/** A file the listing names, resolved for reading. Null when it is not ours to read. */
async function readablePathOf(cwd: string, relative: string, allowedRoots: Set<string>): Promise<string | null> {
  const target = absolutePathOf(cwd, relative);
  if (!target) return null;
  if (isCredentialPath(target) || target.split(path.sep).includes(".git")) return null;
  if (!isFilePathAllowed(target, allowedRoots)) return null;
  let real: string;
  try {
    real = await fs.realpath(target);
  } catch {
    return null;
  }
  // A link out of the browsable roots is not a file in this workspace.
  if (!isFilePathAllowed(real, allowedRoots) || !isExistingFilePathAllowed(real, allowedRoots)) return null;
  if (isCredentialPath(real) || real.split(path.sep).includes(".git")) return null;
  return real;
}

async function readText(filePath: string): Promise<{ text: string } | { skip: "too-large" | "binary" | "unreadable" }> {
  let text: string;
  try {
    // One byte past the cap answers "this file is over it" without reading a
    // generated 400 MB bundle into the request.
    const handle = await fs.open(filePath, "r");
    try {
      const buffer = Buffer.alloc(MAX_SEARCH_FILE_BYTES + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > MAX_SEARCH_FILE_BYTES) return { skip: "too-large" };
      text = buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return { skip: "unreadable" };
  }
  if (text.includes("\0")) return { skip: "binary" };
  return { text };
}

/** Run `work` over `items` with at most `limit` in flight, in list order. */
async function mapBounded<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await work(items[index]!);
    }
  });
  await Promise.all(runners);
  return results;
}

export async function POST(request: NextRequest) {
  if (!isApiRequestAllowed(request)) return refusal("UNTRUSTED", "Untrusted API request", 403);
  if (!hasJsonContentType(request)) return refusal("BAD_REQUEST", "Content-Type must be application/json", 415);

  const body = (await request.json().catch(() => null)) as SearchRequestBody | null;
  const cwd = typeof body?.cwd === "string" ? body.cwd.trim() : "";
  if (!cwd || (!cwd.startsWith("/") && !isWindowsAbsolutePath(cwd))) {
    return refusal("BAD_REQUEST", "cwd must be an absolute path", 400);
  }
  const query = typeof body?.query === "string" ? body.query : "";
  const mode = body?.mode === "replace" ? "replace" : "search";
  const replacement = typeof body?.replacement === "string" ? body.replacement : "";
  // `firstOnly` is the panel's single replacement: one press writes the first hit of
  // the file it handed, and the guard (fingerprint, dirty tabs) is not relaxed for it.
  const firstOnly = body?.firstOnly === true;
  const options = body?.options ?? {};
  const compiled = compileQuery({
    query,
    caseSensitive: options.caseSensitive === true,
    wholeWord: options.wholeWord === true,
    regex: options.regex === true,
  });
  if (!compiled.ok) {
    return refusal(compiled.reason === "empty" ? "EMPTY_QUERY" : "INVALID_REGEX", compiled.message, 400);
  }

  const filter: FileFilter = {
    include: parseGlobField(typeof options.include === "string" ? options.include : ""),
    exclude: parseGlobField(typeof options.exclude === "string" ? options.exclude : ""),
  };

  const allowedRoots = await getAllowedFileRoots();
  if (!isFilePathAllowed(cwd, allowedRoots)) return refusal("DENIED", "Access denied", 403);
  let directory: string;
  try {
    directory = await fs.realpath(cwd);
  } catch {
    return refusal("NOT_FOUND", "Workspace not found", 404);
  }
  if (!isExistingFilePathAllowed(directory, allowedRoots)) return refusal("DENIED", "Access denied", 403);
  try {
    if (!(await fs.stat(directory)).isDirectory()) return refusal("NOT_A_DIRECTORY", "Not a directory", 400);
  } catch {
    return refusal("NOT_FOUND", "Workspace not found", 404);
  }

  const startedAt = Date.now();
  const listing = await listWorkspaceFiles(directory);
  const selected = listing.files.filter((relative) => fileMatchesFilter(relative, filter));

  if (mode === "replace") {
    const targets = Array.isArray(body?.targets) ? body!.targets as { path?: unknown; fingerprint?: unknown; baseMtimeMs?: unknown }[] : [];
    if (targets.length === 0) return refusal("BAD_REQUEST", "replace needs targets", 400);
    if (targets.length > MAX_REPLACE_TARGETS) {
      return refusal("TOO_MANY_TARGETS", `A replace writes at most ${MAX_REPLACE_TARGETS} files in one press.`, 413);
    }
    const dirty = new Set((Array.isArray(body?.dirtyPaths) ? body!.dirtyPaths : [])
      .filter((item): item is string => typeof item === "string")
      .map((item) => path.resolve(item)));

    const written: { path: string; count: number }[] = [];
    const refused: { path: string; reason: string; message: string }[] = [];
    let totalReplacements = 0;

    for (const target of targets) {
      const relative = typeof target.path === "string" ? target.path : "";
      const expected = typeof target.fingerprint === "string" ? target.fingerprint : "";
      const baseMtimeMs = typeof target.baseMtimeMs === "number" ? target.baseMtimeMs : undefined;
      const label = relative || "(unnamed)";
      const abs = await readablePathOf(directory, relative, allowedRoots);
      if (!abs) {
        refused.push({ path: label, reason: "denied", message: REFUSAL_MESSAGE.denied });
        continue;
      }
      const read = await readText(abs);
      if ("skip" in read) {
        const reason = read.skip === "too-large" ? "too-large" : read.skip === "binary" ? "binary" : "missing";
        refused.push({ path: label, reason, message: REFUSAL_MESSAGE[reason] ?? REFUSAL_MESSAGE.missing });
        continue;
      }
      const check = checkReplacementTarget({
        currentText: read.text,
        expectedFingerprint: expected,
        isDirtyInEditor: dirty.has(abs),
      });
      if (!check.ok) {
        const reason = check.reason ?? "stale";
        refused.push({ path: label, reason, message: REFUSAL_MESSAGE[reason] ?? REFUSAL_MESSAGE.stale });
        continue;
      }
      const result = replaceMatches(read.text, compiled, replacement, {
        // Case is kept when the search was case-blind: `FOO` → `BAR`, `Foo` → `Bar`.
        preserveCase: options.caseSensitive !== true,
        firstOnly,
      });
      if (result.count === 0) continue;
      const write = await writeProjectFile(abs, result.text, { baseMtimeMs });
      if (!write.ok) {
        const reason = write.code === "CONFLICT" ? "stale" : write.code === "OUTSIDE_ROOT" || write.code === "FORBIDDEN" ? "denied" : "missing";
        refused.push({ path: label, reason, message: write.message });
        continue;
      }
      written.push({ path: label, count: result.count });
      totalReplacements += result.count;
    }

    const answer: ReplaceResponse = { ok: true, written, refused, totalReplacements };
    return json(answer);
  }

  let totalMatches = 0;
  let scannedFiles = 0;
  let skippedFiles = 0;
  let skippedBinary = 0;
  let truncated = false;
  const files: FileMatchRow[] = [];

  const perFile = await mapBounded(selected, READ_CONCURRENCY, async (relative) => {
    const abs = await readablePathOf(directory, relative, allowedRoots);
    if (!abs) return null;
    let stat;
    try {
      stat = await fs.stat(abs);
    } catch {
      skippedFiles += 1;
      return null;
    }
    if (!stat.isFile()) return null;
    if (stat.size > MAX_SEARCH_FILE_BYTES) {
      skippedFiles += 1;
      return null;
    }
    const read = await readText(abs);
    if ("skip" in read) {
      if (read.skip === "binary") skippedBinary += 1;
      else skippedFiles += 1;
      return null;
    }
    const found = findMatches(read.text, compiled, { limit: MAX_FILE_PREVIEW_MATCHES });
    if (found.matches.length === 0) return null;
    return {
      abs,
      result: {
        path: relative.split(path.sep).join("/"),
        absPath: abs,
        count: found.matches.length,
        truncated: found.truncated,
        fingerprint: fingerprint(read.text),
        mtimeMs: Math.round(stat.mtimeMs),
        matches: found.matches,
      } satisfies FileMatchRow,
    };
  });

  for (const item of perFile) {
    if (!item) continue;
    scannedFiles += 1;
    if (totalMatches >= MAX_TOTAL_MATCHES) {
      truncated = true;
      continue;
    }
    if (totalMatches + item.result.count > MAX_TOTAL_MATCHES) truncated = true;
    totalMatches += item.result.count;
    files.push(item.result);
  }

  const answer: SearchResponse = {
    ok: true,
    files: files.sort((left, right) => left.path.localeCompare(right.path)),
    totalMatches,
    scannedFiles,
    skippedFiles,
    skippedBinary,
    truncated,
    listingTruncated: listing.hardTruncated,
    durationMs: Date.now() - startedAt,
    pattern: compiled.pattern,
  };
  return json(answer);
}
