/**
 * The new-session page remembers, per project, the checkout its composer last
 * stood on.
 *
 * A fresh composer opened from a project's row starts on the project's primary
 * checkout, and a linked worktree is not a new project — so a reader working in
 * `wt/splash-no-activity` who opens a session and comes back to the new-session
 * page would silently find the composer back on the main branch's folder. The
 * gesture that opened the page names the *project*; where inside the project the
 * work goes is the reader's last choice, and that choice belongs to this browser
 * (localStorage), like the sidebar folds and the panel's workspace.
 *
 * The record maps the project's canonical root to the folder the last fresh
 * composer for that project opened on. The value may equal the root — that is
 * the primary checkout remembered, and `resolveNewSessionWorktree` answers null
 * for it, so the reader's explicit "start on the checkout" sticks too. The root
 * is keyed, never the display name (project identity is the path, AGENTS), and
 * the record is written only for git projects, from the identity read the
 * header already does (components/AppShell.tsx).
 */
import { APP_PREF_KEYS, getPrefJson, setPrefJson } from "./app-prefs.ts";

/** A project root -> the folder its fresh composer last opened on. */
type LastWorktreeRecord = Record<string, string>;

/** Bound the record: the touch moves a root to the tail, the head is dropped. */
export const MAX_REMEMBERED_PROJECTS = 100;

function readRecord(): LastWorktreeRecord {
  const raw = getPrefJson<unknown>(APP_PREF_KEYS.lastWorktreeByProject);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const record: LastWorktreeRecord = {};
  for (const [root, cwd] of Object.entries(raw as Record<string, unknown>)) {
    if (!root || typeof cwd !== "string" || !cwd) continue;
    record[root] = cwd;
  }
  return record;
}

/** Remember that the project's fresh composer last opened on `cwd`. */
export function rememberNewSessionWorktree(projectRoot: string, cwd: string): void {
  if (!projectRoot || !cwd) return;
  const record = readRecord();
  // Re-inserting moves the root to the tail, so the cap drops the projects this
  // browser has not opened a fresh composer for in the longest time.
  delete record[projectRoot];
  record[projectRoot] = cwd;
  const roots = Object.keys(record);
  if (roots.length > MAX_REMEMBERED_PROJECTS) {
    for (const stale of roots.slice(0, roots.length - MAX_REMEMBERED_PROJECTS)) {
      delete record[stale];
    }
  }
  setPrefJson(APP_PREF_KEYS.lastWorktreeByProject, record);
}

/**
 * The folder a new session in `projectRoot` should open on: the last checkout
 * this browser used, when it is a checkout of the project other than the one
 * being asked for. `null` means: open where you were asked.
 */
export function resolveNewSessionWorktree(projectRoot: string): string | null {
  if (!projectRoot) return null;
  const remembered = readRecord()[projectRoot];
  if (!remembered || remembered === projectRoot) return null;
  return remembered;
}

/**
 * A worktree taken away from under the app must not stay remembered: the next
 * "+" on its project must land on a folder that exists. Clears every project's
 * entry that points at `removedPath` (the app's one removal call,
 * `removeProjectWorktree`, is where this is asked from).
 */
export function forgetNewSessionWorktreePath(removedPath: string): void {
  if (!removedPath) return;
  const record = readRecord();
  let changed = false;
  for (const [root, cwd] of Object.entries(record)) {
    if (cwd === removedPath) {
      delete record[root];
      changed = true;
    }
  }
  if (changed) setPrefJson(APP_PREF_KEYS.lastWorktreeByProject, record);
}
