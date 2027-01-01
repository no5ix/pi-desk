"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useI18n } from "@/hooks/useI18n";
import type { CommitNode, GraphData } from "@/lib/git/types";
import { gitCommand, useGitActive, useGitMutation, useGitStatusNotice, type GitTarget } from "../git-api";
import { gitOperationErrorSummary } from "@/lib/git/operation-labels";
import {
  GitIconButton,
  GitRefreshIcon,
  GitSidePanelIcon,
  GitRowMenuButton,
  GitState,
  formatFullTime,
  formatLogDate,
  formatLogDateCompact,
  pointerFrom,
  useGitMenu,
  type GitMenuItem,
  type GitMenuState,
} from "../git-ui";
import { GitMenu } from "../git-ui";
import { branchPanelTargets, type BranchPanelTarget } from "./branch-panel-targets";

/**
 * The commit graph and the commit list — Branchshift's Log surface.
 *
 * The geometry is Branchshift's `GitGraphSvg`: ten-pixel lanes, twenty-eight
 * pixel rows, and a line that runs one row height of diagonal out of the lane it
 * starts in, then vertical in the lane it lands in. The rows are windowed; the
 * SVG is one absolute layer behind them, so a thousand commits cost one scroll
 * container.
 *
 * Paging is the ported page pipeline: the first read returns a lane snapshot,
 * and `loadMoreLog` continues the layout from it, so a lane that leaves the page
 * and comes back keeps its colour and column.
 */

const COLUMN_WIDTH = 10;
const ROW_HEIGHT = 28;
/**
 * `Locate` pages back at most this many pages to find a ref's tip. Past them the
 * branch lives in history the reader has not loaded, and paging a thousand commits
 * to paint one row is a slower answer than the notice that says so.
 */
const LOCATE_MAX_PAGES = 5;
const LOCATE_PAGE_SIZE = 200;
/**
 * How long the jumped-to row keeps the `Locate` mark: one second.
 *
 * The press's job is to put the row in front of the reader (the list centres it), and
 * the mark is the news that *this* is the row the press asked for. Kept, it is a stale
 * answer: a row highlighted minutes after the jump reads as a selection the reader
 * never made, and a checkpoint that carries the branch, its remote and a tag wears the
 * accent for a ref the reader stopped looking at. The centre and the selection stay.
 */
const LOCATE_MARK_MS = 1000;
const GRAPH_PADDING = 6;
/**
 * The graph is as wide as the lanes the page has, up to a cap: a repository with
 * eighteen of them must show eighteen, and one that never branches must not
 * steal a hundred pixels from the subjects. Past the cap the graph is clipped
 * (the lanes are colours, and the colours repeat every eight), which is the
 * cheaper loss than a panel with no room left for a commit message.
 */
const GRAPH_MAX_WIDTH = 206;
/** A graph narrower than this says nothing: it is one lane and a sliver. */
const GRAPH_MIN_WIDTH = 36;
/** How much of the panel the graph may take. The subject is the reason to read
 *  the list, so on a phone the lanes give way to it and the drawing is clipped. */
const GRAPH_PANEL_FRACTION = 0.42;
const OVERSCAN_ROWS = 8;
/**
 * A hair past the detail box's 220ms `flex-basis` open (`.git-commit-detail` in
 * `app/native-theme.css`), for the covered-row check the press schedules. The box
 * grows out of the log's seam over that transition, so the seam's final line — and
 * with it the verdict on which rows the box covers — does not exist on the press's
 * first frame. The timer is the fallback for a box that never animates: a press
 * under `prefers-reduced-motion`, where `transitionend` never arrives.
 */
const DETAIL_SEAM_LAND_MS = 260;
/**
 * The log's place in its own list, remembered per checkout and per list.
 *
 * The Log / Commit tabs switch by mounting one view and unmounting the other, so the
 * commit list is a fresh component with a fresh scroll box: a reader who scrolled down
 * the graph, stepped to the Commit page to stage a file, and came back landed at the
 * top of a list they had read to the middle of. The offset lives in the module (the
 * panel keeps no instance of its own once the view is gone), keyed by the checkout and
 * the list's parameters — the return is the same list where it was left, and a filter
 * that changes is a different list and starts at its own top. The map is capped: a
 * panel that visits a hundred repositories costs a hundred numbers, not a hundred
 * retained lists.
 */
const logScrollMemory = new Map<string, number>();
const LOG_SCROLL_MEMORY_MAX = 24;

/**
 * The scroll offset that puts a row in the middle of the log's viewport.
 *
 * The rows sit at `index * ROW_HEIGHT` inside a container the panel made as tall as the
 * whole list, so the middle is arithmetic, not a measurement of a row the virtualizer
 * may not have rendered. Clamped to the list, because the first and the last rows have
 * no room above or below them to centre into.
 */
function centeredScrollTop(element: HTMLDivElement, index: number): number {
  const middle = index * ROW_HEIGHT - (element.clientHeight - ROW_HEIGHT) / 2;
  const max = Math.max(0, element.scrollHeight - element.clientHeight);
  return Math.max(0, Math.min(middle, max));
}

/** Is a row wholly inside the visible box, top edge and bottom seam alike? */
function rowFitsInView(element: HTMLDivElement, index: number): boolean {
  const top = index * ROW_HEIGHT;
  return top >= element.scrollTop && top + ROW_HEIGHT <= element.scrollTop + element.clientHeight;
}

function rememberLogScroll(key: string, top: number): void {
  if (top <= 0) {
    logScrollMemory.delete(key);
    return;
  }
  logScrollMemory.set(key, top);
  if (logScrollMemory.size > LOG_SCROLL_MEMORY_MAX) {
    const oldest = logScrollMemory.keys().next();
    if (!oldest.done) logScrollMemory.delete(oldest.value);
  }
}
// The graph's lane hues are CSS variables, so the palette lives in
// app/native-theme.css (with its light and dark sets) and this file draws with
// tokens, like the rest of the app.
const LANE_COLORS = [
  "var(--git-lane-1)",
  "var(--git-lane-2)",
  "var(--git-lane-3)",
  "var(--git-lane-4)",
  "var(--git-lane-5)",
  "var(--git-lane-6)",
  "var(--git-lane-7)",
  "var(--git-lane-8)",
];

const laneColor = (index: number) => LANE_COLORS[index % LANE_COLORS.length];
const colX = (column: number) => GRAPH_PADDING + column * COLUMN_WIDTH + COLUMN_WIDTH / 2;
const rowY = (row: number) => row * ROW_HEIGHT + ROW_HEIGHT / 2;

/**
 * One row height of diagonal out of the lane the line starts in, then vertical
 * in the lane it lands in; a straight lane stays a line.
 *
 * The diagonal has to come **first**, in both directions. The left-going case
 * used to run vertical down its own lane to the row above its target and only
 * bend across there, while the layout hands a finished lane to the next branch
 * at once — so one branch's rail was painted straight through another branch's
 * node. Five tips over the same base commit, ordered by date, each ending its
 * lane on a merge into that base, and the panel drew `wt/2fe-memory-optmz →
 * wt/2-scroll-up-no-load` as parent and child while both have the same first
 * parent. A line that leaves its lane in one row runs down the lane it lands in,
 * which is the lane its target is waiting in, so it touches no node that is not
 * one of its endpoints.
 */
function linePath(fromX: number, fromY: number, toX: number, toY: number, isStub = false): string {
  if (fromX === toX) return `M ${fromX} ${fromY} L ${toX} ${toY}`;
  if (isStub) return `M ${fromX} ${fromY} L ${toX} ${toY}`;
  const diagonalHeight = ROW_HEIGHT;
  const deltaY = toY - fromY;
  if (deltaY <= diagonalHeight) return `M ${fromX} ${fromY} L ${toX} ${toY}`;
  const diagonalEndY = fromY + diagonalHeight;
  return `M ${fromX} ${fromY} L ${toX} ${diagonalEndY} L ${toX} ${toY}`;
}

/** Follow a lane's parent chain to the first commit in the loaded window, so a
 *  filtered-out middle commit does not break the drawing. */
function resolveVisibleTarget(hash: string, visible: Set<string>, lanes: GraphData["lanes"]): string | null {
  let current = hash;
  const seen = new Set<string>();
  while (current && !visible.has(current)) {
    if (seen.has(current)) return null;
    seen.add(current);
    const lane = lanes[current];
    if (!lane || lane.lines.length === 0) return null;
    current = lane.lines[0].toCommit;
  }
  return visible.has(current) ? current : null;
}

interface GraphGeometry {
  lines: Array<{ key: string; d: string; color: string; isDashed: boolean; minY: number; maxY: number }>;
  nodes: Array<{ key: string; cx: number; cy: number; color: string; isMerge: boolean; isHead: boolean }>;
}

function buildGeometry(commits: CommitNode[], lanes: GraphData["lanes"]): GraphGeometry {
  const rowIndexByHash: Record<string, number> = {};
  commits.forEach((commit, index) => {
    rowIndexByHash[commit.hash] = index;
  });
  const visible = new Set(Object.keys(rowIndexByHash));
  const lines: GraphGeometry["lines"] = [];
  const nodes: GraphGeometry["nodes"] = [];

  for (const [index, commit] of commits.entries()) {
    const lane = lanes[commit.hash];
    if (!lane) continue;
    const color = laneColor(lane.color);
    const fromX = colX(lane.column);
    const fromY = rowY(index);
    nodes.push({
      key: commit.hash,
      cx: fromX,
      cy: fromY,
      color,
      isMerge: commit.parents.length > 1,
      isHead: commit.refs.some((ref) => ref.type === "HEAD"),
    });

    for (const line of lane.lines) {
      let targetHash = line.toCommit;
      let targetIndex = rowIndexByHash[targetHash];
      const isStraight = lane.column === line.toColumn;
      let isStub = false;
      let isDashed = false;
      if (targetIndex == null) {
        const resolved = isStraight ? resolveVisibleTarget(targetHash, visible, lanes) : null;
        if (!resolved) {
          isStub = true;
        } else {
          isDashed = resolved !== targetHash;
          targetHash = resolved;
          targetIndex = rowIndexByHash[targetHash];
          if (targetIndex == null) isStub = true;
        }
      }
      const targetLane = lanes[targetHash];
      let toX = targetLane
        ? colX(targetLane.column)
        : line.hiddenParent && lanes[line.toCommit]
          ? colX(lanes[line.toCommit]!.column)
          : colX(line.toColumn);
      let toY: number;
      if (isStub) {
        // A stub is an unfinished relation: the commit it points at is not on
        // screen. So it has to stop short of every node. A full-row stub in the
        // lane's own column ended on the next row's node and read as the link the
        // filter had hidden; the slanted stub ends at a column midpoint, which is
        // why only the straight one needs its length cut.
        toY = isStraight ? fromY + ROW_HEIGHT * 0.6 : fromY + ROW_HEIGHT;
        if (!isStraight) {
          const delta = toX - fromX;
          toX = fromX + Math.sign(delta) * Math.min(Math.abs(delta), COLUMN_WIDTH * 0.5);
        } else {
          toX = fromX;
        }
      } else {
        toY = rowY(targetIndex ?? index);
      }
      lines.push({
        key: `${commit.hash}-${line.toCommit}-${lane.column}-${line.toColumn}`,
        d: linePath(fromX, fromY, toX, toY, isStub),
        color,
        isDashed,
        minY: Math.min(fromY, toY),
        maxY: Math.max(fromY, toY),
      });
    }
  }
  return { lines, nodes };
}

export interface LogCommitFilter {
  search: string;
  author: string;
  since: string;
  until: string;
}

/**
 * A branch row's `Locate` — jump the commits panel to that ref.
 *
 * The tree names the ref and hands over the tip hash its own branch list already
 * carries, so the jump needs no second git read. `stamp` is the press: pressing
 * the same row twice is a new request, and the same stamp is answered once.
 */
export interface GitLocateRequest {
  type: string;
  name: string;
  fullRef: string;
  hash: string | null;
  stamp: number;
}

interface Props {
  target: GitTarget;
  refreshToken: number;
  selectedRef: { type: string; name: string; fullRef: string } | null;
  currentBranch: string | null;
  /**
   * `Locate` from a branch row: scroll that ref's commit to the vertical centre of
   * this list and highlight it. The list is the panel's, so the scroll is too.
   */
  locateRequest?: GitLocateRequest | null;
  /**
   * The panel has taken a `Locate` request. The press is one-time work, and this is the
   * hand-back that ends it: the owner drops the request, so a view that remounts — the
   * Log / Commit tabs switch, and the log is a fresh component with fresh hooks — re-reads
   * its list where the reader left it and never jumps again for a press already answered.
   */
  onLocateHandled?: (stamp: number) => void;
  /**
   * A commit row's `Locate … on Branches Panel` — the reverse of the branch row's
   * `Locate`. The reader is on a commit and asks which branches this checkpoint is the
   * tip of; the press hands the branches tree that ref. The tree owns its folds, its
   * sections and its scroll, so the log names the ref and nothing else.
   */
  onLocateBranchRef?: (target: BranchPanelTarget) => void;
  onChanged: () => void;
  onOpenFileDiff: (options: { from: string; to: string; file: string; label: string }) => void;
  onOpenFileAtRevision: (hash: string, filePath: string) => void;
  onOpenFileHistory: (filePath: string) => void;
  /** One file's history, asked from the file's own menu. The log then lists the
   *  commits that touched it, and the chip says so: a filtered list that does not
   *  name its filter reads as a repository with a suspiciously short history. */
  fileFilter?: string | null;
  onClearFileFilter?: () => void;
  onOpenBlame: (filePath: string) => void;
  onSelectedCommitChange?: (commit: CommitNode | null) => void;
  /** The log's ref filter belongs to the panel above: × on the chip hands it
   *  back, and the list goes back to every branch. */
  onClearRef?: () => void;
  /** The **Commits** head's fold press (2026-01, by request): collapse the branches
   *  column to its edge, or bring it back. The panel owns the split and its animation —
   *  the log only names the press and the state, so the head's button can say
   *  `aria-expanded`. The phone's pages have no side column: there the owner omits the
   *  press and the head shows no button. */
  branchesCollapsed?: boolean;
  onToggleBranches?: () => void;
}

type GraphPage =
  | { status: "ok"; hasMore: boolean; graphData: GraphData; snapshot: unknown }
  | { status: "ref-unavailable"; ref: { fullRef: string; name: string } };

export function LogPanel({
  target,
  refreshToken,
  selectedRef,
  locateRequest,
  onLocateHandled,
  onLocateBranchRef,
  currentBranch,
  onChanged,
  onOpenFileDiff,
  onOpenFileAtRevision,
  onOpenFileHistory,
  onOpenBlame,
  onSelectedCommitChange,
  onClearRef,
  fileFilter,
  onClearFileFilter,
  branchesCollapsed,
  onToggleBranches,
}: Props) {
  const { t } = useI18n();
  const { menu, open, close } = useGitMenu();
  // A press git refused is reported to the panel's foot row by the hook itself (2026-12, by
  // request), so this view destructures no `error` and prints no failure line of its own.
  const { run, busy } = useGitMutation(target);
  const [filters, setFilters] = useState<LogCommitFilter>({ search: "", author: "", since: "", until: "" });
  const [showFilters, setShowFilters] = useState(false);
  const [commits, setCommits] = useState<CommitNode[]>([]);
  const [lanes, setLanes] = useState<GraphData["lanes"]>({});
  const [snapshot, setSnapshot] = useState<unknown>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loading, setLoading] = useState(true);
  // A failed read is not an empty list. The panel used to swallow the rejection
  // and show "No commit matches this filter." for a branch with hundreds of
  // commits, which sent the reader to look for a filter they had not set.
  const [loadError, setLoadError] = useState<string | null>(null);
  /** A commit list git would not answer is said in the panel's foot row (2026-12, by request):
   *  the triangle, git's news on one line, the whole answer in the tip, and the read-again press
   *  that re-runs the read. The graph column keeps its rows. */
  useGitStatusNotice(
    "log-read",
    loadError
      ? {
        text: gitOperationErrorSummary(loadError),
        fullText: t("git.logFailed", { reason: loadError }),
        title: t("git.readErrorTitle"),
        actionLabel: t("gitPanel.reload"),
      }
      : null,
    onChanged,
  );
  const [unavailableRef, setUnavailableRef] = useState<string | null>(null);
  const [selectedHash, setSelectedHash] = useState<string | null>(null);
  const [multi, setMulti] = useState<string[]>([]);
  const requestRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // `Locate`: the row the panel jumped to, the sentence it had to say, and the
  // windowed list read from refs so an async jump sees the list it is paging, not
  // the one its render closed over.
  const [located, setLocated] = useState<{ hash: string; label: string; stamp: number } | null>(null);
  const [locateNotice, setLocateNotice] = useState<string | null>(null);
  const commitsRef = useRef<CommitNode[]>([]);
  const lanesRef = useRef<GraphData["lanes"]>({});
  const snapshotRef = useRef<unknown>(null);
  const hasMoreRef = useRef(false);
  const locateStampRef = useRef(0);
  const locateTokenRef = useRef(0);
  const locatePendingRef = useRef<GitLocateRequest | null>(null);
  const locateScrollRef = useRef<number | null>(null);

  // A `Locate` that found no row says which ref it looked for — in the panel's foot status
  // row, with the warning triangle, like every other warning the Git view says (2026-12, by
  // request): the log prints no notice line of its own.
  useGitStatusNotice(
    "log-locate",
    locateNotice ? { text: locateNotice, title: t("git.locateNoticeTitle") } : null,
  );
  /**
   * The row a press picked, kept until the panel has re-laid-out.
   *
   * A row's press opens the detail box, and the detail takes 45% of the column: the log
   * is `flex: 1 1 55%`, so the very first selection shrinks the log's own viewport from
   * the whole column to just over half of it. A row pressed in the band the detail now
   * covers is left under the commit message, out of sight — the reader clicked a row and the
   * panel answered with a list that no longer shows it (2026-12, by request). The press
   * records the row; the layout effect below reads the box that exists **after** the
   * detail mounted and centres the row in that shorter box.
   */
  const pressCenterRef = useRef<{ index: number; behavior: ScrollBehavior } | null>(null);
  useEffect(() => { commitsRef.current = commits; }, [commits]);
  useEffect(() => { lanesRef.current = lanes; }, [lanes]);
  useEffect(() => { snapshotRef.current = snapshot; }, [snapshot]);
  useEffect(() => { hasMoreRef.current = hasMore; }, [hasMore]);

  const params = useMemo(() => {
    const base: Record<string, unknown> = { maxCount: 200 };
    if (filters.search.trim()) base.search = filters.search.trim();
    if (filters.author.trim()) base.author = filters.author.trim();
    if (filters.since.trim()) base.since = filters.since.trim();
    if (filters.until.trim()) base.until = filters.until.trim();
    if (fileFilter) base.file = fileFilter;
    if (selectedRef) {
      base.currentRef = { type: selectedRef.type, name: selectedRef.name, fullRef: selectedRef.fullRef };
      // The log is *this ref's* commits, newest first — `git log <ref>`. The
      // sidebar's row names are what git takes: `feat/x` for a local branch,
      // `origin/feat/x` for a remote one. Without the branch argument the
      // history came from `--all`, so "view this branch" listed every branch.
      if (selectedRef.type === "local" || selectedRef.type === "remote") base.branch = selectedRef.name;
    }
    return base;
  }, [filters, selectedRef, fileFilter]);

  const paramsKey = JSON.stringify(params);

  /**
   * The list this scroll offset belongs to: the same repository and the same
   * parameters, so a return lands in the list the reader left.
   */
  const scrollMemoryKey = `${target.cwd}\u0000${target.repoId ?? ""}\u0000${paramsKey}`;
  const scrollRestoredRef = useRef<string | null>(null);

  // The offset is taken as the reader moves, and once more when the view is torn down:
  // switching to the Commit page runs no scroll event at all, so the teardown is the
  // last chance to record where the list was.
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const onScroll = () => rememberLogScroll(scrollMemoryKey, element.scrollTop);
    element.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      rememberLogScroll(scrollMemoryKey, element.scrollTop);
      element.removeEventListener("scroll", onScroll);
    };
  }, [scrollMemoryKey]);

  // Land the saved offset before the first paint of the list, once its rows exist: the
  // container is as tall as the list (`commits.length * ROW_HEIGHT`), so a saved
  // position is clamped to the list that is on screen. The virtualizer watches this
  // element's scroll, so the window, the graph's visible lines and the rows follow.
  useLayoutEffect(() => {
    if (scrollRestoredRef.current === scrollMemoryKey) return;
    const element = scrollRef.current;
    if (!element || !commits.length) return;
    scrollRestoredRef.current = scrollMemoryKey;
    const saved = logScrollMemory.get(scrollMemoryKey) ?? 0;
    if (saved <= 0) return;
    const max = Math.max(0, commits.length * ROW_HEIGHT - element.clientHeight);
    const top = Math.min(saved, max);
    if (top > 0) element.scrollTop = top;
  }, [commits, scrollMemoryKey]);

  // The commit list is the panel's heaviest read (a 200-commit first page), so it obeys
  // the panel's keep-in-memory rule: read it when the view is first shown, when the
  // repository, the filters, the selected ref or a refresh moves it — never because the
  // view was simply opened again. `useGitQuery` applies the same rule to the panel's
  // named reads; the graph is read through `gitCommand`, so it carries the rule here.
  const active = useGitActive();
  const graphReadRef = useRef<string | null>(null);
  const graphSignature = `${target.cwd}\u0000${target.repoId ?? ""}\u0000${paramsKey}\u0000${refreshToken}`;

  useEffect(() => {
    if (!active) return;
    if (graphReadRef.current === graphSignature) return;
    graphReadRef.current = graphSignature;
    const request = ++requestRef.current;
    setLoading(true);
    setUnavailableRef(null);
    setLoadError(null);
    void gitCommand<GraphPage>(target, "getGraphData", JSON.parse(paramsKey) as Record<string, unknown>)
      .then((page) => {
        if (request !== requestRef.current) return;
        if (page.status === "ref-unavailable") {
          setCommits([]);
          setLanes({});
          setUnavailableRef(page.ref.name);
          setLoading(false);
          return;
        }
        setCommits(page.graphData.commits);
        setLanes(page.graphData.lanes);
        setSnapshot(page.snapshot);
        setHasMore(page.hasMore);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (request !== requestRef.current) return;
        setLoadError(cause instanceof Error ? cause.message : String(cause));
        setLoading(false);
      });
  }, [active, target, paramsKey, refreshToken, graphSignature]);

  const loadMore = async () => {
    if (loadingMore || !hasMore || snapshot == null) return;
    setLoadingMore(true);
    try {
      const page = await gitCommand<GraphPage>(target, "loadMoreLog", {
        ...(JSON.parse(paramsKey) as Record<string, unknown>),
        snapshot,
        count: 200,
        // The page cursor: `loadMoreLog` reads `--skip=<skip>` commits deep, so the
        // next page is the 201st… without it the command re-read the first page and
        // the de-dup above threw every commit of it away — the list never grew.
        skip: commitsRef.current.length,
      });
      if (page.status === "ok") {
        setCommits((current) => {
          const seen = new Set(current.map((commit) => commit.hash));
          return [...current, ...page.graphData.commits.filter((commit) => !seen.has(commit.hash))];
        });
        setLanes((current) => ({ ...current, ...page.graphData.lanes }));
        setSnapshot(page.snapshot);
        setHasMore(page.hasMore);
      } else {
        setHasMore(false);
      }
    } finally {
      setLoadingMore(false);
    }
  };

  /**
   * Keep scrolling down loads the next page without a press: a sentinel below the
   * last row, watched by an IntersectionObserver inside the log's own scroll box,
   * asks `loadMore` (another 200 commits) when it comes within view. `loadMore`
   * itself owns the guards — a page already in flight, a list with nothing left —
   * so a sentinel that stays visible fires once, not per frame. The button below
   * stays as the press's own path and the loading indicator.
   */
  const scrollSentinelRef = useRef<HTMLDivElement | null>(null);
  const loadMoreRef = useRef(loadMore);
  useEffect(() => { loadMoreRef.current = loadMore; });
  const listEmpty = commits.length === 0;
  useEffect(() => {
    const root = scrollRef.current;
    const sentinel = scrollSentinelRef.current;
    if (!root || !sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void loadMoreRef.current();
      },
      { root, rootMargin: "300px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [listEmpty]);

  /** `Locate` matches by hash first — the tip is exact — then by the ref's name. */
  const locateIndex = useCallback((list: CommitNode[], request: GitLocateRequest) => {
    if (request.hash) {
      const wanted = request.hash.trim().toLowerCase();
      const byHash = list.findIndex((commit) => {
        const hash = commit.hash.toLowerCase();
        return Boolean(wanted) && (hash === wanted || hash.startsWith(wanted) || wanted.startsWith(hash));
      });
      if (byHash >= 0) return byHash;
    }
    const names = new Set([
      request.name,
      request.fullRef.replace(/^refs\/(heads|remotes|tags)\//, ""),
    ]);
    return list.findIndex((commit) => commit.refs.some((ref) => names.has(ref.name)));
  }, []);

  /** Land the jump: the row is selected, marked, and asked to scroll to the centre. */
  const applyLocate = useCallback((list: CommitNode[], mergedLanes: GraphData["lanes"], index: number, request: GitLocateRequest) => {
    const commit = list[index];
    if (!commit) return;
    setCommits(list);
    setLanes(mergedLanes);
    // The press's own stamp rides in the record: locating the same branch twice is a
    // second jump that has to re-centre, and a state that stays equal runs no effect.
    setLocated({ hash: commit.hash, label: request.name, stamp: request.stamp });
    setSelectedHash(commit.hash);
    setMulti([]);
    // The scroll is asked after React has applied the list: a jump that pages back
    // grows the list it is measuring, and a scroll taken before the rows exist is a
    // scroll to the top of the old one.
    locateScrollRef.current = index;
  }, []);

  /**
   * Find the request's commit, paging back for it when the loaded window does not
   * hold it, and centre it.
   */
  const pageAndLocate = useCallback(async (request: GitLocateRequest) => {
    const token = ++locateTokenRef.current;
    setLocateNotice(null);
    let list = commitsRef.current;
    let mergedLanes = lanesRef.current;
    let pageSnapshot = snapshotRef.current;
    let more = hasMoreRef.current;
    let index = locateIndex(list, request);
    let pages = 0;
    const pagingParams = JSON.parse(paramsKey) as Record<string, unknown>;
    while (index < 0 && more && pageSnapshot != null && pages < LOCATE_MAX_PAGES) {
      let page: GraphPage;
      try {
        page = await gitCommand<GraphPage>(target, "loadMoreLog", {
          ...pagingParams,
          snapshot: pageSnapshot,
          count: LOCATE_PAGE_SIZE,
          skip: list.length,
        });
      } catch {
        break;
      }
      if (token !== locateTokenRef.current) return;
      if (page.status !== "ok") {
        more = false;
        break;
      }
      const seen = new Set(list.map((commit) => commit.hash));
      list = [...list, ...page.graphData.commits.filter((commit) => !seen.has(commit.hash))];
      mergedLanes = { ...mergedLanes, ...page.graphData.lanes };
      pageSnapshot = page.snapshot;
      more = page.hasMore;
      pages += 1;
      index = locateIndex(list, request);
    }
    if (token !== locateTokenRef.current) return;
    if (index < 0) {
      setLocateNotice(t("git.locateNotFound", { ref: request.name }));
      return;
    }
    applyLocate(list, mergedLanes, index, request);
  }, [applyLocate, locateIndex, paramsKey, t, target]);

  /**
   * A `Locate` press.
   *
   * The list is a filter's answer — `git log <ref>`, one file's history, a search —
   * so a ref the filter excludes is not in it and cannot be paged into it. The jump
   * then takes the filter off (the chip is the news that explains the list that
   * moved) and locates on the answer that replaces it.
   */
  const runLocate = useCallback((request: GitLocateRequest) => {
    setLocateNotice(null);
    // A list that is still being read cannot be searched: the jump waits for the
    // answer it belongs to (the same hand-off the filter-clearing uses).
    if (loading) {
      locatePendingRef.current = request;
      return;
    }
    const clearsRef = Boolean(selectedRef && onClearRef);
    const clearsFile = Boolean(fileFilter && onClearFileFilter);
    const clearsText = Boolean(
      filters.search.trim()
        || filters.author.trim()
        || filters.since.trim()
        || filters.until.trim(),
    );
    if ((clearsRef || clearsFile || clearsText) && locateIndex(commitsRef.current, request) < 0) {
      locatePendingRef.current = request;
      if (clearsRef) onClearRef?.();
      if (clearsFile) onClearFileFilter?.();
      if (clearsText) setFilters({ search: "", author: "", since: "", until: "" });
      // The jump is waiting on the answer the cleared filters bring, and it must not
      // run against the list that is already on screen: `loading` is the panel's own
      // word for "a read is in flight", so it says so from this press, not one render late.
      setLoading(true);
      return;
    }
    void pageAndLocate(request);
  }, [
    fileFilter,
    filters.author,
    filters.since,
    filters.search,
    filters.until,
    locateIndex,
    loading,
    onClearFileFilter,
    onClearRef,
    pageAndLocate,
    selectedRef,
  ]);

  useEffect(() => {
    if (!locateRequest) return;
    if (locateRequest.stamp === locateStampRef.current) return;
    locateStampRef.current = locateRequest.stamp;
    runLocate(locateRequest);
    // The press is spent the moment this panel takes it. Hand it back so the owner drops
    // it: a locate is a one-time jump, not a place this view returns to every time it
    // mounts.
    onLocateHandled?.(locateRequest.stamp);
  }, [locateRequest, onLocateHandled, runLocate]);

  // The jump that took the filter off continues on the list that answer brings.
  useEffect(() => {
    const request = locatePendingRef.current;
    if (!request || loading) return;
    locatePendingRef.current = null;
    void pageAndLocate(request);
  }, [loading, commits, pageAndLocate]);

  // Centre the located row once its list is on screen. The rows sit at
  // `index * ROW_HEIGHT` in a container the panel made that tall, so the centre is
  // arithmetic, not a measurement of a row that is not rendered yet.
  useEffect(() => {
    const index = locateScrollRef.current;
    if (index == null) return;
    locateScrollRef.current = null;
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTo({ top: centeredScrollTop(element, index), behavior: "smooth" });
  }, [commits, located]);

  // Landed in the middle of the log the selection left behind. This runs after React has
  // written the DOM of the same commit, so the detail box is already on the column.
  //
  // Only a row the detail covers moves. One pressed inside the shorter box stays exactly
  // where the finger left it, so the list never jumps under a press that asked for nothing.
  // A press that closes the detail (the same row again) records nothing and never scrolls:
  // the log grows back to the whole column and keeps the reader's offset.
  //
  // The box opens on a 220ms `flex-basis` transition, and React reuses the box's own node
  // (the empty and the full state are the same div with a different class), so on this
  // effect's frame the box is 0-tall: the row the box is about to cover **fits** in the log
  // and falls out of it as the box grows. Measuring once here is what made a press near the
  // panel's bottom scroll nothing — the whole point of the press lost to the animation that
  // grew the covering box. So: a row already outside the box at press time (a press while
  // the detail is open, reduced motion) centres at once; a row that fits is judged again
  // when the seam has landed, on the box's `transitionend` with the timer past the
  // transition behind it for a box that never animates.
  useLayoutEffect(() => {
    const request = pressCenterRef.current;
    if (request == null) return;
    pressCenterRef.current = null;
    const element = scrollRef.current;
    if (!element) return;
    const centre = () => {
      if (rowFitsInView(element, request.index)) return;
      element.scrollTo({ top: centeredScrollTop(element, request.index), behavior: request.behavior });
    };
    if (!rowFitsInView(element, request.index)) {
      centre();
      return;
    }
    const detail = element.ownerDocument.querySelector(".git-commit-detail");
    if (!detail) return;
    const stop = () => {
      detail.removeEventListener("transitionend", seamLanded);
      clearTimeout(timer);
    };
    const seamLanded = (event: Event) => {
      if (event.target !== detail || (event as TransitionEvent).propertyName !== "flex-basis") return;
      stop();
      centre();
    };
    const timer = setTimeout(() => {
      stop();
      centre();
    }, DETAIL_SEAM_LAND_MS);
    detail.addEventListener("transitionend", seamLanded);
    return stop;
  }, [selectedHash]);

  // The notice is a sentence about one press, not a banner to dismiss.
  useEffect(() => {
    if (!locateNotice) return;
    const timer = setTimeout(() => setLocateNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [locateNotice]);

  // The row's mark is the same one-shot: it is cleared, not faded out under a kept
  // state, so the list is an ordinary list one second after the jump landed. A second
  // press replaces the record and restarts the window.
  useEffect(() => {
    if (!located) return;
    const timer = setTimeout(() => setLocated(null), LOCATE_MARK_MS);
    return () => clearTimeout(timer);
  }, [located]);

  const geometry = useMemo(() => buildGeometry(commits, lanes), [commits, lanes]);

  // The lanes the page actually uses, so the graph is as wide as the history is
  // deep. `lanes` is keyed by commit hash; a page of a wide repository reaches
  // column 17, and a fixed 76-pixel box would draw the last ten of them outside
  // it, where the reader sees a line that arrives from nowhere.
  // The panel's own width, so the graph and the subject split a phone panel
  // without a timer. The File List fold changes this panel's width on every animation
  // frame, but the graph does not need to be rebuilt at those intermediate widths.
  // Keep the last settled graph width during that 240ms fold and read the final width
  // once the File List panel's width transition ends. Real split/window resizes still
  // update immediately, including a user dragging the Git split handle.
  const [panelWidth, setPanelWidth] = useState(0);
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const readWidth = () => {
      const width = element.clientWidth;
      setPanelWidth((current) => (current === width ? current : width));
    };
    readWidth();
    if (typeof ResizeObserver === "undefined") return;
    const fileTreePanel = element.ownerDocument.getElementById("file-tree-panel");
    const observer = new ResizeObserver((entries) => {
      // The File List is a sibling of the Git view. Its fold makes this scroll box
      // report a new width every frame; defer graph state updates until the fold lands.
      if (fileTreePanel?.hasAttribute("data-fold")) return;
      const width = entries[0]?.contentRect.width ?? element.clientWidth;
      setPanelWidth((current) => (current === width ? current : width));
    });
    const onFileTreeFoldEnd = (event: Event) => {
      if (event.target !== fileTreePanel || (event as TransitionEvent).propertyName !== "width") return;
      readWidth();
    };
    element.ownerDocument.addEventListener("transitionend", onFileTreeFoldEnd, true);
    observer.observe(element);
    return () => {
      observer.disconnect();
      element.ownerDocument.removeEventListener("transitionend", onFileTreeFoldEnd, true);
    };
  }, []);

  const graphWidth = useMemo(() => {
    let columns = 1;
    for (const lane of Object.values(lanes)) {
      columns = Math.max(columns, (lane.column ?? 0) + 1);
    }
    const needed = GRAPH_PADDING * 2 + columns * COLUMN_WIDTH;
    const budget = panelWidth > 0
      ? Math.max(GRAPH_MIN_WIDTH, Math.floor(panelWidth * GRAPH_PANEL_FRACTION))
      : GRAPH_MAX_WIDTH;
    return Math.min(needed, GRAPH_MAX_WIDTH, budget);
  }, [lanes, panelWidth]);

  // TanStack Virtual is on React Compiler's known-incompatible list: `useVirtualizer()` returns
  // methods that cannot be memoized safely, so the compiler skips memoizing this component
  // (the notice React's own docs tell an app to acknowledge). The panel is correct under React's
  // ordinary memo model, and this is the one place the library enters — so the notice is
  // silenced here, at the call, not across the file.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: commits.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: OVERSCAN_ROWS,
  });
  const items = virtualizer.getVirtualItems();
  const scrollTop = items[0]?.start ?? 0;
  const viewportHeight = scrollRef.current?.clientHeight ?? 600;
  const viewTop = scrollTop - OVERSCAN_ROWS * ROW_HEIGHT;
  const viewBottom = scrollTop + viewportHeight + OVERSCAN_ROWS * ROW_HEIGHT;
  const visibleLines = geometry.lines.filter((line) => line.maxY >= viewTop && line.minY <= viewBottom);
  const visibleNodes = geometry.nodes.filter((node) => node.cy >= viewTop && node.cy <= viewBottom);

  const selected = commits.find((commit) => commit.hash === selectedHash) ?? null;
  useEffect(() => {
    onSelectedCommitChange?.(selected);
  }, [selected, onSelectedCommitChange]);

  /* One press, one git command, then the re-read. The running operation is named in
   * the panel's status row by `useGitMutation` (the words come from
   * `lib/git/operation-labels.ts`), so a row's menu item never becomes the row's
   * words and no press can run without a sign. */
  const act = async (command: string, paramsValue: Record<string, unknown> = {}) => {
    const result = await run(command, paramsValue);
    if (result === null) return;
    await gitCommand(target, "refreshGitState").catch(() => null);
    onChanged();
  };

  /**
   * One row per branch (and tag) this commit carries, each asking the branches panel to
   * reveal that ref.
   *
   * A checkpoint on `main`, `origin/main` and `release/1.4` is on three of them, and the
   * log has no way to show the reader where to look: the chips say *what* is here, the
   * tree is where a branch is *read*. One row per ref, named as the chip names it, is the
   * list the user asked for — `Locate A on Branches Panel`, `Locate B on Branches Panel`,
   * `Locate C on Branches Panel` — and a commit with no ref on it adds nothing.
   *
   * They are the menu's **first** rows (2026-12, by request): the gesture that opened this
   * menu was a press on a row carrying the ref, and reading that ref is why the menu was
   * opened. The clipboard pair, the mutations and the branch-from-commit row follow behind.
   */
  const locateOnBranchesItems = (commit: CommitNode): GitMenuItem[] => {
    if (!onLocateBranchRef) return [];
    const targets = branchPanelTargets(commit.refs);
    if (!targets.length) return [];
    return [
      ...targets.map((target) => ({
        id: `locate-ref-${target.section}-${target.name}`,
        label: t("git.locateOnBranches", { name: target.label }),
        title: t("git.locateOnBranchesTitle", { name: target.label }),
        onSelect: () => onLocateBranchRef(target),
      })),
      { id: "sep-locate-ref", label: "", separator: true },
    ];
  };

  const commitMenu = (commit: CommitNode): GitMenuItem[] => [
    ...locateOnBranchesItems(commit),
    {
      id: "copy-hash",
      label: t("git.copyHash"),
      hint: commit.shortHash,
      onSelect: () => void navigator.clipboard?.writeText(commit.hash).catch(() => {}),
    },
    {
      id: "copy-subject",
      label: t("git.copySubject"),
      onSelect: () => void navigator.clipboard?.writeText(commit.subject).catch(() => {}),
    },
    { id: "sep1", label: "", separator: true },
    {
      id: "cherry",
      label: t("git.cherryPick"),
      disabled: Boolean(busy),
      onSelect: () => void act("cherryPick", { hash: commit.hash }),
    },
    {
      id: "revert",
      label: t("git.revert"),
      disabled: Boolean(busy),
      onSelect: () => void act("revertCommit", { hash: commit.hash }),
    },
    { id: "sep2", label: "", separator: true },
    {
      id: "checkout-rev",
      label: t("git.checkoutRevision"),
      disabled: Boolean(busy),
      onSelect: () => void act("checkoutCommit", { hash: commit.hash }),
    },
    {
      id: "reset-mixed",
      label: t("git.resetMixed"),
      disabled: Boolean(busy),
      onSelect: () => void act("resetToCommit", { hash: commit.hash, mode: "mixed" }),
    },
    {
      id: "reset-soft",
      label: t("git.resetSoft"),
      disabled: Boolean(busy),
      onSelect: () => void act("resetToCommit", { hash: commit.hash, mode: "soft" }),
    },
    {
      id: "reset-hard",
      label: t("git.resetHard"),
      danger: true,
      disabled: Boolean(busy),
      onSelect: () => void act("resetToCommit", { hash: commit.hash, mode: "hard" }),
    },
    {
      id: "drop",
      label: t("git.dropCommit"),
      danger: true,
      disabled: Boolean(busy),
      onSelect: () => void act("dropCommit", { hash: commit.hash }),
    },
    { id: "sep3", label: "", separator: true },
    {
      id: "new-branch",
      label: t("git.branchFromCommit"),
      onSelect: () => void navigator.clipboard?.writeText(commit.shortHash).catch(() => {}),
    },
  ];

  /** A row's press, the pointer and the keyboard alike. The same row pressed again is a
   *  release: the selection goes, so the row's highlight goes with it and the detail — the
   *  commit's message and its changed files — closes and hands the whole column back to the
   *  log (2026-12, by request). */
  const selectCommit = (commit: CommitNode, index: number) => {
    setMulti([]);
    // The detail opens only for a press that **takes** a selection: the same row pressed
    // again releases it and the box closes. Only an opening press has a covering box to
    // escape, so only that press records the row to centre.
    if (selectedHash !== commit.hash) pressCenterRef.current = { index, behavior: "smooth" };
    setSelectedHash((current) => (current === commit.hash ? null : commit.hash));
  };

  const selectRow = (commit: CommitNode, index: number, event: React.MouseEvent) => {
    if (event.metaKey || event.ctrlKey) {
      setMulti((current) =>
        current.includes(commit.hash) ? current.filter((hash) => hash !== commit.hash) : [...current, commit.hash],
      );
      return;
    }
    selectCommit(commit, index);
  };

  return (
    <div className="git-log-panel">
      <div className="git-panel-section-header">
        {/* The head's fold press sits **left of the title**, where the eye enters the row
           (2026-01, by request): the branches column beside the log is what the press
           moves, and a glyph before the words names the column the row opens onto. The
           whole column — its toolbar, its search row and its tree — folds with it on the
           File List's own curve, so one press leaves the panel as the commits page. No
           word rides the glyph: the head's presses are glyph plates, and the label lives
           in the tooltip and the accessible name. */}
        {onToggleBranches ? (
          <button
            type="button"
            className={"git-icon-button git-panel-fold-toggle" + (branchesCollapsed ? "" : " is-active")}
            title={t(branchesCollapsed ? "gitPanel.expandBranches" : "gitPanel.collapseBranches")}
            aria-label={t(branchesCollapsed ? "gitPanel.expandBranches" : "gitPanel.collapseBranches")}
            aria-expanded={!branchesCollapsed}
            aria-controls="git-side-column"
            onClick={onToggleBranches}
          >
            <GitSidePanelIcon />
          </button>
        ) : null}
        <span className="git-panel-section-title">{t("git.logTitle")}</span>
        <span className="git-panel-section-count">{commits.length}</span>
        {/* The filter belongs on this row: the chip under the title cost a row of
            the log and read as a second heading. */}
        {selectedRef || fileFilter ? (
          <span className="git-filter-chips">
            {selectedRef ? (
              <span className="git-chip">
                <span className="git-chip-label">{selectedRef.name}</span>
                <button
                  type="button"
                  className="git-chip-clear"
                  aria-label={t("git.clearFilter")}
                  onClick={() => {
                    setFilters({ search: "", author: "", since: "", until: "" });
                    // The chip is the branch. Clearing only the text filters left it
                    // on screen with the list still filtered, which reads as a button
                    // that does nothing.
                    onClearRef?.();
                  }}
                >
                  ×
                </button>
              </span>
            ) : null}
            {fileFilter ? (
              <span className="git-chip git-chip-file" title={fileFilter}>
                <span className="git-chip-label">
                  {fileFilter.split("/").filter(Boolean).pop() ?? fileFilter}
                </span>
                <button
                  type="button"
                  className="git-chip-clear"
                  aria-label={t("git.clearFileFilter")}
                  onClick={() => onClearFileFilter?.()}
                >
                  ×
                </button>
              </span>
            ) : null}
          </span>
        ) : null}
        <span className="git-toolbar-spacer" />
        {/* The read's own mark turns on this head, before the filter press (2026-12, by
            request). The log used to spend a row of its own on the sentence "Reading the
            commits…"; the arrow says the same thing and costs nothing, so the words went and
            the arrow stayed. It is a mark, not a press — the Git view's header owns the one
            button that re-reads, and a plate here would be a second press for the same news. */}
        {loading ? (
          <span
            className="git-panel-spin"
            role="status"
            aria-live="polite"
            aria-label={t("git.logLoading")}
          >
            <GitRefreshIcon />
          </span>
        ) : null}
        <GitIconButton
          label={t("git.filterToggle")}
          active={showFilters || Boolean(filters.search || filters.author || filters.since || filters.until)}
          onClick={() => setShowFilters((value) => !value)}
        >
          <FilterIcon />
        </GitIconButton>
        {/* No "read again" here. The Git view's header owns the one button that
            fetches the remotes and re-reads, and its refresh re-reads this list: a
            copy in the section header is a second press for the same news. */}
      </div>

      {showFilters ? (
        <div className="git-filter-row">
          <input
            className="git-search-input"
            type="search"
            value={filters.search}
            placeholder={t("git.filterSearch")}
            aria-label={t("git.filterSearch")}
            onChange={(event) => {
              // Read the field before handing React the updater. React runs the
              // updater when it renders, and the event's target is null by then:
              // an updater that reads `event.target.value` crashed the panel
              // with `Cannot read properties of null (reading 'value')`.
              const value = event.target.value;
              setFilters((current) => ({ ...current, search: value }));
            }}
            onKeyDown={(event) => {
              // The filter applies as it is typed; Enter applies the trimmed
              // text and keeps the caret out of the way, because a box that
              // answers Enter is a search box.
              if (event.key === "Enter") {
                event.preventDefault();
                const value = event.currentTarget.value.trim();
                setFilters((current) => ({ ...current, search: value }));
              }
            }}
          />
          <input
            className="git-search-input git-search-author"
            type="search"
            value={filters.author}
            placeholder={t("git.filterAuthor")}
            aria-label={t("git.filterAuthor")}
            onChange={(event) => {
              const value = event.target.value;
              setFilters((current) => ({ ...current, author: value }));
            }}
          />
          <input
            className="git-date-input"
            type="date"
            value={filters.since}
            aria-label={t("git.filterSince")}
            onChange={(event) => {
              const value = event.target.value;
              setFilters((current) => ({ ...current, since: value }));
            }}
          />
          <input
            className="git-date-input"
            type="date"
            value={filters.until}
            aria-label={t("git.filterUntil")}
            onChange={(event) => {
              const value = event.target.value;
              setFilters((current) => ({ ...current, until: value }));
            }}
          />
        </div>
      ) : null}

      {/* A refused press and a failed read are both said in the panel's foot row now, with the
          warning glyph; the log keeps no failure line of its own (2026-12, by request). */}
      {unavailableRef ? <GitState kind="empty" text={t("git.refUnavailable", { ref: unavailableRef })} /> : null}
      {/* No loading line: the head above turns the arrow while the read runs, so a running
          read costs the log no row (2026-12, by request). */}
      {!loading && !commits.length && !unavailableRef && !loadError ? <GitState kind="empty" text={t("git.logEmpty")} /> : null}
      {/* A `Locate` that found no row no longer prints a line here: it rides the panel's
          bottom status row with the warning triangle (`useGitStatusNotice` above, 2026-12). */}

      <div
        className="git-log-scroll"
        ref={scrollRef}
        role="grid"
        aria-label={t("git.logTitle")}
        // The rows are indented by the graph's width, so the two have to be told
        // the same number; the sheet reads it from here.
        style={{ "--git-graph-width": `${graphWidth}px` } as CSSProperties}
      >
        <svg
          className="git-graph-layer"
          width={graphWidth}
          height={commits.length * ROW_HEIGHT}
          viewBox={`0 0 ${graphWidth} ${commits.length * ROW_HEIGHT}`}
          aria-hidden="true"
        >
          {visibleLines.map((line) => (
            <path
              key={line.key}
              d={line.d}
              stroke={line.color}
              strokeWidth={1.5}
              fill="none"
              strokeDasharray={line.isDashed ? "3 3" : undefined}
              opacity={0.85}
            />
          ))}
          {visibleNodes.map((node) => (
            <g key={node.key}>
              {node.isMerge ? (
                <>
                  <circle cx={node.cx} cy={node.cy} r={4.2} fill={node.color} />
                  <circle cx={node.cx} cy={node.cy} r={1.6} fill="var(--git-graph-node-hole)" />
                </>
              ) : (
                <circle cx={node.cx} cy={node.cy} r={3.1} fill={node.color} />
              )}
              {node.isHead ? (
                <circle cx={node.cx} cy={node.cy} r={5.6} fill="none" stroke={node.color} strokeWidth={1.1} />
              ) : null}
            </g>
          ))}
        </svg>

        <div className="git-log-rows" style={{ height: commits.length * ROW_HEIGHT }}>
          {items.map((item) => {
            const commit = commits[item.index];
            if (!commit) return null;
            const isSelected = commit.hash === selectedHash;
            const isMulti = multi.includes(commit.hash);
            const isLocated = located?.hash === commit.hash;
            return (
              <div
                key={commit.hash}
                className={`git-log-row${isSelected ? " is-selected" : ""}${isMulti ? " is-multi" : ""}${isLocated ? " is-located" : ""}`}
                role="row"
                aria-selected={isSelected}
                /* A focusable row, like the branch tree's rows. iOS sends a tap's click
                   **synchronously** only for a target WebKit counts as interactive
                   (focusable, or `cursor: pointer`); for a plain div the click is queued
                   behind the ~300 ms double-tap window and a second tap inside 500 ms is
                   read as a double click — on an iPhone the reader pressed a commit once,
                   saw nothing, and pressed again. `tabIndex` plus the key handler below
                   is the same shape the branch rows already have, so one tap opens the
                   detail here as it does there, and the keyboard can reach a commit too. */
                tabIndex={0}
                style={{ transform: `translateY(${item.start}px)` }}
                onClick={(event) => selectRow(commit, item.index, event)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    selectCommit(commit, item.index);
                  }
                }}
                onDoubleClick={() => onOpenFileAtRevision(commit.hash, "")}
                // No git menu on right click: the browser's own menu belongs to
                // A right-click on a row is the row's menu: the same list its ⋮
                // opens, built by the same function, opened under the pointer.
                // `stopPropagation` keeps the desktop's document-wide native menu
                // from opening a second menu over it; `preventDefault` says the row
                // answered the gesture. Selecting the commit is kept: the row under
                // the pointer is the row the reader is looking at.
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  setSelectedHash(commit.hash);
                  // The same covered-row rule as a press. Instant here: the menu is anchored
                  // to the pointer, so a list that glides under an open menu is a second
                  // movement the reader did not ask for.
                  pressCenterRef.current = { index: item.index, behavior: "auto" };
                  open(event.currentTarget, commitMenu(commit), pointerFrom(event));
                }}
              >
                <CommitRefChips
                  className="git-log-refs"
                  refs={commit.refs}
                  highlight={isLocated ? located?.label ?? null : null}
                  currentBranch={currentBranch}
                />
                <span className="git-log-subject" title={commit.subject}>
                  {commit.subject}
                </span>
                <span className="git-log-author" title={commit.authorEmail}>
                  {commit.authorName}
                </span>
                {/* The phone drops the hash and keeps the moment (the CSS decides), so the
                    date cell carries the same moment in both widths and only one is painted. */}
                <span className="git-log-hash">{commit.shortHash}</span>
                <span className="git-log-date" title={formatFullTime(commit.authorDate)}>
                  <span className="git-log-date-full">{formatLogDate(commit.authorDate)}</span>
                  <span className="git-log-date-short">{formatLogDateCompact(commit.authorDate)}</span>
                </span>
                <GitRowMenuButton
                  label={t("git.rowMenu")}
                  items={commitMenu(commit)}
                  onOpen={(anchor, _items, point) => open(anchor, commitMenu(commit), point)}
                />
              </div>
            );
          })}
        </div>

        {commits.length ? <div ref={scrollSentinelRef} className="git-log-scroll-sentinel" aria-hidden="true" /> : null}

        {hasMore && commits.length ? (
          <div className="git-log-more">
            <button type="button" className="git-inline-button" onClick={() => void loadMore()} disabled={loadingMore}>
              {loadingMore ? t("git.logLoading") : t("git.loadMore")}
            </button>
          </div>
        ) : null}
      </div>

      {menu ? <GitMenu menu={menu as GitMenuState} onDone={close} /> : null}

      <CommitDetail
        target={target}
        commit={selected}
        busy={busy}
        onChanged={onChanged}
        onOpenFileDiff={onOpenFileDiff}
        onOpenFileAtRevision={onOpenFileAtRevision}
        onOpenFileHistory={onOpenFileHistory}
        onOpenBlame={onOpenBlame}
        multiHashes={multi}
        currentBranch={currentBranch}
        onClose={() => setSelectedHash(null)}
      />
    </div>
  );
}

import { CommitDetail } from "./CommitDetail";
import { CommitRefChips } from "./RefChips";

function FilterIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path d="M2.5 3.6h11M4.4 8h7.2M6.4 12.4h3.2" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}
