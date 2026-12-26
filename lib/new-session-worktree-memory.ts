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

/**
 * Where a click on the project picker's row lands, and when the click is no news.
 *
 * The picker lists PROJECT ROOTS, while the fresh composer sits on a checkout:
 * the project's primary folder, or the worktree this browser last worked in
 * (the record above). So a row's click resolves to the remembered checkout, and
 * the states where that lands where the composer already stands are the states
 * the reader feels as "I clicked the project and nothing happened":
 *
 * - the row names the project, the composer is parked on one of its worktrees,
 *   and the remembered checkout IS that worktree — the row's own project is the
 *   only reading of the click that can move the composer, and the move that
 *   means something is the primary checkout (the worktree memory must not pin
 *   the composer behind the row the reader just clicked);
 * - the row names the project and the composer already stands on its primary
 *   folder — nothing to move.
 *
 * The checkout the row resolves to is the record above
 * (`resolveNewSessionWorktree`); `composerProjectRoot` is the identity read of
 * the composer's folder (null while it has not resolved — and a remembered
 * checkout equal to the composer's folder is the same fact without the read).
 * A row outside the composer's project never hits the guard: its click moves
 * the composer to that project's remembered checkout.
 */
export function resolveProjectRowTarget(opts: {
  projectRoot: string;
  composerCwd: string | null;
  composerProjectRoot: string | null;
}): string | null {
  const { projectRoot, composerCwd, composerProjectRoot } = opts;
  const remembered = resolveNewSessionWorktree(projectRoot);
  const target = remembered ?? projectRoot;
  if (target !== composerCwd) return target;
  // The row names the folder the composer already stands on.
  if (projectRoot === composerCwd) return null;
  // The composer is parked deeper — a worktree of this project (the identity
  // read says so, or the remembered checkout being the composer's own folder
  // is the same fact when the read has not landed): the click asks for the
  // project, so land on its primary checkout.
  if (composerProjectRoot === projectRoot || remembered === composerCwd) return projectRoot;
  return null;
}
