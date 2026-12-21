"use client";

// Fork-owned: the branch chip in the composer's control row, right behind the
// project chip (components/ComposerProjectChip.tsx) and only on a new-session
// composer — the moment where "which branch do I work on, and in which folder"
// is still an open question.
//
// It renders the project menu's own pages (components/ProjectContextMenu.tsx)
// and drives them through hooks/useProjectWorktreeActions.ts, so the branch
// list, the "Fetch from remote" row, the worktree list and the new-worktree
// form are the same code the sidebar's "…" menu has always used. The chip adds
// the row's two buttons: the trash takes the row's worktree checkout away with
// `git worktree remove` and takes the branch under it with (`git branch -d`), and the
// strip it raises in the row asks again for a force
// when the checkout has uncommitted changes — nothing is discarded on the first
// press, and git's own merge guard stays on the branch; the worktree icon opens the new-worktree form for that
// branch — the branch it starts from and the folder it lands in are named in the
// form before anything is created — and the row's name is the switch: it checks
// that branch out in this checkout, or, when a worktree already holds it, takes
// the session to that worktree. A worktree made from a branch lives in
// `<repo>-worktrees/<branch>` and moves this new session into that folder,
// leaving the checkout the composer was opened from on its own branch.
//
// A click opens the app's menu, not the OS popup: the row carries buttons, and
// a long branch list is narrowable from its filter box. The desktop shell keeps
// the native popup on right-click. The label carries a small up arrow
// (components/PickerChevronIcon.tsx): the chip is flat text and wears no plate, so the arrow
// beside the name is what says the name opens a list, and it points the way the list opens — up.
//
// ChatInput (upstream-owned) mounts this and nothing else: the branch name, the
// git calls and the menu state all live here.

import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useProjectBranch } from "@/hooks/useProjectBranch";
import { useProjectWorktreeActions } from "@/hooks/useProjectWorktreeActions";
import { usePopTransition } from "@/hooks/usePopTransition";
import { canUseNativeMenu, menuPointBelow, type NativeMenuPoint } from "@/lib/desktop-menu";
import {
  MENU_GAP,
  MENU_MARGIN,
  MENU_MAX_HEIGHT_PX,
  menuExpectedHeight,
  menuRoomOnSide,
  placeMenuWithinViewport,
  visibleViewportBox,
  type MenuSide,
} from "@/lib/menu-placement";
import {
  getTopbarBoundary,
  portalledMenuBounds,
} from "@/lib/composer-panel-placement";
import {
  fetchProjectBranchMenu,
  ProjectContextMenu,
  showNativeProjectBranchMenu,
  showNativeProjectWorktreeMenu,
  type ProjectBranchMenuState,
  type ProjectMenuView,
} from "./ProjectContextMenu";
import { BranchIcon } from "./GitIcons";
import { PickerChevronIcon } from "./PickerChevronIcon";

const BRANCHES_VIEW: ProjectMenuView = "branches";
const WORKTREES_VIEW: ProjectMenuView = "worktrees";
const NEW_WORKTREE_VIEW: ProjectMenuView = "new-worktree";
/** The width the panel falls back to when the conversation column measures as nothing. */
const MENU_WIDTH = 240;
/**
 * The widest the panel's own rows can make it: the number `.sidebar-project-context-menu--wide`
 * caps it at (`max-width: min(420px, calc(100vw - 16px))`). The panel is never this wide because a
 * menu wants to be — its width is what its longest branch name measures (`--branch-menu-width`,
 * set by the panel's own layout effect). This is the widest that measurement can produce, so it is
 * the frame placement is asked for: on a phone the panel is not the desktop's fixed box, it is as
 * wide as its branch names and no wider than the screen, so a name like
 * `test-merge/test-merge-pi-desk-main` reads on one line instead of three. Placement asked for a
 * narrower frame lands the panel where the panel it settles at does not fit, and a measured width
 * wider than the frame pushes an edge off the screen.
 */
const PANEL_MAX_CONTENT_WIDTH_PX = 420;
/**
 * The height to place the menu for: the cap the panel carries, narrowed to the room the
 * menu has above (or below) its chip — the panel's cap, the visible box, and the conversation
 * header, all three, not the window alone.
 *
 * `hooks/useMenuPlacement.ts` starts from the same numbers, and `ProjectContextMenuPanel`
 * sizes itself by the same pair (`MENU_MAX_HEIGHT_CSS` and the room the placement measured),
 * so the first paint, the measured placement, and the panel's own cap all agree. Placed from
 * anything bigger, the panel lands on a side and at a top the branch list does not fit, and
 * jumps when it arrives — and on a phone, where the visible box is the screen above the
 * keyboard and not `window.innerHeight`, a 420px placement is a panel half of which is under
 * the keyboard: "the panel pops out outside of the window". Placed from anything smaller, the
 * panel is a sliver that scrolls.
 */
function menuExpectedHeightForViewport(): number {
  return typeof window === "undefined" ? MENU_MAX_HEIGHT_PX : menuExpectedHeight(visibleViewportBox().height);
}

interface ComposerBranchChipProps {
  /** The composer's project folder — a new session starts in this checkout. */
  cwd: string;
  /** The chip's width cap, like the project chip's; the branch name ellipsizes. */
  maxWidth?: number;
  /** A branch was checked out in `cwd`; the owner refreshes what reads the branch. */
  onBranchSwitched?: (branch: string) => void;
  /** A worktree was created from a branch; the new session moves to `path`. */
  onWorktreeCreated?: (path: string, branch: string) => void;
  /** An existing worktree was picked; the new session works there. */
  onWorktreeSelected?: (path: string) => void;
  /** A worktree checkout was removed. `fallbackRoot` is the project's main
   *  checkout when the composer was sitting in the folder that went away. */
  onWorktreeRemoved?: (path: string, fallbackRoot: string | null) => void;
}

export function ComposerBranchChip({
  cwd, maxWidth = 150, onBranchSwitched, onWorktreeCreated, onWorktreeSelected, onWorktreeRemoved,
}: ComposerBranchChipProps) {
  const { t } = useI18n();
  const branch = useProjectBranch(cwd);
  // A phone's screen has no room under the composer, and its column is the screen. The chip reads
  // the same breakpoint the app's phone layout uses, so the panel's side and width answer the device.
  const isMobile = useIsMobile();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  /** A native popup closed when it was picked; the DOM menu that takes over
   *  (a branch name to type, a removal to confirm, git's answer) lands here. */
  const nativeAtRef = useRef<NativeMenuPoint | null>(null);
  const [open, setOpen] = useState(false);
  // The branch panel is the project menu's own page, mounted on the click that opens it.
  // Held for the shared exit animation (hooks/usePopTransition.ts), it leaves the way it
  // came; `pos` and `anchor` are never cleared, so the closing panel sits where it was.
  const pop = usePopTransition(open);
  const [view, setView] = useState<ProjectMenuView>(BRANCHES_VIEW);
  const [menu, setMenu] = useState<ProjectBranchMenuState | null>(null);
  const [loading, setLoading] = useState(false);
  const [baseBranch, setBaseBranch] = useState<string | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  /** The widest the panel may be: the conversation column's visible box. */
  const [panelWidth, setPanelWidth] = useState<number | null>(null);
  /**
   * The width the phone's panel is born at (the width placement was asked for), so the measured
   * label width can only widen it from there, never open it as a narrower box first. Desktop leaves
   * it null and the panel keeps its own measured width alone.
   */
  const [panelMinWidth, setPanelMinWidth] = useState<number | null>(null);
  const [anchor, setAnchor] = useState<{ top: number; bottom: number; right: number } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setMenu(await fetchProjectBranchMenu(cwd));
    } finally {
      setLoading(false);
    }
  }, [cwd]);

  /**
   * Closes the menu. `view` and `baseBranch` are **not** reset here: `usePopTransition`
   * keeps the panel mounted for the 120ms exit, and a close that flips the view back to
   * the branch list repaints the fading panel as the list — pressing Cancel in the
   * new-worktree form showed the whole branch list flash once on the way out. Like `pos`
   * and `anchor`, the closing panel keeps the page it was on and sits where it was.
   * The hygiene the old reset provided is held at the open instead: every open path
   * (`openChipMenu`/`openMenu`, `openMenuAt`, `openWorktreeForm`, the native menu's `onNew`)
   * sets `view` and `baseBranch` before the panel mounts.
   */
  const close = useCallback(() => {
    setOpen(false);
    nativeAtRef.current = null;
  }, []);

  /**
   * The horizontal box the panel may sit in: the conversation column, asked of the chip that
   * opened it. The panel is portalled to `document.body`, so its own ancestry says nothing about
   * the column, and a placement asked only of the window parks a branch list over the sidebar.
   * Stable identity: `useMenuPlacement` re-runs its placement whenever this function changes.
   */
  const panelHorizontalBounds = useCallback(() => portalledMenuBounds(buttonRef.current), []);

  /** Opens the DOM menu under the chip. */
  const openMenu = useCallback((next: ProjectMenuView = BRANCHES_VIEW) => {
    const button = buttonRef.current;
    const rect = button?.getBoundingClientRect();
    if (rect && button) {
      // Place for the size the menu ends at, not the size it is born at: the
      // composer is at the bottom of the window, and a menu placed below the
      // loading shape flips above when the branch list arrives. That flip is the
      // flash the user saw, so the first paint already sits above.
      //
      // The box is the visible viewport (a phone's keyboard is part of the screen the menu
      // cannot be under) narrowed by the conversation header and the conversation column: the
      // menu is portalled to `document.body`, so nothing in its own ancestry tells it where the
      // column ends and the numbers are asked of the chip it belongs to.
      const box = visibleViewportBox();
      const topLimit = getTopbarBoundary(button);
      const bounds = portalledMenuBounds(button) ?? { left: box.left, right: box.left + box.width };
      // On a phone the panel keeps its own width: the branch names the list measures, capped by
      // the screen (the panel's `--wide` rule). Placement is asked for the widest that rule can
      // produce, and the inline `maxWidth` is not written, so a long branch name reads on one line
      // instead of wrapping into three inside a guessed box.
      //
      // On a desktop the cap on that measurement is the conversation column's box, not a number
      // the menu carries. The old 240px cap wrapped a long branch name into three lines inside a
      // column that had room for the whole name, and ellipsized a project name into "…"; a cap
      // taken from the window let the panel reach over the sidebar, which clips it and paints
      // above it. The column is the surface the reader is looking at, so it is the widest the
      // panel may be — and the rail the placement is clamped to (the `panelHorizontalBounds`
      // handed to the panel, which is portalled outside the column in the DOM).
      const columnWidth = Math.floor(bounds.right - bounds.left);
      const panelMaxWidth = columnWidth > 0 ? columnWidth : MENU_WIDTH;
      const width = isMobile
        ? Math.min(PANEL_MAX_CONTENT_WIDTH_PX, Math.max(0, box.width - 2 * MENU_MARGIN))
        : Math.min(PANEL_MAX_CONTENT_WIDTH_PX, panelMaxWidth);
      // The composer sits at the bottom of a phone's screen: below its chip is the browser's own
      // chrome, and the panel's last rows land under it. On a phone the panel always opens upward,
      // and it opens **pinned under the conversation header** — see `pinToTop` in
      // hooks/useMenuPlacement.ts. The chip is not a place to hang a panel from on a phone: the
      // software keyboard covers the band under it, and the pages this panel runs through (a branch
      // list, then the new-worktree form, whose field raises that keyboard) have different heights,
      // so a panel anchored to the chip moves and the keys take its field and its Create row.
      const side: MenuSide | undefined = isMobile ? "above" : undefined;
      const pinToTop = isMobile;
      const height = Math.min(menuExpectedHeightForViewport(), Math.max(0, rect.top - MENU_GAP - topLimit));
      const placed = placeMenuWithinViewport(
        { top: rect.top, bottom: rect.bottom, right: rect.right },
        { width, height: height > 0 ? height : menuExpectedHeightForViewport() },
        box,
        { gap: MENU_GAP, topLimit, side, pinToTop },
      );
      const room = menuRoomOnSide(
        { top: rect.top, bottom: rect.bottom, right: rect.right },
        placed.side,
        box,
        { gap: MENU_GAP, topLimit },
      );
      // The room is the panel's first-paint cap, before `useMenuPlacement` measures the box.
      void room;
      // `placeMenuWithinViewport` keeps the menu inside the window; the column is the box the
      // reader sees, so the menu's left edge is clamped into that too.
      const maxLeft = Math.max(bounds.left, bounds.right - width);
      setPos({ top: placed.top, left: Math.min(Math.max(placed.left, bounds.left), maxLeft) });
      setPanelWidth(isMobile ? null : panelMaxWidth);
      setPanelMinWidth(isMobile ? width : null);
      setAnchor({ top: rect.top, bottom: rect.bottom, right: rect.right });
    }
    setView(next);
    setOpen(true);
    void load();
  }, [isMobile, load]);

  /** Opens the DOM menu at a native popup's point (the sidebar's own rule). */
  const openMenuAt = useCallback((next: ProjectMenuView, at: NativeMenuPoint) => {
    const box = visibleViewportBox();
    const bounds = portalledMenuBounds(buttonRef.current) ?? { left: box.left, right: box.left + box.width };
    const columnWidth = Math.floor(bounds.right - bounds.left);
    const panelMaxWidth = columnWidth > 0 ? columnWidth : MENU_WIDTH;
    const width = Math.min(PANEL_MAX_CONTENT_WIDTH_PX, panelMaxWidth);
    setPos({
      top: Math.max(box.top + 8, Math.min(at.y, box.top + box.height - 16)),
      left: Math.min(Math.max(at.x, bounds.left), Math.max(bounds.left, bounds.right - width)),
    });
    setPanelWidth(panelMaxWidth);
    setPanelMinWidth(null);
    setAnchor({ top: at.y, bottom: at.y, right: at.x + width });
    setView(next);
    setOpen(true);
  }, []);

  const actions = useProjectWorktreeActions({
    // The row's trash is the removal of one thing: the checkout and the branch the row
    // names. A row that keeps its branch after its folder is gone reads as a removal that
    // never happened, which is the complaint this answers (2026-08, by request).
    removeBranchWithCheckout: true,
    onBranchesFetched: (root, lists) => {
      setMenu((current) => (current && current.root === root
        ? { ...current, branches: lists.branches, remoteBranches: lists.remoteBranches }
        : current));
      // The native popup is gone by now, so the fetched list opens as the DOM
      // menu at the same point — the new branches have to appear somewhere.
      if (nativeAtRef.current) openMenuAt(BRANCHES_VIEW, nativeAtRef.current);
    },
    onWorktreeCreated: (_root, path, created) => {
      close();
      onWorktreeCreated?.(path, created);
    },
    onWorktreeRemoved: async (_root, path) => {
      // The list is the answer to "where does the composer go when the folder it
      // was in is gone": back to the project's main checkout, and both the branch
      // page and the worktree page have to show what is left, so the list is re-read.
      // Read it from a folder that still exists: a folder git has just deleted
      // answers "not a git repository" with no worktrees at all, so the main checkout
      // — the very folder the composer has to move to — is exactly what that read
      // cannot see. The list the panel is showing names it.
      const standingHere = cwd === path;
      const known = menu?.root === cwd ? menu : null;
      const mainOf = (list: ProjectBranchMenuState | null) => list?.worktrees.find((w) => w.isMain)?.path ?? null;
      const fresh = await fetchProjectBranchMenu(standingHere && known ? known.projectRoot : cwd);
      // A read that saw nothing (a folder that is gone, a repository the server
      // cannot reach this instant) keeps the lists the removal came out of: an empty
      // branch page is worse than the true one the trash was pressed in.
      if (fresh.isGit) setMenu(fresh);
      const main = (fresh.isGit ? mainOf(fresh) : null) ?? mainOf(known);
      onWorktreeRemoved?.(path, standingHere ? main : null);
    },
    onBranchSwitched: (_cwd, switched) => {
      close();
      onBranchSwitched?.(switched);
    },
    onBranchInWorktree: (_cwd, _branch, path) => {
      // The branch lives in that worktree: the project label stays, the session
      // works in that folder, and the header's branch icon becomes the worktree's.
      close();
      onWorktreeSelected?.(path);
    },
  });

  const openWorktreeForm = useCallback((from: string) => {
    actions.setNewBranch("");
    setBaseBranch(from || null);
    setView(NEW_WORKTREE_VIEW);
  }, [actions]);

  const showWorktrees = useCallback((root: string, at: NativeMenuPoint, loaded: ProjectBranchMenuState) => {
    nativeAtRef.current = at;
    setMenu(loaded);
    void showNativeProjectWorktreeMenu({
      projectRoot: root,
      at,
      selectedCwd: cwd,
      t,
      onSelect: (path) => {
        close();
        onWorktreeSelected?.(path);
      },
      onNew: (_r, point, data) => {
        nativeAtRef.current = point;
        setMenu(data);
        setBaseBranch(null);
        actions.setNewBranch("");
        openMenuAt(NEW_WORKTREE_VIEW, point);
      },
      onRemove: (_r, path, point, data) => {
        nativeAtRef.current = point;
        setMenu(data);
        openMenuAt(WORKTREES_VIEW, point);
        actions.requestRemove(path);
      },
    });
  }, [actions, close, cwd, onWorktreeSelected, openMenuAt, t]);

  const openNativeMenu = useCallback(() => {
    const button = buttonRef.current;
    if (!button) return;
    const at = menuPointBelow(button);
    nativeAtRef.current = at;
    void showNativeProjectBranchMenu({
      projectRoot: cwd,
      at,
      selectedCwd: cwd,
      switchingBranch: actions.switchingBranch,
      t,
      onWorktrees: showWorktrees,
      onSwitch: (_root, name, loaded) => {
        void actions.switchBranch(cwd, name, loaded, cwd).then((result) => {
          // A native popup has no place left for git's answer; the DOM menu at the
          // same point carries it. A branch that lives in another worktree is a
          // success (the session moved there), so there is nothing left to show.
          if (result.branch === null && result.worktreePath === null) openMenuAt(BRANCHES_VIEW, at);
        });
      },
      onFetch: (root) => void actions.fetchBranches(root),
    });
  }, [actions, cwd, openMenuAt, showWorktrees, t]);

  // Close on a click outside the chip and its menu, like the composer's other popups.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (menuRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      close();
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [close, open]);

  function openChipMenu() {
    if (open) {
      close();
      return;
    }
    actions.reset();
    setBaseBranch(null);
    // The app's own menu, on every platform: a branch row carries two buttons,
    // which a native popup cannot host. The desktop shell keeps the OS popup for
    // the right-click, where a plain list of names is what a pointer wants.
    openMenu();
  }

  // A plain folder has no branch, so there is nothing to show and nothing to switch.
  if (!branch) return null;

  return (
    <div style={{ position: "relative", flexShrink: 0 }}>
      <button
        ref={buttonRef}
        type="button"
        className="chat-project-context chat-branch-context"
        style={{ maxWidth }}
        title={t("chat.branchChipTitle", { branch })}
        aria-label={t("chat.branchChip", { branch })}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={openChipMenu}
        onContextMenu={(event) => {
          if (!canUseNativeMenu()) return;
          event.preventDefault();
          actions.reset();
          setBaseBranch(null);
          openNativeMenu();
        }}
      >
        <BranchIcon />
        <span>{branch}</span>
        {/* The arrow that says the label opens the branch list: the chip is flat text, so the
            glyph beside the name is the only thing on it that names a picker. */}
        <PickerChevronIcon className="chat-project-context-chevron" />
      </button>
      {pop.mounted && (
        <ProjectContextMenu
          menuRef={menuRef}
          projectRoot={cwd}
          pos={pos}
          anchor={anchor}
          closing={pop.closing}
          view={view}
          branchMenu={menu}
          branchLoading={loading}
          selectedCwd={cwd}
          switchingBranch={actions.switchingBranch}
          fetching={actions.fetching}
          worktreeBusy={actions.busy}
          worktreeError={actions.error}
          confirmRemove={actions.confirmRemove}
          newBranch={actions.newBranch}
          worktreeBaseBranch={baseBranch}
          canReveal={false}
          revealLabel=""
          projectRevealError={null}
          topBoundary={getTopbarBoundary}
          maxWidth={panelWidth}
          horizontalBounds={panelHorizontalBounds}
          minWidth={panelMinWidth}
          side={isMobile ? "above" : null}
          pinToTop={isMobile}
          deferLoadingShape={isMobile}
          t={t}
          onShowNewWorktree={() => openWorktreeForm(baseBranch ?? "")}
          onReveal={() => {}}
          onArchive={() => {}}
          onRestore={() => {}}
          onSwitchBranch={(name) => void actions.switchBranch(cwd, name, menu ?? undefined, cwd)}
          onCreateWorktreeFromBranch={openWorktreeForm}
          onFetch={() => void actions.fetchBranches(cwd)}
          onSelectWorktree={(path) => {
            close();
            onWorktreeSelected?.(path);
          }}
          onRequestRemove={actions.requestRemove}
          onConfirmRemove={(removal) => {
            // Ask git from a folder that outlives the removal: the trash can take the
            // composer's own checkout away, and the branch half of the removal is deleted
            // once that folder is in the Trash — asked of a deleted folder, git answers
            // "not a git repository" and the branch stays. The repository's main checkout is
            // never a checkout this menu can remove, so it is always a standing place to ask
            // from (the same rule the list re-read in `onWorktreeRemoved` follows).
            void actions.remove(menu?.projectRoot ?? cwd, removal);
          }}
          onNewBranchChange={actions.setNewBranch}
          onCreateWorktree={() => void actions.create(cwd, baseBranch ?? undefined)}
          onClose={close}
        />
      )}
    </div>
  );
}
