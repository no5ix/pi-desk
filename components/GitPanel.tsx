"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { useOverlayScrollbars } from "@/hooks/useOverlayScrollbar";
import type { AgentMergeOutcome, AgentRebaseOutcome, BranchInfo, CherryPickState, MergeState } from "@/lib/git/types";
import type { PanelGitTab } from "@/lib/panel-workspace";
import type { AiMergeRiskLevel } from "@/lib/ai-merge";
import { BranchSidebar, type GitRefIdentity, type GitStatusMessage } from "./git/branch/BranchSidebar";
import { LogPanel, type GitLocateRequest } from "./git/log/LogPanel";
import type { BranchPanelTarget, GitBranchRevealRequest } from "./git/log/branch-panel-targets";
import { CommitPanel } from "./git/commit/CommitPanel";
import { BlameDialog, CompareDialog } from "./git/dialogs/GitDialogs";
import { fetchGitRepos, gitCommand, GitOperationContext, GitPanelActiveContext, GitStatusContext, GIT_FETCH_DEADLINE_MS, GitRequestError, useGitEvents, useGitInitialState, useGitOperationHost, useGitQuery, useGitReadStatusNotice, type GitOperationHost, type GitRepoList, type GitStatusHost, type GitStatusNotice, type GitTarget } from "./git/git-api";
import { useGitViewStatusBridge } from "./git/git-status-bridge";
import { describeGitOperation, gitOperationErrorSummary } from "@/lib/git/operation-labels";
import type { WorkingTreeFile } from "@/lib/git/types";
import { MENU_GAP } from "@/lib/menu-placement";
import { GitBranchIcon, GitCommitIcon, GitIconButton, GitLogIcon, GitPullIcon, GitRefreshIcon, GitStatusWarningItem, GitSuccessIcon, GitTabs, type Anchored } from "./git/git-ui";
import { withRunningMark } from "@/lib/git/running-label";
import { FileListIcon, ProjectFolderIcon, WorktreeIcon } from "./GitIcons";

/**
 * The right panel's Git view: Branchshift's two surfaces, in pi-desk's panel.
 *
 * **Log** is Branchshift's three-column reading view — the branch tree, the
 * commit graph and list, one commit's message, files and diff. **Commit** is
 * Branchshift's staging workflow, with its Shelf (git stash) and Idea Shelf
 * tabs. Both read the ported backend through `POST /api/git/execute`, and both
 * refresh from the same event stream (`GET /api/git/events`): the panel keeps no
 * timer of its own, exactly as the app's first Git view kept none. The Commit page
 * is the one exception (2026-08, by request): while a worker session runs in this
 * repository and the page is on screen, the working tree re-reads every 8 seconds
 * (`COMMIT_AUTO_REFRESH_MS`), and the clock ends with the run.
 *
 * The columns split with a drag and stack when the panel is too narrow, so the
 * view is usable at a phone width without a sideways page scroll.
 *
 * **When it reads.** The shell keeps this view mounted, so opening it is a look at
 * the repository it already read. It reads the first time it is shown, and after
 * that only on its own refresh buttons, the watcher stream (open while it is
 * shown), and the repository it was handed: a `cwd` of another project remounts
 * it, and a repository reached — switcher, worktree, the shell's `key` — runs the
 * header's press by itself: fetch the remotes, then read (2026-12, by request).
 * `active` is the view's eyes — hidden, it reads nothing and forgets nothing.
 * The Commit page is the deliberate exception: it is mounted only while its tab is
 * open, so switching to that tab reads the working tree again (its rows are painted
 * from the panel's read while git answers, and the switch bumps the token that
 * re-reads that paint and the shell's badge), and while a worker conversation is
 * running in this repository it re-reads on its 8-second clock (`workerRunning`).
 *
 * The repository is the project folder the panel was opened with; the switcher
 * lists that checkout's worktrees and the repositories nested in it, and the
 * server honours a selection only when discovery reached it.
 */

interface Props {
  /** The project folder the panel reads: a main checkout or a linked worktree. */
  cwd: string;
  /**
   * Whether the view is on screen. The shell keeps the panel mounted while the right
   * sidebar is open — and now also while it is closed — so that reopening the view is a
   * look at the repository it already read, not a re-read. `active` is how the view
   * learns it is hidden: a hidden view reads nothing (its queries, its repository list
   * and its watcher stream are all quiet) and keeps what it has.
   */
  active?: boolean;
  /**
   * Whether a worker conversation is running in this repository — the shell's
   * running-session report, plus this folder's running background tasks. While it
   * is true and the Commit page is on screen, the commit panel re-reads the working
   * tree on a clock (`COMMIT_AUTO_REFRESH_MS`) so its rows follow the agent's edits;
   * the timer ends with the run.
   */
  workerRunning?: boolean;
  /** A file, opened as a panel tab (the shell's `handleOpenFile`). The path is the
   *  file's own — an absolute path, which is what a tab is keyed by. */
  onOpenFile: (filePath: string, fileName: string) => void;
  /** A file's diff, opened as a panel tab in the Diff mode. `commitSha` is the
   *  commit a commit-panel file row was clicked on: the tab reads that commit
   *  against its parent, because a committed file has no working-tree diff. */
  onOpenFileGitDiff?: (filePath: string, fileName: string, commitSha?: string) => void;
  /** The app's own project list, for the switcher's Projects group: the sidebar's
   *  rows, in the sidebar's order, with the sidebar's display names. */
  projects?: { path: string; name: string }[];
  /** A worktree of the same repository, selected from the switcher. */
  onSwitchRepository?: (cwd: string) => void;
  /**
   * The folder the panel's file list shows, probe-gated by the shell. The
   * worktree picker's first row, `File List Worktree`: one press makes the
   * Git view read this checkout — the mirror of the file list menu's
   * `Git View Worktree Folder` row (components/FileListProjectMenu.tsx).
   */
  fileListCwd?: string | null;
  /**
   * A file the tree's menu asked the history of: the log switches to that file,
   * with its chip. The panel reports the request consumed (`onGitFileRequestDone`)
   * so a tab switch away and back does not re-apply a filter the user has cleared.
   */
  fileHistoryPath?: string | null;
  onGitFileRequestDone?: () => void;
  /** The Task Progress card's git glyph: a nonce, every press a request to land on the
   *  commits log — even when the previous request was already taken. */
  gitLogRequest?: number;
  /** The shell's busy line: a git operation the panel started. */
  onBusyChange?: (label: string | null) => void;
  /**
   * A branch's `AI Merge`: git has run (or tried) the merge in `cwd`. A clean
   * merge is news; a conflicted checkout is handed to the shell, which starts
   * the session that resolves it. The panel knows git, not sessions.
   */
  onAiMerge?: (cwd: string, outcome: AgentMergeOutcome, displayRef: string, level: AiMergeRiskLevel) => void;
  /**
   * A branch's `AI Rebase the current branch onto it`: git has run (or tried) the
   * rebase in `cwd`. A clean rebase is news; a checkout git stopped on conflicts is
   * handed to the shell, which starts the session that finishes the sequence.
   */
  onAiRebase?: (cwd: string, outcome: AgentRebaseOutcome, displayRef: string) => void;
  /**
   * The number of changed files in the working tree, reported for the badge the
   * shell wears on the button that opens this view.
   *
   * The badge belongs to **this** repository: the Git view has its own folder
   * (`gitCwd`), and the file list's folder is a separate gesture with a separate
   * answer, so the tree's count is not the number that may sit on this view's
   * button. Reported from the panel (not from the Commit tab) so the number is the
   * same on the Log tab as on the Commit tab, and it is read once for both.
   */
  onChangesCountChange?: (count: number) => void;
  /**
   * The view ran a git command that moves the repository (stage, commit, push,
   * shelve, the header's reload after a fetch), so anything **outside** the view
   * that shows the working tree has to look again.
   *
   * A commit touches no working file, so the file list's watchers stay quiet and the
   * tree goes on marking the files that are now committed. The shell owns both views
   * and is the only one that can tell them about each other.
   */
  onRepositoryChanged?: () => void;
  /**
   * The page this mount opens on, from the panel's own record.
   *
   * The picker remounts the view (the key is the repository) to read the new one, and
   * the page the reader was on is the panel's, not the repository's: on the branches
   * tree, a switch lands on the branches tree; on the commit workflow, on the commit
   * workflow. The shell hands the remembered page in; the default is the tree, the page
   * the panel has always started on.
   */
  initialTab?: PanelTab;
  /** The page changed, so the shell records it for the next mount and the next reload. */
  onTabChange?: (tab: PanelTab) => void;
}

/* One tab strip, three pages: the branch tree, the commits log, the commit workflow.
 *
 * `"branches"` is the phone's page of its own. The split always shows the tree beside
 * the log, so on the wide layout the tab is the Log tab — the tree is already on screen
 * and there is nothing to switch to. The phone has no second row of tabs: the toolbar's
 * strip is the only control that moves between these three pages. */
type PanelTab = PanelGitTab;

const NARROW_BREAKPOINT = 560;
const SPLIT_STORAGE_KEY = "pi-git-split";
/* The narrowest side column is the width its **widest head row** fits on one line, and the
 * Commit page owns that row: seven glyph presses of the header pair's control cap (24px), the
 * 2px gaps between them, and the panel's 14px edge air on each side (`--git-side-column-edge`,
 * the air every head row's presses keep from the split handle) — 7×24 + 6×2 + 14 + 14 = **208px**.
 * Every press in that row is fixed: it carries no field and no label to ellipsise, so the column
 * has to be at least as wide as the row it carries. (2026-12, by request: at the old 168px floor
 * the row's seventh glyph — the expand press — ended 28px outside the column, painted over its
 * `border-right` and under the handle, where the reader could see it and not press it.)
 *
 * The panel's own head row is the looser one and stays inside this floor: its fixed part is
 * the strip's two icon tabs (24px each, the glyph squares — the labels live in the tooltip and
 * the accessible name), the fetch button (24px), the picker's glyph and caret with its padding
 * (~44px), the 6px gaps, the strip's 4px air and the row's 16px padding — about 150px. The
 * picker's folder name is that row's flexible part (`min-width: 0`, ellipsized, the full path
 * in the tooltip), so it is what gives, and it keeps a few characters at this floor.
 *
 * The floor matters because the head rows clip (`overflow: hidden`) and the split handle is
 * 12px wide, centred on the column's border at a `z-index` above the rows: below the floor a
 * plate is cut at the column's edge and sits under the handle, drawn over the border and
 * unreachable. The rows never wrap — a second line would move every target on a drag — and
 * they keep the head's height, so the width is the only thing that can give. Widening the
 * tree is the reader's own drag, so the ceiling stays generous, and a split stored narrower
 * than this floor is lifted to it on read.
 *
 * A thumb's tier needs more (the panel re-declares the pair for `pointer: coarse`, 36px presses
 * in the panel today, so 7×36 + 6×2 + 14 + 14 = 292px): on a phone the Git view is the stacked
 * `isNarrow` page, whose column is the panel's whole width, and a coarse pointer at the wide
 * layout is free to drag past this floor — where the row clips at its own box, over nothing. */
const SPLIT_MIN = 208;
const SPLIT_MAX = 420;

/*
 * How long the branches tree wears the `Locate` mark: **three seconds** (2026-12, by
 * request - a whole second of flash was over before the eye reached the row).
 *
 * The mark is the news that *this* is the row the press asked for, not a state the tree
 * settles into, so it is timed, not kept: the branch tree keeps its rows flat, and a mark
 * kept reads as a selection the reader never made - a commit row's `Locate … on Branches
 * Panel` used to leave the branch's name bold under the cursor minutes later. The CSS
 * flash (`.git-branch-row.is-located`, 3000ms, ending transparent) runs on the same timer,
 * so the row fades back to the list it was as the class comes off. The plate is the
 * **whole row** — the ink a hover paints, tinted with the selection accent — because the
 * reader looks for the row they pressed, not for the name's glyphs alone.
 */
const LOCATE_REF_MARK_MS = 3000;

/**
 * How often the Commit page re-reads the working tree while a worker session runs
 * (2026-08, by request): **eight seconds** — a few reads a minute for a quiet
 * repository, and rows that follow the agent's writes while it works. The clock
 * belongs to the run: `active`, the `commit` tab and `workerRunning` are its gate,
 * and the interval is cleared the moment one of them goes false. Outside a running
 * conversation this view keeps its no-polling rule — the watcher stream, the
 * refresh buttons, the tab mount.
 */
const COMMIT_AUTO_REFRESH_MS = 8000;

export function GitPanel({ cwd, onOpenFile, onOpenFileGitDiff, onSwitchRepository, fileListCwd, onBusyChange, projects, fileHistoryPath, onGitFileRequestDone, gitLogRequest, active = true, workerRunning = false, onAiMerge, onAiRebase, onChangesCountChange, onRepositoryChanged, initialTab, onTabChange }: Props) {
  const { t } = useI18n();
  const [activeCwd, setActiveCwd] = useState(cwd);
  // The phone opens on the branch tree (the list it shows first), and the split opens
  // with the tree beside the log — one initial value for both, unless the panel's own
  // record carries the page the reader left: the repository switch remounts this
  // component, and the page they were on comes back with the panel, not the repository.
  const [tab, setTabState] = useState<PanelTab>(initialTab ?? "branches");
  // One page, two owners: the view switches to it and the shell records it. Every
  // switch runs through here, so the record tracks the page the reader is on.
  //
  // A manual switch **into** the Commit tab also bumps that page's own read token
  // (2026-12, by request): the press asks to see the working tree, so the switch is
  // answered like the page's `Read Again` press — the panel re-reads the working tree
  // for the tab's first rows and the shell's badge, and the page (which mounts on its
  // tab and reads on every mount) lands on the same fresh answer. It is the commit
  // surface's token and nothing else: the branch snapshot, the graph and the tree keep
  // the rule that a tab switch is not a reason to read the repository again, and the
  // header's fetch stays the view's only remote read.
  const [commitReadToken, setCommitReadToken] = useState(0);
  const setTab = useCallback(
    (next: PanelTab) => {
      if (next === "commit") setCommitReadToken((value) => value + 1);
      setTabState(next);
      onTabChange?.(next);
    },
    [onTabChange],
  );
  /* The width the layout answers with, declared **above** the callbacks that read it.
   * `locateBranch` switches the phone to its log page, and a `useCallback` dependency
   * list is read during the render that creates the callback — a state declared lower
   * in the body is still in its temporal dead zone there, and the panel threw
   * `Cannot access 'isNarrow' before initialization`: the Git view, and with it the
   * page, never mounted. */
  const [isNarrow, setIsNarrow] = useState(false);
  const [fileFilter, setFileFilter] = useState<string | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  /**
   * The git operations this view has running, oldest first.
   *
   * The row at the bottom of the view names the **newest** one with a turning
   * arrow, and that row is the Git view's only place that says "git is working".
   * It used to be fed by a label each call site chose for its own press: the words
   * were that row's menu item (`Push it`, `Delete`), so a second later they read as
   * a fact about the repository, and the operations whose call site named nothing
   * (a conflict accept, a shelf apply, a pin) left the row on the branch's news
   * while git ran. The reports now come from the hook that runs the command
   * (`useGitMutation`) — every operation, in progress, with its subject — and are
   * **counted**, because a chained press (commit and push) and a second row's press
   * can overlap: the row shows the newest report and clears when the last one
   * settles.
   */
  const [operations, setOperations] = useState<{ id: number; label: string }[]>([]);
  const operationIdRef = useRef(0);
  const reportOperation = useCallback((label: string) => {
    const id = ++operationIdRef.current;
    setOperations((current) => [...current, { id, label }]);
    return id;
  }, []);
  const settleOperation = useCallback((id: number) => {
    setOperations((current) => (current.length ? current.filter((operation) => operation.id !== id) : current));
  }, []);
  const operationHost = useMemo<GitOperationHost>(
    () => ({ report: reportOperation, settle: settleOperation }),
    [reportOperation, settleOperation],
  );
  /** The words the status row shows: the newest running operation, or none. */
  const busy = operations.length ? operations[operations.length - 1].label : null;
  const [selectedRef, setSelectedRef] = useState<GitRefIdentity | null>(null);
  /**
   * `Locate`: the ref the commits panel is sitting on, and the jump request.
   *
   * The tree names the branch and its tip, the log owns the scroll, so the panel is
   * the wire between them. The stamp is the press — a monotonic counter, so pressing
   * the same row twice is two jumps, and a re-render is none.
   */
  const [locatedRef, setLocatedRef] = useState<GitRefIdentity | null>(null);
  const [locateRequest, setLocateRequest] = useState<GitLocateRequest | null>(null);
  const locateStampRef = useRef(0);
  const locateBranch = useCallback((ref: GitRefIdentity, tipHash: string | null) => {
    locateStampRef.current += 1;
    setLocatedRef(ref);
    setLocateRequest({
      type: ref.type,
      name: ref.name,
      fullRef: ref.fullRef,
      hash: tipHash,
      stamp: locateStampRef.current,
    });
    // On the phone the pages are tabs: locating is the request to look at the log.
    if (isNarrow) setTab("log");
  }, [isNarrow, setTab]);
  /**
   * The log has taken a `Locate` request, so the request is dropped.
   *
   * A locate is one-time work: the reader pressed the row once, the list jumped once.
   * The panel keeps a request only while it is unanswered, because the log view mounts
   * and unmounts with the Log / Commit tabs — a request that outlives the press is read
   * again by every fresh mount, and the list slid back to the branch the reader had
   * located long after they stopped asking for it.
   */
  const handleLocateHandled = useCallback((stamp: number) => {
    setLocateRequest((request) => (request && request.stamp <= stamp ? null : request));
  }, []);
  /**
   * The reverse `Locate`: a commit row's `Locate … on Branches Panel`.
   *
   * The log names the ref, the branches tree owns its folds, its sections and its scroll,
   * so the panel is the wire in this direction too. The row gets the same three-second
   * `Locate` flash, because the news is the same: this is the ref the press pointed at, and
   * the tree keeps no mark once the reader has seen it.
   *
   * The tree is put **on screen first**, on every layout: the press is a request to look at
   * the tree, and on the wide split the Commit tab is the page that hides it (the tree's pane
   * is `hidden`, not unmounted), while on the phone the pages are tabs. The tree centres the
   * row by measuring it against the box it scrolls in, so a reveal taken over a hidden pane
   * measures a zero-height box and lands nowhere. The two states go in one batch, so the
   * pane is visible for the tree's own centre effect. (2026-12, by request: from the Commit
   * tab the press moved the state and the tree scrolled an invisible box.)
   */
  const [branchRevealRequest, setBranchRevealRequest] = useState<GitBranchRevealRequest | null>(null);
  const branchRevealStampRef = useRef(0);
  const revealBranchRef = useCallback((ref: BranchPanelTarget) => {
    branchRevealStampRef.current += 1;
    setLocatedRef({ type: ref.section, name: ref.name, fullRef: ref.fullRef });
    setBranchRevealRequest({ ...ref, stamp: branchRevealStampRef.current });
    setTab("branches");
  }, [setTab]);
  /** The tree has taken the press, so the request is dropped: one reveal per press. */
  const handleBranchRevealHandled = useCallback((stamp: number) => {
    setBranchRevealRequest((request) => (request && request.stamp <= stamp ? null : request));
  }, []);
  // The mark is three seconds of news, then the tree is untouched. Both directions land here:
  // the branch row's `Locate` and the commit row's `Locate … on Branches Panel` set the same
  // state, so neither leaves a row marked after the press that marked it. The timer is the
  // mark's own, so a second press restarts the second and an unmounted panel clears nothing.
  useEffect(() => {
    if (!locatedRef) return;
    const timer = setTimeout(() => setLocatedRef(null), LOCATE_REF_MARK_MS);
    return () => clearTimeout(timer);
  }, [locatedRef]);
  const [dialog, setDialog] = useState<
    | null
    | { kind: "blame"; filePath: string }
    | { kind: "compare"; from: GitRefIdentity; to: GitRefIdentity }
  >(null);
  const [repos, setRepos] = useState<GitRepoList | null>(null);
  const [reposOpen, setReposOpen] = useState(false);
  const [repoMenuPortalReady, setRepoMenuPortalReady] = useState(false);
  useEffect(() => setRepoMenuPortalReady(true), []);
  /**
   * The project submenu (2026-01, by request).
   *
   * The switcher's first level is the app's projects; pressing one slides a
   * second menu out to the left, listing that project's checkouts — every
   * linked worktree of its repository and the primary checkout. The list is
   * read per project on the press that opens it and kept: opening the same
   * project again is instant, and the submenu's own refresh re-reads it.
   */
  const [submenuProject, setSubmenuProject] = useState<string | null>(null);
  const [submenuRepos, setSubmenuRepos] = useState<Record<string, GitRepoList>>({});
  const [submenuLoading, setSubmenuLoading] = useState(false);


  /**
   * The server's copy of the project list, read when the switcher opens.
   *
   * Reading it means the session scanner over every session record and a
   * repository probe per project folder — work the panel has no use for until
   * the reader asks "which project?", and the shell already passes the
   * sidebar's own list as a prop. The panel's opening request therefore names
   * this folder's checkouts only.
   */
  const [serverProjects, setServerProjects] = useState<{ path: string; name: string }[] | null>(null);
  const projectsAskedRef = useRef(false);
  const loadProjects = useCallback(() => {
    if (projects?.length) return;
    if (projectsAskedRef.current) return;
    projectsAskedRef.current = true;
    void fetchGitRepos(cwd, false, true)
      .then((listed) => setServerProjects(listed.projects ?? []))
      .catch(() => {
        projectsAskedRef.current = false;
      });
  }, [cwd, projects]);

  const [split, setSplit] = useState(() => readStoredSplit());
  /* The branches column's fold (2026-01, by request). `branchesCollapsed` is where the
     grid track lands — the side column's track is 0px, the resizer is out, and the log
     owns the panel. `branchesFold` is the animation's phase: the CSS transition lives on
     `[data-branches-fold]` alone, so the handle's drag writes track changes frame by
     frame with no lag, exactly as the File List's `data-fold` phases keep its width
     transitions out of the resizer. "closing" arms the transition on the live track and
     the frame after lands 0px; "opening" renders the closed column visible with the
     transition armed and the frame after releases the track to `split` — the double
     frame is lib/panel-fold-motion's rule, the one that lets a rapid reversal catch the
     width on screen and run from it. */
  const [branchesCollapsed, setBranchesCollapsed] = useState(() => readStoredBranchesCollapsed());
  const [branchesFold, setBranchesFold] = useState<"opening" | "closing" | null>(null);
  const splitBoxRef = useRef<HTMLDivElement | null>(null);
  const branchesCollapsedRef = useRef(branchesCollapsed);
  branchesCollapsedRef.current = branchesCollapsed;
  const toggleBranchesCollapsed = useCallback(() => {
    const nextCollapsed = !branchesCollapsedRef.current;
    writeStoredBranchesCollapsed(nextCollapsed);
    setBranchesFold(nextCollapsed ? "closing" : "opening");
    // Land the track a frame after the attribute, so the transition runs from the live
    // width: a press during a running fold replaces the target and the browser reverses
    // from the track on screen, which is what lib/panel-fold-motion buys the File List.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => setBranchesCollapsed(nextCollapsed));
    });
  }, []);
  useEffect(() => {
    if (!branchesFold) return;
    const element = splitBoxRef.current;
    if (!element) {
      setBranchesFold(null);
      return;
    }
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      setBranchesFold((current) => (current === branchesFold ? null : current));
    };
    const onEnd = (event: TransitionEvent) => {
      if (event.target === element && event.propertyName === "grid-template-columns") settle();
    };
    element.addEventListener("transitionend", onEnd);
    // The fold's own bound: a reduced-motion page has no transition to end, and a fold
    // interrupted by a tab change must still release the phase.
    const timer = window.setTimeout(settle, BRANCHES_FOLD_MS + 120);
    return () => {
      element.removeEventListener("transitionend", onEnd);
      window.clearTimeout(timer);
    };
  }, [branchesFold]);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  /**
   * The view's own scroll boxes reveal their thumb only while they move.
   *
   * The branches tree, the commits log, the commit page's lists, the commit's message,
   * files, diff, blame and compare are a dozen scroll boxes over five components, and a
   * permanent bar down each of their edges made the view read as columns of rules. One
   * capture-phase listener on this root covers every one of them, including the row
   * menus and the dialogs the panel renders (`scroll` captures, it never bubbles), so a
   * new scroll box in the Git view needs only its CSS in `app/native-theme.css`.
   * `userScrollOnly` is the second half of the file list's rule: locating a commit slides
   * the log and the branches tree by itself, and the row's own flash is that news — a bar
   * that flashed down the panel for every locate is not.
   */
  const panelRef = useRef<HTMLDivElement | null>(null);
  useOverlayScrollbars(panelRef, { userScrollOnly: true });

  /**
   * The switcher's menu, placed in the window's pixels.
   *
   * The panel is a clipping box (`overflow: hidden`, and the right panel above it
   * clips too), so a menu positioned inside it is cut at the panel's edge: the
   * project names ran off, and a list whose rows the reader cannot name is not a
   * project list. The menu is a fixed popover — the same escape the row menus use
   * — placed under the button, as wide as its own rows and no wider than the
   * screen.
   */
  const repoButtonRef = useRef<HTMLButtonElement | null>(null);
  const repoMenuRef = useRef<HTMLDivElement | null>(null);
  const [repoMenuAt, setRepoMenuAt] = useState<Anchored | null>(null);

  const toggleRepoMenu = useCallback(() => {
    const rect = repoButtonRef.current?.getBoundingClientRect();
    if (rect) setRepoMenuAt({ top: rect.bottom + MENU_GAP, left: rect.left });
    setSubmenuProject(null);
    setReposOpen((value) => {
      if (!value) loadProjects();
      return !value;
    });
  }, [loadProjects]);

  // Pull the menu back into the window once its own box is known: the width is
  // the rows' width, so a switcher near the window's right edge would otherwise
  // run the names off the screen.
  useLayoutEffect(() => {
    const menu = repoMenuRef.current;
    if (!menu || !repoMenuAt) return;
    const box = menu.getBoundingClientRect();
    const margin = MENU_GAP;
    const left = Math.max(margin, Math.min(repoMenuAt.left, window.innerWidth - box.width - margin));
    const top = Math.max(margin, Math.min(repoMenuAt.top, window.innerHeight - box.height - margin));
    if (Math.abs(left - repoMenuAt.left) > 0.5 || Math.abs(top - repoMenuAt.top) > 0.5) {
      setRepoMenuAt({ top, left });
    }
  }, [repoMenuAt, reposOpen, submenuProject, submenuRepos, submenuLoading, repos]);

  // The menu floats over the app now, so it leaves the way the app's other
  // anchored menus do: a choice, Escape, or a press anywhere outside it.
  useEffect(() => {
    if (!reposOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (repoMenuRef.current?.contains(event.target)) return;
      if (event.target instanceof Element && event.target.closest(".git-repo-switcher")) return;
      setReposOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        // One Escape per layer: the submenu first, then the menu itself — the
        // way the composer hub's pages give back one layer per press.
        if (submenuProject) {
          setSubmenuProject(null);
          return;
        }
        setReposOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [reposOpen, submenuProject]);

  const target: GitTarget = useMemo(() => ({ cwd: activeCwd }), [activeCwd]);
  /**
   * The panel's opening state is one request, not six.
   *
   * The branch list, the remote groups and the four pieces of work-tree state
   * all resolve the same repository on the server, and six requests fired at
   * once sit behind the browser's six HTTP/1.1 connections — held by the open
   * session's stream, the app's live set, the terminals and this repository's
   * git watcher. The snapshot is local git only: no `fetch`, no remote. What the
   * reader asks for next — the history, the tags, the worktrees, the working
   * tree — stays with the view that asks for it, so the header never waits on a
   * 5 000-commit graph walk.
   *
   * A slice that failed carries git's own words and shows its own failure row
   * with the panel's retry, as it did with six requests: one unreadable read is
   * not a panel that shows nothing.
   */
  const snapshot = useGitInitialState(target, { deps: [refreshToken], active });
  const branches = snapshot.branches;
  const remoteBranches = snapshot.remoteBranches;
  const mergeState = snapshot.mergeState;
  const rebaseState = snapshot.rebaseState;
  const cherryPickState = snapshot.cherryPickState;

  /**
   * The working tree, read for the shell's badge.
   *
   * The number on the strip's Git button is the reason to press it, and it is a
   * number about the repository this view reads — which is **not** the file list's
   * folder. The Commit tab reads the same list for its own rows; the panel reads it
   * so the badge has an answer on every tab, and hands that answer to the Commit tab
   * as the rows it paints while its own read runs (the page's tab switch is a real
   * read, so this read is what the badge shows on the Log tab, where nothing else asks).
   *
   * `enabled: active` is the panel's own rule: a hidden view reads nothing. The
   * panel's hooks sit above its `GitPanelActiveContext` provider, so this hook cannot
   * learn "on screen" from the context and names it here.
   */
  const workingChanges = useGitQuery<WorkingTreeFile[]>(target, "getWorkingTreeChanges", {}, {
    // `active` is a dep as well as the gate: `enabled: false` clears the answer, so
    // coming back on screen is a new signature and a real read, not a panel that
    // shows nothing and never asks again. `commitReadToken` rides the manual switch
    // into the Commit tab (2026-12, by request), so the rows the tab paints from this
    // answer — and the shell's badge — are the tree as of the press, not as of the
    // last look away.
    deps: [refreshToken, active, commitReadToken],
    enabled: active,
  });
  useEffect(() => {
    // Only a landed answer is a number. A read in flight reports nothing, so the
    // badge never drops to 0 for the length of a refresh.
    if (workingChanges.data) onChangesCountChange?.(workingChanges.data.length);
  }, [workingChanges.data, onChangesCountChange]);

  const current = branches.data?.find((branch) => branch.isCurrent) ?? null;

  const refresh = useCallback(() => {
    setRefreshToken((value) => value + 1);
    onRepositoryChanged?.();
    void gitCommand(target, "refreshGitState").catch(() => null);
  }, [target, onRepositoryChanged]);

  /**
   * The Commit page's clock while a worker session runs (2026-08, by request).
   *
   * The files a conversation is writing are the news this page is for, and the
   * watcher stream is no guarantee: while the reader watches the Commit panel, the
   * agent stages nothing and commits nothing — only files move. So while this view
   * is on screen (`active`), its Commit page is the visible one (`tab`, in both the
   * phone's stack and the split's columns), and the shell reports a running
   * conversation in this repository (`workerRunning`), the working tree is re-read
   * every `COMMIT_AUTO_REFRESH_MS`. The run ending, the view hiding, and the tab
   * moving off Commit each clear the interval, and the panel goes back to its
   * event stream and its refresh buttons.
   *
   * This is the **quiet** refresh: the panel's own reads, no `onRepositoryChanged`.
   * The shell's file list and its open Diff tabs follow a git command the reader
   * ran, not a clock; re-listing the tree every 8 seconds is churn they were never
   * asked for. `gitCommand(target, …)` names the repository **this** view reads —
   * the same target every other read of this render uses.
   */
  useEffect(() => {
    if (!active || !workerRunning || tab !== "commit") return;
    const timer = setInterval(() => {
      setRefreshToken((value) => value + 1);
      void gitCommand(target, "refreshGitState").catch(() => null);
    }, COMMIT_AUTO_REFRESH_MS);
    return () => clearInterval(timer);
  }, [active, workerRunning, tab, target]);

  /**
   * The panel's "read again" is a fetch, then a read.
   *
   * The refresh buttons used to re-read only what git knows **locally**: the opening
   * snapshot names itself local-only (`useGitInitialState`), so a branch pushed on
   * another machine stayed invisible — the tree, the ahead/behind numbers and the
   * commits all answered from refs nobody had asked the remote about, and the reader
   * pressed the button and saw the same screen. `fetchAll` runs `git fetch` for the
   * checkout's remotes, and the refresh that follows is what moves the rows. A fetch
   * is the panel's only remote read, and it runs only where the reader pressed it.
   *
   * One press is one fetch: the button is disabled while it runs, and a second press
   * (a slow remote, an impatient reader) does not queue a second `git fetch`. The
   * answer — fetched, or git's words about why not — sits in the panel's status row
   * until the next press: the panel owns no timer, so nothing here fades on a clock.
   */
  const [fetching, setFetching] = useState(false);
  const [fetchNotice, setFetchNotice] = useState<string | null>(null);
  const [updatingUpstream, setUpdatingUpstream] = useState(false);
  const updateInFlightRef = useRef(false);
  /**
   * The branch tree's own sentence in this row: the bulk delete's progress and its summary
   * (2026-08, by request). A running git operation names itself through the operation host,
   * so what comes up here is the part that label cannot say — how far the batch has come,
   * and what git refused.
   */
  const [branchNotice, setBranchNotice] = useState<GitStatusMessage | null>(null);
  /** The branch tree's refusal: git's own sentence about the ref it would not delete, in the
   *  row's warning ink behind the triangle, for six seconds (2026-12, by request). Kept apart
   *  from the batch's summary because it is the part the reader acts on, and it is the
   *  shorter-lived of the two. */
  const [branchWarning, setBranchWarning] = useState<string | null>(null);
  /**
   * git's answer to an operation it refused while the banner held the recovery controls
   * (2026-12, by request). The banner is the row of presses — continue, skip, abort — and
   * printing git's wall of stderr there turned the branch column red and pushed the branches
   * off the screen, so the banner reports its failure here and the foot row says it: the
   * triangle, the one line that names the failure, and the whole answer in the tip a hover
   * opens. It belongs to the repository the view reads, so switching repositories drops it.
   */
  const [operationError, setOperationError] = useState<string | null>(null);
  useEffect(() => {
    setOperationError(null);
  }, [activeCwd]);
  /**
   * What the panel's views report git refused (2026-12, by request).
   *
   * A read git would not answer, a worktree name git has already taken, a shelve git would
   * not apply: each used to be printed **where it happened**, a red block over the rows the
   * reader was reading — the screenshot case is `fatal: 'wt/simple-load-easy-top-pi' is
   * already used by worktree at '…'` sitting in the branch column with a `Read again` box
   * beside it, above the branches it covered. Every one of them now rides the foot row: the
   * warning triangle, git's news on one line, the whole answer in the tip, and the read-again
   * (or dismiss) press that the red block used to own.
   *
   * Keyed per surface, newest worn, and cleared by the surface that wrote it (its own settle,
   * its own unmount) — the row never keeps accusing a repository that answered. The words,
   * not the object, are what the report compares, so a view that builds its notice inline
   * cannot re-render the panel forever.
   */
  const [statusNotices, setStatusNotices] = useState<{
    id: string;
    notice: GitStatusNotice;
    onAction?: () => void;
  }[]>([]);
  const reportStatusNotice = useCallback((
    id: string,
    notice: GitStatusNotice | null,
    onAction?: () => void,
  ) => {
    setStatusNotices((current) => {
      const kept = current.filter((entry) => entry.id !== id);
      if (!notice) return kept.length === current.length ? current : kept;
      return [...kept, { id, notice, onAction }];
    });
  }, []);
  const statusHost = useMemo<GitStatusHost>(() => ({ report: reportStatusNotice }), [reportStatusNotice]);
  // The shell's git surfaces (the AI merge / AI rebase handlers) publish their
  // refusals through the bridge; the mounted panel wears them in this row like any
  // view's refusal — the triangle, the words, the whole answer in the tip.
  useGitViewStatusBridge(statusHost);
  // The words belong to the checkout they were read for, and switching is a new repository.
  useEffect(() => {
    setStatusNotices([]);
  }, [activeCwd]);
  /** The newest refusal: the row is one line, so it wears the last thing git refused. */
  const statusNotice = statusNotices.length ? statusNotices[statusNotices.length - 1] : null;
  const hiddenStatusNotices = statusNotices.length > 1 ? statusNotices.length - 1 : 0;
  // The panel's own read (the opening snapshot) is a view like any other: its failure is
  // said in the foot row, and the panel keeps showing what it can read.
  useGitReadStatusNotice("panel-branches", branches.error, branches.reload);
  const fetchInFlightRef = useRef(false);

  /**
   * The one "read again" in the view: the header's button.
   *
   * The section headers (Branches, Commits) used to carry a copy each, and all three
   * re-read only what git knows **locally** — the opening snapshot names itself
   * local-only (`useGitInitialState`) — so a branch pushed on another machine stayed
   * invisible and three buttons said "nothing changed". One button, and it fetches:
   * `git fetch` for the checkout's remotes, then the panel's refresh, which is what
   * moves the branch rows, their ahead/behind numbers and the commit graph.
   *
   * One press is one fetch: the button is disabled while it runs, so an impatient
   * reader does not queue a second `git fetch`. The answer — fetched, or git's words
   * about why not — sits in the panel's status row until the next press: the panel
   * owns no timer, so nothing here fades on a clock.
   */
  /**
   * Fetch the remotes, then re-read. `fetchAndReload` is the header button's handler.
   */
  const fetchAndReload = useCallback(async () => {
    if (fetchInFlightRef.current) return;
    fetchInFlightRef.current = true;
    setFetchNotice(null);
    setFetching(true);
    // The panel runs this one itself (`gitCommand`, not the mutation hook), so it
    // reports it the way the views' operations are reported: the row names the
    // fetch, the header's button turns its own arrow, and both stop together.
    const fetchOperation = reportOperation(t("gitPanel.fetchRunning"));
    let notice: string;
    try {
      // A remote is network: the reads' 20 s deadline is measured against local git,
      // so a fetch gets its own (`GIT_FETCH_DEADLINE_MS`).
      await gitCommand(target, "fetchAll", {}, undefined, { timeoutMs: GIT_FETCH_DEADLINE_MS });
      notice = t("gitPanel.fetchDone");
    } catch (error) {
      // git's own words: a private repository that needs a credential, an offline
      // machine, a remote that is gone. The panel's failure rows say what git said.
      const message = error instanceof GitRequestError && error.message
        ? error.message
        : t("gitPanel.fetchFailedUnknown");
      notice = t("gitPanel.fetchFailed", { message });
    }
    // The fetch is what moved the remote-tracking refs: only now is a re-read worth
    // its cost, and it is the same refresh every other press of these buttons runs.
    fetchInFlightRef.current = false;
    setFetching(false);
    settleOperation(fetchOperation);
    refresh();
    setFetchNotice(notice);
  }, [refresh, t, target, reportOperation, settleOperation]);

  /**
   * The repository changed: fetch the remotes, then read (2026-12, by request).
   *
   * A worktree picked in the switcher, a nested repository, another project, the
   * shell handing this view a new folder (its `key` remounts the view) — each is the
   * reader asking "what is the state of **that** repository", and the panel's own rule
   * says a branch pushed on another machine is invisible until a fetch. So the press
   * the header owns answers it unprompted: `git fetch` for the checkout's remotes,
   * then the panel's refresh, which moves the branch rows, their ahead/behind
   * numbers, the graph, and — while the page is open — the commit tab's working tree
   * (`refresh` bumps the token the page reads on).
   *
   * One fetch per repository per mount, through the header's own in-flight guard, so
   * a re-render, a language change, or the switcher's reload never queues a second
   * `git fetch`; the shell's keyed remount gives every repository the reader reaches
   * its own fetch. A hidden view fetches nothing — `active` gates it — and the fetch
   * lands the moment the view is shown, because showing the repository is the look
   * the press asked for.
   */
  const fetchForRepoRef = useRef<string | null>(null);
  useEffect(() => {
    if (!active) return;
    if (fetchForRepoRef.current === activeCwd) return;
    fetchForRepoRef.current = activeCwd;
    void fetchAndReload();
  }, [active, activeCwd, fetchAndReload]);

  /**
   * "Update from its upstream" for the branch this checkout stands on: the branch
   * row's own `updateBranch` press, lifted into the header beside the fetch. The
   * current branch is what git pulls into the checkout it is standing in; a branch
   * git refuses to move (no upstream) answers in the foot row with git's own
   * sentence, exactly as the row menu's press does.
   */
  const updateFromUpstream = useCallback(async () => {
    const branch = current?.name;
    if (!branch || updateInFlightRef.current) return;
    updateInFlightRef.current = true;
    setFetchNotice(null);
    setUpdatingUpstream(true);
    const updateOperation = reportOperation(t("git.op.updateBranch", { branch }));
    let notice: string;
    try {
      // The press reaches the network (git's own pull of the branch's upstream),
      // so it gets the fetch's deadline, not the 20s local-command default.
      await gitCommand(target, "updateBranch", { branch }, undefined, { timeoutMs: GIT_FETCH_DEADLINE_MS });
      notice = t("gitPanel.updateUpstreamDone");
    } catch (error) {
      const message = error instanceof GitRequestError && error.message
        ? error.message
        : t("gitPanel.updateUpstreamFailedUnknown");
      notice = t("gitPanel.updateUpstreamFailed", { message });
    }
    updateInFlightRef.current = false;
    setUpdatingUpstream(false);
    settleOperation(updateOperation);
    refresh();
    setFetchNotice(notice);
  }, [current?.name, refresh, t, target, reportOperation, settleOperation]);

  // The event stream says "the repository moved", and the panel re-reads. The
  // batching (one read per watcher burst) lives in `useGitEvents`: this view
  // owns no timer, so nothing here reads git on a schedule. The hook closes the
  // stream while the view is hidden — the panel renders its context around its
  // views, so it hands its own `active` to the hook.
  useGitEvents(target, () => setRefreshToken((value) => value + 1), { active });

  useEffect(() => {
    setActiveCwd(cwd);
    setSelectedRef(null);
    setLocatedRef(null);
    setLocateRequest(null);
    setBranchRevealRequest(null);
    setRepos(null);
  }, [cwd]);

  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);

  useEffect(() => {
    const host = bodyRef.current;
    if (!host) return;
    const measure = () => {
      // A hidden panel measures 0 wide, and answering it would fold the columns into the
      // phone's stacked layout: the branch sidebar and the log remount, and a remounted
      // view has fresh hooks, so reopening the sidebar read the repository again. A
      // closed panel keeps the layout the reader left it in.
      const width = host.clientWidth;
      if (width === 0) return;
      setIsNarrow(width < NARROW_BREAKPOINT);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  const loadRepos = useCallback(async (refresh: boolean) => {
    try {
      setRepos(await fetchGitRepos(cwd, refresh));
    } catch {
      setRepos(null);
    }
  }, [cwd]);

  // The switcher's repository list follows the same rule as the panel's reads: it is read
  // for a folder once, on the first time the view is shown, and re-read by the switcher's
  // own reload. Showing the view again is not a new discovery of the worktrees.
  const reposReadForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!active) return;
    if (reposReadForRef.current === cwd) return;
    reposReadForRef.current = cwd;
    void loadRepos(false);
  }, [active, cwd, loadRepos]);

  /**
   * The switcher's first level: all the app's projects, in the sidebar's order.
   *
   * The shell's `projects` prop is the sidebar's own list (the same folders, the
   * same display names); the `?projects=1` answer is the same list read on the
   * server, and stays as the fallback for a surface that has no sidebar to ask.
   * The project the panel is reading is a row like any other — its checkouts,
   * the primary checkout among them, are what the row's submenu lists — so the
   * project is never missing and never repeated as a bare checkout.
   *
   * A project row carries its name and nothing else. The row answers "which
   * project", and the branch is what the header chip says for the project that is
   * open: with a branch and a worktree tag on every row, the names were being cut
   * to four characters ("pi-…", "auto…") to make room for a second column, and a
   * list whose rows the reader cannot name is not a project list.
   */
  const projectSource = useMemo(() => {
    const source = projects?.length ? projects : (serverProjects ?? []);
    return source.map((project) => ({ path: project.path, name: project.name }));
  }, [projects, serverProjects]);

  /**
   * The project the open checkout belongs to, asked of git **before** the project
   * list: the sidebar lists a linked worktree's folder as a project of its own
   * (sessions run in it), so "the cwd is a listed row" was the word that kept
   * `fix-composer-outbox-restart` beside `pi-desk` and marked it current. The
   * panel's read answers `mainWorktreeRoot` — the repository's main checkout —
   * and when that folder is a listed project it is the current selection; the
   * worktree's own row goes, and the submenu (opened on the parent) still lists
   * every checkout including this one.
   */
  const selectedProjectPath = useMemo(() => {
    const primary = repos?.mainWorktreeRoot ?? null;
    if (primary && projectSource.some((row) => row.path === primary)) return primary;
    if (projectSource.some((row) => row.path === activeCwd)) return activeCwd;
    return null;
  }, [projectSource, activeCwd, repos]);

  const projectRows = useMemo(() => {
    // A worktree checkout is not a row of its own: the project that owns it
    // carries the selection instead (the composer's project chip marks its
    // current project the same way).
    const rows = projectSource.filter((row) => row.path !== activeCwd || row.path === selectedProjectPath);
    const seen = new Set(rows.map((row) => row.path));
    if (!seen.has(activeCwd) && !selectedProjectPath) {
      rows.push({ path: activeCwd, name: activeCwd.split("/").pop() ?? activeCwd });
    }
    return rows;
  }, [projectSource, activeCwd, selectedProjectPath]);

  /**
   * Read one project's checkouts for the submenu, cached per project.
   *
   * `fetchGitRepos(path)` answers with the checkout the folder belongs to, every
   * other worktree of that repository, and the checkouts nested in it — the list
   * the old switcher painted for the open folder, now for any project, the
   * primary checkout among its rows. A refused read is cached as an empty list:
   * the submenu says so in its own row, and reopening the project does not
   * hammer a folder git will not open.
   */
  const loadProjectRepos = useCallback((path: string, refresh: boolean) => {
    setSubmenuLoading(true);
    void fetchGitRepos(path, refresh)
      .then((listed) => setSubmenuRepos((current) => ({ ...current, [path]: listed })))
      .catch(() => setSubmenuRepos((current) => ({ ...current, [path]: { repos: [], activeId: path } })))
      .finally(() => setSubmenuLoading(false));
  }, []);

  // Opening a project reads its checkouts once. The panel holds the open
  // folder's list already, so that row's submenu needs no request.
  useEffect(() => {
    if (!submenuProject) return;
    if (submenuProject === cwd && repos) return;
    if (submenuRepos[submenuProject]) return;
    loadProjectRepos(submenuProject, false);
  }, [submenuProject, cwd, repos, submenuRepos, loadProjectRepos]);

  const submenuList = submenuProject
    ? (submenuProject === cwd ? repos : (submenuRepos[submenuProject] ?? null))
    : null;
  const submenuName = submenuProject
    ? (projectRows.find((project) => project.path === submenuProject)?.name
        ?? submenuProject.split("/").pop()
        ?? submenuProject)
    : "";

  // One press opens the project's submenu; the press on the open row closes it.
  const toggleProjectSubmenu = useCallback((path: string) => {
    setSubmenuProject((current) => (current === path ? null : path));
  }, []);

  /**
   * A path the panel reads from git — repo-relative, as git names it — as the
   * absolute path a file tab is keyed by.
   *
   * Passing git's name straight to the shell opened a tab for `README.md`, and
   * the file route answered `Access denied` for a relative path: the panel showed
   * a tall empty view with one red word in it. The repository is the base, and a
   * path that is already absolute (a service result) is left alone.
   */
  const toAbsolutePath = useCallback((repoPath: string) => {
    const clean = repoPath.replace(/^\.\//, "");
    if (!clean) return target.cwd;
    if (clean.startsWith("/") || /^[A-Za-z]:[\\/]/.test(clean)) return clean;
    const base = target.cwd.endsWith("/") ? target.cwd.slice(0, -1) : target.cwd;
    return `${base}/${clean}`;
  }, [target.cwd]);

  const openFileDiff = useCallback((repoPath: string, label?: string, commitSha?: string) => {
    const absolute = toAbsolutePath(repoPath);
    const name = label ?? absolute.split("/").pop() ?? absolute;
    if (onOpenFileGitDiff) onOpenFileGitDiff(absolute, name, commitSha);
    else onOpenFile(absolute, name);
  }, [toAbsolutePath, onOpenFile, onOpenFileGitDiff]);

  // The Task Progress card's git glyph: the request to look at the commit page —
  // the changed files and the commit message, ready to check and commit.
  useEffect(() => {
    if (!gitLogRequest) return;
    setTab("commit");
  }, [gitLogRequest, setTab]);
  // A file's menu in the tree asked for its history: the log switches to that
  // file. The request is consumed at once — from then on the filter is the
  // panel's own state, and clearing it must not be undone by switching tabs
  // away and back.
  useEffect(() => {
    if (!fileHistoryPath) return;
    setTab("log");
    setFileFilter(fileHistoryPath);
    onGitFileRequestDone?.();
  }, [fileHistoryPath, onGitFileRequestDone, setTab]);

  const openFileAtRevision = useCallback(async (hash: string, filePath: string) => {
    if (!filePath) return;
    const result = await gitCommand<{ filePath: string; content: string }>(target, "openFileAtRevision", {
      hash,
      filePath,
    }).catch(() => null);
    if (!result) return;
    // The panel cannot mint a tab of its own; the shell opens the bytes it is handed.
    onOpenFile(result.filePath, `${result.filePath.split("/").pop()}@${hash.slice(0, 7)}`);
  }, [target, onOpenFile]);

  /* The picker is a drop-list button, so its face names the checkout the panel reads.
     The tooltip keeps what the face cannot: the full path and the branch. Switching to
     another repository clears the panel's snapshot (its answers belong to the checkout
     they were read for), so a read in flight says so: "detached HEAD" is a fact about
     HEAD, and during a switch it would be a lie. */
  const repoButtonName = activeCwd.split("/").pop() ?? activeCwd;
  const repoButtonTip = [
    activeCwd,
    current?.name ?? (snapshot.loading ? t("git.branchesLoading") : t("git.detached")),
  ].join("\n");

  /*
   * The view's controls, as one row.
   *
   * This used to be the Git view's own header band, a strip across the whole panel
   * above the branch column and the log. It is not a band any more: the same row is
   * drawn at the **top of the branches panel**, above the row that searches the
   * branches, and the log and the commit page sit below it. The row is a value here
   * because it belongs to the panel and not to one pane: the branches column carries
   * it on the Log tab, the phone's stack carries it as the page switch itself, and the
   * Commit page carries it at its head — so switching to Commit keeps every control
   * of the original header on screen while the branches list below gives its place
   * to the commit workflow.
   *
   * The header's `push` and `merge conflicts` buttons are gone with the band: a
   * button that opens a dialog nobody asked for, next to the branch menu that
   * already pushes, and a count that only mattered in a checkout mid-merge — which
   * the operation banner above names, with the merge/continue controls.
   */
  const panelToolbar = (
    <div className="git-panel-toolbar">
        <div className="git-repo-switcher">
          <button
            ref={repoButtonRef}
            type="button"
            className={`git-repo-button${reposOpen ? " is-open" : ""}`}
            aria-haspopup="menu"
            aria-expanded={reposOpen}
            aria-label={`${t("git.repoSwitcher")}: ${repoButtonName}`}
            onClick={toggleRepoMenu}
            title={repoButtonTip}
          >
            {/* A drop-list button in the app's shape: the checkout's folder, its name, and
                the chevron that says a list sits behind it. The full path and the branch
                are in the tooltip and in every row of the menu, so nothing is lost at the
                row's narrowest, where this name ellipsizes. */}
            <ProjectFolderIcon size={13} />
            <span className="git-repo-button-name">{repoButtonName}</span>
            <svg
              className="git-repo-button-caret"
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m7 10 5 5 5-5" />
            </svg>
          </button>
          {reposOpen && repoMenuPortalReady && typeof document !== "undefined" ? createPortal(
            <div
              ref={repoMenuRef}
              className={`native-popover app-menu git-repo-menu${submenuProject ? " git-repo-menu-worktrees" : ""}`}
              role="menu"
              aria-label={t("git.repoSwitcher")}
              style={repoMenuAt ? { top: repoMenuAt.top, left: repoMenuAt.left } : undefined}
            >
              {submenuProject ? (
                <>
                  <div className="git-repo-menu-header git-repo-menu-page-header">
                    <button type="button" className="git-repo-menu-page-title" onClick={() => setSubmenuProject(null)}>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="m15 18-6-6 6-6M9 12h12" />
                      </svg>
                      <span>{submenuName}</span>
                    </button>
                    <GitIconButton label={t("gitPanel.reload")} title={t("gitPanel.reload")} onClick={() => loadProjectRepos(submenuProject, true)}>
                      <GitRefreshIcon />
                    </GitIconButton>
                  </div>
                  {submenuLoading && !submenuList ? <div className="git-repo-row git-repo-empty">{t("git.repoLoading")}</div> : null}
                  {(submenuList?.repos ?? []).map((repo) => (
                    <button key={repo.id} type="button" role="menuitemradio" aria-checked={repo.id === activeCwd}
                      className={`git-repo-row${repo.id === activeCwd ? " is-selected" : ""}`}
                      onClick={() => {
                        setReposOpen(false);
                        setSubmenuProject(null);
                        setActiveCwd(repo.rootPath);
                        onSwitchRepository?.(repo.rootPath);
                      }}>
                      <span className="composer-plus-row-icon" aria-hidden="true">
                        {repo.isWorktree ? <WorktreeIcon size={16} /> : <ProjectFolderIcon size={16} />}
                      </span>
                      <span className="git-repo-row-name">{repo.label}</span>
                      <span className="git-repo-row-branch">{repo.branch ?? t("git.detached")}</span>
                    </button>
                  ))}
                  {submenuList && !submenuList.repos.length ? <div className="git-repo-row git-repo-empty">{t("git.repoNone")}</div> : null}
                </>
              ) : (
                <>
                  <div className="git-repo-menu-header">
                    <span>{t("git.repoProjects")}</span>
                    <GitIconButton label={t("gitPanel.reload")} title={t("gitPanel.reload")} onClick={() => void loadRepos(true)}>
                      <GitRefreshIcon />
                    </GitIconButton>
                  </div>
                  {/* The switcher's root page, first menu item above every project row:
                      one press makes the Git view read the checkout the panel's file
                      list shows — the mirror of the file list menu's `Git View
                      Worktree Folder` row. The press runs through the same switch the
                      worktree rows use. The check says the two views already read the
                      same checkout. */}
                  {fileListCwd ? (
                    <button type="button" role="menuitemradio" aria-checked={fileListCwd === activeCwd}
                      className={`git-repo-row${fileListCwd === activeCwd ? " is-selected" : ""}`}
                      title={fileListCwd}
                      onClick={() => {
                        setReposOpen(false);
                        setActiveCwd(fileListCwd);
                        onSwitchRepository?.(fileListCwd);
                      }}>
                      <span className="composer-plus-row-icon" aria-hidden="true"><FileListIcon size={16} /></span>
                      <span className="git-repo-row-name">{t("git.fileListWorktree")}</span>
                    </button>
                  ) : null}
                  {projectRows.map((project) => (
                    <button key={project.path} type="button" role="menuitem" aria-haspopup="menu"
                      aria-current={project.path === selectedProjectPath ? "true" : undefined}
                      className={`git-repo-row git-repo-project-row${project.path === selectedProjectPath ? " is-selected" : ""}`}
                      title={project.path} onClick={() => toggleProjectSubmenu(project.path)}>
                      <span className="composer-plus-row-icon" aria-hidden="true"><ProjectFolderIcon size={16} /></span>
                      <span className="git-repo-row-name">{project.name}</span>
                      <svg className="git-repo-row-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="m9 18 6-6-6-6" />
                      </svg>
                    </button>
                  ))}
                </>
              )}
            </div>,
            document.body,
          ) : null}
        </div>

        {/* The one "read again" goes directly after the repository it fetches: the press
            and its target are one gesture, and at the row's far end — across the strip and
            a spacer that grows with the column — it answered a repository the eye had
            already left. */}
        <GitIconButton
          label={t("gitPanel.reloadFetchTitle")}
          title={t("gitPanel.reloadFetchTitle")}
          onClick={() => void fetchAndReload()}
          disabled={fetching}
          plain
        >
          {/* The button's own glyph turns while the fetch runs: the press, the
              disabled control and the status row below all say the same thing
              at the same time. */}
          <span className={fetching ? "git-panel-spin" : undefined} aria-hidden="true">
            <GitRefreshIcon />
          </span>
        </GitIconButton>

        {/* Update from its upstream: the branch row menu's `updateBranch` for the
            branch this checkout stands on, beside the fetch that reads the remote
            it updates from. Icon only, like its neighbour: the row is glyph-wide
            presses, and the words live in the tooltip. */}
        <GitIconButton
          label={t("git.branchUpdate")}
          title={current?.upstream ? t("git.branchUpdateTitle") : t("gitPanel.updateUpstreamNoUpstream")}
          onClick={() => void updateFromUpstream()}
          disabled={fetching || updatingUpstream || Boolean(busy) || !current?.upstream}
          plain
        >
          <span className={updatingUpstream ? "git-panel-spin" : undefined} aria-hidden="true">
            <GitPullIcon />
          </span>
        </GitIconButton>

        {/* The row's free space goes in front of the strip, not behind it: the strip
            closes the row, so its last tab — `Commit` — ends on the column's border and
            its first lands on the seam of the commit page's strip one row below. */}
        <span className="git-toolbar-spacer" />

        {/* The strip is the phone's only page switch, so it carries the branch tree as
            its own row between Log and Commit. On the split the tree is always beside
            the log, so that row is not offered and a phone's `branches` tab — the panel
            starts on it — reads as Log. */}
        <GitTabs
          value={isNarrow ? tab : tab === "branches" ? "log" : tab}
          onChange={setTab}
          ariaLabel={t("gitPanel.title")}
          items={[
            { id: "log", label: t("git.tabLog"), icon: <GitLogIcon /> },
            ...(isNarrow
              ? [{ id: "branches" as PanelTab, label: t("git.branchesTitle"), icon: <GitBranchIcon /> }]
              : []),
            { id: "commit", label: t("git.tabCommit"), icon: <GitCommitIcon /> },
          ]}
        />
    </div>
  );

  /* The commit page, as one element.
   *
   * It fills the **branches column** — the phone's left tab and the split's left cell —
   * so the commits log beside it stays on screen: Commit is a swap of the branch tree,
   * not of the whole view. The element is a value because the two layouts (narrow and
   * split) need the same page, and only one of them is mounted at a time. */
  const commitPane = (
    <CommitPanel
      target={target}
      refreshToken={refreshToken}
      reloadToken={commitReadToken}
      currentBranch={current?.name ?? null}
      // The panel's read paints the tab's first rows; the page reads the working tree
      // again on every mount, so opening the Commit tab is a read, not a stale look
      // (and the manual switch bumps `commitReadToken`, which re-reads the panel's
      // rows and the badge too — the page's `Read Again` answered by the panel).
      changesSeed={workingChanges.data}
      onChanged={refresh}
      onOpenFile={(filePath) => onOpenFile(filePath, filePath.split("/").pop() ?? filePath)}
      // A shelf row's diff carries its entry: the tab opens with `stash@{n}` as the
      // diff source, and the server reads that entry's change to the file.
      onOpenFileDiff={({ filePath, label, shelfId }) => openFileDiff(filePath, label, shelfId)}
    />
  );

  /* The pages, each written once.
   *
   * The layout places them: the split's two columns, or the phone's stack. The branch
   * tree and the commits log are **kept mounted** while the other page is on screen and
   * merely hidden. Unmounting the tree is the reload of the branch tab the reader did not
   * ask for — its read, its filter, its folds and its scroll belong to the reader's
   * session, not to the tab — and unmounting the log is the graph walk and a page of
   * commits asked a second time on a tab click. The commit page is the one page that
   * mounts only while its tab is open, so the Log tab pays none of the working tree's
   * reads. */
  const branchSidebar = (
    <BranchSidebar
      target={target}
      refreshToken={refreshToken}
      // The panel's snapshot already answers these two; the tree
      // takes them and stays quiet until a refresh.
      branchesSeed={branches.data}
      remoteBranchesSeed={remoteBranches.data}
      selected={selectedRef}
      located={locatedRef}
      onLocate={locateBranch}
      revealRequest={branchRevealRequest}
      onRevealHandled={handleBranchRevealHandled}
      onSelect={(ref) => {
        setSelectedRef(ref);
        // On the phone the pages are tabs: picking a branch is the request to look at
        // its log.
        if (isNarrow) setTab("log");
      }}
      onChanged={refresh}
      onStatusNotice={setBranchNotice}
      onStatusWarning={setBranchWarning}
      onCompare={(ref) => current && setDialog({ kind: "compare", from: ref, to: identityOf(current) })}
      onAiMerge={onAiMerge ? (outcome, displayRef, level) => onAiMerge(activeCwd, outcome, displayRef, level) : undefined}
      onAiRebase={onAiRebase ? (outcome, displayRef) => onAiRebase(activeCwd, outcome, displayRef) : undefined}
      onOpenWorktree={(path) => {
        setActiveCwd(path);
        onSwitchRepository?.(path);
      }}
    />
  );

  const logPanel = (
    <LogPanel
      target={target}
      refreshToken={refreshToken}
      selectedRef={selectedRef}
      locateRequest={locateRequest}
      onLocateHandled={handleLocateHandled}
      onLocateBranchRef={revealBranchRef}
      onClearRef={() => setSelectedRef(null)}
      fileFilter={fileFilter}
      onClearFileFilter={() => setFileFilter(null)}
      currentBranch={current?.name ?? null}
      onChanged={refresh}
      onOpenFileDiff={({ file, label, to }) => openFileDiff(file, label, to)}
      onOpenFileAtRevision={(hash, filePath) => void openFileAtRevision(hash, filePath)}
      onOpenFileHistory={(filePath) => {
        setTab("log");
        setFileFilter(filePath);
      }}
      onOpenBlame={(filePath) => setDialog({ kind: "blame", filePath })}
      // The head's fold press belongs to the split, so only the wide layout hands it
      // over: the phone's pages have no column beside the log to fold.
      branchesCollapsed={branchesCollapsed}
      onToggleBranches={isNarrow ? undefined : toggleBranchesCollapsed}
    />
  );

  /* The phone's visible page is the toolbar's tab: the branch tree, the commits log, or
     the commit page — the same three pages the split shows side by side. */
  const narrowPane: PanelTab = tab;

  return (
      <GitPanelActiveContext.Provider value={active}>
      <GitOperationContext.Provider value={operationHost}>
      <div className="git-panel" id="git-panel" role="region" aria-label={t("gitPanel.title")} ref={panelRef}>
      <GitOperationBanner
        target={target}
        mergeState={mergeState.data}
        rebaseState={rebaseState.data}
        cherryPickState={cherryPickState.data}
        onChanged={refresh}
        onOperationError={setOperationError}
      />

      {/* A read git refused is no longer the panel's whole body (2026-12, by request). It used
          to replace every column with a red block and a `Read again` box, so one unreadable
          read — and the opening snapshot has five slices — hid the branches, the log and the
          working tree that had been read. The panel keeps its layout; git's sentence goes down
          to the foot row with the triangle, and the row's press asks for the read again. */}
      <GitStatusContext.Provider value={statusHost}>
        <div className="git-panel-body" ref={bodyRef}>
          {/* The body carries both columns on **both** tabs. `git-panel-tab-pane` is
              `display: contents`, so the columns stay the body's own flex items. The Commit
              tab swaps the **side column's page** (the branch tree becomes the commit page)
              and the commits log beside it keeps its column. The tree is hidden while the
              commit page shows, never unmounted: switching back from Commit is a look at
              the branches exactly where the reader left them. The Git view as a whole is on
              screen, so `GitPanelActiveContext` answers as it did: nothing new is asked for,
              and the watcher stream and the view's own refresh buttons stay the only things
              that move the reads. */}
          <div className="git-panel-tab-pane">
            {isNarrow ? (
              <div className="git-narrow">
                {/* The toolbar's strip above is the phone's page switch: the second row of
                    tabs under it used to repeat the same choice (the branch tree, the log)
                    one line below the strip, under the branch search. */}
                {panelToolbar}
                {/* The branch tree is **kept mounted** behind the commit page (hidden, not
                    unmounted) — that is the switch back the reader must not pay for. The
                    phone's log and commit pages mount on their page, as they did: the
                    commit page's working-tree read and the log's graph walk belong to the
                    page that is on screen, and the phone's stack is the one place where
                    only one page is ever wanted at a time. */}
                <div className="git-side-pane" hidden={narrowPane !== "branches"}>{branchSidebar}</div>
                {narrowPane === "commit" ? <div className="git-side-pane">{commitPane}</div> : null}
                {narrowPane === "log" ? <div className="git-side-pane">{logPanel}</div> : null}
              </div>
            ) : (
              /* The divider's own track is zero-wide: the handle is 12px with -6px margins,
                 so it sits centred on the line between the two columns and its 1px mark
                 lands on the columns' own border. A track of 6px left an empty band there,
                 and every horizontal rule of the log — the section header's under the title,
                 the commit detail's above its message — stopped 6px short of that border
                 instead of meeting it. */
              <div
                className="git-log-split"
                ref={splitBoxRef}
                data-branches-fold={branchesFold ?? undefined}
                data-branches-collapsed={branchesCollapsed ? "true" : undefined}
                style={{
                  gridTemplateColumns: branchesCollapsed
                    ? "0px 0px minmax(0, 1fr)"
                    : `${split}px 0px minmax(0, 1fr)`,
                }}
              >
                {/* The controls live at the head of the side column, above the branch search;
                    the column is the box that carries them, so the split's grid item is the
                    column and not the tree alone. On the Commit tab this column is the commit
                    page, and the tree it replaces stays mounted. The id is the **Commits** head's
                    fold press's `aria-controls`: the press names the whole column. */}
                <div className="git-side-column" id="git-side-column">
                  {panelToolbar}
                  <div className="git-side-pane" hidden={tab === "commit"}>{branchSidebar}</div>
                  {tab === "commit" ? commitPane : null}
                </div>
                <div
                  className="panel-resize-handle git-split-resizer"
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={t("git.resizeBranches")}
                  tabIndex={0}
                  onPointerDown={(event) => {
                    event.preventDefault();
                    const startX = event.clientX;
                    const startSplit = split;
                    const onMove = (moveEvent: PointerEvent) => {
                      const next = clampSplit(startSplit + (moveEvent.clientX - startX));
                      setSplit(next);
                      writeStoredSplit(next);
                    };
                    const onUp = () => {
                      window.removeEventListener("pointermove", onMove);
                      window.removeEventListener("pointerup", onUp);
                    };
                    window.addEventListener("pointermove", onMove);
                    window.addEventListener("pointerup", onUp);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                      const next = clampSplit(split + (event.key === "ArrowLeft" ? -16 : 16));
                      setSplit(next);
                      writeStoredSplit(next);
                    }
                  }}
                />
                {logPanel}
              </div>
            )}
          </div>
        </div>
      </GitStatusContext.Provider>

      <div className="git-panel-status" role="status">
        {/* The watcher says itself, and it leads the row: the file header's live dot, the
            same 6px `--success` dot and its halo (`file-viewer-live-indicator` inside
            `.is-live`), in place of the sentence "watching the repository" and at the row's
            leading edge, where the header puts its own dot before the file's name
            (2026-12, by request).

            The words stay on the dot as its **accessible name only**, never as a native
            `title` (2026-02, by request: "hovering any message on the git view bottom status
            bar must never pop the small tip — the big tip is enough"). A `title` is the one
            tip this row cannot control: it is slow, it lands under the pointer over the
            panel, it clips git's own words mid-word, and for a refusal it paints the sentence
            the row already prints a second time, beside the app's tip that prints it whole.
            So the row wears no native tooltip at all — the app's `TopbarTip` is its only tip —
            and `aria-label` keeps the dot named for a screen reader. */}
        <span
          className="git-status-live file-viewer-live-status is-live"
          aria-label={t("i18n.liveSync")}
        >
          <span className="file-viewer-live-indicator" />
        </span>
        {busy ? (
          <span className="git-status-busy">
            {/* A running operation is named **and** shown moving. The row used to
                print the bare label ("Fetch its remote"), which reads as a fact
                about the repository a second after the press and a second before
                git answers. The mark is appended here — never baked into the
                translations, which are menu labels too — and `withRunningMark`
                adds it once, so "Fetching the remotes…" keeps one tail. The glyph
                is the refresh arrow the header's fetch button carries. */}
            <span className="git-panel-spin" aria-hidden="true">
              <GitRefreshIcon />
            </span>
            <span className="git-status-item">{withRunningMark(busy)}</span>
          </span>
        ) : current ? (
          <>
            <span className="git-status-item">{current.name}</span>
            {current.ahead || current.behind ? (
              <span className="git-status-item">{t("git.aheadBehind", { ahead: current.ahead, behind: current.behind })}</span>
            ) : null}
            {current.upstream ? <span className="git-status-item">→ {current.upstream}</span> : null}
          </>
        ) : (
          <span className="git-status-item">{branches.loading ? t("git.branchesLoading") : t("git.detached")}</span>
        )}
        <span className="git-toolbar-spacer" />
        {fetchNotice ? <span className="git-status-item git-status-dim">{fetchNotice}</span> : null}
        {/* The branch tree's news: its bulk delete's `Deleting branch 2 of 5`, then what was
            deleted and what git refused. The row is a live region, so the sentence is
            announced as it changes, and the batch's count rides beside the running
            operation's label rather than replacing it. */}
        {/* A ref git would not delete is said here, not under the rows (2026-12, by request):
            the triangle in the warning ink is the part that says "this one did not go", and
            git's own words name it. The tree's summary stays up longer than this sentence —
            six seconds is the panel's measure for a sentence about one press. */}
        {branchWarning ? (
          /* One line of the tree's refusal, and the tip a hover **or a tap** opens (2026-02,
             by request: "on any device, I should be able to click the error or warning on the
             git view bottom status bar to see its details"). The batch's sentence is built
             line per refused ref; the row prints its first, the tip carries the rest. */
          <GitStatusWarningItem
            text={branchWarning.split("\n")[0]}
            title={t("git.operationErrorTitle")}
            fullText={branchWarning}
          />
        ) : null}
        {/* An operation git refused is said the way the row says a ref it would not delete
            (2026-12, by request): the triangle, then git's news, and the whole answer — the
            `hint:` lines and all — in the tip a hover or a tap opens. One line in the row,
            because the row is one line; the tip, because the row cannot fit the rest. */}
        {/* The banner's refusal and a view's refusal are the row's two warning items, and a
            refused `git continue` lands in **both**: the banner hands its own words up, and the
            mutation hook reports the same request to its keyed notice. Printed twice, the row
            carries two anchors and a hover opens two boxes — the app's tip and the second
            anchor's tip — over the panel (2026-02, by request: "the small tip is redundant,
            the big tip is enough"). The row prints a refusal once: the view's notice wins when
            it says the same thing, because it is the copy that carries the press and git's
            recovery line, and the banner's copy is kept only when it names a different
            failure. */}
        {operationError && !sameNewsAsStatusNotice(operationError, statusNotice) ? (
          <GitStatusWarningItem
            text={gitOperationErrorSummary(operationError)}
            title={t("git.operationErrorTitle")}
            fullText={operationError}
          />
        ) : null}
        {/* What a view reported git refused: the same shape as the two above, because it is the
            same kind of news — the triangle, one line of git's words, the whole answer in the
            tip — and it carries the press the red block used to own (2026-12, by request). */}
        {statusNotice ? (
          <GitStatusWarningItem
            text={statusNotice.notice.text}
            title={statusNotice.notice.title ?? t("git.readErrorTitle")}
            fullText={statusNotice.notice.fullText}
            actionLabel={statusNotice.notice.actionLabel}
            onAction={statusNotice.onAction}
          />
        ) : null}
        {/* More than one surface refused at once (the tree's read and the commit page's): the row
            wears the newest and says how many it is not showing, because a silent count is how a
            second failure hides. */}
        {hiddenStatusNotices ? (
          <span className="git-status-item git-status-dim">
            {t("git.statusMoreNotices", { count: hiddenStatusNotices })}
          </span>
        ) : null}
        {branchNotice ? <BranchStatusItem message={branchNotice} /> : null}
      </div>

      {dialog?.kind === "blame" ? (
        <BlameDialog target={target} filePath={dialog.filePath} onClose={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === "compare" ? (
        <CompareDialog
          target={target}
          from={dialog.from}
          to={dialog.to}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </div>
    </GitOperationContext.Provider>
    </GitPanelActiveContext.Provider>
  );
}
/** The branch tree's sentence in the panel's bottom status row (2026-12, by request).
 *
 *  The tone picks the shape, and the tone is the tree's to pick: a batch that finished cleanly
 *  is the check and `4 branches have been deleted.` in the success ink, for six seconds; the
 *  progress line and a batch that met a refusal are the row's dim news, beside the running
 *  operation's own label. The words are the part that ellipsizes in a narrow side column, the
 *  glyph the part that never shrinks. */
function BranchStatusItem({ message }: { message: GitStatusMessage }) {
  if (message.tone === "success") {
    return (
      <span className="git-status-success">
        <GitSuccessIcon />
        <span className="git-status-item">{message.text}</span>
      </span>
    );
  }
  return <span className="git-status-item git-status-dim">{message.text}</span>;
}

/**
 * Whether the banner's refusal is the news the foot row already wears (2026-02, by request:
 * "hovering a message on the git view's bottom status bar pops a small tip — redundant, the
 * big tip is enough").
 *
 * A refused `git merge --continue` is reported **twice**. `GitOperationBanner` hands its own
 * words up through `onOperationError`, and the same request went through the mutation hook,
 * whose keyed notice the row wears with the dismiss press. The row then holds two warning
 * items, so it has two anchors, and one hover opens two boxes over the panel: one prints
 * git's answer, the other prints the same answer with the recovery line — the second box
 * repeats news the reader is looking at, and a second box over the panel is what the report
 * calls the small tip.
 *
 * The row's own one line is the comparison, because that is the words the reader sees
 * (`gitOperationErrorSummary` of each side); a notice whose whole text **starts with** the
 * banner's message is the same refusal with the recovery line added, and counts too. A banner
 * refusal that names a different failure keeps its place in the row: this silences a
 * duplicate, never news.
 */
function sameNewsAsStatusNotice(
  operationError: string,
  statusNotice: { notice: GitStatusNotice } | null,
): boolean {
  if (!statusNotice) return false;
  const { text, fullText } = statusNotice.notice;
  const rowLine = (text ?? "").trim();
  if (rowLine && gitOperationErrorSummary(operationError).trim() === rowLine) return true;
  const banner = operationError.trim();
  const notice = (fullText ?? text ?? "").trim();
  return Boolean(banner) && Boolean(notice) && notice.startsWith(banner);
}

function identityOf(branch: BranchInfo): GitRefIdentity {
  return { type: "local", name: branch.name, fullRef: branch.fullRef };
}

/**
 * The row of presses that gets a checkout out of a merge, a rebase or a cherry-pick.
 *
 * It is the controls and nothing else (2026-12, by request): git's answer to a refused
 * `continue` used to be printed in this row, and a rebase's answer is a wall — the
 * progress token, the `error:` line, six `hint:` lines, a restatement — which filled the
 * branch column in red and pushed the branches the reader was at off the screen. The
 * refusal goes up to the panel's foot row (`onOperationError`), where the triangle marks
 * it, one line names it, and a hover opens the whole answer in the app's tip.
 */
function GitOperationBanner({
  target,
  mergeState,
  rebaseState,
  cherryPickState,
  onChanged,
  onOperationError,
}: {
  target: GitTarget;
  mergeState: MergeState | null;
  rebaseState: { isRebasing: boolean; branchName?: string; step?: number; totalSteps?: number } | null;
  cherryPickState: CherryPickState | null;
  onChanged: () => void;
  /** git's answer, handed to the panel's foot row. Called with `null` when there is none. */
  onOperationError?: (message: string | null) => void;
}) {
  const { t } = useI18n();
  const [failed, setFailed] = useState<string | null>(null);
  const host = useGitOperationHost();
  const run = useCallback(
    async (command: string, params: Record<string, unknown>) => {
      // The banner runs its own `gitCommand`, so it reports the operation the way
      // the mutation hook does: the panel's status row names it (continuing a rebase
      // is a minute of git) and clears when the answer lands, success or git's words.
      const operation = host.report(describeGitOperation(t, command, params));
      setFailed(null);
      try {
        await gitCommand(target, command, params);
        onChanged();
      } catch (error) {
        setFailed((error as Error).message);
      } finally {
        host.settle(operation);
      }
    },
    [target, host, onChanged, t],
  );

  /** Whether git is in one of the operations this row is the controls for. */
  const operating = Boolean(mergeState?.isMerging || rebaseState?.isRebasing || cherryPickState?.isCherryPicking);

  // The refusal is the panel's news, not this row's: see the note above. The banner keeps the
  // press that met it, because it is the one that knows git's words, and hands the words down.
  useEffect(() => {
    onOperationError?.(failed);
  }, [failed, onOperationError]);

  // The operation is over — the continue landed, the abort finished, the reader resolved it
  // in their own terminal. The refusal was about that operation, so it leaves with it: the
  // foot row does not go on accusing a checkout that is clean again.
  useEffect(() => {
    if (!operating) setFailed(null);
  }, [operating]);

  if (!operating) return null;

  const rebase = rebaseState?.isRebasing ? rebaseState : null;
  const cherry = cherryPickState?.isCherryPicking ? cherryPickState : null;
  const label = rebase
    ? t("git.rebasing", {
      branch: rebase.branchName ?? "",
      step: rebase.step ?? 0,
      total: rebase.totalSteps ?? 0,
    })
    : cherry
      ? t("git.cherryPicking")
      : t("git.merging", { head: mergeState?.mergeHead?.slice(0, 8) ?? "" });

  return (
    <div className="git-operation-banner" role="status">
      <span className="git-operation-label">{label}</span>
      <span className="git-toolbar-spacer" />
      {rebase ? (
        <>
          <button type="button" className="git-inline-button" onClick={() => void run("rebaseAction", { action: "continue" })}>
            {t("git.rebaseContinue")}
          </button>
          <button type="button" className="git-inline-button" onClick={() => void run("rebaseAction", { action: "skip" })}>
            {t("git.rebaseSkip")}
          </button>
          <button type="button" className="git-inline-button is-danger" onClick={() => void run("rebaseAction", { action: "abort" })}>
            {t("git.rebaseAbort")}
          </button>
        </>
      ) : null}
      {cherry ? (
        <>
          <button type="button" className="git-inline-button" onClick={() => void run("cherryPickAction", { action: "continue" })}>
            {t("git.cherryContinue")}
          </button>
          <button type="button" className="git-inline-button" onClick={() => void run("cherryPickAction", { action: "skip" })}>
            {t("git.cherrySkip")}
          </button>
          <button type="button" className="git-inline-button is-danger" onClick={() => void run("cherryPickAction", { action: "abort" })}>
            {t("git.cherryAbort")}
          </button>
        </>
      ) : null}
      {mergeState?.isMerging && !rebase && !cherry ? (
        <>
          <button type="button" className="git-inline-button is-danger" onClick={() => void run("mergeAction", { action: "abort" })}>
            {t("git.mergeAbort")}
          </button>
          <button type="button" className="git-inline-button is-primary" onClick={() => void run("mergeAction", { action: "continue" })}>
            {t("git.mergeContinue")}
          </button>
        </>
      ) : null}
    </div>
  );
}

function clampSplit(value: number) {
  return Math.max(SPLIT_MIN, Math.min(SPLIT_MAX, Math.round(value)));
}

function readStoredSplit(): number {
  try {
    const raw = window.localStorage.getItem(SPLIT_STORAGE_KEY);
    const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
    return Number.isFinite(parsed) ? clampSplit(parsed) : 232;
  } catch {
    return 232;
  }
}

function writeStoredSplit(value: number) {
  try {
    window.localStorage.setItem(SPLIT_STORAGE_KEY, String(value));
  } catch {
    // Private mode: the split is a convenience, not state worth failing over.
  }
}

/** The branches column's fold, remembered beside the split's width: a reader who
 *  collapsed the tree to keep only **Commits** (2026-01, by request) reopens the view
 *  the same way. */
const BRANCHES_COLLAPSED_STORAGE_KEY = "pi-git-branches-collapsed";

/** The grid track's fold in ms. One number with the File List's own curve (the
 *  `width 220ms ease` of `.file-tree-panel`): the two folds in the app move on the
 *  same beat, and the phase timeout below is derived from it. */
const BRANCHES_FOLD_MS = 220;

function readStoredBranchesCollapsed(): boolean {
  try {
    return window.localStorage.getItem(BRANCHES_COLLAPSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeStoredBranchesCollapsed(collapsed: boolean) {
  try {
    window.localStorage.setItem(BRANCHES_COLLAPSED_STORAGE_KEY, collapsed ? "1" : "0");
  } catch {
    // Private mode: the fold is a convenience, not state worth failing over.
  }
}