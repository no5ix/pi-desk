/**
 * The projects the user opened, kept across a restart.
 *
 * The sidebar's project list is derived from the sessions on disk: a folder with
 * no session is not a project there, and `Open Folder` creates no session — it
 * moves the workbench to the folder and opens a clean composer. So a folder
 * adopted through `Open Project/Folder → Open Folder` was, on the next restart,
 * gone from the very menu that had listed it. This is the list that survives:
 * the folders the user asked for, by their canonical path.
 *
 * Identity is the **path**, never the display name: a workspace of linked
 * worktrees is a list of folders whose visible names are identical (`pi-desk`
 * beside `pi-desk` beside `pi-desk`), and `/tmp/x` and `/private/tmp/x` are the
 * same folder under a symlink. The app's pickers hand back the server's resolved
 * path (`/api/cwd/validate` resolves it, `/api/desktop/open-path` resolves it),
 * so the stored strings are already canonical; `projectKey` is the last normalise
 * (a trailing slash, stray space) and the dedupe key.
 *
 * Storage is `localStorage`, per device. A phone and a Mac have different
 * filesystems, so a shared list would name folders the other machine does not
 * have.
 */

export const ADDED_PROJECTS_KEY = "pi-web:added-projects";
/** The menu is a picker, not an archive; the oldest fall off. */
export const MAX_ADDED_PROJECTS = 24;

/** The dedupe key. POSIX paths are case-sensitive, so the case is kept. */
export function projectKey(cwd: string): string {
  const trimmed = (cwd ?? "").trim();
  if (!trimmed) return "";
  // Keep the root itself; strip a single trailing slash anywhere else.
  const stripped = trimmed.replace(/\/{2,}/g, "/");
  const single = stripped.length > 1 ? stripped.replace(/\/+$/, "") : stripped;
  return single;
}

/** True when two paths name the same folder. */
export function isSameProject(a: string, b: string): boolean {
  return projectKey(a) === projectKey(b) && projectKey(a) !== "";
}

/**
 * Add `cwd` to the front (the newest first), dropping any earlier entry for the
 * same folder, and keeping the list capped. Idempotent: adding a folder that is
 * already first changes nothing, which is what lets a caller add on every adopt
 * without churning the list.
 */
export function upsertAddedProject(list: readonly string[], cwd: string): string[] {
  const key = projectKey(cwd);
  if (!key) return [...list];
  const rest = list.filter((entry) => projectKey(entry) && projectKey(entry) !== key);
  return [key, ...rest].slice(0, MAX_ADDED_PROJECTS);
}

/** Drop one folder from the list — the entry a missing folder is pruned to. */
export function removeAddedProject(list: readonly string[], cwd: string): string[] {
  const key = projectKey(cwd);
  return list.filter((entry) => projectKey(entry) !== key);
}

/**
 * One list of project roots from several, deduped, in the order given. The shell
 * passes (active, added, session-derived): the folder the workbench is in leads,
 * then the folders the user added, then the projects the sidebar knows. The
 * sidebar's own recency order is preserved for its own entries.
 */
export function mergeProjectRoots(...groups: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const group of groups) {
    for (const entry of group) {
      const key = projectKey(entry);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(key);
    }
  }
  return merged;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Normalise anything into the stored shape: strings only, deduped by canonical
 * path, capped. Anything unparseable is empty rather than thrown — a list this
 * cheap to rebuild has no business breaking the shell's first render.
 */
export function normalizeAddedProjects(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return mergeProjectRoots(raw.filter((entry): entry is string => typeof entry === "string"))
    .slice(0, MAX_ADDED_PROJECTS);
}

/** Read the list this device added. SSR-safe: the server has no localStorage. */
export function readAddedProjects(storage: StorageLike | null | undefined = typeof window === "undefined" ? null : window.localStorage): string[] {
  if (!storage) return [];
  let raw: string | null = null;
  try {
    raw = storage.getItem(ADDED_PROJECTS_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];
  try {
    return normalizeAddedProjects(JSON.parse(raw) as unknown);
  } catch {
    return [];
  }
}

/** Write the list. Returns false when storage is unavailable (private mode). */
export function writeAddedProjects(list: readonly string[], storage: StorageLike | null | undefined = typeof window === "undefined" ? null : window.localStorage): boolean {
  if (!storage) return false;
  try {
    storage.setItem(ADDED_PROJECTS_KEY, JSON.stringify(mergeProjectRoots(list)));
    return true;
  } catch {
    // Private-mode Safari throws on setItem. The menu keeps working from memory.
    return false;
  }
}
