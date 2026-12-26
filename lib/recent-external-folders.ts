/**
 * The file list's `Open Project/Folder` menu keeps the folders the user opened
 * from this computer (2026-01, by request): the most recent 30, newest first.
 *
 * "External" is the menu's rule, not the store's: the store records every folder
 * the Open Folder flow picked, and the menu drops, on every read, the paths that
 * are the folder of an added project — and, once the git read answers, the
 * folders that are one of an added project's worktrees. A folder the user opened
 * and adopted is a project row, not a recent; a folder that stayed outside the
 * project list is the one the row is for.
 *
 * The list is browser-local (deliberately absent from PERSISTED_APP_PREF_KEYS):
 * it names folders on this machine, not a preference to carry between machines.
 */

import { APP_PREF_KEYS, getPrefJson, setPrefJson } from "@/lib/app-prefs";

/** The cap the menu saves and shows: the 30 most recent external folders. */
export const RECENT_EXTERNAL_FOLDER_MAX = 30;

function normalizeFolder(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "";
  // One spelling for one folder: "/a/b/" and "/a/b" are the same row, and the
  // root ("/") keeps its slash.
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
}

/** The stored list, newest first, already capped. Never null, never huge. */
export function readRecentExternalFolders(): string[] {
  const raw = getPrefJson<unknown>(APP_PREF_KEYS.recentExternalFolders);
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const path = normalizeFolder(entry);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    out.push(path);
    if (out.length >= RECENT_EXTERNAL_FOLDER_MAX) break;
  }
  return out;
}

/**
 * Record one picked folder: newest first, deduped, capped. An empty path (a
 * cancelled dialog) is not news. The caller records the pick; the menu decides
 * what counts as external when it reads (see the file note).
 */
export function recordRecentExternalFolder(path: string): string[] {
  const normalized = normalizeFolder(path);
  if (!normalized) return readRecentExternalFolders();
  const next = [normalized, ...readRecentExternalFolders().filter((entry) => entry !== normalized)]
    .slice(0, RECENT_EXTERNAL_FOLDER_MAX);
  setPrefJson(APP_PREF_KEYS.recentExternalFolders, next);
  return next;
}

