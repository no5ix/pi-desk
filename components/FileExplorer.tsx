"use client";

import { forwardRef, useState, useCallback, useEffect, useImperativeHandle, useMemo, useRef, type CSSProperties, type ReactNode } from "react";
import { getFileIcon, FolderIcon } from "./FileIcons";
import { DismissButton } from "./DismissButton";
import {
  encodeFilePathForApi,
  getFileDirectory,
  getFileName,
  getRelativeFilePath,
  joinFilePath,
  normalizeFilePathSlashes,
} from "@/lib/file-paths";
import { compareSourceAfterDelete, compareSourceAfterMove, compareWithBaselineAction } from "@/lib/file-compare-ui";
import { openGitHubBlamePage } from "./git/git-api";
import type { GitFileStatus, GitFileStatusKind, GitStatusResponse } from "@/lib/git-types";
import type { FileIndexEntry } from "@/lib/file-fuzzy";
import { uploadFiles, type DroppedItem, type UploadConflictStrategy, type UploadError, type UploadResponse } from "@/lib/file-upload-client";
import { droppedItems } from "@/hooks/useDragDrop";
import { buildSearchTree, type SearchTreeNode } from "@/lib/search-tree";
import type { FileTreeHiddenReason } from "@/lib/file-tree-visibility";
import { useI18n } from "@/hooks/useI18n";
import type { Translate } from "@/lib/i18n/types";
import { APP_PREF_KEYS, getPref, setPref } from "@/lib/app-prefs";
import { isImeComposing } from "@/lib/ime";
import { errorMessage } from "@/lib/errors";
import { ChatConfirmDialog } from "./ChatConfirmDialog";
import {
  FileTreeMenu,
  FileTreeRowMenuButton,
  useFileTreeMenu,
  type FileTreeMenuItem,
} from "./FileTreeMenu";
import { childDirectoriesOf, directoryCache } from "@/lib/file-listing-cache";
import { needsPanelRead, panelReadFolderChanged, panelReadSignature } from "@/lib/panel-read-rule";
import { fetchWithDeadline, isRequestTimeout, PANEL_READ_TIMEOUT_MS } from "@/lib/fetch-timeout";
import { perf } from "@/lib/perf-marks";
import { revealFileLabel } from "@/lib/file-context-menu";
import { buildFileActionItems } from "@/lib/file-action-items";
import { requestFileOperation } from "@/lib/file-ops-client";
import { copyText } from "@/lib/clipboard";
import { applySidebarFold, SIDEBAR_FOLD_SETTLE_MS } from "@/lib/sidebar-fold-motion";

/** Why a listed entry is specially treated. */
type HiddenReason = Exclude<FileTreeHiddenReason, "always">;

/**
 * The row menu's whole contract, as one prop.
 *
 * A row asks the tree to open its menu (the tree owns the items, the callbacks
 * and the messages), and it hosts the two inline editors a menu starts: the
 * rename field in the row, and the name field for a new file or folder at the
 * top of the folder that is being created.
 */
export interface TreeRowActions {
  menuLabel: string;
  openMenu: (anchor: Element, node: FileNode) => void;
  /** The row whose name is being edited, and the field's value. */
  renamingPath: string | null;
  renameValue: string;
  onRenameChange: (value: string) => void;
  onRenameCommit: () => void;
  onRenameCancel: () => void;
  /** The folder a new file or folder is being named in. */
  creating: { directory: string; kind: "file" | "directory" } | null;
  createValue: string;
  onCreateChange: (value: string) => void;
  onCreateCommit: () => void;
  onCreateCancel: () => void;
  /** A path an operation is running on; its row shows the wait, not a spinner storm. */
  busyPath: string | null;
  /** A paste is queued: a folder's menu offers it. */
  pasteCount: number;
}

interface FileEntry {
  name: string;
  isDir: boolean;
  size: number;
  modified: string;
  /** Where a directory link leads when that is outside the browsable roots. */
  outsideLinkTarget?: string;
  /** That target contains the project or the home folder. */
  outsideLinkEncloses?: boolean;
  hidden?: HiddenReason;
}

interface FileNode {
  name: string;
  fullPath: string;
  isDir: boolean;
  size: number;
  children?: FileNode[];
  loaded?: boolean;
  outsideLinkTarget?: string;
  outsideLinkEncloses?: boolean;
  hidden?: HiddenReason;
}

interface Props {
  cwd: string;
  /**
   * Whether the list is on screen. The shell keeps the tree mounted while the right
   * sidebar is closed and while its own toggle is off, so opening it again is a look at
   * the folders that are already there: a hidden tree lists nothing, and showing it
   * again is not a new listing. The reads are the first show, a `cwd` of another
   * project, the hidden-entries switch and the tree's own refresh button.
   */
  active?: boolean;
  onOpenFile: (filePath: string, fileName: string, options?: OpenFileOptions) => void;
  refreshKey?: number;
  onAtMention?: (relativePath: string, isDir: boolean) => void;
  onAtMentions?: (relativePaths: string[]) => void;
  onUploadBusyChange?: (busy: boolean) => void;
  changesCollapsed: boolean;
  onChangesCountChange?: (count: number) => void;
  fileSearchOpen?: boolean;
  onFileSearchOpenChange?: (open: boolean) => void;
  /** The workspace content search, drawn by the shell in this box's space. */
  contentSearchPanel?: (scope: string | null) => ReactNode;
  /**
   * The shell raises this to open the search box in a mode: the panel strip's
   * magnifier and ⌥⇧F. The token counts presses, so the same request twice opens
   * the box again rather than repeating something already answered.
   */
  searchRequest?: { mode: "names" | "content"; token: number } | null;
  /**
   * The two comparison presses, one row each, handed to the shell that owns the
   * mark (`lib/file-compare-ui.ts`). "Select for Compare" marks this row's file as
   * the baseline; "Compare with X" opens the marked baseline against it. The
   * explorer's row menu and the tab bar's menu are the same workflow seen from two
   * surfaces, and a mark kept inside the explorer is news to neither of them.
   */
  onCompareSelect: (filePath: string) => void;
  onCompareWith: (filePath: string) => void;
  /** The file marked as the comparison's baseline, kept by the shell. */
  compareSource: string | null;
  /** A rename takes the mark with the file; a delete drops it. */
  onCompareSourceChange: (source: string | null) => void;
  /** The git history of one path, in the Git panel. */
  onShowFileHistory?: (filePath: string) => void;
  /** The Git panel's open state, for the folder's "Show Git Changes". */
  gitPanelOpen?: boolean;
  onGitPanelOpenChange?: (open: boolean) => void;
}

export interface FileExplorerHandle {
  openUploadPicker: () => void;
  /**
   * Read the tree again — the reader's own refresh, the one that replaces the automatic
   * reload the panel used to do on every finished run. It bumps the tree's refresh key,
   * so the root, the changed-files list and every open folder re-list; a collapsed
   * folder stays collapsed and reads when it next opens.
   */
  refresh: () => void;
}

type UploadPhase = "idle" | "checking" | "uploading";

interface UploadSummary {
  /** The folder the files went to: the project root, or the folder they were dropped on (F4). */
  directory: string;
  uploaded: string[];
  skipped: string[];
  errors: UploadError[];
}

interface PendingConflict {
  directory: string;
  files: File[];
  conflicts: string[];
  nonReplaceable: string[];
}

async function responseError(res: Response, fallback: string): Promise<Error> {
  let message = `${fallback} (HTTP ${res.status})`;
  try {
    const data = await res.json() as { error?: string };
    if (data.error) message = data.error;
  } catch {
    // ignore non-JSON error bodies
  }
  return new Error(message);
}

/** How many of a fresh listing's folders are prefetched. The reader opens one at
 * a time; six answers the next click without spending the browser's whole
 * connection budget on folders nobody will open. */
const PREFETCH_CHILD_DIRS = 6;

/** A directory with at most this many folders is prefetched whole. Above it the
 * tree prefetches its top only: a home directory or a workspace root is a hundred
 * folders, and the reader opens one. */
const PREFETCH_ALL_UNDER = 12;

/** A listing read gets the tree's deadline, and the caller's words for missing it. */
interface ListingRequestOptions {
  deadlineMessage?: string;
}

async function fetchRawEntries(dirPath: string, options: ListingRequestOptions = {}): Promise<FileEntry[]> {
  // The deadline is the tree's, not the server's: with the page's streams holding the
  // browser's six HTTP/1.1 connections, this listing sat queued for 1–3 minutes (measured
  // with the right sidebar open), and the panel said "No files found" the whole time.
  const res = await fetchWithDeadline(
    `/api/files/${encodeFilePathForApi(dirPath)}?type=list`,
    PANEL_READ_TIMEOUT_MS,
    { cache: "no-store" },
    { message: options.deadlineMessage },
  );
  if (!res.ok) throw await responseError(res, "Failed to load files");
  const data = await res.json() as { entries?: FileEntry[] };
  return data.entries ?? [];
}

/**
 * One directory's entries, from the tree's listing cache.
 *
 * The server answers a warm directory in 12–26 ms (measured on a production
 * build), so the waits a reader feels are requests the tree itself makes twice:
 * the development double effect, a refresh bump, a folder collapsed and reopened,
 * an expansion that races the prefetch. The cache joins those into one request, and
 * a folder's child directories are prefetched behind it, so the next click is
 * answered from the cache instead of waiting on a request and a git spawn.
 */
/** A listing's entries, as the tree's rows. One shape, for the request and for the
 *  cache's photograph (the folder switch that paints from the shelf). */
function nodesOfEntries(entries: readonly FileEntry[], dirPath: string): FileNode[] {
  return entries.map((e) => ({
    name: e.name,
    fullPath: joinFilePath(dirPath, e.name),
    isDir: e.isDir,
    size: e.size,
    children: e.isDir ? [] : undefined,
    loaded: !e.isDir,
    outsideLinkTarget: e.outsideLinkTarget,
    outsideLinkEncloses: e.outsideLinkEncloses,
    hidden: e.hidden,
  }));
}

async function fetchEntries(dirPath: string, force = false, options: ListingRequestOptions = {}): Promise<FileNode[]> {
  // What the tree's first row waited for, and whether the cache answered. The
  // listing itself is a directory read plus `git check-ignore` (and a
  // `git ls-files` when something matched), so the split between the cache and
  // the request is the number that matters.
  const statsBefore = directoryCache.stats();
  const done = perf.start("files.listing", { forced: force });
  const entries = await directoryCache.list(dirPath, false, () => fetchRawEntries(dirPath, options), { force });
  const statsAfter = directoryCache.stats();
  done({
    entries: entries.length,
    fromCache: statsAfter.hits > statsBefore.hits,
    request: statsAfter.fetches > statsBefore.fetches,
    joined: statsAfter.inflightJoins > statsBefore.inflightJoins,
  });
  const children = childDirectoriesOf(entries, dirPath, (entry) => entry.name, (entry) => entry.isDir);
  // A small folder is worth having whole; a big one (a home directory, a
  // workspace root) is prefetched only at its top, so the tree never spends the
  // browser's connection budget on folders nobody will open.
  const prefetchable = children.length <= PREFETCH_ALL_UNDER ? children : children.slice(0, PREFETCH_CHILD_DIRS);
  if (prefetchable.length > 0) void directoryCache.prefetch(prefetchable, false, (child) => fetchRawEntries(child, options));
  return nodesOfEntries(entries, dirPath);
}

// Sends the target the operator was shown, so a link pointed elsewhere since
// the listing is refused instead of granting a directory nobody looked at.
async function allowOutsideLink(linkPath: string, target: string): Promise<void> {
  const res = await fetch(`/api/files/${encodeFilePathForApi(linkPath)}?type=allow-link`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ target }),
  });
  if (!res.ok) throw await responseError(res, "Failed to allow the linked folder");
}

async function fetchGitStatus(cwd: string, fresh = false): Promise<GitStatusResponse> {
  const params = new URLSearchParams({ cwd });
  // The reader's refresh is a fresh look; a mount takes the answer the server
  // read a moment ago (see `STATUS_MEMO_MS` in `lib/git-changes.ts`).
  if (fresh) params.set("fresh", "1");
  // Same queue as the listing: a starved git status is a change list that never arrives,
  // so it gets the same deadline rather than an empty "no changes" group.
  const res = await fetchWithDeadline(`/api/git/status?${params.toString()}`, PANEL_READ_TIMEOUT_MS);
  if (!res.ok) throw new Error(`Failed to load Git status (HTTP ${res.status})`);
  return res.json() as Promise<GitStatusResponse>;
}

const GIT_STATUS_KEYS: Record<GitFileStatusKind, string> = {
  modified: "files.modified",
  added: "files.added",
  deleted: "files.deleted",
  renamed: "files.renamed",
  untracked: "files.untracked",
  conflict: "files.conflict",
};

const GIT_STATUS_COLORS: Record<GitFileStatusKind, string> = {
  modified: "#d6a84b",
  added: "var(--success)",
  deleted: "var(--danger)",
  renamed: "#60a5fa",
  untracked: "var(--success)",
  conflict: "var(--danger)",
};

function GitStatusBadge({ status, t }: { status: GitFileStatus; t: Translate }) {
  return (
    <span
      title={t(GIT_STATUS_KEYS[status.status])}
      aria-label={t(GIT_STATUS_KEYS[status.status])}
      style={{
        width: 14,
        height: 14,
        flexShrink: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        color: GIT_STATUS_COLORS[status.status],
        fontFamily: "var(--font-mono)",
        fontSize: "var(--fs-micro)",
        fontWeight: "var(--fw-semibold)",
      }}
    >
      {status.code}
    </span>
  );
}

function MentionIcon({ size = 11 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
    </svg>
  );
}

function OutsideLinkIcon({ size = 11 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M15 3h6v6" />
      <path d="M10 14 21 3" />
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    </svg>
  );
}

// Git-ignored entries are dimmed and identify the reason in the name's tooltip.
// Other entries, including generated folder names outside Git, use normal ink.

// Git-ignored entries are dimmed and identify the reason in the name's tooltip.
const HIDDEN_ENTRY_OPACITY = 0.55;
const HIDDEN_REASON_KEYS = {
  ignored: "files.hiddenIgnored",
} as const satisfies Record<HiddenReason, string>;

/**
 * The fold state of one folder's children box, on the same engine as the
 * branch panel's group folders (lib/sidebar-fold-motion.ts, used by
 * components/git/branch/BranchSidebar.tsx).
 *
 * `closing` keeps a collapsed folder's rows mounted for the length of the
 * height transition, and `settle` releases them when the height reaches zero —
 * the rows unmount at the end of the motion, not on a timer. `opening` marks a
 * folder opened by a click: a box that mounts open (the root row, a reveal,
 * search results) is settled open and must not play. The answer is decided
 * **during render**, one step per toggle — an effect-computed answer lands a
 * frame late, and the collapsing box collapses twice (useProjectFold's lesson).
 */
function useFolderFold(open: boolean) {
  const [fold, setFold] = useState(() => ({ from: open, closing: false, opening: false }));
  if (fold.from !== open) {
    setFold({ from: open, closing: !open, opening: open });
  }
  const settle = useCallback(() => {
    setFold((prev) => (prev.closing ? { ...prev, closing: false } : prev));
  }, []);
  const closing = fold.closing;
  // The safety net useProjectFold carries: a transition that never reports
  // (a hidden panel, a background tab) must not pin the closing rows forever.
  useEffect(() => {
    if (!closing) return;
    const timer = setTimeout(settle, SIDEBAR_FOLD_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [closing, settle]);
  return { closing: fold.closing, opening: fold.opening, settle };
}

export function TreeNode({
  node,
  depth,
  cwd,
  onOpenFile,
  onAtMention,
  expandedPaths,
  onToggleExpanded,
  refreshToken,
  highlightedPaths,
  gitStatusByPath,
  changedDirectoryPaths,
  parentHidden,
  dropTargetPath,
  onDropFiles,
  onDropTargetChange,
  actions,
  t,
  managedChildren = false,
  isRoot = false,
}: {
  node: FileNode;
  depth: number;
  cwd: string;
  onOpenFile: (filePath: string, fileName: string, options?: OpenFileOptions) => void;
  onAtMention?: (relativePath: string, isDir: boolean) => void;
  expandedPaths: Set<string>;
  onToggleExpanded: (fullPath: string, open: boolean) => void;
  refreshToken?: string;
  highlightedPaths: Set<string>;
  gitStatusByPath: Map<string, GitFileStatus>;
  changedDirectoryPaths: Set<string>;
  /** Set inside a Git-ignored directory: its entries inherit the reason when Git has no answer. */
  parentHidden?: HiddenReason;
  /** F4: the folder row a file drag is over; files dropped on a folder upload into it. */
  dropTargetPath?: string | null;
  onDropFiles?: (directory: string, items: DroppedItem[]) => void;
  onDropTargetChange?: (path: string | null) => void;
  /** The row's menu, the rename field and the new-file field (see TreeRowActions). */
  actions?: TreeRowActions;
  t: Translate;
  /**
   * The rows are the tree's own listing, not this row's to read.
   *
   * The project's row is the folder the whole tree is showing, and the tree has
   * already listed it: a row that listed its own folder again would ask for the
   * root a second time on every refresh and every hidden-entries switch. A managed
   * row shows the children it is handed and never lists itself; the tree's own
   * request is what moves them.
   */
  managedChildren?: boolean;
  /**
   * The project's own row. It is the folder the whole list is showing, so it is
   * marked as the tree's root (`data-root`) and states whether it is open: the row
   * is the list's top, and a keyboard reader asks the row what is under it.
   */
  isRoot?: boolean;
}) {
  const open = expandedPaths.has(node.fullPath);
  // The children box below is a fold: a collapse keeps its rows mounted while
  // the height shrinks, an expansion plays from zero.
  const fold = useFolderFold(open);
  const isDropTarget = node.isDir && dropTargetPath === node.fullPath;
  const hidden = node.hidden ?? parentHidden;
  const highlighted = highlightedPaths.has(node.fullPath);
  const normalizedPath = normalizeFilePathSlashes(node.fullPath);
  const gitStatus = gitStatusByPath.get(normalizedPath);
  const containsGitChanges = node.isDir && (
    gitStatus !== undefined || changedDirectoryPaths.has(normalizedPath)
  );
  const [localChildren, setChildren] = useState<FileNode[]>(node.children ?? []);
  // A managed row reads the listing it was handed: the tree's own request owns them.
  const children = managedChildren ? (node.children ?? []) : localChildren;
  const [loaded, setLoaded] = useState(node.loaded ?? false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [hovered, setHovered] = useState(false);
  const [allowedLinkTarget, setAllowedLinkTarget] = useState<string | null>(null);
  const [allowingLink, setAllowingLink] = useState(false);
  const [allowLinkError, setAllowLinkError] = useState<string | null>(null);
  const [confirmEnclosingLink, setConfirmEnclosingLink] = useState(false);
  // A link leading outside the project is refused until the operator allows
  // its target, so it asks for that instead of listing (#748).
  const pendingLinkTarget = node.outsideLinkTarget && node.outsideLinkTarget !== allowedLinkTarget
    ? node.outsideLinkTarget
    : null;

  // A listing that reports the link again (a server restart forgets allowed
  // targets, or the link was pointed elsewhere) needs a new decision.
  useEffect(() => {
    setAllowedLinkTarget(null);
    setAllowLinkError(null);
    setConfirmEnclosingLink(false);
  }, [node.outsideLinkTarget]);

  const loadChildren = useCallback(async (force = false) => {
    // A managed row's children are the tree's listing: the tree reads the folder,
    // so this row has no listing of its own to make.
    if (managedChildren) return;
    if (loaded && !force) return;
    setLoading(true);
    setLoadError(null);
    try {
      const entries = await fetchEntries(node.fullPath, true, { deadlineMessage: t("files.listTimeout") });
      setChildren(entries);
      setLoaded(true);
    } catch (error) {
      setLoadError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, [loaded, managedChildren, node.fullPath, t]);

  useEffect(() => {
    if (node.isDir && open && !loaded && !pendingLinkTarget) loadChildren();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Re-fetch children when the tree refreshes and the directory is open.
  useEffect(() => {
    if (refreshToken !== undefined && open && loaded && !pendingLinkTarget) {
      loadChildren(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshToken]);

  const handleClick = useCallback(() => {
    if (node.isDir) {
      const next = !open;
      onToggleExpanded(node.fullPath, next);
      if (next && !loaded && !pendingLinkTarget) loadChildren();
    } else {
      onOpenFile(node.fullPath, node.name);
    }
  }, [node.isDir, node.fullPath, node.name, loaded, open, pendingLinkTarget, loadChildren, onOpenFile, onToggleExpanded]);

  const handleAllowLink = useCallback(async (event: React.MouseEvent) => {
    event.stopPropagation();
    if (!pendingLinkTarget) return;
    // A link to `/`, `~` or a parent of the project opens far more than a
    // sibling folder, and a cloned repository can contain one.
    if (node.outsideLinkEncloses && !confirmEnclosingLink) {
      setConfirmEnclosingLink(true);
      return;
    }
    setConfirmEnclosingLink(false);
    setAllowingLink(true);
    setAllowLinkError(null);
    try {
      await allowOutsideLink(node.fullPath, pendingLinkTarget);
      setAllowedLinkTarget(pendingLinkTarget);
      await loadChildren(true);
    } catch (error) {
      setAllowLinkError(errorMessage(error));
    } finally {
      setAllowingLink(false);
    }
  }, [node.fullPath, node.outsideLinkEncloses, confirmEnclosingLink, pendingLinkTarget, loadChildren]);

  return (
    <div>
      <div
        role="button"
        tabIndex={0}
        title={node.fullPath}
        onClick={handleClick}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          handleClick();
        }}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        // A right-click on a row is the row's menu: the same list the row's ⋮
        // opens, built by the same function, anchored to the same row. One menu
        // per row, so right-clicking the ⋮ itself cannot open a second one — the
        // kebab owns no context handler of its own, and the row's handler is the
        // only one that answers. A row that is being renamed, typed into, or
        // creating a file leaves the pointer to the field.
        onContextMenu={(event) => {
          if (!actions) return;
          const target = event.target instanceof Element ? event.target : null;
          if (target?.closest("input, textarea, select, .file-tree-create-row")) return;
          event.preventDefault();
          event.stopPropagation();
          actions.openMenu(event.currentTarget, node);
        }}
        onDragOver={node.isDir && onDropFiles ? (event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = "copy";
          onDropTargetChange?.(node.fullPath);
        } : undefined}
        onDrop={node.isDir && onDropFiles ? (event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          event.stopPropagation();
          onDropTargetChange?.(null);
          onDropFiles(node.fullPath, droppedItems(event.dataTransfer));
        } : undefined}
        data-file-path={node.fullPath}
        className={[
          "file-tree-row",
          isRoot ? "file-tree-root-row" : "",
          isDropTarget ? "file-tree-drop-target" : "",
        ].filter(Boolean).join(" ")}
        data-root={isRoot ? "true" : undefined}
        aria-expanded={node.isDir ? (open ? "true" : "false") : undefined}
        style={{
          position: "relative",
          display: "flex",
          alignItems: "center",
          gap: 4,
          paddingLeft: 8 + depth * 14,
          paddingRight: 8,
          height: 24,
          cursor: "pointer",
          background: isDropTarget ? undefined : hovered ? "var(--bg-hover)" : "transparent",
          borderRadius: "var(--radius-xs)",
          userSelect: "none",
        }}
      >
        {node.isDir && (
          <svg
            width="10" height="10" viewBox="0 0 10 10" fill="none"
            stroke="var(--text-dim)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
            style={{ flexShrink: 0, transform: open ? "rotate(90deg)" : "none", transition: "transform var(--dur-fold) var(--ease-fold)" }}
          >
            <polyline points="3 2 7 5 3 8" />
          </svg>
        )}
        {!node.isDir && <span style={{ width: 10, flexShrink: 0 }} />}
        <span style={{ flexShrink: 0, display: "flex", alignItems: "center", opacity: hidden ? HIDDEN_ENTRY_OPACITY : 1 }}>
          {node.isDir ? <FolderIcon size={14} open={open} /> : getFileIcon(node.name, 14)}
        </span>
        {actions?.renamingPath === node.fullPath ? (
          <input
            type="text"
            className="file-tree-name-input"
            value={actions.renameValue}
            onChange={(event) => actions.onRenameChange(event.target.value)}
            onClick={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (isImeComposing(event)) return;
              if (event.key === "Enter") {
                event.preventDefault();
                actions.onRenameCommit();
              } else if (event.key === "Escape") {
                event.preventDefault();
                actions.onRenameCancel();
              }
            }}
            ref={(input) => {
              // Focus once, and select the name without its extension: a rename
              // usually changes the name, not the suffix.
              if (!input || input.dataset.focused === "1") return;
              input.dataset.focused = "1";
              input.focus();
              const dot = input.value.lastIndexOf(".");
              input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
            }}
          />
        ) : (
          <span
            data-hidden-reason={hidden}
            style={{
              fontSize: "var(--fs-caption)",
              color: hidden ? "var(--text-muted)" : "var(--text)",
              opacity: hidden ? HIDDEN_ENTRY_OPACITY : 1,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              flex: 1,
            }}
            title={hidden ? `${node.fullPath}\n${t(HIDDEN_REASON_KEYS[hidden])}` : node.fullPath}
          >
            {node.name}
          </span>
        )}
        {!hovered && pendingLinkTarget && (
          <span
            title={t("files.outsideLink", { target: pendingLinkTarget })}
            aria-label={t("files.outsideLink", { target: pendingLinkTarget })}
            style={{ width: 14, height: 14, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-dim)" }}
          >
            <OutsideLinkIcon />
          </span>
        )}
        {highlighted && (
          <span
            title={t("files.newlyUploaded")}
            aria-label={t("files.newlyUploaded")}
            style={{ width: 14, height: 14, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center" }}
          >
            <span style={{ width: 6, height: 6, borderRadius: "50%", background: "#3b82f6" }} />
          </span>
        )}
        {!hovered && !node.isDir && gitStatus && (
          <GitStatusBadge status={gitStatus} t={t} />
        )}
        {!hovered && containsGitChanges && (
          <span
            title={t("files.containsChangedFiles")}
            aria-label={t("files.containsChangedFiles")}
            style={{
              width: 14,
              height: 14,
              flexShrink: 0,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <span style={{ width: 6, height: 6, borderRadius: "50%", background: "#d6a84b" }} />
          </span>
        )}
        {loading && (
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-dim)" strokeWidth="2" strokeLinecap="round">
            <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4" />
          </svg>
        )}
        {actions && (
          <FileTreeRowMenuButton
            label={actions.menuLabel}
            onOpen={(anchor) => actions.openMenu(anchor, node)}
          />
        )}
      </div>
      {node.isDir && open && actions?.creating?.directory === node.fullPath && (
        <div className="file-tree-create-row" style={{ paddingLeft: 8 + (depth + 1) * 14 }}>
          <input
            type="text"
            className="file-tree-name-input"
            placeholder={t(actions.creating.kind === "file" ? "files.newFileNamePlaceholder" : "files.newFolderNamePlaceholder")}
            value={actions.createValue}
            onChange={(event) => actions.onCreateChange(event.target.value)}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (isImeComposing(event)) return;
              if (event.key === "Enter") {
                event.preventDefault();
                actions.onCreateCommit();
              } else if (event.key === "Escape") {
                event.preventDefault();
                actions.onCreateCancel();
              }
            }}
            autoFocus
          />
        </div>
      )}
      {node.isDir && open && pendingLinkTarget && (
        <div
          style={{
            paddingLeft: 8 + (depth + 1) * 14,
            paddingRight: 8,
            paddingTop: 3,
            paddingBottom: 5,
            display: "flex",
            flexDirection: "column",
            alignItems: "flex-start",
            gap: 4,
            fontSize: "var(--fs-micro)",
            color: "var(--text-dim)",
          }}
        >
          <span style={{ wordBreak: "break-all" }}>{t("files.outsideLink", { target: pendingLinkTarget })}</span>
          {node.outsideLinkEncloses && (
            <span
              style={{
                color: "var(--warning)",
                display: "flex",
                flexDirection: "column",
                gap: 3,
                wordBreak: "break-word",
              }}
            >
              {t("files.outsideLinkEncloses")}
              {confirmEnclosingLink && (
                <span>{t("files.allowEnclosingLinkConfirm", { target: pendingLinkTarget })}</span>
              )}
            </span>
          )}
          <button
            type="button"
            onClick={handleAllowLink}
            disabled={allowingLink}
            title={t("files.allowOutsideLinkTitle", { target: pendingLinkTarget })}
            aria-live="polite"
            style={{
              height: 20,
              padding: "0 8px",
              background: "var(--bg-panel)",
              border: "var(--hairline) solid var(--border)",
              borderRadius: "var(--radius-xs)",
              color: "var(--accent)",
              cursor: allowingLink ? "default" : "pointer",
              opacity: allowingLink ? 0.6 : 1,
              fontSize: "var(--fs-micro)",
              fontWeight: "var(--fw-semibold)",
              whiteSpace: "nowrap",
            }}
          >
            {node.outsideLinkEncloses && confirmEnclosingLink
              ? t("common.confirmDelete")
              : t("files.allowOutsideLink")}
          </button>
          {allowLinkError && (
            <span role="alert" style={{ color: "var(--danger)", wordBreak: "break-word" }}>{allowLinkError}</span>
          )}
        </div>
      )}
      {node.isDir && (open || fold.closing) && !pendingLinkTarget && (
        <div
          className="file-tree-children"
          data-fold={open ? "opening" : "closing"}
          // The fold's height is measured and animated here, exactly as the
          // branch panel's group folders (lib/sidebar-fold-motion.ts): the rows
          // below slide with the content from the first frame, and the closing
          // rows unmount when the height reaches zero. The opening follows late
          // growth: a folder lists its rows asynchronously, and rows that land
          // mid-flight ride the same curve from the frame they are visible.
          ref={(element) => {
            if (!element) return;
            applySidebarFold(element, {
              closed: !open,
              animateOpen: fold.opening,
              onSettled: fold.settle,
            });
          }}
        >
          {children.map((child) => (
            <TreeNode
              key={child.fullPath}
              node={child}
              depth={depth + 1}
              cwd={cwd}
              onOpenFile={onOpenFile}
              onAtMention={onAtMention}
              expandedPaths={expandedPaths}
              onToggleExpanded={onToggleExpanded}
              refreshToken={refreshToken}
              highlightedPaths={highlightedPaths}
              gitStatusByPath={gitStatusByPath}
              changedDirectoryPaths={changedDirectoryPaths}
              parentHidden={hidden}
              dropTargetPath={dropTargetPath}
              onDropFiles={onDropFiles}
              onDropTargetChange={onDropTargetChange}
              actions={actions}
              t={t}
            />
          ))}
          {loadError && (
            <div role="alert" style={{ paddingLeft: 8 + (depth + 1) * 14, paddingRight: 8, paddingTop: 3, paddingBottom: 3, fontSize: "var(--fs-micro)", color: "var(--danger)", wordBreak: "break-word" }}>
              {loadError}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

type OpenFileOptions = { sourceSessionId?: string | null; modeHint?: "diff" | "edit" };

type OpenFileHandler = (filePath: string, fileName: string, options?: OpenFileOptions) => void;

function ChangeRow({
  status,
  cwd,
  onOpenFile,
  onAtMention,
  t,
  depth = 0,
  treeMode = false,
}: {
  status: GitFileStatus;
  cwd: string;
  onOpenFile: OpenFileHandler;
  onAtMention?: (relativePath: string, isDir: boolean) => void;
  t: Translate;
  depth?: number;
  /** F2: inside the changes tree the folders name the path, so only the file name shows. */
  treeMode?: boolean;
}) {
  const [hovered, setHovered] = useState(false);
  const name = getFileName(status.filePath);
  const rel = getRelativeFilePath(status.filePath, cwd);
  // Split the path so the directory part ellipsizes while the file name stays fully visible
  const lastSlash = rel.lastIndexOf("/");
  const dirPart = !treeMode && lastSlash >= 0 ? rel.slice(0, lastSlash + 1) : "";
  const baseName = treeMode ? name : (lastSlash >= 0 ? rel.slice(lastSlash + 1) : rel);
  return (
    <div
      onClick={() => onOpenFile(status.filePath, name, { modeHint: "diff" })}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      title={status.filePath}
      style={{
        display: "flex",
        alignItems: "center",
        gap: treeMode ? 4 : 6,
        paddingLeft: treeMode ? 8 + depth * 14 : 10,
        paddingRight: 8,
        height: 24,
        cursor: "pointer",
        background: hovered ? "var(--bg-hover)" : "transparent",
        borderRadius: "var(--radius-xs)",
        userSelect: "none",
        position: "relative",
      }}
    >
      <GitStatusBadge status={status} t={t} />
      {treeMode && <span style={{ width: 10, flexShrink: 0 }} />}
      <span style={{ flexShrink: 0, display: "flex", alignItems: "center", opacity: 0.85 }}>
        {getFileIcon(name, 13)}
      </span>
      <span
        title={status.filePath}
        style={{
          fontSize: "var(--fs-caption)",
          color: "var(--text)",
          display: "flex",
          alignItems: "center",
          minWidth: 0,
          flex: 1,
        }}
      >
        {dirPart && (
          <span
            style={{
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              flex: "0 1 auto",
              minWidth: 0,
              color: "var(--text-dim)",
            }}
          >
            {dirPart}
          </span>
        )}
        <span
          style={{
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            flexShrink: treeMode ? 1 : 0,
            maxWidth: "100%",
          }}
        >
          {baseName}
        </span>
      </span>
      {onAtMention && hovered && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            onAtMention(rel, false);
          }}
          title={t("files.insertPath")}
          style={{
            position: "absolute",
            right: 4,
            top: "50%",
            transform: "translateY(-50%)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 4,
            padding: "0 8px",
            height: 20,
            background: "var(--bg-panel)",
            border: "var(--hairline) solid var(--border)",
            borderRadius: "var(--radius-xs)",
            color: "var(--accent)",
            cursor: "pointer",
            fontSize: "var(--fs-micro)",
            fontWeight: "var(--fw-semibold)",
            whiteSpace: "nowrap",
          }}
        >
          <MentionIcon />
          {t("files.mention")}
        </button>
      )}
    </div>
  );
}

type ChangesViewMode = "list" | "tree";

function loadChangesViewMode(): ChangesViewMode {
  return getPref(APP_PREF_KEYS.changesViewMode) === "tree" ? "tree" : "list";
}

function ChangesFolderRow({
  node,
  depth,
  open,
  onToggle,
}: {
  node: SearchTreeNode;
  depth: number;
  open: boolean;
  onToggle: (path: string, open: boolean) => void;
}) {
  const [hovered, setHovered] = useState(false);
  return (
    <div
      role="button"
      aria-expanded={open}
      onClick={() => onToggle(node.path, !open)}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      title={node.path}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 4,
        paddingLeft: 8 + depth * 14,
        paddingRight: 8,
        height: 24,
        cursor: "pointer",
        background: hovered ? "var(--bg-hover)" : "transparent",
        borderRadius: "var(--radius-xs)",
        userSelect: "none",
      }}
    >
      <svg
        width="10" height="10" viewBox="0 0 10 10" fill="none"
        stroke="var(--text-dim)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
        style={{ flexShrink: 0, transform: open ? "rotate(90deg)" : "none", transition: "transform var(--dur-fold) var(--ease-fold)" }}
        aria-hidden="true"
      >
        <polyline points="3 2 7 5 3 8" />
      </svg>
      <span style={{ flexShrink: 0, display: "flex", alignItems: "center" }}>
        <FolderIcon size={14} open={open} />
      </span>
      <span
        style={{
          fontSize: "var(--fs-caption)",
          color: "var(--text)",
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          flex: 1,
        }}
      >
        {node.name}
      </span>
    </div>
  );
}

/**
 * One folder of the Git changes tree: the row and its children box. The box is
 * the same measured-height fold as the file tree and the branch panel
 * (lib/sidebar-fold-motion.ts), and the folder lives in its own component
 * because the fold's state is per-folder hooks, which no render loop can own.
 */
function ChangesFolderNode({
  node,
  depth,
  cwd,
  statusByPath,
  collapsedPaths,
  onToggleExpanded,
  onOpenFile,
  onAtMention,
  t,
}: {
  node: SearchTreeNode;
  depth: number;
  cwd: string;
  statusByPath: Map<string, GitFileStatus>;
  collapsedPaths: Set<string>;
  onToggleExpanded: (path: string, open: boolean) => void;
  onOpenFile: OpenFileHandler;
  onAtMention?: (relativePath: string, isDir: boolean) => void;
  t: Translate;
}) {
  const open = !collapsedPaths.has(node.path);
  const fold = useFolderFold(open);
  return (
    <div>
      <ChangesFolderRow node={node} depth={depth} open={open} onToggle={onToggleExpanded} />
      {(open || fold.closing) && (
        <div
          className="file-tree-children"
          data-fold={open ? "opening" : "closing"}
          ref={(element) => {
            if (!element) return;
            applySidebarFold(element, {
              closed: !open,
              animateOpen: fold.opening,
              onSettled: fold.settle,
            });
          }}
        >
          <ChangesTreeRows
            nodes={node.children}
            depth={depth + 1}
            cwd={cwd}
            statusByPath={statusByPath}
            collapsedPaths={collapsedPaths}
            onToggleExpanded={onToggleExpanded}
            onOpenFile={onOpenFile}
            onAtMention={onAtMention}
            t={t}
          />
        </div>
      )}
    </div>
  );
}

function ChangesTreeRows({
  nodes,
  depth,
  cwd,
  statusByPath,
  collapsedPaths,
  onToggleExpanded,
  onOpenFile,
  onAtMention,
  t,
}: {
  nodes: SearchTreeNode[];
  depth: number;
  cwd: string;
  statusByPath: Map<string, GitFileStatus>;
  collapsedPaths: Set<string>;
  onToggleExpanded: (path: string, open: boolean) => void;
  onOpenFile: OpenFileHandler;
  onAtMention?: (relativePath: string, isDir: boolean) => void;
  t: Translate;
}) {
  return (
    <>
      {nodes.map((node) => {
        if (node.isDir) {
          return (
            <ChangesFolderNode
              key={`dir:${node.path}`}
              node={node}
              depth={depth}
              cwd={cwd}
              statusByPath={statusByPath}
              collapsedPaths={collapsedPaths}
              onToggleExpanded={onToggleExpanded}
              onOpenFile={onOpenFile}
              onAtMention={onAtMention}
              t={t}
            />
          );
        }
        const status = statusByPath.get(node.path);
        if (!status) return null;
        return (
          <ChangeRow
            key={status.filePath}
            status={status}
            cwd={cwd}
            onOpenFile={onOpenFile}
            onAtMention={onAtMention}
            t={t}
            depth={depth}
            treeMode
          />
        );
      })}
    </>
  );
}

function ChangesViewToggleIcon({ mode }: { mode: ChangesViewMode }) {
  if (mode === "tree") {
    // List icon: switching back to the flat list
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M8 6h13" /><path d="M8 12h13" /><path d="M8 18h13" />
        <path d="M3 6h.01" /><path d="M3 12h.01" /><path d="M3 18h.01" />
      </svg>
    );
  }
  // Tree icon: switching to the folder tree
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 3v12" /><path d="M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z" />
      <path d="M6 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z" />
      <path d="M18 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z" />
      <path d="M9 12h6" /><path d="M12 12v3" />
    </svg>
  );
}

export const FileExplorer = forwardRef<FileExplorerHandle, Props>(function FileExplorer({
  cwd,
  active = true,
  onOpenFile,
  refreshKey,
  onAtMention,
  onAtMentions,
  onUploadBusyChange,
  changesCollapsed,
  onChangesCountChange,
  fileSearchOpen = false,
  onFileSearchOpenChange,
  contentSearchPanel,
  searchRequest,
  onCompareSelect,
  onCompareWith,
  compareSource,
  onCompareSourceChange,
  onShowFileHistory,
  gitPanelOpen = false,
  onGitPanelOpenChange,
}, ref) {
  const { t } = useI18n();
  /**
   * The translated words, read through a ref by the effects that ask for a listing.
   *
   * A message function is a new function when the locale is applied, and the locale
   * is applied after the first paint. A listing effect that names `t` in its
   * dependency list therefore re-runs in the middle of its own request — and a
   * re-run that cancels a request and asks for nothing is a file list that never
   * fills. The words are wanted; the re-run is not.
   */
  const translateRef = useRef(t);
  translateRef.current = t;
  const [roots, setRoots] = useState<FileNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // The project's own row is open from the first paint: the tree starts by showing
  // the folder it belongs to.
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set([cwd]));
  const [treeRefreshKey, setTreeRefreshKey] = useState(0);
  const [highlightedPaths, setHighlightedPaths] = useState<Set<string>>(new Set());
  const [gitFiles, setGitFiles] = useState<GitFileStatus[]>([]);
  const [gitLineStats, setGitLineStats] = useState({ additions: 0, deletions: 0 });
  // F2: the changes as a flat list or a folder tree, remembered per browser.
  const [changesViewMode, setChangesViewMode] = useState<ChangesViewMode>("list");
  // Folders stay open unless collapsed here, so a refresh or a newly changed folder never folds them.
  const [collapsedChangeDirs, setCollapsedChangeDirs] = useState<Set<string>>(() => new Set());
  const [uploadPhase, setUploadPhase] = useState<UploadPhase>("idle");
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadSummary, setUploadSummary] = useState<UploadSummary | null>(null);
  const [pendingConflict, setPendingConflict] = useState<PendingConflict | null>(null);
  /** What the search box searches: the index of names, or the files' contents. */
  const [searchMode, setSearchMode] = useState<"names" | "content">("names");
  const [searchQuery, setSearchQuery] = useState("");

  /* ─── the row menu: every file and folder carries its own menu button ─── */
  const { menu: rowMenu, open: openRowMenu, close: closeRowMenu } = useFileTreeMenu();
  // The native half of "Reveal in Finder". The desktop shell asks its own process;
  // a web page asks the server that runs on this computer, and a phone's page is
  // told it cannot. Where it cannot, the menu keeps the tree's own reveal.
  const [canReveal, setCanReveal] = useState(false);
  useEffect(() => {
    void import("@/lib/desktop-native")
      .then(({ isRevealAvailable }) => isRevealAvailable())
      .then(setCanReveal)
      .catch(() => setCanReveal(false));
  }, []);
  const [renaming, setRenaming] = useState<{ path: string; value: string } | null>(null);
  const [creating, setCreating] = useState<{ directory: string; kind: "file" | "directory" } | null>(null);
  const [createValue, setCreateValue] = useState("");
  const [opBusy, setOpBusy] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<{ path: string; name: string; isDir: boolean } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  /** Cut and Copy mark rows here; a folder's menu pastes them into itself. */
  const [clipboard, setClipboard] = useState<{ paths: string[]; mode: "cut" | "copy" } | null>(null);

  const [searchPaths, setSearchPaths] = useState<string[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [searchExpanded, setSearchExpanded] = useState<Set<string>>(new Set());
  const searchInputRef = useRef<HTMLInputElement>(null);
  /** The last refresh bumps the tree answered: a bump is a refresh, a mount is not. */
  const prevRefreshKeysRef = useRef<string>(`${refreshKey}|${treeRefreshKey}`);
  /** The same, for the git status read. */
  const prevStatusBumpRef = useRef<string>(`${refreshKey}|${treeRefreshKey}`);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const refreshToken = `${refreshKey ?? 0}:${treeRefreshKey}`;
  const uploadBusy = uploadPhase !== "idle";
  const hasSearchQuery = searchQuery.trim().length > 0;

  // Reuse the cached, bounded file index used by @ mentions.
  useEffect(() => {
    if (!fileSearchOpen || searchMode !== "names") return;
    const query = searchQuery.trim();
    if (!query) {
      setSearchPaths([]);
      setSearchLoading(false);
      setSearchError(false);
      return;
    }
    const controller = new AbortController();
    setSearchLoading(true);
    setSearchError(false);
    const timer = setTimeout(() => {
      fetch(`/api/file-index?cwd=${encodeURIComponent(cwd)}&q=${encodeURIComponent(query)}`, { signal: controller.signal })
        .then((response) => response.ok ? response.json() as Promise<{ matches?: FileIndexEntry[] }> : Promise.reject(new Error("Search failed")))
        .then((data) => setSearchPaths((data.matches ?? []).filter((entry) => !entry.isDir).map((entry) => entry.path)))
        .catch(() => {
          if (!controller.signal.aborted) {
            setSearchPaths([]);
            setSearchError(true);
          }
        })
        .finally(() => { if (!controller.signal.aborted) setSearchLoading(false); });
    }, 150);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [cwd, fileSearchOpen, searchQuery, searchMode]);

  // Focus the search input whenever the search panel opens. The content panel
  // focuses its own field, so this one does not steal it.
  useEffect(() => {
    if (fileSearchOpen && searchMode === "names") searchInputRef.current?.focus();
  }, [fileSearchOpen, searchMode]);

  /** The shell's request: open the box, in names or in contents. */
  const lastSearchTokenRef = useRef(0);
  useEffect(() => {
    const request = searchRequest;
    if (!request || request.token === lastSearchTokenRef.current) return;
    lastSearchTokenRef.current = request.token;
    setSearchMode(request.mode);
    onFileSearchOpenChange?.(true);
  }, [searchRequest, onFileSearchOpenChange]);

  // The box always reopens on Names. The strip's lit segment is the search that is on, and
  // a box that reopens on the mode the reader last used lights Content while the header
  // button that opened it is the file list's own search — the two segments' background
  // colors read swapped (the report). The reset rides the close transition only, so the
  // explicit content asks — the shell's `searchRequest` and the tree's "Find in Folder",
  // which set the mode while the box is opening or already open — are never overridden.
  useEffect(() => {
    if (fileSearchOpen) return;
    setSearchMode("names");
  }, [fileSearchOpen]);

  /** A folder whose menu started the search: only what sits under it is listed. */
  const [searchScope, setSearchScope] = useState<string | null>(null);
  const scopedSearchPaths = useMemo(() => {
    if (!searchScope) return searchPaths;
    const prefix = getRelativeFilePath(searchScope, cwd);
    if (!prefix) return searchPaths;
    const normalized = normalizeFilePathSlashes(prefix);
    return searchPaths.filter((relative) => {
      const path = normalizeFilePathSlashes(relative);
      return path === normalized || path.startsWith(`${normalized}/`);
    });
  }, [cwd, searchPaths, searchScope]);

  // Results render as a tree; keep every directory that contains a match
  // expanded, while preserving the user's manual collapses as they type.
  useEffect(() => {
    if (scopedSearchPaths.length === 0) return;
    const dirs = new Set<string>();
    for (const relative of scopedSearchPaths) {
      const parts = relative.split("/");
      let path = "";
      for (let i = 0; i < parts.length - 1; i++) {
        path = path ? `${path}/${parts[i]}` : parts[i];
        dirs.add(joinFilePath(cwd, path));
      }
    }
    setSearchExpanded((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const dir of dirs) {
        if (!next.has(dir)) { next.add(dir); changed = true; }
      }
      return changed ? next : prev;
    });
  }, [cwd, scopedSearchPaths]);

  const searchRoots = useMemo(() => {
    const toFileNode = (node: SearchTreeNode): FileNode => ({
      name: node.name,
      fullPath: joinFilePath(cwd, node.path),
      isDir: node.isDir,
      size: 0,
      children: node.children.map(toFileNode),
      loaded: true,
    });
    return buildSearchTree(scopedSearchPaths).map(toFileNode);
  }, [cwd, scopedSearchPaths]);

  const gitStatusByPath = useMemo(() => new Map(
    gitFiles.map((status) => [normalizeFilePathSlashes(status.filePath), status]),
  ), [gitFiles]);

  const changedDirectoryPaths = useMemo(() => {
    const directories = new Set<string>();
    const normalizedCwd = normalizeFilePathSlashes(cwd).replace(/\/$/, "");
    for (const status of gitFiles) {
      let directory = getFileDirectory(normalizeFilePathSlashes(status.filePath));
      while (directory === normalizedCwd || directory.startsWith(`${normalizedCwd}/`)) {
        directories.add(directory);
        if (directory === normalizedCwd) break;
        const parent = getFileDirectory(directory);
        if (parent === directory) break;
        directory = parent;
      }
    }
    return directories;
  }, [cwd, gitFiles]);

  /**
   * The project's own row: the folder the tree is showing, as a directory of its own.
   *
   * The tree used to start with the folder's *contents*, so a panel of
   * `/Users/me/auto-toc` opened at `.pi` with nothing that said which project the
   * rows belonged to, and the folder the reader was in had no row to click, rename,
   * refresh or open a menu on. The name is the directory's own name and its
   * `fullPath` is the current `cwd`, so a project of any name and any path reads
   * correctly; its children are the listing the tree already has (a managed row,
   * so the root is never listed a second time), and it opens by default.
   */
  const projectRootNode = useMemo<FileNode>(() => ({
    name: getFileName(cwd) || cwd,
    fullPath: cwd,
    isDir: true,
    size: 0,
    children: roots,
    loaded: true,
  }), [cwd, roots]);

  const handleToggleExpanded = useCallback((fullPath: string, open: boolean) => {
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (open) next.add(fullPath); else next.delete(fullPath);
      return next;
    });
  }, []);

  const applyUploadResult = useCallback((data: UploadResponse, directory: string) => {
    const uploaded = data.uploaded ?? [];
    const skipped = data.skipped ?? [];
    const errors = data.errors ?? [];
    setUploadSummary({ directory, uploaded, skipped, errors });

    if (uploaded.length > 0) {
      setHighlightedPaths(new Set(uploaded.map((name) => joinFilePath(directory, name))));
      setTreeRefreshKey((key) => key + 1);
    }
  }, []);

  const performUpload = useCallback(async (
    files: File[],
    strategy: UploadConflictStrategy,
    directory: string,
  ) => {
    setPendingConflict(null);
    setUploadError(null);
    setUploadProgress(0);
    setUploadPhase("uploading");

    try {
      const { status, data } = await uploadFiles(directory, files, strategy, setUploadProgress);
      if (status === 409 && data.conflicts?.length) {
        setPendingConflict({
          directory,
          files,
          conflicts: data.conflicts,
          nonReplaceable: data.nonReplaceable ?? [],
        });
        return;
      }
      if (status < 200 || status >= 300) {
        throw new Error(data.error ?? `Upload failed (HTTP ${status})`);
      }
      setUploadProgress(100);
      applyUploadResult(data, directory);
      // Files landed in a folder: its listing and the ones above it are stale.
      directoryCache.invalidate(directory);
    } catch (uploadFailure) {
      setUploadError(errorMessage(uploadFailure));
    } finally {
      setUploadPhase("idle");
    }
  }, [applyUploadResult]);

  const prepareUpload = useCallback(async (files: File[], directory: string) => {
    if (files.length === 0 || uploadBusy) return;
    setUploadSummary(null);
    setHighlightedPaths(new Set());
    setPendingConflict(null);
    setUploadError(null);
    setUploadProgress(0);
    setUploadPhase("checking");

    try {
      const res = await fetch(
        `/api/files/${encodeFilePathForApi(directory)}?type=upload-check`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ fileNames: files.map((file) => file.name) }),
        },
      );
      const data = await res.json().catch(() => ({})) as UploadResponse;
      if (!res.ok) throw new Error(data.error ?? `Upload check failed (HTTP ${res.status})`);

      if (data.conflicts?.length) {
        setPendingConflict({
          directory,
          files,
          conflicts: data.conflicts,
          nonReplaceable: data.nonReplaceable ?? [],
        });
        return;
      }

      await performUpload(files, "error", directory);
    } catch (uploadFailure) {
      setUploadError(errorMessage(uploadFailure));
    } finally {
      setUploadPhase("idle");
    }
  }, [performUpload, uploadBusy]);

  const handleUploadInput = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    void prepareUpload(files, cwd);
  }, [cwd, prepareUpload]);

  /* ─── the operations a row menu runs ────────────────────────────────── */

  /** One POST, one refresh. The route answers a refusal by name (`lib/file-ops.ts`). */
  const runFileOp = useCallback(async (target: string, body: Record<string, unknown>) => {
    // The shared call runs the request and invalidates the directory cache — every
    // operation moves what the tree lists (`lib/file-ops-client.ts`). This key is the
    // half that re-lists the rows this component is holding open.
    const payload = await requestFileOperation(target, body);
    setTreeRefreshKey((value) => value + 1);
    return payload;
  }, []);

  const opFailed = useCallback((action: string, error: unknown) => {
    console.error("File operation failed:", action, error);
  }, []);

  const startRename = useCallback((node: FileNode) => {
    setCreating(null);
    setRenaming({ path: node.fullPath, value: node.name });
  }, []);

  const commitRename = useCallback(() => {
    if (!renaming) return;
    const name = renaming.value.trim();
    const previous = renaming;
    setRenaming(null);
    const node = previous.path.slice(previous.path.lastIndexOf("/") + 1);
    if (!name || name === node) return;
    setOpBusy(previous.path);
    void runFileOp(previous.path, { op: "rename", name })
      .then((payload) => {
        // A rename moves the file the comparison may be pointed at: the mark follows
        // it (and a folder's rename moves every file under it), so "Compare with"
        // does not later ask for a path that is gone.
        const movedTo = typeof payload.path === "string" && payload.path
          ? payload.path
          : previous.path.slice(0, previous.path.length - node.length) + name;
        onCompareSourceChange(compareSourceAfterMove(compareSource, previous.path, movedTo));
      })
      .catch((error: unknown) => opFailed(t("files.rename"), error))
      .finally(() => setOpBusy(null));
  }, [compareSource, onCompareSourceChange, opFailed, renaming, runFileOp, t]);

  const startCreate = useCallback((directory: string, kind: "file" | "directory") => {
    setRenaming(null);
    setCreateValue("");
    setCreating({ directory, kind });
  }, []);

  const commitCreate = useCallback(() => {
    if (!creating) return;
    const name = createValue.trim();
    if (!name) return;
    const directory = creating.directory;
    setCreating(null);
    setOpBusy(directory);
    void runFileOp(directory, { op: creating.kind === "file" ? "create" : "mkdir", name })
      .then((payload) => {
        
        // A new file is worth opening: the user named it to write in it.
        if (payload.path && creating.kind === "file") {
          onOpenFile(payload.path, name, { modeHint: "edit" });
        }
      })
      .catch((error: unknown) => opFailed(t(creating.kind === "file" ? "files.newFile" : "files.newFolder"), error))
      .finally(() => setOpBusy(null));
  }, [createValue, creating, onOpenFile, opFailed, runFileOp, t]);

  const performDelete = useCallback(() => {
    if (!confirmDelete) return;
    const target = confirmDelete.path;
    setDeleting(true);
    setDeleteError(null);
    void runFileOp(target, { op: "delete" })
      .then(() => {
        setConfirmDelete(null);
        
        // A deleted baseline cannot be a comparison's side: drop the mark, rather
        // than keep a press that can only fail.
        onCompareSourceChange(compareSourceAfterDelete(compareSource, target));
      })
      .catch((error: unknown) => setDeleteError(error instanceof Error ? error.message : String(error)))
      .finally(() => setDeleting(false));
  }, [compareSource, confirmDelete, onCompareSourceChange, runFileOp, t]);

  const copyPath = useCallback((filePath: string, relative: boolean) => {
    const text = relative ? (getRelativeFilePath(filePath, cwd) || filePath) : filePath;
    void copyText(text)
      .then(() => {})
      .catch((error: unknown) => { console.error("Failed to copy file path:", error); });
  }, [cwd, t]);

  /**
   * The file's blame page on GitHub, opened in the browser.
   *
   * The tree's row knows an absolute path and the folder it is listing; the server
   * resolves the path against the repository and builds the page from the remote and
   * the ref that remote knows this work under (`lib/git/github-url.ts`), so a checkout
   * on a local-only branch lands on the branch GitHub can answer for. The tree reports
   * the failure in the operation log: a repository with no GitHub remote, and a folder
   * that is no repository at all, are sentences the reader has to see, because the
   * gesture they pressed opened nothing.
   */
  const openBlamePage = useCallback((filePath: string) => {
    if (!cwd) {
      console.error("Cannot open Git blame without a project folder");
      return;
    }
    void openGitHubBlamePage({ cwd }, filePath, t("files.gitBlameNoGithub"))
      .then(() => {  })
      .catch((error: unknown) => { console.error("Failed to open GitHub blame:", error); });
  }, [cwd, t]);

  const revealPath = useCallback((filePath: string) => {
    import("@/lib/desktop-native")
      .then(({ revealItemInDir }) => revealItemInDir(filePath))
      .catch((error: unknown) => opFailed(revealFileLabel(t), error));
  }, [opFailed, t]);

  const downloadFile = useCallback((filePath: string) => {
    const anchor = document.createElement("a");
    anchor.href = `/api/files/${encodeFilePathForApi(filePath)}?type=download`;
    anchor.download = "";
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  }, []);

  const pasteInto = useCallback((directory: string) => {
    if (!clipboard) return;
    const { paths, mode } = clipboard;
    setOpBusy(directory);
    void Promise.all(paths.map((source) => runFileOp(source, {
      op: mode === "cut" ? "move" : "copy",
      targetDirectory: directory,
    })))
      .then(() => {
        setClipboard(null);
        
      })
      .catch((error: unknown) => opFailed(t("files.paste"), error))
      .finally(() => setOpBusy(null));
  }, [clipboard, opFailed, runFileOp, t]);

  /** "Find in Folder…": the tree's own search, restricted to this folder. */
  /** "Find in Folder": the explorer's row menu asks for the content search. */
  const findInFolder = useCallback((directory: string) => {
    setSearchScope(directory);
    setSearchMode("content");
    onFileSearchOpenChange?.(true);
  }, [onFileSearchOpenChange]);

  /** "Reveal in Folder": expand the tree down to this row. Where there is no
   *  native Finder, the tree is the folder the user is standing in. */
  const revealInTree = useCallback((directory: string) => {
    const relative = getRelativeFilePath(directory, cwd);
    if (!relative) return;
    const dirs: string[] = [];
    let acc = "";
    for (const part of relative.split("/")) {
      acc = acc ? `${acc}/${part}` : part;
      dirs.push(joinFilePath(cwd, acc));
    }
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      let changed = false;
      for (const dir of dirs) {
        if (!next.has(dir)) { next.add(dir); changed = true; }
      }
      return changed ? next : prev;
    });
    // Expanding the ancestors is only half of a reveal: the row has to be seen.
    // The highlight marks it and the scroll brings it into the panel, so the
    // action answers even where the tree was already open — the case in which
    // this used to leave the panel exactly as it was, and the menu item looked
    // like it did nothing.
    setHighlightedPaths(new Set([directory]));
    const revealRow = () => {
      const selector = `[data-file-path="${CSS.escape(directory)}"]`;
      const row = document.querySelector(selector);
      row?.scrollIntoView({ block: "center", behavior: "smooth" });
    };
    // The expansion paints on the next frame; the row only exists after that.
    requestAnimationFrame(() => requestAnimationFrame(revealRow));
    window.setTimeout(() => setHighlightedPaths((prev) => (prev.has(directory) ? new Set() : prev)), 1600);
  }, [cwd]);

  /** The menu for one row. A file and a folder are asked different questions:
   *  the folder's rows are the tree's own (new file, paste, cut), and the file's
   *  rows come from `lib/file-action-items.ts` — the one list the panel's
   *  file-tab menu draws too, so right-clicking a tab and right-clicking the
   *  file it shows answer with the same rows in the same order. */
  const buildRowMenu = useCallback((node: FileNode): FileTreeMenuItem[] => {
    // The pair this row can open right now: the marked baseline against the row's
    // file, or nothing when no file is marked (or this row IS the marked file, and
    // a file compared with itself is a pane of two identical columns).
    const comparePair = node.isDir ? null : compareWithBaselineAction(compareSource, node.fullPath);
    const folderCreateRows: FileTreeMenuItem[] = node.isDir ? [
      { id: "newFile", label: t("files.newFile"), onSelect: () => startCreate(node.fullPath, "file") },
      { id: "newFolder", label: t("files.newFolder"), onSelect: () => startCreate(node.fullPath, "directory") },
      ...(clipboard ? [{
        id: "paste",
        label: t("files.paste"),
        hint: t("files.pasteCount", { count: clipboard.paths.length }),
        disabled: opBusy !== null,
        onSelect: () => pasteInto(node.fullPath),
      }] : []),
    ] : [];
    const folderRows: FileTreeMenuItem[] = node.isDir ? [
      { id: "find", label: t("files.findInFolder"), onSelect: () => findInFolder(node.fullPath) },
      {
        id: "changes",
        label: t("files.showGitChanges"),
        disabled: !onGitPanelOpenChange || gitPanelOpen,
        onSelect: () => onGitPanelOpenChange?.(true),
      },
      { id: "cut", label: t("files.cut"), onSelect: () => setClipboard({ paths: [node.fullPath], mode: "cut" }) },
      { id: "copy", label: t("files.copy"), onSelect: () => setClipboard({ paths: [node.fullPath], mode: "copy" }) },
    ] : [];
    return buildFileActionItems(t, {
      beforeReveal: folderCreateRows,
      reveal: {
        label: revealFileLabel(t),
        onSelect: () => {
          // A reveal asks two things. The OS file manager, where the desktop shell
          // can open it; and the app's own tree, which always answers by bringing
          // the row into view. Doing only the first left the web shell — and any
          // desktop shell whose native call failed — with a menu item that appeared
          // to do nothing.
          revealInTree(node.fullPath);
          if (canReveal) revealPath(node.fullPath);
        },
      },
      afterReveal: folderRows,
      compareSelect: node.isDir ? undefined : {
        label: t("files.compareSelect"),
        hint: compareSource === node.fullPath ? t("files.compareMarked") : undefined,
        disabled: !onCompareSelect,
        onSelect: () => onCompareSelect(node.fullPath),
      },
      compareWith: node.isDir ? undefined : comparePair?.kind === "compare" ? {
        label: t("files.compareWith", { name: getFileName(comparePair.left) }),
        onSelect: () => onCompareWith(node.fullPath),
      } : {
        label: t("files.compareWithSelected"),
        title: t("files.compareWithSelectedHint"),
        disabled: true,
        onSelect: () => {},
      },
      copyPath: { onSelect: () => copyPath(node.fullPath, false) },
      copyRelativePath: { onSelect: () => copyPath(node.fullPath, true) },
      rename: {
        label: t(node.isDir ? "files.renameFolder" : "files.rename"),
        onSelect: () => startRename(node),
      },
      remove: {
        onSelect: () => {
          setDeleteError(null);
          setConfirmDelete({ path: node.fullPath, name: node.name, isDir: node.isDir });
        },
      },
      history: node.isDir ? undefined : {
        disabled: !onShowFileHistory,
        onSelect: () => onShowFileHistory?.(node.fullPath),
      },
      blame: node.isDir ? undefined : { onSelect: () => openBlamePage(node.fullPath) },
      mention: node.isDir ? undefined : {
        disabled: !onAtMention,
        onSelect: () => onAtMention?.(getRelativeFilePath(node.fullPath, cwd), false),
      },
      download: node.isDir ? undefined : { onSelect: () => downloadFile(node.fullPath) },
    });
  }, [
    canReveal, compareSource, clipboard, copyPath, cwd, downloadFile, findInFolder, gitPanelOpen,
    onAtMention, onCompareSelect, onCompareWith, onGitPanelOpenChange, onShowFileHistory, opBusy, openBlamePage,
    pasteInto, revealInTree, revealPath, startCreate, startRename, t,
  ]);

  const actions: TreeRowActions = useMemo(() => ({
    menuLabel: t("files.rowMenu"),
    openMenu: (anchor: Element, node: FileNode) => openRowMenu(anchor, buildRowMenu(node)),
    renamingPath: renaming?.path ?? null,
    renameValue: renaming?.value ?? "",
    onRenameChange: (value: string) => setRenaming((current) => (current ? { ...current, value } : current)),
    onRenameCommit: commitRename,
    onRenameCancel: () => setRenaming(null),
    creating,
    createValue,
    onCreateChange: setCreateValue,
    onCreateCommit: commitCreate,
    onCreateCancel: () => setCreating(null),
    busyPath: opBusy,
    pasteCount: clipboard?.paths.length ?? 0,
  }), [
    buildRowMenu, clipboard, commitCreate, commitRename, createValue, creating, openRowMenu, opBusy, renaming, t,
  ]);

  useImperativeHandle(ref, () => ({
    openUploadPicker() {
      if (!uploadBusy) uploadInputRef.current?.click();
    },
    refresh() {
      setTreeRefreshKey((key) => key + 1);
    },
  }), [uploadBusy]);

  useEffect(() => {
    onUploadBusyChange?.(uploadBusy);
  }, [onUploadBusyChange, uploadBusy]);

  useEffect(() => () => onUploadBusyChange?.(false), [onUploadBusyChange]);

  // The root listing, with the panel's keep-in-memory rule (the tree is kept mounted by
  // `components/AppShell.tsx`). It lists when the tree is first shown, when its folder
  // changes — a session of a different project on the left sidebar, with the panel open
  // — and on the tree's own refresh. A hidden tree
  // lists nothing, and showing a listed tree again is not a listing: that was the
  // report, that every open of the file list read the folder from disk again.
  const listedSignatureRef = useRef<string | null>(null);
  /**
   * The listing this tree asked for and has not finished with: `{ signature, promise }`.
   *
   * The request lives here, not in the effect's own closure, because the effect
   * re-runs for reasons that are not a new request. The translated words are read
   * through a ref for the same reason: on a reload the locale is applied after the
   * first paint (`useI18n` starts on the default locale and moves), `t` changes
   * identity, the effect re-runs, and an effect that cancelled the request it had
   * started and then refused to start a new one left the tree at its skeleton with
   * no rows — the report that the file list "sometimes shows no files after a
   * reload". A development double mount (React StrictMode) is the same shape: the
   * first pass records the signature, its cleanup kills its own fetch, the second
   * pass sees the signature answered and lists nothing.
   *
   * So a re-run for the signature this tree already asked for **attaches to the
   * answer on its way**, and the request itself is never cancelled by a re-run.
   * Only the newest signature owns the tree: an answer for a folder or a
   * bump that has since been superseded is dropped, never painted.
   */
  const listingRequestRef = useRef<{ signature: string; promise: Promise<FileNode[]> } | null>(null);
  useEffect(() => {
    if (!active) return;
    const asked = { cwd, token: refreshToken };
    const signature = panelReadSignature(asked);
    // The words are named where the error is shown, through a ref, so a locale that
    // arrives after the first paint is not a reason to re-run the listing.
    const words = () => translateRef.current("files.listTimeout");

    const settle = (entries: FileNode[]) => {
      if (listingRequestRef.current?.signature !== signature) return;
      setRoots(entries);
      setError(null);
      setLoading(false);
    };
    const fail = (e: unknown) => {
      if (listingRequestRef.current?.signature !== signature) return;
      // A listing that hit its deadline is a request the browser never sent, not an
      // empty folder: the panel says the list is slow and offers the retry, in the
      // reader's own words. `files.noFiles` is left for a folder that really is empty.
      setError(isRequestTimeout(e) ? words() : errorMessage(e));
      setLoading(false);
      // The failed request answers nothing else, and the retry must be able to ask.
      listingRequestRef.current = null;
    };

    const running = listingRequestRef.current;
    if (running && running.signature === signature) {
      // The same request: take its answer whenever it lands. Nothing is asked for.
      running.promise.then(settle, fail);
      return;
    }
    if (!needsPanelRead(listedSignatureRef.current, asked)) {
      // Nothing asked for a new listing: the folders already on screen are the answer.
      return;
    }
    const cwdChanged = panelReadFolderChanged(listedSignatureRef.current, cwd);
    listedSignatureRef.current = signature;

    // Reset expanded state only when cwd changes, not on refreshKey bumps. The
    // project's own row is the one folder that is always open: a new project starts
    // with its folder showing.
    /**
     * A folder the listing cache has already photographed paints in this commit.
     *
     * The tree used to set its skeleton for the whole request, so switching project, or
     * worktree, or repository replaced every row with six shimmering bars for the
     * round-trip and swapped them back — a flash, on a panel that had rows to show the
     * whole time. The cache's answer is a photograph of this very folder, taken seconds
     * ago, so the rows it gives are the rows the reader is about to see; the forced read
     * that follows converges on the newer one. Only a folder this tab has never listed
     * has nothing to paint, and only for that folder is the skeleton honest.
     */
    const photographed = cwdChanged ? directoryCache.peek<FileEntry>(cwd, false) : null;
    if (cwdChanged) {
      setExpandedPaths(new Set([cwd]));
      setHighlightedPaths(new Set());
      setUploadSummary(null);
      setPendingConflict(null);
      setUploadError(null);
      if (photographed) {
        setRoots(nodesOfEntries(photographed, cwd));
        setError(null);
        setLoading(false);
      }
    }

    // A refresh bump is a refresh: the reader, a write, or a git event asked for
    // a fresh look, and that stays a forced read. Opening the tree is not.
    const refreshKeys = `${refreshKey}|${treeRefreshKey}`;
    const bumped = prevRefreshKeysRef.current !== refreshKeys;
    prevRefreshKeysRef.current = refreshKeys;

    if (cwdChanged && !photographed) setLoading(true);
    setError(null);

    /**
     * A mount reuses a listing that is still valid, then converges.
     *
     * The tree used to force the root listing on every mount, so opening the
     * Files panel, switching project or switching session paid a directory read
     * plus `git check-ignore` and `git ls-files`
     * before its first row — for a folder the cache had listed seconds ago. The
     * cache answers 15 s of re-openings, so a mount paints from it and the forced
     * read that follows is what the request ends with: a folder that changed while
     * the tree was closed converges without a spinner, and the answer that lands
     * is the newer photograph, not the cached one.
     */
    const promise = bumped
      ? fetchEntries(cwd, true, { deadlineMessage: words() })
      : fetchEntries(cwd, false, { deadlineMessage: words() })
        // A cached listing that cannot be read is not an error yet: the forced read
        // below is the request whose failure the panel reports.
        .catch(() => null)
        .then((cached) => {
          if (cached) settle(cached);
          return fetchEntries(cwd, true, { deadlineMessage: words() });
        });
    listingRequestRef.current = { signature, promise };
    // The sentence is named at the point the request is made, not threaded in as a
    // value: `lib/fetch-timeout.test.mjs` reads this effect, and the behaviour it
    // guards — a listing that hit its deadline is a slow list with a retry, never
    // an empty folder — is only pinned while the words are visible here.
    promise.then(settle, fail);
    // `refreshToken` is the two bumps joined, so it names them; they are listed so the
    // rule sees the request the effect reads (`bumped` compares the pair).
  }, [active, cwd, refreshKey, treeRefreshKey, refreshToken]);

  // The changed-files list follows the same rule: it is read with the tree, not every
  // time the tree is looked at. The tree's refresh button moves `refreshToken`, and a
  // file the tree itself wrote invalidates its directory, so the list is never stale in
  // a way the reader caused.
  const gitStatusSignatureRef = useRef<string | null>(null);
  useEffect(() => {
    if (!active) return;
    const asked = { cwd, token: refreshToken };
    if (!needsPanelRead(gitStatusSignatureRef.current, asked)) return;
    gitStatusSignatureRef.current = panelReadSignature(asked);
    let cancelled = false;
    // A refresh bump is a fresh look; a mount takes the status the server read a
    // moment ago. Two panels that open in one tick — the tree and the topbar —
    // cost one `status --porcelain` and one `diff --numstat`, not two of each.
    fetchGitStatus(cwd, prevStatusBumpRef.current !== `${refreshKey}|${treeRefreshKey}`)
      .then((status) => {
        prevStatusBumpRef.current = `${refreshKey}|${treeRefreshKey}`;
        if (!cancelled) {
          setGitFiles(status.isGitRepository ? status.files : []);
          setGitLineStats(status.isGitRepository
            ? { additions: status.additions, deletions: status.deletions }
            : { additions: 0, deletions: 0 });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setGitFiles([]);
          setGitLineStats({ additions: 0, deletions: 0 });
        }
      });
    return () => { cancelled = true; };
    // The same pair of bumps the `fresh` flag above compares.
  }, [active, cwd, refreshKey, treeRefreshKey, refreshToken]);

  useEffect(() => {
    onChangesCountChange?.(gitFiles.length);
  }, [gitFiles, onChangesCountChange]);

  // Read after mount: the server render has no storage.
  useEffect(() => {
    setChangesViewMode(loadChangesViewMode());
  }, []);

  const changesByRelativePath = useMemo(() => new Map(gitFiles.map((status) => [
    normalizeFilePathSlashes(getRelativeFilePath(status.filePath, cwd)).replace(/^\/+/, ""),
    status,
  ])), [cwd, gitFiles]);
  const changesTree = useMemo(() => buildSearchTree([...changesByRelativePath.keys()]), [changesByRelativePath]);

  const handleToggleChangesExpanded = useCallback((path: string, open: boolean) => {
    setCollapsedChangeDirs((prev) => {
      const next = new Set(prev);
      if (open) next.delete(path); else next.add(path);
      return next;
    });
  }, []);

  const handleChangesViewModeToggle = useCallback(() => {
    setChangesViewMode((prev) => {
      const next: ChangesViewMode = prev === "list" ? "tree" : "list";
      setPref(APP_PREF_KEYS.changesViewMode, next);
      return next;
    });
  }, []);

  // F4: a file drag over the panel. Folder rows claim it (dropTargetPath);
  // the panel background means the project root.
  const fileDragDepthRef = useRef(0);
  const [fileDragActive, setFileDragActive] = useState(false);
  const [dropTargetPath, setDropTargetPath] = useState<string | null>(null);

  const resetFileDrag = useCallback(() => {
    fileDragDepthRef.current = 0;
    setFileDragActive(false);
    setDropTargetPath(null);
  }, []);

  const handleExplorerDragEnter = useCallback((event: React.DragEvent) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    fileDragDepthRef.current += 1;
    setFileDragActive(true);
  }, []);

  const handleExplorerDragOver = useCallback((event: React.DragEvent) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    // Folder rows stop dragover propagation, so this runs only over the
    // panel background: those uploads go to the project root.
    setDropTargetPath((prev) => (prev === null ? prev : null));
  }, []);

  const handleExplorerDragLeave = useCallback(() => {
    if (fileDragDepthRef.current <= 0) return;
    fileDragDepthRef.current -= 1;
    if (fileDragDepthRef.current === 0) {
      setFileDragActive(false);
      setDropTargetPath(null);
    }
  }, []);

  const handleDropFiles = useCallback((directory: string, items: DroppedItem[]) => {
    resetFileDrag();
    // The endpoint writes files only: a dropped folder would fail the whole
    // upload, so folders are left out with the chat drop's notice.
    const files = items.flatMap((item) => (item.kind === "file" ? [item.file] : []));
    const folders = items.flatMap((item) => (item.kind === "folder" ? [item.name] : []));
    void prepareUpload(files, directory).then(() => {
      if (folders.length === 0) return;
      const notice = t("chat.dropFoldersUnsupported", { names: folders.join(", ") });
      // An error from this upload says why its files did not land: keep it.
      setUploadError((error) => (error && files.length > 0 ? error : notice));
    });
  }, [prepareUpload, resetFileDrag, t]);

  const handleExplorerDrop = useCallback((event: React.DragEvent) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    handleDropFiles(dropTargetPath ?? cwd, droppedItems(event.dataTransfer));
  }, [cwd, dropTargetPath, handleDropFiles]);

  const handleDropTargetChange = useCallback((path: string | null) => {
    setDropTargetPath((prev) => (prev === path ? prev : path));
  }, []);

  const showUploadFeedback = uploadBusy || pendingConflict !== null || uploadError !== null || uploadSummary !== null;

  const addUploadedFilesToChat = useCallback(() => {
    if (!uploadSummary || uploadSummary.uploaded.length === 0) return;
    onAtMentions?.(
      uploadSummary.uploaded.map((name) => getRelativeFilePath(joinFilePath(uploadSummary.directory, name), cwd)),
    );
  }, [cwd, onAtMentions, uploadSummary]);

  return (
    <div
      style={{ minHeight: "100%" }}
      onDragEnter={handleExplorerDragEnter}
      onDragOver={handleExplorerDragOver}
      onDragLeave={handleExplorerDragLeave}
      onDrop={handleExplorerDrop}
    >
      <input ref={uploadInputRef} type="file" multiple hidden onChange={handleUploadInput} />
      {showUploadFeedback && (
        <div style={{ padding: "6px 8px", borderBottom: "var(--hairline) solid var(--border)" }}>
        {uploadBusy && (
          <div role="status" aria-live="polite" aria-label={uploadPhase === "checking" ? t("files.checking") : t("files.uploading", { progress: uploadProgress })}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, minHeight: 14, color: "var(--text-muted)" }}>
              {uploadPhase === "checking" ? (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" style={{ animation: "spin 0.8s linear infinite" }} aria-hidden="true">
                  <path d="M21 12a9 9 0 1 1-5.7-8.4" />
                </svg>
              ) : (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 16V4" />
                  <path d="m7 9 5-5 5 5" />
                  <path d="M5 20h14" />
                </svg>
              )}
              {uploadPhase === "uploading" && <span style={{ fontSize: "var(--fs-micro)" }}>{uploadProgress}%</span>}
            </div>
            {uploadPhase === "uploading" && (
              <div style={{ height: 3, marginTop: 4, overflow: "hidden", borderRadius: 2, background: "var(--border)" }}>
                <div style={{ width: `${uploadProgress}%`, height: "100%", background: "var(--text-muted)", transition: "width var(--dur-fast) var(--ease-native)" }} />
              </div>
            )}
          </div>
        )}

        {pendingConflict && (
          <div role="alert" style={{ padding: 7, border: "var(--hairline) solid color-mix(in srgb, var(--warning) 55%, var(--border))", borderRadius: "var(--radius-xs)", background: "color-mix(in srgb, var(--warning) 9%, var(--bg-panel))" }}>
            <div style={{ fontSize: "var(--fs-micro)", color: "var(--text)", lineHeight: 1.35, overflowWrap: "anywhere" }}>
              {t("files.conflictSummary", { count: pendingConflict.conflicts.length, countSuffix: pendingConflict.conflicts.length === 1 ? "" : "s", files: pendingConflict.conflicts.join(", ") })}
            </div>
            {pendingConflict.nonReplaceable.length > 0 && (
              <div style={{ marginTop: 3, fontSize: "var(--fs-micro)", color: "var(--warning)", lineHeight: 1.35, overflowWrap: "anywhere" }}>
                {t("files.cannotReplace", { files: pendingConflict.nonReplaceable.join(", ") })}
              </div>
            )}
            <div style={{ display: "flex", gap: 5, marginTop: 7 }}>
              <button type="button" onClick={() => void performUpload(pendingConflict.files, "overwrite", pendingConflict.directory)} style={{ height: 22, padding: "0 7px", border: "var(--hairline) solid var(--danger)", borderRadius: "var(--radius-xs)", background: "transparent", color: "var(--danger)", cursor: "pointer", fontSize: "var(--fs-micro)" }}>
                {t("files.replace")}
              </button>
              <button type="button" onClick={() => void performUpload(pendingConflict.files, "skip", pendingConflict.directory)} style={{ height: 22, padding: "0 7px", border: "var(--hairline) solid var(--border)", borderRadius: "var(--radius-xs)", background: "var(--bg-panel)", color: "var(--text)", cursor: "pointer", fontSize: "var(--fs-micro)" }}>
                {t("files.skipExisting")}
              </button>
              <button type="button" onClick={() => setPendingConflict(null)} style={{ height: 22, padding: "0 7px", border: "none", borderRadius: "var(--radius-xs)", background: "transparent", color: "var(--text-muted)", cursor: "pointer", fontSize: "var(--fs-micro)" }}>
                {t("files.cancel")}
              </button>
            </div>
          </div>
        )}

        {uploadError && (
          <div role="alert" style={{ display: "flex", alignItems: "flex-start", gap: 6, fontSize: "var(--fs-micro)", lineHeight: 1.35, color: "var(--danger)" }}>
            <span style={{ minWidth: 0, flex: 1, overflowWrap: "anywhere" }}>{uploadError}</span>
            <DismissButton onClick={() => setUploadError(null)} title={t("files.dismissError")} />
          </div>
        )}

        {uploadSummary && (
          <div aria-live="polite">
            <div style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 22, fontSize: "var(--fs-micro)" }}>
              <div style={{ minWidth: 0, flex: 1, display: "flex", alignItems: "center", gap: 8 }}>
                {uploadSummary.uploaded.length > 0 && (
                  <span title={`${uploadSummary.uploaded.length} uploaded`} aria-label={`${uploadSummary.uploaded.length} uploaded`} style={{ display: "flex", alignItems: "center", gap: 3, color: "var(--success)" }}>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="m5 12 4 4L19 6" />
                    </svg>
                    <span>{uploadSummary.uploaded.length}</span>
                  </span>
                )}
                {uploadSummary.skipped.length > 0 && (
                  <span title={`${uploadSummary.skipped.length} skipped`} aria-label={`${uploadSummary.skipped.length} skipped`} style={{ display: "flex", alignItems: "center", gap: 3, color: "var(--text-dim)" }}>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                      <circle cx="12" cy="12" r="9" />
                      <path d="M8 12h8" />
                    </svg>
                    <span>{uploadSummary.skipped.length}</span>
                  </span>
                )}
                {uploadSummary.errors.length > 0 && (
                  <span title={`${uploadSummary.errors.length} failed`} aria-label={`${uploadSummary.errors.length} failed`} style={{ display: "flex", alignItems: "center", gap: 3, color: "var(--danger)" }}>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M12 3 2.5 20h19L12 3Z" />
                      <path d="M12 9v4" />
                      <path d="M12 17h.01" />
                    </svg>
                    <span>{uploadSummary.errors.length}</span>
                  </span>
                )}
              </div>
              {uploadSummary.uploaded.length > 0 && onAtMentions && (
                <button
                  type="button"
                  onClick={addUploadedFilesToChat}
                  title={uploadSummary.uploaded.length === 1 ? t("files.addUploadedFile") : t("files.addAllUploadedFiles")}
                  aria-label={uploadSummary.uploaded.length === 1 ? t("files.addUploadedFile") : t("files.addAllUploadedFiles")}
                  style={{ height: 22, padding: "0 7px", display: "flex", alignItems: "center", justifyContent: "center", gap: 4, flexShrink: 0, border: "var(--hairline) solid var(--border)", borderRadius: "var(--radius-xs)", background: "var(--bg-panel)", color: "var(--accent)", cursor: "pointer", fontSize: "var(--fs-micro)", fontWeight: "var(--fw-semibold)", whiteSpace: "nowrap" }}
                >
                  <MentionIcon />
                  {t("files.mention")}
                </button>
              )}
              <DismissButton onClick={() => setUploadSummary(null)} title={t("files.dismissUploadResults")} />
            </div>
            {uploadSummary.errors.map((item) => (
              <div key={item.name} title={item.error} style={{ display: "flex", alignItems: "center", gap: 4, marginTop: 3, minWidth: 0, fontSize: "var(--fs-micro)", color: "var(--danger)" }}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }} aria-hidden="true">
                  <circle cx="12" cy="12" r="9" />
                  <path d="M12 8v5" />
                  <path d="M12 17h.01" />
                </svg>
                <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{item.name}</span>
              </div>
            ))}
          </div>
        )}
        </div>
      )}

      {fileSearchOpen && (
      <div style={{ padding: "6px 8px", borderBottom: "var(--hairline) solid var(--border)" }}>
        {/* Two searches, one box. The switch comes first and the row under it is the
            search that is on: Names rides the cached index the `@` menu uses and answers
            as you type, Content walks the workspace, so it is a panel of its own with its
            own switches, file filters and replace row (the panel is the shell's: the app's
            `components/WorkspaceSearchPanel.tsx`). Only one of the two is ever on screen —
            the names field has no business above the box it replaces, and the content
            panel's fields have no business under a names field. */}
        <div className="file-search-mode" role="group" aria-label={t("sidebar.searchMode")}>
          <button
            type="button"
            className={`file-search-mode-button file-search-mode-names${searchMode === "names" ? " is-active" : ""}`}
            aria-pressed={searchMode === "names"}
            title={t("sidebar.searchNamesHint")}
            onClick={() => setSearchMode("names")}
          >
            {t("sidebar.searchModeNames")}
          </button>
          <button
            type="button"
            className={`file-search-mode-button file-search-mode-content${searchMode === "content" ? " is-active" : ""}`}
            aria-pressed={searchMode === "content"}
            title={t("sidebar.searchContentHint")}
            onClick={() => setSearchMode("content")}
          >
            {t("sidebar.searchModeContent")}
          </button>
        </div>
        {searchMode === "names" && (
        <div className="file-search-names">
        <div style={{ position: "relative" }}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ position: "absolute", left: 8, top: "50%", transform: "translateY(-50%)", color: "var(--text-dim)", pointerEvents: "none" }}>
            <circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" />
          </svg>
          <input
            ref={searchInputRef}
            id="file-search-input"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Escape" && !isImeComposing(event)) onFileSearchOpenChange?.(false); }}
            placeholder={t("sidebar.searchFilesPlaceholder")}
            aria-label={t("sidebar.searchFiles")}
            className="file-search-input"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              title={t("sidebar.clearSearch")}
              aria-label={t("sidebar.clearSearch")}
              style={{ position: "absolute", right: 4, top: "50%", transform: "translateY(-50%)", display: "flex", alignItems: "center", justifyContent: "center", width: 18, height: 18, padding: 0, border: "none", borderRadius: "var(--radius-xs)", background: "none", color: "var(--text-dim)", cursor: "pointer" }}
              onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; e.currentTarget.style.color = "var(--text)"; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = "none"; e.currentTarget.style.color = "var(--text-dim)"; }}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M18 6 6 18" /><path d="m6 6 12 12" />
              </svg>
            </button>
          )}
        </div>
        {hasSearchQuery && (
          <div style={{ paddingTop: 3 }}>
            {searchLoading && <div role="status" style={{ padding: "6px 2px", fontSize: "var(--fs-micro)", color: "var(--text-dim)" }}>{t("sidebar.searchingFiles")}</div>}
            {!searchLoading && searchError && <div role="alert" style={{ padding: "6px 2px", fontSize: "var(--fs-micro)", color: "var(--danger)" }}>{t("i18n.networkError")}</div>}
            {searchScope && (
              <div className="file-tree-search-scope">
                <span className="file-tree-search-scope-label">
                  {t("files.searchInFolder", { name: getFileName(searchScope) || searchScope })}
                </span>
                <button
                  type="button"
                  className="file-tree-search-scope-clear"
                  aria-label={t("files.clearSearchScope")}
                  title={t("files.clearSearchScope")}
                  onClick={() => setSearchScope(null)}
                >
                  ×
                </button>
              </div>
            )}
            {!searchLoading && !searchError && scopedSearchPaths.length === 0 && <div style={{ padding: "6px 2px", fontSize: "var(--fs-micro)", color: "var(--text-dim)" }}>{t("sidebar.noMatchingFiles")}</div>}
            {!searchLoading && !searchError && scopedSearchPaths.length > 0 && (
              <div>
                {searchRoots.map((node) => (
                  <TreeNode
                    key={`${searchQuery}:${node.fullPath}`}
                    node={node}
                    depth={0}
                    cwd={cwd}
                    onOpenFile={onOpenFile}
                    onAtMention={onAtMention}
                    expandedPaths={searchExpanded}
                    onToggleExpanded={(fullPath, open) => {
                      setSearchExpanded((prev) => {
                        const next = new Set(prev);
                        if (open) next.add(fullPath); else next.delete(fullPath);
                        return next;
                      });
                    }}
                    highlightedPaths={highlightedPaths}
                    gitStatusByPath={gitStatusByPath}
                    changedDirectoryPaths={changedDirectoryPaths}
                    actions={actions}
                    t={t}
                  />
                ))}
              </div>
            )}
          </div>
        )}
        </div>
        )}
        {searchMode === "content" && contentSearchPanel && (
          <div className="file-search-content">{contentSearchPanel(searchScope)}</div>
        )}
      </div>
      )}

      {!changesCollapsed && gitFiles.length > 0 && (
        <div style={{ padding: "0 4px 2px" }}>
          <div
            aria-label={t("files.changeStats", {
              count: gitFiles.length,
              additions: gitLineStats.additions,
              deletions: gitLineStats.deletions,
            })}
            style={{ display: "flex", alignItems: "center", gap: 6, height: 24, padding: "0 6px 0 10px", fontSize: "var(--fs-caption)" }}
          >
            <span style={{ color: "var(--text-dim)" }}>
              {t("files.changedCount", { count: gitFiles.length })}
            </span>
            <span style={{ color: GIT_STATUS_COLORS.added, fontFamily: "var(--font-mono)" }}>+{gitLineStats.additions}</span>
            <span style={{ color: GIT_STATUS_COLORS.deleted, fontFamily: "var(--font-mono)" }}>-{gitLineStats.deletions}</span>
            <span style={{ flex: 1 }} />
            <button
              type="button"
              className="file-changes-view-toggle"
              onClick={handleChangesViewModeToggle}
              title={changesViewMode === "list" ? t("files.viewAsTree") : t("files.viewAsList")}
              aria-label={changesViewMode === "list" ? t("files.viewAsTree") : t("files.viewAsList")}
              aria-pressed={changesViewMode === "tree"}
            >
              <ChangesViewToggleIcon mode={changesViewMode} />
            </button>
          </div>
          {changesViewMode === "tree" ? (
            <ChangesTreeRows
              nodes={changesTree}
              depth={0}
              cwd={cwd}
              statusByPath={changesByRelativePath}
              collapsedPaths={collapsedChangeDirs}
              onToggleExpanded={handleToggleChangesExpanded}
              onOpenFile={onOpenFile}
              onAtMention={onAtMention}
              t={t}
            />
          ) : (
            gitFiles.map((status) => (
              <ChangeRow
                key={status.filePath}
                status={status}
                cwd={cwd}
                onOpenFile={onOpenFile}
                onAtMention={onAtMention}
                t={t}
              />
            ))
          )}
        </div>
      )}

      {(changesCollapsed || gitFiles.length === 0) && (!fileSearchOpen || !hasSearchQuery) && (
        <div style={{ padding: "2px 4px" }}>
          {loading ? (
            <div className="file-tree-loading" role="status" aria-label={t("files.loading")}>
              {[0, 1, 2, 3, 4, 5].map((item) => (
                <span key={item} style={{ "--skeleton-width": `${64 + ((item * 17) % 30)}%` } as CSSProperties} />
              ))}
            </div>
          ) : error ? (
            <div className="file-tree-message is-error" role="alert">
              <span>{error}</span>
              <button
                type="button"
                onClick={() => {
                  setLoading(true);
                  setTreeRefreshKey((value) => value + 1);
                }}
              >
                {t("common.retry")}
              </button>
            </div>
          ) : (
            <TreeNode
              node={projectRootNode}
              isRoot
              depth={0}
              cwd={cwd}
              onOpenFile={onOpenFile}
              onAtMention={onAtMention}
              expandedPaths={expandedPaths}
              onToggleExpanded={handleToggleExpanded}
              refreshToken={refreshToken}
              highlightedPaths={highlightedPaths}
              gitStatusByPath={gitStatusByPath}
              changedDirectoryPaths={changedDirectoryPaths}
              dropTargetPath={dropTargetPath}
              onDropFiles={handleDropFiles}
              onDropTargetChange={handleDropTargetChange}
              actions={actions}
              t={t}
              managedChildren
            />
          )}
          {!loading && !error && roots.length === 0 && (
            <div style={{ padding: "8px 12px", fontSize: "var(--fs-micro)", color: "var(--text-dim)" }}>
              {t("files.noFiles")}
            </div>
          )}
        </div>
      )}
      {/* Last, pinned to the bottom: at the top it pushed every row down as
          a drag came in, so the row under the pointer changed. Drags pass
          through it to the row it covers. */}
      {fileDragActive && (
        <div role="status" aria-live="polite" className="file-tree-drop-hint">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
            <path d="M12 16V4" />
            <path d="m7 9 5-5 5 5" />
            <path d="M5 20h14" />
          </svg>
          {t("files.dropToUpload", {
            directory: dropTargetPath
              ? (getRelativeFilePath(dropTargetPath, cwd) || dropTargetPath)
              : (getFileName(cwd) || cwd),
          })}
        </div>
      )}
      {rowMenu && <FileTreeMenu menu={rowMenu} onDone={closeRowMenu} />}
      {confirmDelete && (
        <ChatConfirmDialog
          title={t(confirmDelete.isDir ? "files.deleteFolderTitle" : "files.deleteFileTitle")}
          subject={confirmDelete.name}
          body={t(confirmDelete.isDir ? "files.deleteFolderBody" : "files.deleteFileBody")}
          confirmLabel={t("files.delete")}
          cancelLabel={t("files.cancel")}
          danger
          busy={deleting}
          error={deleteError}
          onCancel={() => setConfirmDelete(null)}
          onConfirm={() => void performDelete()}
        />
      )}
    </div>
  );
});
