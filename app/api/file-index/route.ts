import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import {
  getAllowedFileRoots,
  isExistingFilePathAllowed,
  isFilePathAllowed,
  isWindowsAbsolutePath,
} from "@/lib/file-access";
import { buildEntriesFromFiles, filterFileEntries, type FileIndexEntry } from "@/lib/file-fuzzy";
import { listWorkspaceFiles } from "@/lib/workspace-file-list";
import { registerCachePruner } from "@/lib/cache-registry";

/** Cap on the plain (no-query) response used as the client-side index */
const MAX_FILES = 5000;
const MAX_QUERY_LENGTH = 500;
const CACHE_TTL_MS = 10_000;
const CACHE_MAX_ENTRIES = 20;
const DEFAULT_MATCH_LIMIT = 20;
const MAX_MATCH_LIMIT = 200;

interface FileListing {
  /** Full listing up to the hard cap (not the client cap) */
  files: string[];
  /** True when even the hard cap was exceeded */
  hardTruncated: boolean;
}

interface CacheEntry {
  listing: FileListing;
  /** Derived lazily on the first ?q= search against this listing */
  entries?: FileIndexEntry[];
  expiresAt: number;
}

// Per-cwd cache on globalThis so it survives Next.js hot-reload; the @ menu
// re-requests on every open and searches on every keystroke, so listings must
// not be recomputed within a short window.
declare global {
  var __piFileIndexCache: Map<string, CacheEntry> | undefined;
}

function getIndexCache(): Map<string, CacheEntry> {
  if (!globalThis.__piFileIndexCache) globalThis.__piFileIndexCache = new Map();
  return globalThis.__piFileIndexCache;
}

async function listWorkspace(cwd: string): Promise<FileListing> {
  const listing = await listWorkspaceFiles(cwd);
  return { files: listing.files, hardTruncated: listing.hardTruncated };
}

// GET /api/file-index?cwd=/abs/path[&q=query]
// Without q: { files: string[] (relative to cwd, capped at MAX_FILES),
// truncated: boolean } — the client-side index for local filtering.
// With q: { matches: { path, isDir }[] } — ranked against the FULL listing so
// repos larger than MAX_FILES still find deep files (cap applied after
// matching, like the TUI passing the query to fd).
// Guarded by the same allow-list as /api/files.
export async function GET(req: NextRequest) {
  try {
    const cwd = req.nextUrl.searchParams.get("cwd")?.trim() ?? "";
    if (!cwd || (!cwd.startsWith("/") && !isWindowsAbsolutePath(cwd))) {
      return NextResponse.json({ error: "cwd must be an absolute path" }, { status: 400 });
    }
    const query = req.nextUrl.searchParams.get("q")?.slice(0, MAX_QUERY_LENGTH) ?? "";
    const parsedLimit = Number.parseInt(req.nextUrl.searchParams.get("limit") ?? "", 10);
    const matchLimit = Number.isFinite(parsedLimit)
      ? Math.min(Math.max(parsedLimit, 1), MAX_MATCH_LIMIT)
      : DEFAULT_MATCH_LIMIT;

    const allowedRoots = await getAllowedFileRoots();
    if (!isFilePathAllowed(cwd, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(cwd);
    } catch {
      return NextResponse.json({ error: "Directory not found" }, { status: 404 });
    }
    if (!stat.isDirectory()) {
      return NextResponse.json({ error: "Not a directory" }, { status: 400 });
    }
    if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    const cache = getIndexCache();
    const now = Date.now();
    let cached = cache.get(cwd);
    if (!cached || cached.expiresAt <= now) {
      const listing = await listWorkspace(cwd);
      for (const [key, entry] of cache) {
        if (entry.expiresAt <= now) cache.delete(key);
      }
      if (cache.size >= CACHE_MAX_ENTRIES) cache.clear();
      cached = { listing, expiresAt: now + CACHE_TTL_MS };
      cache.set(cwd, cached);
    }

    if (query) {
      cached.entries ??= buildEntriesFromFiles(cached.listing.files);
      return NextResponse.json({ matches: filterFileEntries(cached.entries, query, matchLimit) });
    }

    const { files, hardTruncated } = cached.listing;
    return NextResponse.json({
      files: files.slice(0, MAX_FILES),
      truncated: hardTruncated || files.length > MAX_FILES,
    });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// --- memory pressure (lib/server-memory.ts) --------------------------------
// The @-menu's file listings: up to 200 000 paths per project, kept on
// `globalThis` so the menu answers instantly between keystrokes, for every
// project the window has typed into. A workspace of four big repos is a million
// strings with no owner, and `git ls-files` is the cheap refetch.

/** Characters of path strings held across every project's listing. */
function fileIndexCacheBytes(): number {
  let bytes = 0;
  for (const entry of getIndexCache().values()) {
    for (const path of entry.listing.files) bytes += path.length;
  }
  return bytes;
}

/** Drop whole listings, oldest project first, down to `targetBytes`. */
function shrinkFileIndexCache(targetBytes: number): number {
  const cache = getIndexCache();
  const before = fileIndexCacheBytes();
  let total = before;
  while (total > Math.max(0, targetBytes) && cache.size > 0) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    const entry = cache.get(oldest);
    if (entry) for (const path of entry.listing.files) total -= path.length;
    cache.delete(oldest);
  }
  return Math.max(0, before - total);
}

registerCachePruner({
  name: "file listings",
  // A listing is a directory walk: the most expensive rebuild in the list, and the
  // one a person notices (the @-menu empties). Released after the session views.
  priority: 2,
  bytes: fileIndexCacheBytes,
  prune: shrinkFileIndexCache,
});
