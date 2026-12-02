"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { buildBranchTree, ancestorGroupPrefixes, defaultCollapsedGroups, flattenBranchTree, type BranchRow } from "@/lib/branch-tree";
import { AI_MERGE_LEVELS, AI_MERGE_LEVEL_KEYS, type AiMergeRiskLevel } from "@/lib/ai-merge";
import type { AgentMergeOutcome } from "@/lib/git/types";
import { filterBranchRows } from "../../ProjectContextMenu";
import { branchPanelRowKey, type BranchPanelSection, type GitBranchRevealRequest } from "../log/branch-panel-targets";
import { branchRemoteName } from "./branch-remote";
import { localBranchRows } from "./local-rows";
import { remoteBranchRows } from "./remote-rows";
import { BranchIcon, WorktreeIcon } from "../../GitIcons";
import {
  GitCheckbox,
  GitDialog,
  GitIconButton,
  GitMenu,
  GitRowMenuButton,
  GitState,
  GitTextInput,
  pointerFrom,
  useGitMenu,
  type GitMenuItem,
  type GitMenuPoint,
  type GitMenuState,
} from "../git-ui";
import {
  gitCommand,
  useGitMutation,
  useGitQuery,
  type GitOperationHint,
  type GitTarget,
} from "../git-api";

/**
 * The branch tree — Branchshift's Local / Remote / Tags tree, in the app's
 * branch-list vocabulary.
 *
 * The rows are built with the sidebar's own tree model (`lib/branch-tree`:
 * a `/`-separated name is a folder that collapses), the git data comes from the
 * ported backend, and the star is Branchshift's dashboard favourite. Selecting a
 * row is the log's filter; the menu is where the branch operations live.
 */

export interface GitRefIdentity {
  type: "local" | "remote" | "tag" | "detached";
  name: string;
  fullRef: string;
}

type GitBranchRow = BranchRow & { info: import("@/lib/git/types").BranchInfo };

interface Props {
  target: GitTarget;
  refreshToken: number;
  /**
   * The panel's opening snapshot, taken on the tree's behalf.
   *
   * The tree mounts under the panel, and the panel has already asked git for the
   * branch list and the remote groups in the same tick. Taking the answer is what
   * keeps a second read of the same answer off the browser's six connections; a
   * refresh, or a tree that opens later, is a real read.
   */
  branchesSeed?: import("@/lib/git/types").BranchInfo[] | null;
  remoteBranchesSeed?: import("@/lib/git/types").RemoteBranchGroup[] | null;
  selected: GitRefIdentity | null;
  onSelect: (ref: GitRefIdentity | null) => void;
  /**
   * The ref the commits panel jumped to (`Locate`). The row's name flashes its own
   * background for the mark's three seconds, so the tree says which branch the graph above
   * landed on; it is not the log's filter and never the tree's selection, and once the
   * three seconds are up the row is exactly what it was before the press.
   */
  located?: GitRefIdentity | null;
  /**
   * `Locate`: hand the commits panel this row and its tip hash. The tree knows the
   * name and the tip, the panel owns the list, so the hash rides along and the jump
   * needs no second read.
   */
  onLocate?: (ref: GitRefIdentity, tipHash: string | null) => void;
  /**
   * A commit row's `Locate … on Branches Panel` — the reverse of this tree's `Locate`.
   *
   * The press opens the folders down to that ref's row (and the section it lives in),
   * centres the row in the tree, and flashes its name once. The tree owns its
   * folds, its sections, its search and its scroll, so the log hands over the ref and
   * nothing else.
   */
  revealRequest?: GitBranchRevealRequest | null;
  /**
   * The tree has taken the reveal, so the panel drops it — one jump per press, exactly as
   * the log hands a `Locate` back (see `log/locate-request-once.test.mjs`).
   */
  onRevealHandled?: (stamp: number) => void;
  onChanged: () => void;
  onCompare?: (ref: GitRefIdentity) => void;
  onOpenWorktree?: (path: string) => void;
  worktreePaths?: string[];
  /**
   * `AI Merge` finished its git half: the merge is in, the checkout is
   * **mid-merge**, or git refused, and `level` says how hard the reader that
   * finishes a conflicted one must verify (L1 Routine / L2 Significant /
   * L3 High risk). The shell owns what follows — a conflicted checkout becomes
   * a new session in this project that resolves, verifies at that level,
   * commits and pushes (`components/AppShell.tsx`).
   */
  onAiMerge?: (outcome: AgentMergeOutcome, displayRef: string, level: AiMergeRiskLevel) => void;
}

interface BranchDashboardState {
  preferences: { showTags: boolean; singleClickAction: "filter" | "navigate" };
  favorites: Record<string, string[]>;
}

/**
 * How many tree renders a reveal waits for its row before it says the row is not there.
 *
 * A press taken while the branch reads are in flight has no row to centre yet; the row
 * exists the moment the answer lands, and every landing is one run of the reveal effect.
 * Past these tries the ref has no row in this tree — a remote whose group was never
 * fetched, a tag the dashboard hides — and the notice is the answer.
 */
const REVEAL_MAX_TRIES = 8;

/** The section key the reveal state is folded under (`sectionCollapsed`'s keys). */
const SECTION_STATE_KEY: Record<BranchPanelSection, string> = {
  local: "local",
  remote: "remote",
  tag: "tags",
};

/**
 * The tree's sections as they start: LOCAL open, REMOTE folded.
 *
 * A real remote lists every branch anyone ever pushed, and the rows a reader taps day
 * to day are the local ones — the remote list is a lookup, not the working set. The
 * folded header still wears the count, so "36" is news the reader can see before
 * opening it, and the section's own row is the way in. The fold never hides something
 * the reader asked for: a search, or a remote ref the log is filtered by, opens it.
 */
const DEFAULT_SECTION_COLLAPSED: Readonly<Record<string, boolean>> = { remote: true };

function identity(row: BranchRow, fullRef: string): GitRefIdentity {
  return {
    type: row.remote ? "remote" : "local",
    name: row.name,
    fullRef,
  };
}

export function BranchSidebar({
  target,
  refreshToken,
  branchesSeed,
  remoteBranchesSeed,
  selected,
  onSelect,
  located = null,
  onLocate,
  revealRequest = null,
  onRevealHandled,
  onChanged,
  onCompare,
  onOpenWorktree,
  worktreePaths = [],
  onAiMerge,
}: Props) {
  const { t } = useI18n();
  const { menu, open, close } = useGitMenu();
  const [filter, setFilter] = useState("");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [sectionCollapsed, setSectionCollapsed] = useState<Record<string, boolean>>({ ...DEFAULT_SECTION_COLLAPSED });
  const [dialog, setDialog] = useState<null | { kind: "create"; from: string } | { kind: "rename"; name: string } | { kind: "tag"; from: string }>(null);
  const { run, busy, error, clearError } = useGitMutation(target);
  const branches = useGitQuery<import("@/lib/git/types").BranchInfo[]>(target, "getBranches", {}, { deps: [refreshToken], seed: branchesSeed });
  // The answer is per remote — `{ remote, branches }` — not a list of
  // `BranchInfo`. `remoteBranchRows` is what turns it into rows; reading the
  // groups directly leaves `name` undefined and the branch tree crashes on it.
  const remoteBranches = useGitQuery<import("@/lib/git/types").RemoteBranchGroup[]>(target, "getRemoteBranches", {}, { deps: [refreshToken], seed: remoteBranchesSeed });
  const tags = useGitQuery<import("@/lib/git/types").TagInfo[]>(target, "getTags", {}, { deps: [refreshToken] });
  const dashboard = useGitQuery<BranchDashboardState>(target, "getBranchDashboardPreferences", {}, { deps: [refreshToken] });

  const favorites = dashboard.data?.favorites ?? {};
  /** The branch the merge goes into: the row's menu words it in its tooltip. */
  const currentBranchName = (branches.data ?? []).find((branch) => branch.isCurrent)?.name ?? null;
  const isFavorite = (type: string, name: string) => (favorites[type] ?? []).includes(name);
  const query = filter.trim();

  /** The row the commits panel landed on — the three-second `Locate` flash, not the filter. */
  const isLocated = (type: "local" | "remote", name: string) => located?.type === type && located.name === name;

  // `getBranches` answers the local branches *and* the remote-tracking ones, so the
  // section's rows come from the pure filter (`local-rows.ts`): reading the answer
  // whole drew an `origin` folder inside LOCAL, with the same refs again under
  // REMOTE below it.
  const localRows = useMemo(() => localBranchRows(branches.data), [branches.data]);
  const remoteRows = useMemo(() => remoteBranchRows(remoteBranches.data ?? []), [remoteBranches.data]);

  const localItems = useMemo(() => flattenBranchTree(
    buildBranchTree(filterBranchRows(localRows, query)),
    collapsed,
    { expandAll: query.length > 0 },
  ), [localRows, query, collapsed]);
  const remoteItems = useMemo(() => flattenBranchTree(
    buildBranchTree(filterBranchRows(remoteRows, query)),
    collapsed,
    { expandAll: query.length > 0 },
  ), [remoteRows, query, collapsed]);

  // A repository switch is a different set of names, so the tree's own state starts
  // clean with it: a search typed for the last repository hides every row of this
  // one (which reads as a repository with no branches at all), and a folder folded
  // there has no meaning here. The selected ref is the shell's, and GitPanel clears
  // it on the same change.
  const treeSeedStampRef = useRef<string | null>(null);
  useEffect(() => {
    setFilter("");
    setCollapsed(new Set());
    setSectionCollapsed({ ...DEFAULT_SECTION_COLLAPSED });
    treeSeedStampRef.current = null;
    // A pending reveal belongs to the last repository's names: this tree has none of
    // them, so the press is dropped rather than spending its tries looking for a row
    // that will never mount here.
    revealPendingRef.current = null;
    setRevealNotice(null);
  }, [target.cwd, target.repoId]);

  /**
   * Folders start folded, and only the folders the branch this checkout stands on
   * lives in start open (`defaultCollapsedGroups` in `lib/branch-tree`).
   *
   * The seed is asked of the **answer**, not of the mount. The panel keeps this tree
   * mounted, a refresh hands back the same names, and a tree that re-seeded on every
   * reply folds away the folders the user just opened. The stamp is the repository,
   * the current branch, and a fingerprint of the names: a repository switch and a
   * checkout (the current branch moves, and its folder is the one worth opening)
   * re-seed; a refresh, a favourite star, or a re-render of the same answer never
   * does. The search box expands everything, so the fold never hides a result.
   */
  useEffect(() => {
    const rows = [...localRows, ...remoteRows];
    if (rows.length === 0) return;
    const stamp = [
      target.cwd,
      target.repoId ?? "",
      currentBranchName ?? "",
      localRows.length,
      remoteRows.length,
      localRows[0]?.name ?? "",
      localRows[localRows.length - 1]?.name ?? "",
    ].join("\u0000");
    if (treeSeedStampRef.current === stamp) return;
    treeSeedStampRef.current = stamp;
    setCollapsed(defaultCollapsedGroups(rows));
  }, [localRows, remoteRows, target.cwd, target.repoId, currentBranchName]);

  /**
   * The remote fold never hides what the reader asked for.
   *
   * A search that matches a remote branch, and a remote ref the log is filtered by,
   * open the section: a folded row the reader has already picked, or a result behind a
   * fold, is a tree that answers nothing. The updater hands back the same object when
   * the section is already open, so a render that changes nothing stays a no-op.
   */
  useEffect(() => {
    if (!(query.length > 0 || selected?.type === "remote")) return;
    setSectionCollapsed((current) => (current.remote ? { ...current, remote: false } : current));
  }, [query, selected]);

  const filteredTags = useMemo(() => {
    const list = tags.data ?? [];
    if (!query) return list;
    return list.filter((tag) => tag.name.toLowerCase().includes(query.toLowerCase()));
  }, [tags, query]);

  /**
   * The reveal a commit row asked for, and the row it is looking for.
   *
   * The press lands in one render and the row exists in a later one: the tree's folds,
   * its sections and its search are state, the branch lists are reads, and the row cannot
   * be measured before the commit that paints it. So the press records the row it wants
   * (`revealPendingRef`) and the effect that watches the painted lists centres it as soon
   * as it is on screen. No timer, no polling: every state change and every landed read is
   * one run of that effect, and the tries are that effect's runs.
   */
  const treeScrollRef = useRef<HTMLDivElement | null>(null);
  const revealStampRef = useRef(0);
  const revealPendingRef = useRef<{ key: string; label: string; tries: number } | null>(null);
  const [revealNotice, setRevealNotice] = useState<string | null>(null);
  /**
   * The press as a render signal.
   *
   * The centre effect watches the painted lists, and a press that needs nothing — the row
   * is already visible, no folder is folded, no search excludes it — changes none of them.
   * Without this the row would never be centred, so the press says *look at the tree* and
   * the effect runs. It is a counter, not the row's identity (that lives in
   * `revealPendingRef`), and pressing the same branch twice is two looks.
   */
  const [revealTick, setRevealTick] = useState(0);

  // Take the press: open the chain down to the row, open the section it lives in, and
  // take the search off when it excludes the row. A search the reader typed is a narrowing
  // the reveal cannot answer through — the same call the log's `Locate` makes when the ref
  // its filter excludes is the one asked for (the chip is the news that explains the list
  // that moved; here the box simply empties, which is what the tree does with no query).
  useEffect(() => {
    const request = revealRequest;
    if (!request) return;
    if (request.stamp === revealStampRef.current) return;
    revealStampRef.current = request.stamp;
    setRevealNotice(null);
    const folded = ancestorGroupPrefixes(request.name).filter((prefix) => collapsed.has(prefix));
    if (folded.length) {
      setCollapsed((current) => {
        const next = new Set(current);
        for (const prefix of folded) next.delete(prefix);
        return next;
      });
    }
    const sectionKey = SECTION_STATE_KEY[request.section];
    if (sectionCollapsed[sectionKey]) {
      setSectionCollapsed((current) => (current[sectionKey] ? { ...current, [sectionKey]: false } : current));
    }
    const query = filter.trim().toLowerCase();
    if (query && !request.name.toLowerCase().includes(query)) setFilter("");
    revealPendingRef.current = {
      key: branchPanelRowKey(request.section, request.name),
      label: request.label,
      tries: 0,
    };
    setRevealTick((value) => value + 1);
    // The press is spent the moment this tree takes it: the panel drops the request, so a
    // tab switch away and back is a look at the tree, not the old jump again.
    onRevealHandled?.(request.stamp);
  }, [collapsed, filter, onRevealHandled, revealRequest, sectionCollapsed]);

  // Centre the row once it is on screen. The rows are plain DOM (the tree is not
  // windowed), so the centre is a measurement of the row against the box it scrolls in,
  // and the same arithmetic the log uses: put the row's middle at the viewport's middle.
  useEffect(() => {
    const pending = revealPendingRef.current;
    if (!pending) return;
    const scroller = treeScrollRef.current;
    if (!scroller) return;
    let row: HTMLElement | null = null;
    for (const element of scroller.querySelectorAll<HTMLElement>("[data-branch-row-key]")) {
      if (element.getAttribute("data-branch-row-key") === pending.key) {
        row = element;
        break;
      }
    }
    if (row) {
      revealPendingRef.current = null;
      const box = scroller.getBoundingClientRect();
      const rowBox = row.getBoundingClientRect();
      const top = Math.max(0, scroller.scrollTop + (rowBox.top - box.top) - (box.height - rowBox.height) / 2);
      scroller.scrollTo({ top, behavior: "smooth" });
      return;
    }
    pending.tries += 1;
    if (pending.tries >= REVEAL_MAX_TRIES) {
      revealPendingRef.current = null;
      setRevealNotice(t("git.locateRefNotFound", { ref: pending.label }));
    }
  }, [filteredTags, localItems, remoteItems, revealTick, sectionCollapsed, t]);

  // The notice is a sentence about one press, not a banner to dismiss — the log's rule.
  useEffect(() => {
    if (!revealNotice) return;
    const timer = setTimeout(() => setRevealNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [revealNotice]);

  const refreshAll = () => {
    branches.reload();
    remoteBranches.reload();
    tags.reload();
    dashboard.reload();
  };

  /* One press, one git command, then the re-read.
   *
   * The running operation is named in the panel's status row by the hook that runs
   * it (`useGitMutation` and `lib/git/operation-labels.ts`), so the tree has no words
   * to hand up: a press cannot be invisible and cannot name the work with its own
   * menu label (`Push it` read as a fact about the repository, one second after the
   * press). A row that knows more than the command name — that this `deleteBranch`
   * press is on a **tag** — says so with a `hint`. */
  const act = async (
    command: string,
    params: Record<string, unknown> = {},
    hint?: GitOperationHint,
  ) => {
    const result = await run(command, params, hint);
    if (result === null && command !== "getAheadCommits") return;
    await gitCommand(target, "refreshGitState").catch(() => null);
    refreshAll();
    onChanged();
  };

  const toggleFavorite = (type: "local" | "remote" | "tag", name: string) =>
    void run("setFavorite", { name, type, favorite: !isFavorite(type, name) }).then(() => dashboard.reload());

  /**
   * `AI Merge`: git's own merge first, and when git stops on conflicts the
   * checkout is left mid-merge and handed to the shell, which starts the
   * session that finishes it **at the level the row named**. A remote row
   * merges its remote-tracking ref (`refs/remotes/origin/feature`) — merging a
   * *branch* by its short name would let git's DWIM create a local one, which
   * is not the question.
   *
   * The level changes nothing here: git runs the same merge for all three, and
   * a merge git finishes needs no verification. It is the conflicted case the
   * level is for, and the level travels to the plan, which writes it into the
   * reader's prompt.
   */
  const aiMerge = async (row: GitBranchRow, level: AiMergeRiskLevel) => {
    const branch = row.remote ? row.info.fullRef : row.name;
    const displayRef = row.remote
      ? row.info.fullRef.replace(/^refs\/remotes\//, "")
      : row.name;
    // The row names the merge **and its level**: the command takes only the branch,
    // the level is the reader's own word for what they pressed, so it travels as a
    // hint and never as a git parameter.
    const outcome = await run<AgentMergeOutcome>("mergeBranchForAgent", { branch }, {
      key: "git.op.mergeBranchForAgent",
      params: { branch: displayRef, level: t(AI_MERGE_LEVEL_KEYS[level].label) },
    });
    await gitCommand(target, "refreshGitState").catch(() => null);
    refreshAll();
    onChanged();
    if (outcome) onAiMerge?.(outcome, displayRef, level);
  };

  /** The merge's tooltip: both sides of the merge, and what the level verifies. */
  const aiMergeTitle = (row: GitBranchRow, level: AiMergeRiskLevel) =>
    t("git.branchAiMergeTitle", {
      branch: row.remote ? row.info.fullRef.replace(/^refs\/remotes\//, "") : row.name,
      current: currentBranchName ?? "HEAD",
      level: t(AI_MERGE_LEVEL_KEYS[level].label),
      verify: t(AI_MERGE_LEVEL_KEYS[level].verify),
    });

  const branchMenu = (row: GitBranchRow, anchor: Element): GitMenuItem[] => {
    const current = row.info.isCurrent;
    // The remote this row belongs to. The two rows that reach the network name it, in
    // their tooltip and in their command: `git fetch` takes a remote and never a
    // branch, so the row's branch name is not an answer for it.
    const remoteName = branchRemoteName(row.info);
    const items: GitMenuItem[] = [
      {
        id: "filter",
        label: t("git.branchFilter"),
        disabled: !row.info.lastCommitHash,
        onSelect: () => onSelect(identity(row, row.info.fullRef)),
      },
      {
        // The jump, kept beside the filter and not merged into it: locating leaves
        // the log listing what it listed, so a reader can walk out of the branch
        // they were reading; filtering swaps the list to this branch's own history.
        id: "locate",
        label: t("git.branchLocate"),
        title: t("git.branchLocateTitle", { branch: row.name }),
        disabled: !row.info.lastCommitHash,
        onSelect: () => onLocate?.(identity(row, row.info.fullRef), row.info.lastCommitHash || null),
      },
      {
        id: "compare",
        label: t("git.branchCompare"),
        disabled: current || !row.info.lastCommitHash,
        onSelect: () => onCompare?.(identity(row, row.info.fullRef)),
      },
      { id: "sep1", label: "", separator: true },
      {
        id: "checkout",
        label: row.remote ? t("git.branchCheckoutNew") : t("git.branchCheckout"),
        disabled: current || Boolean(busy),
        onSelect: () => void act("checkoutBranch", { branch: row.name }),
      },
      {
        id: "update",
        label: t("git.branchUpdate"),
        // Always a row the reader can press. The current branch is updatable from its
        // upstream (git pulls it into the checkout it is standing in), and a remote
        // row is updatable too — its remote-tracking ref is what a fetch of that
        // remote moves. A branch git itself refuses to move (one checked out in
        // another worktree, one with no upstream) answers with git's own sentence in
        // the panel's error row; a row that was never clickable answered with nothing.
        title: row.remote
          ? t("git.branchUpdateRemoteTitle", { remote: remoteName })
          : t("git.branchUpdateTitle"),
        disabled: Boolean(busy),
        onSelect: () => void (row.remote
          ? act("fetchBranch", { remote: remoteName })
          : act("updateBranch", { branch: row.name })),
      },
      {
        id: "push",
        label: t("git.branchPush"),
        disabled: row.remote || Boolean(busy),
        onSelect: () => void act("pushBranch", { branch: row.name }),
      },
      {
        id: "force-push",
        label: t("git.branchForcePush"),
        disabled: row.remote || Boolean(busy),
        onSelect: () => void act("pushBranch", { branch: row.name, force: true }),
      },
      {
        id: "pull",
        label: t("git.branchPull"),
        disabled: row.remote || Boolean(busy),
        onSelect: () => void act("pullBranch", { branch: row.name }),
      },
      {
        id: "fetch",
        label: t("git.branchFetch"),
        // The branch's own remote, named in the tooltip: for a local row that is the
        // remote its upstream lives on, for a remote row the remote the row is under.
        title: t("git.branchFetchTitle", { remote: remoteName }),
        disabled: Boolean(busy),
        onSelect: () => void act("fetchBranch", { remote: remoteName }),
      },
      { id: "sep2", label: "", separator: true },
      {
        id: "merge",
        label: t("git.branchMerge"),
        disabled: current || row.remote || !row.info.lastCommitHash || Boolean(busy),
        onSelect: () => void act("mergeBranch", { branch: row.name }),
      },
      {
        // The merge git cannot finish is finished by a session, so a remote
        // branch is fair game here even though the plain merge is not.
        id: "ai-merge-sep",
        label: "",
        separator: true,
      },
      // The three rows are the repository's own verification levels
      // (`docs/merge-verification.md`): the same merge, checked at L1 Routine,
      // L2 Significant or L3 High risk. One map, so a row cannot promise a
      // level the prompt does not ask for.
      ...AI_MERGE_LEVELS.map((level) => ({
        id: `ai-merge-${level}`,
        label: t(AI_MERGE_LEVEL_KEYS[level].label),
        title: aiMergeTitle(row, level),
        disabled: current || Boolean(busy),
        onSelect: () => void aiMerge(row, level),
      })),
      {
        id: "rebase",
        label: t("git.branchRebaseOnto"),
        disabled: current || row.remote || !row.info.lastCommitHash || Boolean(busy),
        onSelect: () => void act("rebaseBranch", { onto: row.name }),
      },
      {
        id: "checkout-rebase",
        label: t("git.branchCheckoutAndRebase"),
        disabled: current || row.remote || !row.info.lastCommitHash || Boolean(busy),
        onSelect: () => void act("checkoutAndRebase", { branch: row.name, onto: "HEAD" }),
      },
      { id: "sep3", label: "", separator: true },
      {
        id: "new-branch",
        label: t("git.branchNew"),
        onSelect: () => setDialog({ kind: "create", from: row.name }),
      },
      {
        id: "new-tag",
        label: t("git.tagNew"),
        onSelect: () => setDialog({ kind: "tag", from: row.name }),
      },
      {
        id: "rename",
        label: t("git.branchRename"),
        disabled: row.remote || current || Boolean(busy),
        onSelect: () => setDialog({ kind: "rename", name: row.name }),
      },
      {
        id: "favorite",
        label: isFavorite(row.remote ? "remote" : "local", row.name) ? t("git.unfavorite") : t("git.favorite"),
        checked: isFavorite(row.remote ? "remote" : "local", row.name),
        onSelect: () => toggleFavorite(row.remote ? "remote" : "local", row.name),
      },
      { id: "sep4", label: "", separator: true },
      {
        id: "copy",
        label: t("git.copyName"),
        onSelect: () => void navigator.clipboard?.writeText(row.name).catch(() => {}),
      },
      {
        id: "delete",
        label: t("git.branchDelete"),
        danger: true,
        disabled: current || Boolean(busy),
        onSelect: () => void act("deleteBranch", { branch: row.name, force: false }),
      },
    ];
    if (row.holderPath && onOpenWorktree) {
      // No hint. The row this menu belongs to already carries the branch's name, and the
      // worktree's folder is the same word again in parentheses — a longer label, wider
      // than the menu, that repeated the line above it. The path is in the row's own
      // tooltip and in the switcher's list.
      items.splice(3, 0, {
        id: "open-worktree",
        label: t("git.openWorktree"),
        // The path is the one thing the short label cannot say, so it rides on hover.
        title: row.holderPath,
        onSelect: () => onOpenWorktree(row.holderPath!),
      });
    }
    return items;
  };

  const tagMenu = (name: string, hash: string): GitMenuItem[] => [
    {
      id: "filter",
      label: t("git.tagFilter"),
      onSelect: () => onSelect({ type: "tag", name, fullRef: `refs/tags/${name}` }),
    },
    {
      id: "locate",
      label: t("git.branchLocate"),
      title: t("git.branchLocateTitle", { branch: name }),
      disabled: !hash,
      onSelect: () => onLocate?.({ type: "tag", name, fullRef: `refs/tags/${name}` }, hash || null),
    },
    {
      id: "checkout",
      label: t("git.tagCheckout"),
      disabled: Boolean(busy),
      onSelect: () => void act("checkoutCommit", { hash }),
    },
    {
      id: "merge",
      label: t("git.branchMerge"),
      disabled: Boolean(busy),
      onSelect: () => void act("mergeBranch", { branch: name }),
    },
    { id: "sep", label: "", separator: true },
    {
      id: "delete",
      label: t("git.tagDelete"),
      danger: true,
      disabled: Boolean(busy),
      onSelect: () => void act("deleteBranch", { branch: name, force: true }, {
        key: "git.op.deleteTag",
        params: { tag: name },
      }),
    },
  ];

  const loading = branches.loading && !branches.data;
  const isEmpty = !loading && (branches.data?.length ?? 0) === 0 && (remoteBranches.data?.length ?? 0) === 0;

  const toggleGroup = (prefix: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(prefix)) next.delete(prefix);
      else next.add(prefix);
      return next;
    });
  };

  /* Every group prefix the tree can show right now. */
  const groupPrefixes = useMemo(() => {
    const prefixes: string[] = [];
    for (const items of [localItems, remoteItems]) {
      for (const item of items) if (item.type === "group") prefixes.push(item.group.prefix);
    }
    return prefixes;
  }, [localItems, remoteItems]);

  /* One button, not two. A pair of glyphs that always do the opposite of each other, printed
   * side by side, is a control the reader reads twice and presses once: the tree is either folded
   * or it is not, so the row carries the **one** press, wearing the glyph of the state it will
   * put the tree in and labelled for it. The state is read off the tree, so a hand-folded group
   * leaves the press offering "Expand all", the same answer the old pair gave. While the field
   * filters, the flatten opens every group (`expandAll: query.length > 0`), so nothing is folded
   * to open and the press offers "Collapse all". */
  const allFolded = groupPrefixes.length > 0 && query.length === 0 && groupPrefixes.every((prefix) => collapsed.has(prefix));

  const toggleAllGroups = () => setCollapsed(allFolded ? new Set() : new Set(groupPrefixes));

  return (
    <div className="git-branch-sidebar" data-git-section="branches">
      {/* The header *is* the search. The row used to carry the section's name and its
          branch count — a label for the tree already on screen below it, and a number
          the tree's own LOCAL / REMOTE rows each repeat — while the field that filters
          that tree sat in a second band under a row that had the room. The field leads
          the row now (its placeholder names the section, and the tree keeps
          `git.branchesTitle` as its accessible name), the new-branch `+` sits at the
          field's trailing edge, and the tree's fold press keeps the column's right edge.
          The field is the row's flexible part (`min-width: 0`): dragged to the split's
          minimum the controls stay inside the column and nothing overlaps, and a long
          placeholder is clipped by the field, not by a neighbour. The presses are one
          block at that edge (`.git-search-row-actions`), so the whole rest of the row — to
          the column's last press-clear pixel — is the field's width. */}
      <div className="git-panel-section-header is-search-row">
        <input
          className="git-search-input"
          type="search"
          value={filter}
          placeholder={t("git.searchBranches")}
          aria-label={t("git.searchBranches")}
          onChange={(event) => setFilter(event.target.value)}
        />
        <div className="git-search-row-actions">
          <GitIconButton
            label={t("git.branchNew")}
            onClick={() => setDialog({ kind: "create", from: (branches.data?.find((branch) => branch.isCurrent)?.name) ?? "HEAD" })}
          >
            <PlusIcon />
          </GitIconButton>
          <GitIconButton
            label={allFolded ? t("git.expandAll") : t("git.collapseAll")}
            onClick={toggleAllGroups}
            disabled={localItems.length === 0 || groupPrefixes.length === 0}
          >
            <ExpandIcon collapsed={allFolded} />
          </GitIconButton>
        </div>
        {/* No "read again" here. The Git view's header owns the one button that
            fetches the remotes and re-reads; a copy per section is three buttons that
            the reader must each press to learn the same thing. */}
      </div>

      {branches.error ? <GitState kind="error" text={branches.error.message} onRetry={branches.reload} /> : null}
      {/* A read that has been sitting for `GIT_SLOW_READ_MS` is a connection queue, not a
          disk: say so, and give the reader the move (the deadline ends it with a retry). */}
      {loading ? (
        <GitState
          kind="loading"
          text={branches.slow ? t("git.readSlow") : t("git.branchesLoading")}
          onRetry={branches.slow ? branches.reload : undefined}
        />
      ) : null}
      {isEmpty ? <GitState kind="empty" text={t("git.branchesEmpty")} /> : null}
      {error ? <GitState kind="error" text={error.message} onRetry={clearError} /> : null}
      {/* A reveal that found no row says which ref it looked for, in the same voice the
          log's `Locate` uses: a menu row that answered nothing reads as one not wired up. */}
      {revealNotice ? <div className="git-locate-notice" role="status" aria-live="polite">{revealNotice}</div> : null}

      <div className="git-tree-scroll" ref={treeScrollRef} role="tree" aria-label={t("git.branchesTitle")}>
        <TreeSection
          title={t("git.sectionLocal")}
          count={localRows.length}
          collapsedState={Boolean(sectionCollapsed.local)}
          onToggleSection={() => setSectionCollapsed((current) => ({ ...current, local: !current.local }))}
        >
          {localItems.map((item, index) =>
            item.type === "group" ? (
              <GroupRow
                key={`g-${item.group.prefix}`}
                item={item}
                onToggle={() => toggleGroup(item.group.prefix)}
              />
            ) : (
              <BranchRowView
                key={`l-${item.row.name}-${index}`}
                row={item.row as GitBranchRow}
                depth={item.depth}
                label={item.label}
                rowKey={branchPanelRowKey("local", item.row.name)}
                selected={selected?.type === "local" && selected.name === item.row.name}
                located={isLocated("local", item.row.name)}
                favorite={isFavorite("local", item.row.name)}
                busy={Boolean(busy)}
                worktreePaths={worktreePaths}
                onOpen={() => onSelect(identity(item.row as GitBranchRow, (item.row as GitBranchRow).info.fullRef))}
                onFavorite={() => toggleFavorite("local", item.row.name)}
                onMenu={(anchor, point) => open(anchor, branchMenu(item.row as GitBranchRow, anchor), point)}
              />
            ),
          )}
        </TreeSection>

        <TreeSection
          title={t("git.sectionRemote")}
          count={remoteRows.length}
          collapsedState={Boolean(sectionCollapsed.remote)}
          onToggleSection={() => setSectionCollapsed((current) => ({ ...current, remote: !current.remote }))}
        >
          {remoteItems.map((item, index) =>
            item.type === "group" ? (
              <GroupRow
                key={`r-${item.group.prefix}`}
                item={item}
                onToggle={() => toggleGroup(item.group.prefix)}
              />
            ) : (
              <BranchRowView
                key={`m-${item.row.name}-${index}`}
                row={item.row as GitBranchRow}
                depth={item.depth}
                label={item.label}
                rowKey={branchPanelRowKey("remote", item.row.name)}
                selected={selected?.type === "remote" && selected.name === item.row.name}
                located={isLocated("remote", item.row.name)}
                favorite={isFavorite("remote", item.row.name)}
                busy={Boolean(busy)}
                worktreePaths={worktreePaths}
                onOpen={() => onSelect(identity(item.row as GitBranchRow, (item.row as GitBranchRow).info.fullRef))}
                onFavorite={() => toggleFavorite("remote", item.row.name)}
                onMenu={(anchor, point) => open(anchor, branchMenu(item.row as GitBranchRow, anchor), point)}
              />
            ),
          )}
        </TreeSection>

        {dashboard.data?.preferences.showTags !== false ? (
          <TreeSection
            title={t("git.sectionTags")}
            count={filteredTags.length}
            collapsedState={Boolean(sectionCollapsed.tags)}
            onToggleSection={() => setSectionCollapsed((current) => ({ ...current, tags: !current.tags }))}
          >
            {filteredTags.map((tag) => (
              <div
                key={tag.fullRef}
                data-branch-row-key={branchPanelRowKey("tag", tag.name)}
                className={`git-branch-row is-tag${selected?.type === "tag" && selected.name === tag.name ? " is-selected" : ""}${located?.type === "tag" && located.name === tag.name ? " is-located" : ""}`}
                role="treeitem"
                tabIndex={0}
                onClick={() => onSelect({ type: "tag", name: tag.name, fullRef: tag.fullRef })}
                onKeyDown={(event) => {
                  if (event.key === "Enter") onSelect({ type: "tag", name: tag.name, fullRef: tag.fullRef });
                }}
                      // A right-click on a row is the row's menu: the same list its ⋮ opens, built
      // by the same function, opened under the pointer. `stopPropagation` keeps the
      // desktop's document-wide native menu from opening a second menu over it, and
      // `preventDefault` is what says the row answered the gesture. Right-clicking
      // a row that answered nothing was the report.
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  open(event.currentTarget, tagMenu(tag.name, tag.targetCommitHash), pointerFrom(event));
                }}
              >
                <span className="git-branch-mark"><TagIcon /></span>
                <span className="sidebar-project-context-menu-branch-name"><span className="git-branch-locate-plate">{tag.name}</span></span>
                {isFavorite("tag", tag.name) ? <span className="git-branch-star is-on" aria-hidden="true">★</span> : null}
                <GitRowMenuButton
                  label={t("git.rowMenu")}
                  items={tagMenu(tag.name, tag.targetCommitHash)}
                  onOpen={(anchor, _items, point) => open(anchor, tagMenu(tag.name, tag.targetCommitHash), point)}
                />
              </div>
            ))}
          </TreeSection>
        ) : null}
      </div>

      {menu ? <GitMenu menu={menu} onDone={close} /> : null}

      {dialog ? (
        <GitDialog
          title={dialog.kind === "rename" ? t("git.branchRename") : dialog.kind === "tag" ? t("git.tagNew") : t("git.branchNew")}
          onClose={() => setDialog(null)}
          width={420}
        >
          <BranchDialog
            dialog={dialog}
            onCancel={() => setDialog(null)}
            onSubmit={async (values) => {
              if (dialog.kind === "create") {
                await act("createBranch", { name: values.name, startPoint: dialog.from, checkout: values.checkout });
              } else if (dialog.kind === "rename") {
                await act("renameBranch", { oldName: dialog.name, newName: values.name });
              } else {
                await act("createTag", { tagName: values.name, hash: dialog.from, message: values.message });
              }
              setDialog(null);
            }}
            busy={Boolean(busy)}
          />
        </GitDialog>
      ) : null}
    </div>
  );
}

function TreeSection({
  title,
  count,
  collapsedState,
  onToggleSection,
  children,
}: {
  title: string;
  count: number;
  collapsedState: boolean;
  onToggleSection: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className={`git-tree-section${collapsedState ? " is-collapsed" : ""}`}>
      <button type="button" className="git-tree-section-header" onClick={onToggleSection} aria-expanded={!collapsedState}>
        <span className="sidebar-project-context-menu-branch-chevron">
          <ChevronIcon open={!collapsedState} />
        </span>
        <span className="git-tree-section-title">{title}</span>
        <span className="git-tree-section-count">{count}</span>
      </button>
      {collapsedState ? null : <div className="git-tree-section-body">{children}</div>}
    </div>
  );
}

function GroupRow({
  item,
  onToggle,
}: {
  item: Extract<ReturnType<typeof flattenBranchTree>[number], { type: "group" }>;
  onToggle: () => void;
}) {
  return (
    <div
      className="git-branch-row is-group"
      role="treeitem"
      aria-expanded={!item.collapsed}
      tabIndex={0}
      style={{ paddingLeft: 8 + item.depth * 14 }}
      onClick={onToggle}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onToggle();
        }
      }}
    >
      <span className="sidebar-project-context-menu-branch-chevron">
        <ChevronIcon open={!item.collapsed} />
      </span>
      <span className="git-folder-mark"><FolderIcon /></span>
      <span className="sidebar-project-context-menu-branch-name">{item.label}</span>
      {/* The count belongs to the folder, so it wears the folder's name as its suffix:
          the number sat in the panel's far right column, 300px from the name that owns
          it, and the reader's eye had to cross the row to find which folder said "29". */}
      <span className="git-tree-section-count">{item.count}</span>
    </div>
  );
}

function BranchRowView({
  row,
  depth,
  label,
  rowKey,
  selected,
  located,
  favorite,
  busy,
  worktreePaths,
  onOpen,
  onFavorite,
  onMenu,
}: {
  row: GitBranchRow;
  depth: number;
  label: string;
  /** The reveal identity (`local|remote:<name>`): the row a commit row's `Locate … on
   *  Branches Panel` centres. The name is the tree's, so a remote row answers under its
   *  short name and not under `origin/…`. */
  rowKey: string;
  selected: boolean;
  /** The ref the commits panel landed on (the `Locate` flash, kept for its three seconds). */
  located: boolean;
  favorite: boolean;
  busy: boolean;
  worktreePaths: string[];
  onOpen: () => void;
  onFavorite: () => void;
  onMenu: (anchor: Element, point?: GitMenuPoint) => void;
}) {
  const { t } = useI18n();
  const info = row.info;
  const inOtherWorktree = Boolean(info.checkedOutWorktreePath);
  return (
    <div
      className={`git-branch-row sidebar-project-context-menu-branch${selected ? " is-selected" : ""}${located ? " is-located" : ""}${info.isCurrent ? " is-current" : ""}`}
      data-branch-row-key={rowKey}
      role="treeitem"
      aria-selected={selected}
      tabIndex={0}
      style={{ paddingLeft: 8 + depth * 14 }}
      title={info.upstream ? `${info.name} → ${info.upstream}` : info.name}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === "Enter") onOpen();
      }}
            // A right-click on a row is the row's menu: the same list its ⋮ opens, built
      // by the same function, opened under the pointer. `stopPropagation` keeps the
      // desktop's document-wide native menu from opening a second menu over it, and
      // `preventDefault` is what says the row answered the gesture. Right-clicking
      // a row that answered nothing was the report.
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onMenu(event.currentTarget, pointerFrom(event));
      }}
    >
      <span className="sidebar-project-context-menu-branch-mark">
        {info.isCurrent ? <BranchIcon /> : inOtherWorktree ? <WorktreeIcon /> : <BranchIcon />}
      </span>
      <span className="sidebar-project-context-menu-branch-name"><span className="git-branch-locate-plate">{label}</span></span>
      {row.remote ? <span className="git-branch-tag">{t("sidebar.remoteBranchTag")}</span> : null}
      {info.isCurrent ? <span className="git-branch-current-mark">•</span> : null}
      {info.ahead || info.behind ? (
        <span className="git-branch-track" title={t("git.aheadBehind", { ahead: info.ahead, behind: info.behind })}>
          {info.ahead ? `↑${info.ahead}` : ""}
          {info.behind ? `↓${info.behind}` : ""}
        </span>
      ) : null}
      <button
        type="button"
        className={`git-branch-star${favorite ? " is-on" : ""}`}
        title={favorite ? t("git.unfavorite") : t("git.favorite")}
        aria-label={favorite ? t("git.unfavorite") : t("git.favorite")}
        aria-pressed={favorite}
        onClick={(event) => {
          event.stopPropagation();
          onFavorite();
        }}
      >
        ★
      </button>
      <GitRowMenuButton
        label={t("git.rowMenu")}
        disabled={busy}
        items={[]}
        onOpen={(anchor, _items, point) => onMenu(anchor, point)}
      />
    </div>
  );
}

function BranchDialog({
  dialog,
  onSubmit,
  onCancel,
  busy,
}: {
  dialog: { kind: "create"; from: string } | { kind: "rename"; name: string } | { kind: "tag"; from: string };
  onSubmit: (values: { name: string; checkout: boolean; message: string }) => void;
  onCancel: () => void;
  busy: boolean;
}) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [checkout, setCheckout] = useState(dialog.kind === "create");
  const [message, setMessage] = useState("");
  const valid = name.trim().length > 0 && !name.trim().startsWith("-") && !/\s/.test(name.trim());
  return (
    <form
      className="git-dialog-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid && !busy) onSubmit({ name: name.trim(), checkout, message });
      }}
    >
      <GitTextInput
        label={dialog.kind === "rename" ? t("git.branchRenameTo") : t("git.branchName")}
        value={name}
        onChange={setName}
        autoFocus
        placeholder={dialog.kind === "tag" ? "v1.0.0" : "feature/name"}
      />
      <p className="git-dialog-note">
        {dialog.kind === "create"
          ? t("git.branchFrom", { from: dialog.from })
          : dialog.kind === "rename"
            ? t("git.branchRenameNote", { name: dialog.name })
            : t("git.tagFrom", { from: dialog.from })}
      </p>
      {dialog.kind === "create" ? (
        <label className="git-check-row">
          <GitCheckbox label={t("git.branchCheckoutAfter")} checked={checkout} onChange={setCheckout} />
          <span>{t("git.branchCheckoutAfter")}</span>
        </label>
      ) : null}
      {dialog.kind === "tag" ? (
        <GitTextInput label={t("git.tagMessage")} value={message} onChange={setMessage} />
      ) : null}
      <div className="git-dialog-actions">
        <button type="button" className="git-inline-button" onClick={onCancel}>{t("git.cancel")}</button>
        <button type="submit" className="git-inline-button is-primary" disabled={!valid || busy}>
          {dialog.kind === "rename" ? t("git.branchRename") : dialog.kind === "tag" ? t("git.tagNew") : t("git.branchNew")}
        </button>
      </div>
    </form>
  );
}

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true" className={open ? "is-open" : ""}>
      <path d={open ? "M2 4.5 L6 8.5 L10 4.5" : "M4.5 2 L8.5 6 L4.5 10"} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function FolderIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path d="M1.5 4.2c0-.6.5-1.1 1.1-1.1h3.1l1.3 1.5h6.5c.6 0 1 .5 1 1.1v6c0 .6-.4 1.1-1 1.1H2.6c-.6 0-1.1-.5-1.1-1.1z" fill="none" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  );
}

function TagIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path d="M2.5 2.5h5.6l5.4 5.4-5.6 5.6-5.4-5.4z" fill="none" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="5.4" cy="5.4" r="1" fill="currentColor" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path d="M8 3.4v9.2M3.4 8h9.2" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

function ExpandIcon({ collapsed }: { collapsed?: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path
        d={collapsed ? "M4 6l4-3 4 3M4 10l4 3 4-3" : "M4 3l4 3 4-3M4 13l4-3 4 3"}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
