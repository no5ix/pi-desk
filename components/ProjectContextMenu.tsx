"use client";

// Fork-owned: the menu that hangs off a project — the sidebar's "…" (open a
// terminal, reveal in the file manager, archive) and, for the composer's branch
// chip (components/ComposerBranchMenu.tsx), the branch, worktree and
// new-worktree pages. The branch page is the app's one branching surface: the
// current branch first, then the branches that have a folder of their own, then
// the rest as a foldable tree of the prefix their names carry
// (lib/branch-tree.ts), and each row carries the git call the name makes plus
// the buttons only that row can do. There is no "Project actions" step and no
// "Worktrees…" row: a page of a menu is not a screen, and a branch with a
// folder of its own is in the list with the glyph that says so.
// Rendered as a DOM menu here, or as native popups in the desktop shell
// (showNative*); the steps a native menu cannot do (typing a branch name,
// confirming a removal) open the DOM menu at the same point.

import { AppCombobox } from "./AppCombobox";
import { BranchIcon, ProjectFolderIcon, WorktreeIcon } from "./GitIcons";
import type { CSSProperties, ReactNode, RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { useRef } from "react";
import { createPortal } from "react-dom";
import {
  buildBranchRows,
  buildBranchTree,
  defaultCollapsedGroups,
  flattenBranchTree,
  worktreePathForBranch,
  type BranchListItem,
  type BranchRow,
} from "@/lib/branch-tree";
import { worktreeDirNameForBranch } from "@/lib/worktree-folder";
import { forgetNewSessionWorktreePath } from "@/lib/new-session-worktree-memory";
import { shortenPath } from "@/lib/display-path";
import { isImeComposing } from "@/lib/ime";
import { MENU_MAX_HEIGHT_CSS } from "@/lib/menu-placement";
import { measureContext, measureFace } from "@/lib/text-measure";
import type { HorizontalBox } from "@/lib/composer-panel-placement";
import { useMenuNavigation } from "@/hooks/useMenuNavigation";
import { useMenuPlacement } from "@/hooks/useMenuPlacement";
import { useOverlayScrollbars } from "@/hooks/useOverlayScrollbar";
import type { MenuAnchor, MenuSide } from "@/lib/menu-placement";
import { showNativeMenu, type NativeMenuEntry, type NativeMenuPoint } from "@/lib/desktop-menu";
import type { TranslationParams } from "@/lib/i18n/types";

export interface WorktreeEntry {
  path: string;
  branch: string | null;
  isMain: boolean;
}

/** The arrow that folds a group of the branch tree; CSS turns it, so the row's
 *  `aria-expanded` and the glyph turn together. */
function ChevronIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

/** The trash a worktree checkout gets taken away with (the branch stays). */
function WorktreeRemoveIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="3 6 5 6 21 6" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
      <path d="M10 11v6M14 11v6" />
      <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
    </svg>
  );
}

/** The tick that confirms the trash's question in the same slot, so a removal is two
 *  presses on one icon and the row never grows a dialog of its own. */
function CheckIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="4 12.5 9.5 18 20 6.5" />
    </svg>
  );
}

/** The question mark a checkout with changes or submodules answers with, in the same slot:
 *  git refused the first press, and this press is the force. One slot, so the list never
 *  grows a dialog and no row's geometry moves. */
function QuestionIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M9.4 9.2a2.7 2.7 0 1 1 3.6 2.6c-.8.3-1.1.8-1.1 1.6v.4" />
      <circle cx="12" cy="17" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

/**
 * The checkout a branch row can have taken away: the linked worktree holding this
 * row's branch, or `null` when there is nothing to remove.
 *
 * The three `null`s are each a git refusal the button would only turn into a red
 * line: a branch with no worktree of its own, a branch the repository's main
 * checkout holds (git answers "Cannot remove the main worktree"), and a remote-only
 * name, which has no local checkout at all. The row of the folder the menu was asked
 * about is removable when that folder is itself a linked worktree: the composer's
 * chip moves the new session to the project's main checkout as the folder goes away
 * (`onWorktreeRemoved`'s fallback root), so "the folder you are standing in" is a
 * worktree like any other — the removal is asked of `git worktree remove`, which
 * refuses a dirty checkout before it touches it.
 */
export function removableWorktreeForBranch(row: BranchRow): string | null {
  return row.holderPath && !row.holderIsMain ? row.holderPath : null;
}

export interface ProjectBranchMenuState {
  /** The checkout the menu was asked about: a main checkout or a linked worktree. Every
   *  git action in the menu runs here, which is what the user is standing in. */
  root: string;
  /** The repository's main checkout — the project the worktrees belong to, and the name
   *  the header and the composer show for a worktree. */
  projectRoot: string;
  isGit: boolean;
  branches: string[];
  remoteBranches: string[];
  worktrees: WorktreeEntry[];
  loaded: boolean;
}

/** Which page of the DOM menu is showing. */
export type ProjectMenuView = "actions" | "branches" | "worktrees" | "new-worktree";

/**
 * Rows in the branch page's loading shape. Eight is what the list shows once the
 * branches arrive in a normal window, so the menu is born at the height it keeps.
 */
const BRANCH_SKELETON_ROWS = 8;
/**
 * How long the panel stays invisible while a branch list is in flight before it
 * shows the loading shape. The fetch lands in tens of milliseconds, and painting
 * a shape the real list resizes is the flash; a slow fetch gets the shape, at the
 * height the list settles at.
 */
/** Exported so a test can assert the reveal is timed in code (a CSS animation a
 *  reduced-motion rule cancels would strand the panel invisible). */
export const MENU_SKELETON_REVEAL_MS = 120;
/**
 * The same reveal, deferred, for a panel whose owner asked for one rectangle
 * (`deferLoadingShape`): a phone's branch panel is measured for its width only once the list
 * has arrived, so a shape shown at 120ms is a narrow box the real list widens, and a list
 * shorter than the shape lifts the panel off the spot it was placed in — the report "it opens
 * smaller, then bigger, then moves down". The fetch lands in tens of milliseconds, so on a
 * phone the panel stays hidden through it and paints once, at its settled box. A fetch that
 * really stalls still gets the shape, just at this later beat.
 */
export const MENU_SKELETON_REVEAL_MS_DEFERRED = 500;
/** Below this many branches, reading the list is faster than typing in a box. */
const BRANCH_FILTER_THRESHOLD = 6;
/** One tree level's indent, the same number the rows step in by (the `--branch-depth` the row
 *  buttons carry and `.sidebar-project-context-menu-row--tree > button` apply). */
const TREE_INDENT_PX = 14;
/** A tree row's chevron and its gaps: the slot a name sits behind once it is inside a folder.
 *  Confirmed against the rows in a browser — a bare name's text starts 28px into its row, the
 *  same name one folder deep starts 54px in: 28 + this slot + one 14px indent. */
const TREE_CHEVRON_PX = 12;
/** Where a row's text starts: the button's padding, the branch glyph and its gap. */
const BARE_TEXT_LEFT_PX = 28;
/** The right side of a branch row: the icon column, plus the row's own padding. Every branch row
 *  carries the column, folded or open, so it belongs to the label's price. One icon (the worktree)
 *  is priced in the 42; the removal the composer's chip puts beside it costs `BRANCH_ACTION_PX`
 *  more, and a panel that did not pay for it paints long branch names under the trash. */
const BRANCH_ROW_RIGHT_PX = 42;
/** One icon of the column: `.sidebar-project-context-menu-branch-action` is `flex: 0 0 26px`. */
const BRANCH_ACTION_PX = 26;
/** A shut group's row spends its right side on the count tag: the gap to it, the tag's padding
 *  and its inset. The tag's own text is measured (see the panel's width effect). */
const GROUP_COUNT_SLOT_PX = 20;
/**
 * The dot a remote branch wears in front of its name (`flex: 0 0 6px`) and the gap the row puts
 * between its parts (6px). Unpriced, a remote name exactly as long as the panel wrapped inside its
 * row while the same length of local name read on one line.
 */
const BRANCH_REMOTE_DOT_PX = 12;

/** The 2D context and the face measurement live in `lib/text-measure.ts`: the widths are text
 *  metrics, not layout, so the branch list, the count tags and the composer's project list all
 *  price a string the same way. */
/** The fold state the width sizer asks the tree for: every group open, so the sizer sees
 *  every label the list can show. An empty set is that state. */
const ALL_GROUPS_OPEN: ReadonlySet<string> = new Set();

/**
 * The branch list narrowed by the filter box: a case-insensitive substring of the
 * branch name, across local and remote rows alike. A blank query keeps the list as
 * the server sent it (the order the user reads from the top: current branch first).
 */
export function filterBranchRows<T extends { name: string }>(rows: T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return rows;
  return rows.filter((row) => row.name.toLowerCase().includes(needle));
}

/** A pending worktree removal; `force` once git said it needs --force.
 *
 *  `branch` is the branch the asked-for checkout stands on, carried from the row that
 *  asked. The composer's branch picker removes the pair (the checkout and the branch
 *  under it) because the reader pointed at one row and one row is one thing; a caller
 *  that only takes the checkout (the Worktrees page) asks with no branch and git keeps it. */
export interface WorktreeRemoval {
  path: string;
  force: boolean;
  branch?: string | null;
}

type Translate = (key: string, params?: TranslationParams) => string;

/** The answer must belong to the checkout that was asked about — a stale response
 *  for another project must not paint this menu. A linked worktree answers with the
 *  repository's main root, so the check is "the cwd is that root, or one of the
 *  worktrees it lists". The old `data.projectRoot === cwd` rejected every worktree,
 *  and a repository with a dozen branches read as "No other branches".
 *
 *  The path compare is the trailing slash, and one more signal settles the rest: the
 *  server resolved the cwd through realpath and named the checkout it landed on
 *  (`currentWorktreePath`), so an aliased folder (`/tmp/x` for `/private/tmp/x`, a pick
 *  the OS hands back in another spelling) is recognised as the folder git named instead of
 *  throwing the whole answer away — which read as an empty picker over a full repository. */
export function branchMenuAnswerBelongs(
  projectRoot: string | null | undefined,
  cwd: string,
  worktrees: readonly { path: string }[],
  currentWorktreePath: string | null,
): boolean {
  if (!projectRoot) return false;
  const strip = (path: string) => path.replace(/\/+$/, "");
  const asked = strip(cwd);
  if (strip(projectRoot) === asked) return true;
  if (worktrees.some((entry) => strip(entry.path) === asked)) return true;
  return Boolean(currentWorktreePath);
}

/** A project's local and remote branches plus its worktrees; empty when the read fails. */
export async function fetchProjectBranchMenu(cwd: string): Promise<ProjectBranchMenuState> {
  try {
    const res = await fetch(`/api/worktrees?cwd=${encodeURIComponent(cwd)}&branches=1`);
    const data = await res.json().catch(() => ({})) as {
      projectRoot?: string;
      isGit?: boolean;
      branches?: string[];
      remoteBranches?: string[];
      worktrees?: WorktreeEntry[];
      currentWorktreePath?: string | null;
    };
    const worktrees = Array.isArray(data.worktrees) ? data.worktrees : [];
    const belongs = branchMenuAnswerBelongs(
      data.projectRoot, cwd, worktrees, data.currentWorktreePath ?? null,
    );
    if (!res.ok || !belongs) throw new Error(`HTTP ${res.status}`);
    return {
      root: cwd,
      projectRoot: data.projectRoot as string,
      isGit: data.isGit === true,
      branches: Array.isArray(data.branches) ? data.branches : [],
      remoteBranches: Array.isArray(data.remoteBranches) ? data.remoteBranches : [],
      worktrees,
      loaded: true,
    };
  } catch {
    return {
      root: cwd, projectRoot: cwd, isGit: false, branches: [], remoteBranches: [], worktrees: [], loaded: true,
    };
  }
}

async function readError(res: Response): Promise<{ error?: string; dirty?: boolean; [key: string]: unknown }> {
  return await res.json().catch(() => ({})) as { error?: string; dirty?: boolean };
}

/** `git fetch --prune`, then the fresh branch lists. Throws with git's message on failure. */
export async function fetchRemoteBranches(projectRoot: string): Promise<{ branches: string[]; remoteBranches: string[] }> {
  const res = await fetch("/api/worktrees/fetch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: projectRoot }),
  });
  const data = await readError(res) as { error?: string; branches?: unknown; remoteBranches?: unknown };
  if (!res.ok || data.error) throw new Error(data.error ?? `HTTP ${res.status}`);
  return {
    branches: Array.isArray(data.branches) ? data.branches as string[] : [],
    remoteBranches: Array.isArray(data.remoteBranches) ? data.remoteBranches as string[] : [],
  };
}

/** `git worktree add` for an existing or new branch, from `baseBranch` when the
 *  branch is new. Throws with git's message on failure. */
export async function createProjectWorktree(projectRoot: string, branch: string, baseBranch?: string): Promise<{ path: string; branch: string }> {
  const res = await fetch("/api/worktrees", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: projectRoot, branch, ...(baseBranch ? { baseBranch } : {}) }),
  });
  const data = await readError(res) as { error?: string; path?: string; branch?: string };
  if (!res.ok || data.error || !data.path) throw new Error(data.error ?? `HTTP ${res.status}`);
  return { path: data.path, branch: data.branch ?? branch };
}

/**
 * Removes a worktree checkout (the branch is kept). Resolves `"needs-force"`
 * when git refuses because the checkout is dirty or has submodules, so the
 * caller can ask again before forcing.
 */
/** What a removal call answered.
 *  - `"needs-force"` is git's dirty refusal (changes, submodules): the caller asks the row
 *    to confirm the force — the row's icon becomes the question mark — and nothing goes.
 *  - `trashError` is the checkout gone from git with its folder still on disk, and
 *    `pruneError` that git's own record of the checkout outlived it. Both are said in the
 *    panel; the removal is not undone and git is never asked again for a worktree it has
 *    already deregistered. */
export interface WorktreeRemovalResult {
  outcome: "removed" | "needs-force";
  trashError: string | null;
  pruneError: string | null;
}

export async function removeProjectWorktree(projectRoot: string, path: string, force: boolean): Promise<WorktreeRemovalResult> {
  const res = await fetch("/api/worktrees", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: projectRoot, path, force }),
  });
  const data = await readError(res);
  if (res.ok) {
    // The new-session page must stop remembering a checkout that no longer
    // exists: the project's "+" opens where a folder is.
    forgetNewSessionWorktreePath(path);
    return {
      outcome: "removed",
      trashError: typeof data.trashError === "string" ? data.trashError : null,
      pruneError: typeof data.pruneError === "string" ? data.pruneError : null,
    };
  }
  if (data.dirty && !force) return { outcome: "needs-force", trashError: null, pruneError: null };
  throw new Error(data.error ?? `HTTP ${res.status}`);
}

/**
 * Deletes one local branch (`git branch -d`, and `-D` when `force`).
 *
 * This is the half of a branch row's removal that `git worktree remove` cannot do: the
 * worktree command deregisters the checkout and leaves the name it was on, so a row that
 * was asked to go stays in the list with a plain branch glyph. The Git panel's bulk delete
 * already treats the checkout and its branch as one thing; the branch picker does the same.
 *
 * `force` is git's flag, not the app's licence: the row's question-mark press is the force,
 * so an unmerged branch is refused (`-d`), the sentence is shown, and the branch stays.
 * The route answers `{ ok: false, error: { code, message } }`, so the message is pulled out
 * of that object rather than stringified whole.
 */
export async function deleteProjectBranch(projectRoot: string, branch: string, force: boolean): Promise<void> {
  const res = await fetch("/api/git/execute", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: projectRoot, command: "deleteBranch", params: { branch, force } }),
  });
  if (res.ok) return;
  const data = await res.json().catch(() => ({})) as { error?: unknown };
  const failure = data.error;
  const sentence = typeof failure === "string"
    ? failure
    : failure && typeof failure === "object" && typeof (failure as { message?: unknown }).message === "string"
      ? (failure as { message: string }).message
      : null;
  throw new Error(sentence ?? `HTTP ${res.status}`);
}

/** The checkout a project's menu treats as current: the selected worktree, else the main one. */
export function currentCheckout(worktrees: WorktreeEntry[], selectedCwd: string | null): WorktreeEntry | undefined {
  return worktrees.find((w) => w.path === selectedCwd) ?? worktrees.find((w) => w.isMain);
}

function worktreeLabel(worktree: WorktreeEntry): string {
  return worktree.branch ?? worktree.path;
}

/** Desktop shell: the branch list as a native popup, led by "Fetch from remote"
 *  and (for the composer's chip) by "Worktrees…", which opens the worktree list
 *  at the same point. */
export async function showNativeProjectBranchMenu({
  projectRoot, at, selectedCwd, switchingBranch, t, onSwitch, onFetch, onWorktrees,
}: {
  projectRoot: string;
  at: NativeMenuPoint;
  selectedCwd: string | null;
  switchingBranch: string | null;
  t: Translate;
  onSwitch: (projectRoot: string, branch: string, loaded: ProjectBranchMenuState) => void;
  onFetch: (projectRoot: string) => void;
  onWorktrees?: (projectRoot: string, at: NativeMenuPoint, loaded: ProjectBranchMenuState) => void;
}) {
  const data = await fetchProjectBranchMenu(projectRoot);
  const checkout = currentCheckout(data.worktrees, selectedCwd);
  // The same order the DOM list gives: the branch this checkout is on, then the
  // branches that have a folder of their own, then the rest. A native popup has no
  // glyphs, so the folder is a word on the row.
  const rows = buildBranchRows({
    branches: data.branches,
    remoteBranches: data.remoteBranches,
    worktrees: data.worktrees,
    checkoutPath: checkout?.path ?? null,
  });
  const fetchEntry: NativeMenuEntry[] = data.isGit
    ? [{ label: t("sidebar.fetchBranches"), onSelect: () => onFetch(projectRoot) }, { kind: "separator" }]
    : [];
  const worktreesEntry: NativeMenuEntry[] = data.isGit && onWorktrees
    ? [{ label: t("sidebar.worktrees"), onSelect: () => onWorktrees(projectRoot, at, data) }, { kind: "separator" }]
    : [];
  await showNativeMenu(
    [
      ...fetchEntry,
      ...worktreesEntry,
      ...(rows.length === 0
        ? [{ label: t("sidebar.noOtherBranches"), disabled: true }]
        : rows.map((row) => {
            const tag = row.kind === "worktree"
              ? "worktree"
              : row.remote && !row.holderPath
                ? t("sidebar.remoteBranchTag")
                : "";
            return {
              label: tag ? `${row.name}  ·  ${tag}` : row.name,
              checked: row.kind === "current",
              disabled: switchingBranch !== null,
              onSelect: () => onSwitch(projectRoot, row.name, data),
            };
          })),
    ],
    at,
  );
}

/**
 * Desktop shell: the worktree list as a native popup. Picking a worktree
 * switches to it; "New worktree…" and "Remove worktree" open the DOM menu at
 * the same point, because a native menu can neither take a branch name nor
 * show the confirmation.
 */
export async function showNativeProjectWorktreeMenu({
  projectRoot, at, selectedCwd, t, onSelect, onNew, onRemove,
}: {
  projectRoot: string;
  at: NativeMenuPoint;
  selectedCwd: string | null;
  t: Translate;
  onSelect: (path: string) => void;
  onNew: (projectRoot: string, at: NativeMenuPoint, loaded: ProjectBranchMenuState) => void;
  onRemove: (projectRoot: string, path: string, at: NativeMenuPoint, loaded: ProjectBranchMenuState) => void;
}) {
  const data = await fetchProjectBranchMenu(projectRoot);
  if (!data.isGit) {
    await showNativeMenu([{ label: t("sidebar.worktreesNeedGit"), disabled: true }], at);
    return;
  }
  const checkout = currentCheckout(data.worktrees, selectedCwd);
  const removable = data.worktrees.filter((w) => !w.isMain);
  await showNativeMenu(
    [
      ...data.worktrees.map((worktree) => ({
        label: worktree.isMain ? `${worktreeLabel(worktree)}  ·  ${t("sidebar.main")}` : worktreeLabel(worktree),
        checked: checkout?.path === worktree.path,
        onSelect: () => onSelect(worktree.path),
      })),
      { kind: "separator" },
      { label: t("sidebar.newWorktree"), onSelect: () => onNew(projectRoot, at, data) },
      ...(removable.length > 0
        ? [{
            kind: "submenu" as const,
            label: t("sidebar.removeWorktree"),
            items: removable.map((worktree) => ({
              label: worktreeLabel(worktree),
              onSelect: () => onRemove(projectRoot, worktree.path, at, data),
            })),
          }]
        : []),
    ],
    at,
  );
}

interface ProjectContextMenuProps {
  menuRef: RefObject<HTMLDivElement | null>;
  projectRoot: string;
  pos: { top: number; left: number };
  /** The "…" button the menu belongs to. The menu flips above it when the
   *  space below is too small for its measured height. */
  anchor: MenuAnchor | null;
  view?: ProjectMenuView;
  /** The branch and worktree pages' data. A menu that shows only its actions
   *  page (the sidebar's "…") passes none of it, so these stay optional. */
  branchMenu?: ProjectBranchMenuState | null;
  branchLoading?: boolean;
  selectedCwd?: string | null;
  switchingBranch?: string | null;
  fetching?: boolean;
  worktreeBusy?: boolean;
  worktreeError?: string | null;
  confirmRemove?: WorktreeRemoval | null;
  newBranch?: string;
  canReveal: boolean;
  revealLabel: string;
  projectRevealError: string | null;
  t: Translate;
  onShowNewWorktree?: () => void;
  onOpenTerminal?: () => void;
  onReveal: () => void;
  /** The project sits in the Archive group: the menu is Restore + Reveal. */
  archived?: boolean;
  onArchive: () => void;
  onRestore: () => void;
  /** S2: the project sits above the others while pinned. */
  pinned?: boolean;
  onTogglePin?: () => void;
  /** S6: deletes every session of the project that is not running; null hides it (none to delete). */
  deleteSessionsCount?: number;
  onDeleteSessions?: () => void;
  onSwitchBranch?: (branch: string) => void;
  /** The composer's branch chip: two buttons after every branch name — check it
   *  out, or make a worktree from it. Their absence keeps the plain row the
   *  sidebar's own branch page always had. */
  onCreateWorktreeFromBranch?: (branch: string) => void;
  /** Set on the new-worktree page: the branch the new branch starts from. */
  worktreeBaseBranch?: string | null;
  onFetch?: () => void;
  onSelectWorktree?: (path: string) => void;
  onRequestRemove?: (path: string, branch: string | null) => void;
  onConfirmRemove?: (removal: WorktreeRemoval) => void;
  onNewBranchChange?: (value: string) => void;
  onCreateWorktree?: () => void;
  onClose?: () => void;
  /** The owner keeps the menu mounted for the length of the shared exit animation
   *  (hooks/usePopTransition.ts). `is-closing` plays it, and a closing menu never shows
   *  the loading skeleton: it animates the rows it was showing, not an empty panel. */
  closing?: boolean;
  /**
   * The lowest y the panel's top edge may sit at, asked of the panel itself (the shape of
   * the app's `getTopbarBoundary`). The composer's chip passes the conversation header: a
   * branch list whose leading rows are under the header is a list whose first branches nobody
   * can reach, and the room this produces is what shrinks the panel's cap.
   */
  topBoundary?: (element: HTMLElement) => number;
  /**
   * The widest the panel may be: the visible box of the surface it belongs to (the conversation
   * column), not the window. A menu portalled to `document.body` sits outside that column in the
   * DOM, so the column's edge is a number its owner measures and hands over.
   */
  maxWidth?: number | null;
  /**
   * The horizontal box the panel may sit in — the conversation column, asked of the control that
   * opened it. `maxWidth` caps the panel's box; this is the rail its placement is clamped to, so
   * a panel portalled to `document.body` never lands over the sidebar that clips it. Asked of the
   * panel every time the placement re-runs, so the clamp holds for the width the rows settle at.
   */
  horizontalBounds?: ((element: HTMLElement) => HorizontalBox | null) | null;
  /**
   * Force the side the panel sits on. A phone's composer chip is at the bottom of the screen, so
   * the room-based side picks "below" and the panel runs under the browser's chrome: the owner
   * says `"above"` and the list stays on the screen. Null lets placement choose (the desktop rule).
   */
  side?: MenuSide | null;
  /**
   * Pin an upward panel's top edge to the chrome above it (`topBoundary`) instead of to the control
   * that opened it. The phone's rule for a control at the bottom of the screen: the software
   * keyboard takes the band under the composer, so a panel anchored to the composer is a panel
   * whose field and its buttons sit under the keys, and its top travels every time the page changes
   * (a branch list, then the form that raises the keyboard). Pinned, it is a sheet under the
   * conversation header: one rectangle, and the keyboard never in it.
   */
  pinToTop?: boolean | null;
  /**
   * The width the panel is born at and never shrinks under. The branch list measures its own width
   * from its labels, which it can only do once the list has arrived: born pre-fetch, the panel is
   * its `min-width` (240px) and widens when the list lands — the report "a smaller width panel,
   * then a bigger one". The phone's owner hands over the width placement was asked for, so the
   * first frame is the wide panel.
   */
  minWidth?: number | null;
  /**
   * Keep the panel hidden for the whole branch fetch and reveal the loading shape only on a fetch
   * that truly stalls (`MENU_SKELETON_REVEAL_MS_DEFERRED`). Used with `minWidth` by a phone's chip:
   * the shape is a box the list resizes in both directions, so showing it is the two-stage paint.
   */
  deferLoadingShape?: boolean;
}

/** The menu itself; ProjectContextMenu portals it to the document body. */
export function ProjectContextMenuPanel({
  menuRef, projectRoot, pos, anchor, view = "actions", branchMenu = null, branchLoading = false, selectedCwd = null, switchingBranch = null,
  fetching = false, worktreeBusy = false, worktreeError = null, confirmRemove = null, newBranch = "",
  canReveal, revealLabel, projectRevealError, t,
  onShowNewWorktree = () => {}, onOpenTerminal, onReveal, archived = false, onArchive, onRestore,
  pinned = false, onTogglePin, deleteSessionsCount = 0, onDeleteSessions,
  onSwitchBranch = () => {}, onFetch = () => {}, onSelectWorktree = () => {}, onRequestRemove = () => {}, onConfirmRemove = () => {},
  onNewBranchChange = () => {}, onCreateWorktree = () => {}, onCreateWorktreeFromBranch, worktreeBaseBranch = null,
  onClose = () => {},
  closing = false,
  topBoundary,
  maxWidth = null,
  horizontalBounds = null,
  side = null,
  pinToTop = null,
  minWidth = null,
  deferLoadingShape = false,
}: ProjectContextMenuProps) {
  useMenuNavigation(view !== "new-worktree" && !confirmRemove, menuRef, onClose);

  // The panel scrollbar is the file list overlay scrollbar: no bar at rest, the thumb
  // painted only while a box moves, faded a beat after its last scroll. The one subtree
  // listener reveals every scroll box of the panel (the pages, and the panel itself on the
  // actions page) — hooks/useOverlayScrollbar.ts owns the timing, and the shared
  // overlay-scrollbar group in app/native-theme.css paints the thumb for the class.
  useOverlayScrollbars(menuRef);
  const data = branchMenu?.root === projectRoot ? branchMenu : null;
  // The checkout this folder is on, read as soon as the menu data is: the branch rows and the
  // panel's width both hang off it, and a row set built from a later binding is a row set that
  // does not exist yet when the render asks for it.
  const checkout = data ? currentCheckout(data.worktrees, selectedCwd) : undefined;
  const loaded = Boolean(data?.loaded);
  // The composer's chip opens the branch page before the list has arrived. The
  // panel is invisible for the first beat of that fetch (the `data-loading` rule
  // in app/native-theme.css), so the user sees one final rectangle instead of a
  // shape that jumps; see MENU_SKELETON_REVEAL_MS and hooks/useMenuPlacement.ts.
  const loadingShape = branchLoading && !loaded;
  // The menu is far taller than the row that opened it, so its real height is
  // measured after rendering: a row near the bottom of the window flips the menu
  // upward instead of letting it run off the screen. `growing` tells the hook the
  // list is in flight, so the panel is placed for the height it settles at.
  const placed = useMenuPlacement(anchor, menuRef, {
    growing: loadingShape,
    boundary: topBoundary,
    horizontalBounds: horizontalBounds ?? undefined,
    side: side ?? undefined,
    pinToTop: pinToTop ?? undefined,
  });
  const position = placed ?? pos;
  const [showLoadingShape, setShowLoadingShape] = useState(false);
  // Hidden only until the shape is shown: the shape is the panel's content on a
  // slow fetch, and hiding it would make the wait silent. A phone's chip (`deferLoadingShape`)
  // additionally stays hidden until the placement is **settled** — the pass placed from the panel's
  // measured box. Revealed on the cap-floor pass, the panel paints at the height its list has not
  // earned and the measured pass then moves it down: "a smaller width panel, then a bigger width
  // panel, then it would move slightly down".
  const hiddenPanel = (loadingShape && !showLoadingShape)
    || (deferLoadingShape && placed !== null && !placed.settled);
  /** Focus is owed the first time the panel is actually visible: focusing a hidden panel is a no-op. */
  const focusOnShowRef = useRef(false);
  useEffect(() => {
    if (!loadingShape) {
      setShowLoadingShape(false);
      return;
    }
    focusOnShowRef.current = true;
    const timer = window.setTimeout(
      () => setShowLoadingShape(true),
      deferLoadingShape ? MENU_SKELETON_REVEAL_MS_DEFERRED : MENU_SKELETON_REVEAL_MS,
    );
    return () => window.clearTimeout(timer);
  }, [loadingShape, deferLoadingShape]);
  useEffect(() => {
    if (!focusOnShowRef.current || hiddenPanel) return;
    focusOnShowRef.current = false;
    // Focusing an invisible element is a no-op, so useMenuNavigation's focus on
    // open lands nowhere. Hand focus to the first row as the panel shows.
    const panel = menuRef.current;
    const first = panel?.querySelector<HTMLElement>('button[role="menuitem"]:not(:disabled)');
    (first ?? panel)?.focus({ preventScroll: true });
  }, [focusOnShowRef, hiddenPanel, loadingShape, menuRef]);

  /**
   * The new-worktree form page slides in the way the task card's detail page does
   * (components/BackgroundTasksPanel.tsx), a short slide and a crossfade rather than the
   * worktree list's full-width push: the form's words are a short block at the top of a
   * tall page, and the full slide sliced them at the clip edge for the whole run. It is
   * mounted by the click that opens it, so it has no painted starting box to transition
   * from: the first frame carries `is-entering` (a short slide away, unlit, no
   * transition), the next frame drops the class, and the page's own transition carries it
   * in.
   */
  const [formEntered, setFormEntered] = useState(false);
  useEffect(() => {
    if (view !== "new-worktree") {
      setFormEntered(false);
      return;
    }
    const frame = window.requestAnimationFrame(() => setFormEntered(true));
    return () => window.cancelAnimationFrame(frame);
  }, [view]);

  /**
   * The worktrees page stays mounted while the form opens on top of it, so the page
   * behind the form can fade out with the list (the crossfade needs pages to fade); it
   * is dropped as the panel returns to the branch list. Opening the form straight from
   * the branch footer mounts no worktrees page.
   */
  const [worktreesMounted, setWorktreesMounted] = useState(view === "worktrees");
  useEffect(() => {
    if (view === "worktrees") setWorktreesMounted(true);
    else if (view === "branches" || view === "actions") setWorktreesMounted(false);
  }, [view]);

  /**
   * Every branch row the project has, built once for the render — the list on screen and the
   * width measurement below both read this, so neither can disagree about the row set.
   */
  const branchRows = useMemo(
    () => (data
      ? buildBranchRows({
        branches: data.branches,
        remoteBranches: data.remoteBranches,
        worktrees: data.worktrees,
        checkoutPath: checkout?.path ?? null,
      })
      : []),
    [data, checkout?.path],
  );

  /**
   * Every label the branch list can paint, with every group open, and the tree depth each
   * sits at. This is the row set the panel is measured against: the widest label may be
   * inside a folder that is shut, and the width has to have room for it already.
   */
  const sizerLabels = useMemo<Array<{ label: string; depth: number; tree: boolean; group: boolean; remote: boolean; countText: string | null }>>(() => {
    if (view !== "branches") return [];
    return flattenBranchTree(
      buildBranchTree(branchRows.filter((row) => row.kind === "branch")),
      ALL_GROUPS_OPEN,
      { expandAll: true },
    ).map((item) => item.type === "group"
      // A group's row is its prefix and, while it is shut, a count tag. The tag is not folded
      // into the label: it is the row's right side, priced separately (see the width effect),
      // so the same prefix costs the same whether the folder is open or shut.
      ? { label: item.group.prefix, depth: item.depth, tree: true, group: true, remote: false, countText: t("sidebar.branchGroupCount", { count: item.count }) }
      : { label: item.label, depth: item.depth, tree: item.depth > 0, group: false, remote: item.row.remote === true, countText: null });
  }, [view, branchRows, t]);

  /**
   * The panel's width, measured — not guessed.
   *
   * The menu is as wide as its longest row, and the row that sets it may be sitting inside a
   * folded folder: a prefix row reads `chore  4 branches`, its leaves read
   * `chore/some-long-branch-name`. So the width used to move — both edges, in one frame — the
   * moment a folder opened. Animating that is worse: animating a `max-content` box reflows
   * every row of a long list on every frame, and the placement re-measures as the box changes,
   * which reads as a jitter.
   *
   * So the panel is made wide enough for the widest label the list can ever paint. Each label is
   * measured in the rows' own mono face and priced with the row's own furniture — where the text
   * starts (28px, plus the chevron slot and the indent once it is inside a folder), what sits on
   * the row's right (the icon column, or a shut group's count tag), and the panel's padding and
   * border. The price is a function of the label, never of which rows happen to be on screen:
   * priced against the rows in view, the panel drifted with the fold state, and that drift is the
   * jump. Opening a folder then reveals a name the panel already had room for.
   *
   * No dependency list: the width depends on the rows on screen (the chrome is read from the
   * panel's own box) and on every label the list can show, and both are only knowable after
   * layout.
   */
  useLayoutEffect(() => {
    const panel = menuRef.current;
    const probe = measureRef.current;
    if (!panel) return;
    if (!probe) {
      // Not the branch list: the worktree pages size themselves by their rows. A var left
      // over from the branch page would pin their box to a number nobody measured.
      panel.style.removeProperty("--branch-menu-width");
      return;
    }
    if (sizerLabels.length === 0) return;
    const panelStyle = getComputedStyle(panel);
    const px = (value: string) => Number.parseFloat(value) || 0;
    const panelChrome = px(panelStyle.borderLeftWidth) + px(panelStyle.borderRightWidth)
      + px(panelStyle.paddingLeft) + px(panelStyle.paddingRight);
    // The probe wears the face the label will be painted in — the rows' mono at the rows' size,
    // or the count tag's UI face at the micro size — and the string is priced by text metrics, so
    // the price depends on the face and the string and on nothing else. Measuring it in the page
    // is not stable: the probe sits inside the panel, and the panel is a transformed element (it
    // scales in as the menu opens), so the same 37-character name measured 209px in one frame and
    // 212px in the next, and a panel that is 3px short of its own row is a panel that moves.
    const ctx = measureContext();
    let needed = 0;
    for (const item of sizerLabels) {
      // A branch name and a group's prefix are the same mono face; a count is the tag's face.
      const text = measureFace(ctx, probe, item.label);
      // A name inside a folder sits behind the chevron slot and one indent per level.
      const left = (item.tree ? BARE_TEXT_LEFT_PX + TREE_CHEVRON_PX : BARE_TEXT_LEFT_PX)
        + item.depth * TREE_INDENT_PX
        // A remote branch wears a dot in front of its name: the row's flex row pays for it, so the
        // width the panel settles at has to have paid for it too.
        + (item.remote ? BRANCH_REMOTE_DOT_PX : 0);
      // The icon column belongs to every branch row, folded or open. The count tag belongs to a
      // *group* row and only while it is shut — charging the tag to a leaf inside a folder left
      // every name 22px short of the row that shows it, and the names wrapped.
      // The removal icon is on every row of the composer's chip (greyed out where the branch has
      // no checkout), so the column is wider for the whole list, not for the rows that can remove.
      let right = BRANCH_ROW_RIGHT_PX + (onCreateWorktreeFromBranch ? BRANCH_ACTION_PX : 0);
      if (item.group) {
        probe.classList.add("sidebar-project-context-menu-measure--count");
        right = GROUP_COUNT_SLOT_PX + (item.countText ? measureFace(ctx, probe, item.countText) : 0);
        probe.classList.remove("sidebar-project-context-menu-measure--count");
      }
      needed = Math.max(needed, Math.ceil(text + left + right + panelChrome));
    }
    if (needed > 0) panel.style.setProperty("--branch-menu-width", `${needed}px`);
  });

  // The branch page's filter text. A menu opened on another page (or re-opened)
  // starts with an empty box: a leftover word would hide branches silently.
  const [branchFilter, setBranchFilter] = useState("");
  const lastViewRef = useRef(view);
  if (lastViewRef.current !== view) {
    // Leaving the branch page drops the filter: coming back must not show a list
    // quietly narrowed by a word typed a page ago.
    lastViewRef.current = view;
    setBranchFilter("");
  }
  const loadingHint = branchLoading && !loaded && (
    <div className="sidebar-project-context-menu-hint">…</div>
  );
  const errorHint = worktreeError && (
    <div className="sidebar-project-context-menu-hint sidebar-project-context-menu-error" role="alert">{worktreeError}</div>
  );
  /** The prefixes the user folded away on the branch page. `null` means *nobody has
   *  folded anything yet*, so the list is read at its default: every prefix folded
   *  except the chain the current branch lives in. The menu is unmounted when it
   *  closes, so a fold is a decision about the list that is open, and the first
   *  chevron press starts from the default, never from an empty set. */
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string> | null>(null);
  /** The default fold for the list currently on screen, kept for the first toggle —
   *  which lands in a render that has the rows but no state yet. */
  const defaultCollapsedRef = useRef<Set<string>>(new Set());
  /** The off-flow span the width is measured with. */
  const measureRef = useRef<HTMLSpanElement | null>(null);
  /** The branches page's own scroller: an error lands under the title row, so
   *  the page is taken back to the top to meet it — a list scrolled to a row
   *  near the bottom would otherwise keep the refusal out of view. */
  const branchesPageRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (worktreeError) branchesPageRef.current?.scrollTo({ top: 0 });
  }, [worktreeError]);
  const toggleBranchGroup = useCallback((prefix: string) => {
    setCollapsedGroups((current) => {
      const next = new Set(current ?? defaultCollapsedRef.current);
      if (next.has(prefix)) {
        next.delete(prefix);
      } else {
        next.add(prefix);
      }
      return next;
    });
  }, []);

  /** What a row's glyph promises, in the row's own words. */
  const branchTitle = (row: BranchRow) => {
    if (row.kind === "current") {
      // The row of the branch this folder is on says which folder it is in too: the
      // glyph is a worktree there, and the title has to say the same thing.
      return row.holderIsMain
        ? t("sidebar.currentBranchTitle", { branch: row.name })
        : t("sidebar.currentWorktreeBranchTitle", { branch: row.name });
    }
    if (row.holderPath) {
      return row.holderIsMain
        ? t("sidebar.mainCheckoutBranchTitle", { branch: row.name })
        : t("sidebar.branchInWorktreeTitle", { branch: row.name });
    }
    return row.remote
      ? t("sidebar.branchRemoteTitle")
      : t("sidebar.switchBranchTitle", { branch: row.name });
  };

  /** The glyph of a branch: the checkout glyph for the branch this linked worktree is
   *  on and for a branch a linked worktree holds, the project's folder for a branch the
   *  project's own folder holds (this checkout included), the branch glyph for every
   *  other name. The three are the same three glyphs the header and the composer's
   *  project chip use, and they answer the same question the chips do: what kind of
   *  folder is this. A branch carried into a worktree folder does not downgrade the
   *  folder — the user's `main-bak` in `auto-toc-worktrees/main-bak3-test-wt` is a
   *  worktree, and the current row says so. */
  const branchMark = (row: BranchRow) => (
    <span className={`sidebar-project-context-menu-branch-mark${row.kind === "branch" ? " is-plain" : ""}`}>
      {row.kind === "worktree" || (row.kind === "current" && !row.holderIsMain)
        ? <WorktreeIcon />
        : row.kind === "branch"
          ? <BranchIcon />
          : <ProjectFolderIcon />}
    </span>
  );

  /** The removal is one slot in four states, on the icon that asked — nothing ever pops
   *  out of the row, and no state changes a row's measure:
   *  1. the trash asks;
   *  2. the tick answers the ask (the same slot, `confirmRemove` names the path);
   *  3. a checkout with changes or submodules is what git's refusal answers with, and the
   *     slot becomes a question mark: this press is the force, and a force discards
   *     uncommitted files, so it is never reached in one press;
   *  4. the disc works, switched off, while git removes the checkout, its folder goes to
   *     the system Trash and git prunes the record — then the lists are re-read.
   *
   *  A branch row carries its `branch`, so the disc's work is the pair: the checkout goes
   *  first (git refuses `git branch -d` for a branch a standing checkout holds) and the
   *  branch goes after it, which is what takes the row out of the list. The Worktrees page
   *  names no branch and keeps it.
   *
   *  `baseClass` / `prefix` are the slot's own classes: the branch rows and the Worktrees
   *  page size their icons separately, and both get the same states. */
  const removalSlot = (slot: {
    path: string | null;
    /** The branch the row's checkout stands on, when the row names one. The composer's
     *  branch picker hands it to the removal so the branch goes with the checkout; a page
     *  that takes the checkout alone (the Worktrees page) passes none. */
    branch?: string | null;
    baseClass: string;
    prefix: string;
    idleTitle: string;
    armedTitle: string;
    forceTitle: string;
    removingTitle: string;
  }) => {
    const asking = slot.path !== null && confirmRemove?.path === slot.path;
    if (asking && worktreeBusy) {
      return (
        <button
          type="button"
          className={`${slot.baseClass} is-removing`}
          disabled
          aria-busy="true"
          title={slot.removingTitle}
          aria-label={slot.removingTitle}
        >
          <span className="sidebar-project-context-menu-branch-spinner" aria-hidden="true">↻</span>
        </button>
      );
    }
    if (asking && confirmRemove?.force) {
      return (
        <button
          type="button"
          className={`${slot.baseClass} ${slot.prefix}--force`}
          title={slot.forceTitle}
          aria-label={slot.forceTitle}
          onClick={() => {
            if (slot.path) onConfirmRemove({ path: slot.path, force: true, branch: slot.branch ?? null });
          }}
        >
          <QuestionIcon />
        </button>
      );
    }
    if (asking) {
      return (
        <button
          type="button"
          className={`${slot.baseClass} ${slot.prefix}--confirm`}
          title={slot.armedTitle}
          aria-label={slot.armedTitle}
          onClick={() => {
            if (slot.path) onConfirmRemove({ path: slot.path, force: false, branch: slot.branch ?? null });
          }}
        >
          <CheckIcon />
        </button>
      );
    }
    return (
      <button
        type="button"
        className={slot.baseClass}
        disabled={slot.path === null || worktreeBusy}
        title={slot.idleTitle}
        aria-label={slot.idleTitle}
        onClick={() => {
          if (slot.path) onRequestRemove(slot.path, slot.branch ?? null);
        }}
      >
        <WorktreeRemoveIcon />
      </button>
    );
  };

  /**
   * One branch of the list.
   *
   * The glyph says what the branch *is*, the name is the switch (check it out
   * here, or take the session to the folder that already holds it), and the row's
   * trailing icons are the two things only this row can do: take its worktree
   * checkout and the branch under it away, and start a new worktree off it.
   *
   * The branch list is a list of branches, and the row's trash is the one gesture that
   * takes a worktree-made branch away: it removes the checkout and the branch under it, so
   * the row the reader pressed leaves the list instead of staying behind as a name with no
   * folder. A branch the reader never gave a folder of its own has a greyed trash and stays
   * untouched.
   *
   * Both are on every row, so the trailing column is one column of fixed width and
   * every name starts at the same x. The removal is *greyed* rather than hidden
   * where the branch has no checkout of its own (`removableWorktreeForBranch`):
   * a row that carries no icon at all reads as a different kind of row, and the
   * list is a list of branches, not of checkouts. The worktree button is on every
   * row including the current branch and a branch a linked worktree holds: the form
   * it opens types a *new* branch and names this row's branch as its base, so
   * nothing collides with the checkout this branch already lives in.
   *
   * The removal is one slot in four states on the icon that asked — the trash, the tick,
   * the question mark, the disc — and never a dialog: see `removalSlot`. A row whose branch
   * has no checkout of its own has nothing to remove, so its slot is the greyed trash.
   * The Worktrees page (`view === "worktrees"`) carries the same four states on its own
   * slot. A row's name is still the way into the folder that already holds the branch.
   */
  const branchLine = (row: BranchRow, label: string, depth: number) => {
    const key = `${row.remote ? "remote:" : "local:"}${row.name}`;
    const removable = removableWorktreeForBranch(row);
    const button = (
      <button
        type="button"
        role="menuitem"
        aria-current={row.kind === "current" ? "true" : undefined}
        disabled={switchingBranch !== null}
        onClick={() => onSwitchBranch(row.name)}
        title={branchTitle(row)}
      >
        {branchMark(row)}
        {/* A remote branch is marked by a solid dot in front of its name, not by the
            word `remote` at the row's far edge: the word was a right-aligned box every
            row paid width for, and the row's tooltip keeps the sentence about what
            checking a remote name out does. */}
        {row.remote && <span className="sidebar-project-context-menu-branch-dot" aria-hidden="true" />}
        <span className="sidebar-project-context-menu-branch-name" data-branch={row.name}>{label}</span>
        {switchingBranch === row.name && <span className="sidebar-project-context-menu-branch-spinner" aria-hidden="true">↻</span>}
      </button>
    );
    const actions = (
      <span className="sidebar-project-context-menu-branch-actions">
        {/* The removal rides the same gate as the worktree button: the row's icons are the
            composer's chip, and the sidebar's plain branch list stays a list of names. */}
        {onCreateWorktreeFromBranch && removalSlot({
          path: removable,
          // The row's branch rides the removal: the trash on this row is the reader's way of
          // taking a worktree and the branch it was made from away in one gesture.
          branch: removable ? row.name : null,
          baseClass: "sidebar-project-context-menu-branch-action sidebar-project-context-menu-branch-action--remove",
          prefix: "sidebar-project-context-menu-branch-action--remove",
          idleTitle: removable
            ? t("sidebar.removeBranchWorktreeTitle", { branch: row.name })
            : t("sidebar.noBranchWorktreeTitle"),
          armedTitle: t("sidebar.confirmRemoveBranchWorktreeTitle", { branch: row.name }),
          forceTitle: t("sidebar.forceRemoveBranchWorktreeTitle", { branch: row.name }),
          removingTitle: t("sidebar.removingBranchWorktreeTitle", { branch: row.name }),
        })}
        {onCreateWorktreeFromBranch && (
          <button
            type="button"
            className="sidebar-project-context-menu-branch-action"
            disabled={worktreeBusy}
            title={t("sidebar.worktreeFromBranchTitle", { branch: row.name })}
            aria-label={t("sidebar.worktreeFromBranchTitle", { branch: row.name })}
            onClick={() => onCreateWorktreeFromBranch(row.name)}
          >
            <WorktreeIcon />
          </button>
        )}
      </span>
    );
    return (
      <div
        key={key}
        className={`sidebar-project-context-menu-row sidebar-project-context-menu-row--branch${depth > 0 ? " sidebar-project-context-menu-row--tree" : ""}`}
        style={{ "--branch-depth": depth } as CSSProperties}
      >
        {button}
        {actions}
      </div>
    );
  };

  /** A group of the tree: the arrow folds it, the folder glyph says the branches
   *  under it share this prefix, and a folded group says how many are hiding. */
  const branchGroupLine = (item: Extract<BranchListItem, { type: "group" }>) => {
    const expanded = !item.collapsed;
    const label = t(expanded ? "sidebar.branchGroupCollapse" : "sidebar.branchGroupExpand", { group: item.group.prefix });
    return (
      <button
        key={`group:${item.group.prefix}`}
        type="button"
        role="menuitem"
        aria-expanded={expanded}
        aria-label={label}
        title={label}
        className="sidebar-project-context-menu-branch-group"
        style={{ "--branch-depth": item.depth } as CSSProperties}
        onClick={() => toggleBranchGroup(item.group.prefix)}
      >
        <span className={`sidebar-project-context-menu-branch-chevron${expanded ? "" : " is-collapsed"}`} aria-hidden="true">
          <ChevronIcon />
        </span>
        <span className="sidebar-project-context-menu-branch-mark is-plain"><ProjectFolderIcon /></span>
        <span className="sidebar-project-context-menu-branch-name" data-group={item.group.prefix}>{item.label}</span>
        {!expanded && (
          <span className="sidebar-project-context-menu-branch-tag">{t("sidebar.branchGroupCount", { count: item.count })}</span>
        )}
      </button>
    );
  };

  let body;
  // The branch menu stacks its pages in one clipping box: the list it opens on, the
  // worktrees list, and the new-worktree form a row's create-worktree action opens. The
  // opened page slides in from the right and the list slides out to the left, the design
  // of the background task card's list/detail (components/BackgroundTasksPanel.tsx,
  // `.bg-tasks-pages`): each page is exactly the box, the list page is the box's content
  // and keeps the panel's height, and the opened page covers the box.
  let branchPages = false;
  let branchesBody: ReactNode = null;
  let worktreesBody: ReactNode = null;
  let formBody: ReactNode = null;
  if (archived) {
    body = (
      <>
        <button type="button" role="menuitem" onClick={onRestore}>
          {t("sidebar.restoreProject")}
        </button>
        {canReveal && (
          <button type="button" role="menuitem" onClick={onReveal}>
            {revealLabel}
          </button>
        )}
        {projectRevealError && (
          <div className="sidebar-project-context-menu-hint" role="alert">{projectRevealError}</div>
        )}
      </>
    );
  } else if (view === "actions") {
    // No branch/worktree entries: the composer's branch chip
    // (components/ComposerBranchMenu.tsx) is where a branch is switched and a
    // worktree is made, so this menu keeps only the project's folder actions.
    body = (
      <>
        {onOpenTerminal && (
          <button type="button" role="menuitem" onClick={onOpenTerminal}>
            {t("sidebar.openTerminalHere")}
          </button>
        )}
        {canReveal && (
          <button type="button" role="menuitem" onClick={onReveal}>
            {revealLabel}
          </button>
        )}
        {projectRevealError && (
          <div className="sidebar-project-context-menu-hint" role="alert">{projectRevealError}</div>
        )}
        {onTogglePin && (
          <button type="button" role="menuitem" onClick={onTogglePin}>
            {t(pinned ? "sidebar.unpinProject" : "sidebar.pinProject")}
          </button>
        )}
        <button type="button" role="menuitem" onClick={onArchive}>
          {t("sidebar.archiveProject")}
        </button>
        {onDeleteSessions && deleteSessionsCount > 0 && (
          <button type="button" role="menuitem" className="is-danger" onClick={onDeleteSessions}>
            {t("sidebar.deleteProjectSessions", { count: deleteSessionsCount })}
          </button>
        )}
      </>
    );
  } else {
    branchPages = true;
    const renderBranchesPage = () => {
    // The list a project can have: 4 branches, or ninety. The filter box is what
    // makes the long case usable, so it appears once the list is long enough to
    // need it (and the menu stays a plain list for a small repository).
    const allRows = branchRows;
    const needle = branchFilter.trim().toLowerCase();
    const visibleRows = filterBranchRows(allRows, branchFilter);
    // The three questions a scanned list answers, in the order they are asked:
    // *where am I* (the branch this folder is on), *which branches have a folder
    // of their own*, and only then the rest — grouped by the path each name
    // already carries, in a tree the user folds. Forty names turn into six folders.
    const topRows = visibleRows.filter((row) => row.kind !== "branch");
    // The list opens as folders. A repository with ninety branches opened as a wall of
    // names, and the row the reader is looking for was somewhere in it; the prefixes are
    // the navigation, so every group starts folded with its count, and the chain the
    // branch this checkout stands on lives in stays open (`defaultCollapsedGroups`, the
    // rule the Git panel's branch tree already uses). Bare names are untouched — they are
    // not under any folder.
    defaultCollapsedRef.current = defaultCollapsedGroups(allRows);
    const foldedGroups = collapsedGroups ?? defaultCollapsedRef.current;
    const treeItems = flattenBranchTree(
      buildBranchTree(visibleRows.filter((row) => row.kind === "branch")),
      foldedGroups,
      // A filter box is the narrowing the fold is standing in for: a search that
      // answers from inside a folded group is a dead end, so a query opens them all.
      { expandAll: needle.length > 0 },
    );
    // The labels the list can show are computed above, with the panel's width.
    return (
      <>
        {/* The page's title, and at its trailing edge the one action that is not a
            branch: `git fetch --prune`. It is a corner icon, not the list's first row —
            the row's text is the same fact in three languages, and the glyph plus its
            title says it in the space of one glyph, which leaves the list's first line
            to the first branch. The heading carries the slot from the loading shape on
            (the button appears when the read answers), so its height, and therefore the
            panel's placement, never changes under the user. */}
        <div className="sidebar-project-context-menu-heading sidebar-project-context-menu-heading--row">
          <span>{t("sidebar.switchBranch")}</span>
          {/* The filter sits in the page's title row at its trailing edge, beside the fetch
              glyph, with the page's name keeping the leading edge: it costs
              the list no row of its own, it is on screen before the first branch name is,
              and the title row is the one place this panel has spare width (the branch
              names set the panel's width; the label does not). One component draws this
              page for the composer's chip and for the sidebar's "…", so the layout is the
              same on every device — phone, tablet, desktop.
              The box's leftmost thing is a search glyph, set in from the box's own edge by
              the padding it carries on its left, top and bottom. The glyph replaces the
              words "Filter branches": the field's `aria-label` and `title` say what it is
              in every language, and a glyph is legible in the width a label needs three
              times over. The box carries no border: in a panel whose surface is one flat
              colour its colour is what makes it a box, and that colour is the chat
              composer's card — the box this app has already taught the user to type in. It
              is 80% of the row, because the row also carries the label and the fetch glyph,
              and it is the first thing to give way when the panel is narrow. */}
          {loaded && data?.isGit && allRows.length > BRANCH_FILTER_THRESHOLD && (
            <label className="sidebar-project-context-menu-filter">
              <span className="sidebar-project-context-menu-filter-icon" aria-hidden="true">
                {/* The app's own icon face: lucide's search, 24 grid, stroke in the
                    current ink, drawn here because this panel has no icon component of
                    its own and the glyph is two paths. */}
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z" />
                  <path d="m21 21-4.35-4.35" />
                </svg>
              </span>
              <input
                className="sidebar-project-context-menu-filter-input"
                type="text"
                value={branchFilter}
                aria-label={t("sidebar.filterBranches")}
                title={t("sidebar.filterBranchesTitle")}
                onChange={(event) => setBranchFilter(event.target.value)}
              />
            </label>
          )}
          {data?.isGit && (
            <button
              type="button"
              role="menuitem"
              className="sidebar-project-context-menu-fetch"
              disabled={fetching}
              onClick={onFetch}
              title={fetching ? t("sidebar.fetchingBranches") : t("sidebar.fetchBranchesTitle")}
              aria-label={fetching ? t("sidebar.fetchingBranches") : t("sidebar.fetchBranches")}
            >
              <span className={fetching ? "sidebar-project-context-menu-branch-spinner" : undefined} aria-hidden="true">↻</span>
            </button>
          )}
        </div>
        {/* A refused switch (dirty files git would overwrite, a branch that is
            gone) is read where the reader's eyes already are: under the title
            row, before the list. At the foot of a long list it sat below the
            fold, and the click read as nothing happening. */}
        {errorHint}
        {/* The branch list arrives a moment after the menu opens. Showing a short
            "…" line and growing into the list afterwards moves the menu (the
            placement is recomputed from the measured height) — the composer chip
            sits at the bottom of the window, so that growth flips it from below the
            composer to above it, which reads as a flash. The list's shape is here
            from the first paint instead, at the height it settles at. */}
        {!loaded && showLoadingShape && (
          <div className="sidebar-project-context-menu-branch-skeletons" aria-hidden="true">
            {Array.from({ length: BRANCH_SKELETON_ROWS }, (_, index) => (
              <div className="sidebar-project-context-menu-row sidebar-project-context-menu-row--branch" key={index}>
                <span className="sidebar-project-context-menu-branch-skeleton" />
              </div>
            ))}
          </div>
        )}
        {loaded && data && (
          <>
            {topRows.map((row) => branchLine(row, row.name, 0))}
            {treeItems.map((item) => item.type === "group"
              ? branchGroupLine(item)
              : branchLine(item.row, item.label, item.depth))}
            {data.branches.length === 0 && data.remoteBranches.length === 0 && (
              <div className="sidebar-project-context-menu-hint">{t("sidebar.noOtherBranches")}</div>
            )}
            {needle && visibleRows.length === 0 && (
              <div className="sidebar-project-context-menu-hint">{t("sidebar.noBranchMatches", { query: branchFilter.trim() })}</div>
            )}
            {/* The off-flow probe the width is measured with: one line of text, in the rows'
                mono face at the rows' size, that the layout effect fills with each label the
                list can show. Nothing about it is laid out in the panel. */}
            <span ref={measureRef} className="sidebar-project-context-menu-measure" aria-hidden="true" />
            {/* No "Worktrees…" row any more: every branch that has a folder of its
                own is in this list with the worktree glyph in front of it, its name
                opens that folder, and its row carries the removal the worktree page
                used to own. The desktop shell's right-click keeps its native
                "Worktrees…" popup. */}
          </>
        )}
      </>
    );
    };
    branchesBody = renderBranchesPage();

    if (view === "worktrees") {
      worktreesBody = (
      <>
        {/* No "Project actions" step back: the menu is closed by Escape, a click
            outside, or the row's own action. A page of a menu is not a screen. */}
        <div className="sidebar-project-context-menu-heading">{t("sidebar.switchWorktree")}</div>
        {loadingHint}
        {loaded && data && !data.isGit && (
          <div className="sidebar-project-context-menu-hint">{t("sidebar.worktreesNeedGit")}</div>
        )}
        {loaded && data?.isGit && (
          <>
            {data.worktrees.map((worktree) => {
              return (
                <div key={worktree.path} className="sidebar-project-context-menu-row">
                  <button
                    type="button"
                    role="menuitem"
                    title={worktree.path}
                    aria-current={checkout?.path === worktree.path ? "true" : undefined}
                    onClick={() => onSelectWorktree(worktree.path)}
                  >
                    <span className="sidebar-project-context-menu-label">{worktreeLabel(worktree)}</span>
                    {worktree.isMain && <span className="sidebar-project-context-menu-branch-tag">{t("sidebar.main")}</span>}
                  </button>
                  {/* The same four states as a branch row: the repository's own folder is the
                      greyed trash — it is never a checkout to take away — and the rest run
                      the trash, the tick, the question mark, the disc in one slot. */}
                  {removalSlot({
                    path: worktree.isMain ? null : worktree.path,
                    baseClass: "worktree-remove-button",
                    prefix: "worktree-remove-button",
                    idleTitle: worktree.isMain
                      ? t("sidebar.noBranchWorktreeTitle")
                      : t("sidebar.removeWorktreeTitle", { path: worktree.path }),
                    armedTitle: t("sidebar.confirmRemoveWorktreeRowTitle", { path: worktree.path }),
                    forceTitle: t("sidebar.forceRemoveWorktreeRowTitle"),
                    removingTitle: t("sidebar.removingWorktreeRowTitle", { path: worktree.path }),
                  })}
                </div>
              );
            })}
            <button
              type="button"
              role="menuitem"
              title={t("sidebar.createWorktreeTitle")}
              onClick={onShowNewWorktree}
            >
              {t("sidebar.newWorktree")}
            </button>
          </>
        )}
        {errorHint}
      </>
      );
    }

    if (view === "new-worktree") {
      const renderFormPage = () => {
    const branchOptions = data?.branches ?? [];
    const canCreate = !worktreeBusy && newBranch.trim().length > 0;
    // The folder git will create, read straight off the name being typed:
    // `<repo>-worktrees/<branch>` is the rule `lib/worktree.ts`'s addWorktree()
    // applies, and the form is where a person decides whether that is the folder
    // they want. `projectRoot` is the repository's main checkout, which is what the
    // menu's own read answers with (a linked worktree answers with the repository).
    const folder = worktreePathForBranch(data?.projectRoot ?? projectRoot, newBranch, worktreeDirNameForBranch);
    return (
      <>
        {/* No "Switch worktree" heading and no step back: the sentence below names
            the branch and the folder, which is the whole page, and Escape, Cancel or
            a click outside closes the menu the way every other menu in the app
            closes. A page of a menu is not a screen with its own back button. */}
        <div className="sidebar-project-context-menu-hint sidebar-project-context-menu-worktree-hint">
          <div className="sidebar-project-context-menu-worktree-sentence">
            {worktreeBaseBranch
              ? t("sidebar.newWorktreeFrom", { branch: worktreeBaseBranch })
              : t("sidebar.newWorktreeInto")}
          </div>
          {/* The folder gets the second row to itself. It is an absolute path (with
              the `…` that stands for the name not typed yet) and a folder one is being
              asked to create is not a thing to cut in half at the end of a sentence;
              `~` for the home folder is the shape every other path label in the app
              uses, and the whole path stays in the row's title. */}
          <div className="sidebar-project-context-menu-worktree-path" title={folder}>
            {shortenPath(folder)}
          </div>
        </div>
        <div className="sidebar-project-context-menu-form">
          <AppCombobox
            autoFocus
            // The form focuses this field so the name can be typed at once; that is not a
            // request to open a list. Asked, the field opened its suggestions of every branch
            // in the repository on top of the sentence, the folder row and Create — the popup
            // covered the form that had just opened. Typing, the arrows and a click open it.
            openOnAutoFocus={false}
            value={newBranch}
            options={branchOptions}
            placeholder={t("sidebar.branchName")}
            aria-label={t("sidebar.branchName")}
            onValueChange={onNewBranchChange}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                if (canCreate) onCreateWorktree();
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                onClose();
              }
            }}
          />
          <div className="sidebar-project-context-menu-confirm-actions">
            <button
              type="button"
              className="sidebar-project-context-menu-primary"
              disabled={!canCreate}
              onClick={onCreateWorktree}
            >
              {worktreeBusy ? t("sidebar.creating") : t("sidebar.create")}
            </button>
            <button type="button" onClick={onClose}>
              {t("sidebar.cancel")}
            </button>
          </div>
        </div>
        {errorHint}
      </>
    );
      };
      formBody = renderFormPage();
    }
  }

  return (
    <div
      ref={menuRef}
      className={`sidebar-project-context-menu native-popover app-menu${closing ? " is-closing" : ""}${view === "actions" ? "" : " sidebar-project-context-menu--wide"}${branchPages ? " sidebar-project-context-menu--pages" : ""}`}
      data-loading={hiddenPanel && !closing ? "true" : undefined}
      style={{
        top: position.top,
        left: position.left,
        // The panel's own cap, and the room the placement measured on the side it chose — the
        // shorter of the two, so a long branch list stays inside the visible box (under a
        // keyboard, under the header), where its rows can be scrolled to.
        maxHeight: placed
          ? `min(${MENU_MAX_HEIGHT_CSS}, ${Math.max(0, Math.floor(placed.maxHeight))}px)`
          : MENU_MAX_HEIGHT_CSS,
        ...(maxWidth ? { maxWidth } : null),
        ...(minWidth ? { minWidth } : null),
        // The pages box clips the slide inside the card, so the panel itself does not
        // scroll: each page scrolls its own rows. The boxless pages (the actions menu)
        // keep the panel's own scroll.
        ...(branchPages ? { overflow: "hidden" } : { overflowY: "auto" }),
      }}
      role="menu"
    >
      {branchPages ? (
        <div className="sidebar-project-context-menu-pages" data-page={view}>
          <div
            ref={branchesPageRef}
            className="sidebar-project-context-menu-page is-list"
            role="presentation"
            inert={view !== "branches"}
          >
            {branchesBody}
          </div>
          {worktreesMounted && (
            <div
              className="sidebar-project-context-menu-page is-worktrees"
              role="presentation"
              inert={view !== "worktrees"}
            >
              {worktreesBody}
            </div>
          )}
          {view === "new-worktree" && (
            <div
              className={`sidebar-project-context-menu-page is-form${formEntered ? "" : " is-entering"}`}
              role="presentation"
            >
              {formBody}
            </div>
          )}
        </div>
      ) : body}
    </div>
  );
}

export function ProjectContextMenu(props: ProjectContextMenuProps) {
  return createPortal(<ProjectContextMenuPanel {...props} />, document.body);
}
