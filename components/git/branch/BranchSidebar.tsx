"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { invalidateProjectBranch } from "@/hooks/useProjectBranch";
import { buildBranchTree, ancestorGroupPrefixes, defaultCollapsedGroups, flattenBranchTree, type BranchListItem, type BranchRow } from "@/lib/branch-tree";
import { applySidebarFold, SIDEBAR_FOLD_SETTLE_MS, useProjectFold } from "@/lib/sidebar-fold-motion";
import { AI_MERGE_LEVELS, AI_MERGE_LEVEL_KEYS, type AiMergeRiskLevel } from "@/lib/ai-merge";
import { AI_REBASE_LEVEL_KEYS } from "@/lib/ai-rebase";
import { describeGitOperation } from "@/lib/git/operation-labels";
import { BranchShiftErrorCode } from "@/lib/git/errors";
import type { AgentMergeOutcome, AgentRebaseOutcome } from "@/lib/git/types";
import { filterBranchRows, removeProjectWorktree } from "../../ProjectContextMenu";
import { openPathNative } from "@/lib/desktop-native";
import { isTauriDesktop } from "@/lib/desktop-updater";
import { getDesktopPlatform } from "@/lib/desktop-window";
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
} from "../git-ui";
import {
  gitCommand,
  GitRequestError,
  GIT_FETCH_DEADLINE_MS,
  useGitMutation,
  useGitOperationHost,
  useGitQuery,
  useGitReadStatusNotice,
  useGitStatusNotice,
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

/** The tone the Git view's bottom status row says one of the tree's sentences in (2026-12,
 *  by request). The row has its own ladder: the running operation is the accent, the batch's
 *  counts are dim (`info`), what git **finished** is the check (`success`), and a ref git would
 *  not delete is the triangle (`warning`, on its own channel). */
export type GitStatusTone = "info" | "success";

/** One sentence for the panel's bottom status row: the words, the tone that says what they
 *  report, and how long the tree keeps them standing there. The tree owns the length because it
 *  owns the press the sentence is about — a clean count is a six-second confirmation, a progress
 *  line and a batch with refusals are the panel's longer news. */
export interface GitStatusMessage {
  text: string;
  tone: GitStatusTone;
  ms: number;
}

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
   * The ref the commits panel jumped to (`Locate`). The **whole row** flashes its
   * background — the plate a hover paints — for the mark's three seconds, so the tree says
   * which branch the graph above landed on; it is not the log's filter and never the tree's
   * selection, and once the three seconds are up the row is exactly what it was before the press.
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
   * centres the row in the tree, and flashes the whole row once. The tree owns its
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
  /**
   * A rebase finished its git half, from either row that runs one:
   * **AI Rebase the current branch onto it** (the branch you are on, replayed onto the
   * row's ref) and **AI Checkout and rebase onto the current branch** (the row's branch,
   * checked out and replayed onto the branch you were on). The answer is the same shape —
   * replayed, **mid-rebase**, or refused — and the shell owns what follows: a stopped
   * rebase becomes a new session that resolves the conflicts, verifies, and runs
   * `git rebase --continue` to the end of the sequence (`components/AppShell.tsx`). One
   * row each, not three: the verification level is fixed to the repository's L2
   * Significant in `lib/ai-rebase.ts`, so a row cannot offer a level the prompt does not
   * ask for.
   *
   * `displayRef` is the side the row did **not** move — the branch the rebase replayed
   * onto — because every sentence built from it reads "rebased X onto {displayRef}".
   * `outcome.cwd` names the checkout the rebase is in, and for a branch checked out in a
   * linked worktree that is the worktree: the session belongs to that folder.
   */
  onAiRebase?: (outcome: AgentRebaseOutcome, displayRef: string) => void;
  /**
   * The Git view's bottom status row, spoken in the tree's own words for the
   * **bulk delete** (2026-08, by request).
   *
   * Each branch of the batch names itself through the panel's operation host —
   * `Deleting the branch chore/x…` — so this channel carries only what that label
   * cannot say: how far the batch has come (`Deleting branches (2 of 5)`) and what it
   * did and did not do. A clean count is said as a **success** — the check and
   * `4 branches have been deleted.` for six seconds (2026-12, by request) — while a batch
   * with refusals stays the row's dim news for longer. A press of one branch needs
   * neither, which is why the tree has no notice channel for single presses.
   */
  onStatusNotice?: (message: GitStatusMessage | null) => void;
  /**
   * The refusal's own channel to the panel's bottom status row (2026-12, by request).
   *
   * git's sentence about the ref it would not delete (`Branch 'x' is not fully merged`) is
   * the news a reader acts on — pick `force`, or leave that branch alone — and the panel's
   * rule is that the tree paints no status row of its own. So the sentence rides the foot of
   * the view, led by the warning glyph, and goes by itself after `BULK_REFUSAL_STATUS_MS`:
   * a warning left standing in the row outlives the moment it is worth reading.
   */
  onStatusWarning?: (warning: string | null) => void;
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
 * The tree's sections as they start: LOCAL open, REMOTE and TAGS folded.
 *
 * A real remote lists every branch anyone ever pushed, and a real repository wears
 * dozens of tags — the rows a reader taps day to day are the local ones. Opening the
 * tree with TAGS spread put the whole working set below a wall of tags the reader
 * never asked for (reported: the panel opening on the tags, not the branches). The
 * folded header still wears the count, so "36" is news the reader can see before
 * opening it, and the section's own row is the way in. The fold never hides something
 * the reader asked for: a search, or a ref the log is filtered by, opens the section.
 */
const DEFAULT_SECTION_COLLAPSED: Readonly<Record<string, boolean>> = { remote: true, tags: true };

/**
 * How long the bulk delete's own sentence stays in the panel's status row.
 *
 * The running label goes away with the operation, but the summary (what was
 * deleted, what git refused) is news about the repository: the reader's eye is on
 * the tree that just lost rows, not on the foot of the panel. The reveal mark's
 * six seconds is the panel's measure for "a sentence about one press"; the bulk
 * summary is the heavier news, so it stays a little longer.
 */
const BULK_NOTICE_MS = 8_000;

/** A batch that finished cleanly is said in the panel's status row with the check for
 *  **six** seconds (2026-12, by request): the count is the news, and a confirmation kept
 *  longer than the reader's glance turns the foot of the view into a banner. */
const BULK_SUCCESS_STATUS_MS = 6_000;

/** A refusal's sentence lives in the panel's status row for six seconds (2026-12, by
 *  request): the reveal mark's measure for "a sentence about one press". It is shorter than
 *  the bulk summary's eight because the count that says *how many* were refused is the
 *  slower news; the sentence names the ref, and is worth least once the reader has moved on. */
const BULK_REFUSAL_STATUS_MS = 6_000;

/**
 * The tree's own key for one deletable row.
 *
 * A branch and a tag can share a name, so the type leads the key; a name is used
 * whole because that is what git and the reads agree on. The plan re-derives the
 * refs from the current answers, so a key whose ref is gone is dropped, never deleted.
 */
const bulkBranchKey = (name: string) => `local:${name}`;
const bulkTagKey = (name: string) => `tag:${name}`;
/** A remote row is keyed by the pair git acts on, so `origin/feature` and `upstream/feature` are two boxes. */
const bulkRemoteKey = (remote: string, name: string) => `remote:${remote}/${name}`;

/**
 * The last component of a checkout's path, in the reader's words.
 *
 * A box's tip and the status row have room for the folder's name, not for a 90-character
 * absolute path, and the name is what the file manager and the project switcher show too.
 */
function worktreeFolderName(path: string): string {
  const parts = path.split(/[/\\]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** git's own sentence for a refusal, as the status row says it: the message, never the stack. */
function gitSentence(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The shape `lib/open-in-file-manager.ts` answers; `getDesktopPlatform()` says "macos"/"windows", and null off a browser. */
function fileManagerPlatformKey(platform: string | null): string {
  if (platform === "macos") return "darwin";
  if (platform === "windows") return "win32";
  return platform === "darwin" || platform === "win32" || platform === "linux" ? platform : "linux";
}

/** The file manager's name, so the press says which window it raised. */
const FILE_MANAGER_NAME_KEYS: Record<string, string> = {
  darwin: "git.fileManagerFinder",
  win32: "git.fileManagerExplorer",
  linux: "git.fileManagerFiles",
};

/**
 * The route's refusal codes, in the reader's words.
 *
 * `/api/open-in-explorer` answers a refusal with a **code**, and a code printed in a sentence the
 * reader reads is a bug. The sidebar's project row maps the same codes (`FILE_MANAGER_ERROR_KEYS`
 * in `components/SessionSidebar.tsx`); a folder press in the branches tree owes the same sentences.
 */
const FILE_MANAGER_REFUSAL_KEYS: Record<string, string> = {
  remote: "git.folderRefusalRemote",
  "unsupported-platform": "git.folderRefusalPlatform",
  "access-denied": "git.folderRefusalDenied",
  "not-a-directory": "git.folderRefusalGone",
  "cwd-required": "git.folderRefusalGone",
};

/** One row of the bulk delete's plan: the ref, the name in the reader's words, the git call. */
interface BulkDeleteItem {
  key: string;
  /** The command that removes this ref: `deleteBranch` for a local branch and a tag, `deleteRemoteBranch` for a remote one. */
  command: string;
  label: string;
  params: Record<string, unknown>;
  hint?: GitOperationHint;
  /**
   * The linked checkout this branch is checked out in, when it has one.
   *
   * `git branch -d` refuses a branch a standing checkout holds, so a batch that means to
   * delete the branch must remove the checkout first. The path goes to the app's own
   * removal (`DELETE /api/worktrees`), not to a bare `git worktree remove`: that is the
   * call that deregisters the checkout, moves its folder to the system Trash, and prunes
   * git's record — the removal every other place in the app does.
   */
  worktreePath?: string;
}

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
  onAiRebase,
  onStatusNotice,
  onStatusWarning,
}: Props) {
  const { t } = useI18n();
  const { menu, open, close } = useGitMenu();
  const [filter, setFilter] = useState("");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [sectionCollapsed, setSectionCollapsed] = useState<Record<string, boolean>>({ ...DEFAULT_SECTION_COLLAPSED });
  const [dialog, setDialog] = useState<null | { kind: "create"; from: string; push: boolean } | { kind: "rename"; name: string } | { kind: "tag"; from: string }>(null);

  /**
   * The fold's motion, the session sidebar's (lib/sidebar-fold-motion.ts): the
   * LOCAL / REMOTE / TAGS sections and the branch folders animate their own
   * measured height, so the rows below slide with the content from the first
   * frame, and a closing box keeps its rows mounted until the height reaches
   * zero. One hook per family — the trees paint groups in a loop, so a
   * per-group hook would change the hook count.
   */
  const sectionFoldKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const key of ["local", "remote", "tags"]) if (sectionCollapsed[key]) keys.add(key);
    return keys;
  }, [sectionCollapsed]);
  const sectionFold = useProjectFold(sectionFoldKeys);
  const groupFold = useProjectFold(collapsed);
  /**
   * The tree's first read of a repository folds every folder it can
   * (`defaultCollapsedGroups`). That is the list arriving, not the reader folding
   * a folder, so those prefixes close at once, without a fold: marked beside the
   * seed, read by the render, cleared once the commit has landed.
   */
  const instantFoldRef = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (instantFoldRef.current) instantFoldRef.current = null;
  });
  /**
   * The prefixes whose rows stay mounted while their box shrinks
   * (`flattenBranchTree`'s `keepOpen`): the closing set, minus the instant (seed)
   * closes, whose rows go away at once.
   */
  const groupKeepOpen = useMemo(() => {
    const closing = groupFold.closing;
    if (closing.size === 0 || !instantFoldRef.current) return closing;
    const open = new Set(closing);
    for (const prefix of instantFoldRef.current) open.delete(prefix);
    return open;
  }, [groupFold.closing]);

  /**
   * Whether a file-manager window can be raised on **this** computer, for the row menu's
   * "Open the worktree folder" (2026-07, by request), and **whose** window it is: the press names
   * Finder on a Mac and Explorer on Windows, because "open in the file manager" is not what a
   * reader pressed.
   *
   * The desktop shell asks its own process, so it knows at once. A browser page cannot touch a
   * machine it does not own, so it asks the app's server once: a page reached over the relay, a
   * page whose Origin the dev server does not accept (a Tailscale page in dev, for one), and a
   * platform with no file manager all answer `supported: false`, and the row is left out of the
   * menu entirely — a row that opens nothing is a row the reader has to test.
   */
  const [fileManager, setFileManager] = useState<{ supported: boolean; platform: string }>(() => (
    isTauriDesktop()
      ? { supported: true, platform: fileManagerPlatformKey(getDesktopPlatform()) }
      : { supported: false, platform: "" }
  ));
  useEffect(() => {
    if (isTauriDesktop()) return;
    let cancelled = false;
    fetch("/api/open-in-explorer")
      .then((response) => (response.ok ? response.json() as Promise<{ supported?: boolean; platform?: string }> : null))
      .then((data) => {
        if (cancelled) return;
        setFileManager(data ? { supported: data.supported === true, platform: data.platform ?? "" } : { supported: false, platform: "" });
      })
      .catch(() => { if (!cancelled) setFileManager({ supported: false, platform: "" }); });
    return () => { cancelled = true; };
  }, []);

  /**
   * The folder press's own sentence, kept for six seconds (the same six-second line the
   * `Locate` press uses) — and said in the panel's bottom status row, with the warning
   * triangle like every other warning the Git view says (2026-12, by request). A press that
   * raises a Finder window is its own news; a press that cannot is the one that reads as
   * "nothing happened", so it is said where the reader can find it: the foot row, for six
   * seconds, whichever page the tree's press came from.
   */
  const [folderNotice, setFolderNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!folderNotice) return;
    const timer = setTimeout(() => setFolderNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [folderNotice]);
  // The folder press's sentence rides the panel's bottom status row, with the warning
  // triangle like every other warning the Git view says (2026-12, by request): the tree
  // prints no notice line of its own.
  useGitStatusNotice(
    "branch-folder",
    folderNotice ? { text: folderNotice, title: t("git.openWorktreeFolder") } : null,
  );

  /* The bulk delete (2026-08, by request).
   *
   * Three states, one press each: the bin **opens** the picking list (every deletable row
   * grows a checkbox in front of its branch icon, and the bin becomes a check mark), the
   * check mark **deletes** the picked rows, and while git has the batch the plate turns and
   * answers nothing. When the last git call answers, the plate is the bin again and the
   * picking list is closed — a picked set kept past a finished delete is a set of names that
   * no longer exist, and the next press would be asked to delete them again.
   *
   * The bin is the only way out besides the check mark, so Escape leaves too: a reader who
   * pressed it by accident must be able to leave without pressing a destructive press.
   */
  const [bulkMode, setBulkMode] = useState(false);
  /** The picked rows, by `bulkBranchKey`/`bulkTagKey`. The plan is derived from these keys. */
  const [bulkChecked, setBulkChecked] = useState<ReadonlySet<string>>(new Set());
  const [bulkRunning, setBulkRunning] = useState(false);
  const [bulkProgress, setBulkProgress] = useState<{ done: number; total: number } | null>(null);
  /** The tree's sentence in the panel's status row: progress, then the summary. */
  const [bulkNotice, setBulkNotice] = useState<GitStatusMessage | null>(null);
  /**
   * Force (2026-08, by request): delete a branch git's own guard refuses.
   *
   * `git branch -d` refuses a branch whose commits are not in its upstream — which is exactly
   * what a finished feature branch looks like the moment it has one unpushed commit. The row
   * menu's single Delete keeps git's guard, because one careless press should not destroy
   * work; the picking list is a deliberate, named, counted batch, so it carries the switch
   * and says what it costs. Off is the default: the batch that keeps git's guard is the one
   * whose refusals are named, row by row.
   */
  const [bulkForce, setBulkForce] = useState(false);
  /**
   * Both (2026-12, by request): a box on one half of a branch name picks the other half.
   *
   * A finished feature branch is **two** rows of this tree — the local branch and its
   * remote-tracking row — and the reader who cleans up after a merge wants both gone. Without
   * the switch that is one press per section, and the REMOTE group starts folded, so the
   * second half is not even on screen to press. On, a box answers its partner too: checking
   * local `feat/x` checks `origin/feat/x`, and checking `origin/feat/x` checks local
   * `feat/x`; unchecking either unchecks the other, because a pick the reader took back must
   * not silently stay in the batch. Off (the default) the boxes are independent, exactly as
   * they were: like Force, the coupling is stated per batch, because a coupling left on picks
   * the remote half of a name the next batch never meant to push.
   */
  const [bulkBoth, setBulkBoth] = useState(false);
  /**
   * The one refusal git answered, in git's own words (`The branch 'x' is not fully merged`).
   *
   * The status row counts refusals; the tree names the one it has, because a count without
   * the sentence leaves the reader guessing which pick survived and why a row is still there.
   */
  const [bulkRefusal, setBulkRefusal] = useState<string | null>(null);

  // `error` is not this view's to print: the hook reports git's answer to the panel's foot row.
  const { run, busy, setError } = useGitMutation(target);
  /** The panel's "git is running" row, for the batch: the tree runs the loop, so it reports each branch. */
  const operations = useGitOperationHost();
  const branches = useGitQuery<import("@/lib/git/types").BranchInfo[]>(target, "getBranches", {}, { deps: [refreshToken], seed: branchesSeed });
  // The answer is per remote — `{ remote, branches }` — not a list of
  // `BranchInfo`. `remoteBranchRows` is what turns it into rows; reading the
  // groups directly leaves `name` undefined and the branch tree crashes on it.
  const remoteBranches = useGitQuery<import("@/lib/git/types").RemoteBranchGroup[]>(target, "getRemoteBranches", {}, { deps: [refreshToken], seed: remoteBranchesSeed });
  const tags = useGitQuery<import("@/lib/git/types").TagInfo[]>(target, "getTags", {}, { deps: [refreshToken] });
  /** A branch list git would not answer is said in the panel's foot row (2026-12, by request).
   *  The red row used to sit **in** the tree, above the sections, and `Read again` under it: the
   *  refusal is one sentence, the tree is the reader's working surface, and the foot row is where
   *  the panel already says what git did and what it refused. The row's press is the same reload. */
  useGitReadStatusNotice("branches-read", branches.error, branches.reload);
  const dashboard = useGitQuery<BranchDashboardState>(target, "getBranchDashboardPreferences", {}, { deps: [refreshToken] });

  const favorites = dashboard.data?.favorites ?? {};
  /** The branch the merge goes into: the row's menu words it in its tooltip. */
  const currentBranchName = (branches.data ?? []).find((branch) => branch.isCurrent)?.name ?? null;
  /** The folders the current checkout stands in: `wt/hybrid-…` marks the `wt` row, every
   *  level of its chain. The folder wears the same ink as the branch inside it, so the
   *  checkout is findable from a folded tree. */
  const currentGroupPrefixes = useMemo(() => new Set(
    currentBranchName ? ancestorGroupPrefixes(currentBranchName) : [],
  ), [currentBranchName]);
  const isFavorite = (type: string, name: string) => (favorites[type] ?? []).includes(name);
  const query = filter.trim();

  /** The row the commits panel landed on — the three-second `Locate` flash, not the filter. */
  const isLocated = (type: "local" | "remote", name: string) => located?.type === type && located.name === name;

  /**
   * Whether this row's checkbox can answer, and the reason when it cannot.
   *
   * Two rows are not deletable, and a box that answers "no" when pressed is worse than a
   * box that shows the reason: the branch this checkout is standing on, and a branch the
   * project's **main** checkout holds — the main checkout is the project's own folder, and
   * removing it is not a thing any press in the app does.
   *
   * A branch checked out in a **linked worktree** is in the list (2026-08, by request). The
   * checkout that holds it is a folder the app made and can remove, so the box picks the
   * pair, and the batch takes the checkout first: `git branch -d` refuses a branch a
   * standing checkout holds, so deleting the branch *means* removing the worktree, and the
   * box's tip says so in the same press that picks it.
   */
  const bulkBranchSelectable = (info: import("@/lib/git/types").BranchInfo) =>
    !info.isCurrent && !info.checkedOutWorktreeIsMain;

  const bulkSkipTitle = (info: import("@/lib/git/types").BranchInfo) =>
    info.isCurrent
      ? t("git.bulkDeleteSkipCurrent")
      : info.checkedOutWorktreeIsMain
        ? t("git.bulkDeleteSkipMainWorktree")
        : "";

  /**
   * Every key one press of a box answers: the box itself, and under `Both` its partners.
   *
   * A remote box's local partner is skipped when the row cannot be picked (the branch this
   * checkout stands on, a branch the project's **main** checkout holds): the plan drops those
   * rows, and a box checked for a row the batch will silently ignore is a box that lies.
   */
  const bulkLinkedKeys = (key: string): string[] => {
    if (!bulkBoth) return [key];
    if (key.startsWith("local:")) {
      const name = key.slice("local:".length);
      return [key, ...(bulkRemoteKeysByBranch.get(name) ?? [])];
    }
    if (key.startsWith("remote:")) {
      const pair = key.slice("remote:".length);
      // `remote:origin/feat/x` — the remote is the first segment, the branch name the rest,
      // because a branch name carries its own slashes (`feat/x`).
      const slash = pair.indexOf("/");
      const name = slash >= 0 ? pair.slice(slash + 1) : pair;
      const local = bulkLocalByName.get(name);
      return local && bulkBranchSelectable(local) ? [key, bulkBranchKey(name)] : [key];
    }
    return [key];
  };

  /**
   * A box's press, with the partner rows it carries under `Both`.
   *
   * One press is one update of the picked set, partners included, so a check that lights the
   * local row and its remote row lands as a single state change — and the same gesture that
   * checked both takes both back.
   */
  const toggleBulk = (key: string, checked: boolean) =>
    setBulkChecked((current) => {
      const next = new Set(current);
      let changed = false;
      for (const link of bulkLinkedKeys(key)) {
        if (next.has(link) === checked) continue;
        if (checked) next.add(link);
        else next.delete(link);
        changed = true;
      }
      return changed ? next : current;
    });

  // `getBranches` answers the local branches *and* the remote-tracking ones, so the
  // section's rows come from the pure filter (`local-rows.ts`): reading the answer
  // whole drew an `origin` folder inside LOCAL, with the same refs again under
  // REMOTE below it.
  const localRows = useMemo(() => localBranchRows(branches.data), [branches.data]);
  const remoteRows = useMemo(() => remoteBranchRows(remoteBranches.data ?? []), [remoteBranches.data]);

  /**
   * The remote row keys of each branch **name**, as the REMOTE section shows them.
   *
   * A name can live under two remotes, and each is its own box (`origin/x` and `upstream/x`
   * are two rows), so the map's value is a list. The keys come from the rows the tree paints,
   * so a partner key always names a box the reader can see and the plan can delete.
   */
  const bulkRemoteKeysByBranch = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const row of remoteRows) {
      const name = row.name;
      if (typeof name !== "string" || !name) continue;
      const key = bulkRemoteKey(branchRemoteName(row.info), name);
      const keys = map.get(name);
      if (keys) keys.push(key);
      else map.set(name, [key]);
    }
    return map;
  }, [remoteRows]);

  /** The local branch by name, for a remote box's partner. */
  const bulkLocalByName = useMemo(() => {
    const map = new Map<string, import("@/lib/git/types").BranchInfo>();
    for (const branch of branches.data ?? []) {
      if (!branch || typeof branch.name !== "string" || !branch.name || branch.isRemote) continue;
      map.set(branch.name, branch);
    }
    return map;
  }, [branches.data]);

  const localItems = useMemo(() => flattenBranchTree(
    buildBranchTree(filterBranchRows(localRows, query)),
    collapsed,
    { expandAll: query.length > 0, keepOpen: groupKeepOpen },
  ), [localRows, query, collapsed, groupKeepOpen]);
  const remoteItems = useMemo(() => flattenBranchTree(
    buildBranchTree(filterBranchRows(remoteRows, query)),
    collapsed,
    { expandAll: query.length > 0, keepOpen: groupKeepOpen },
  ), [remoteRows, query, collapsed, groupKeepOpen]);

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
    // A picked set is a set of **names**, and the next repository has its own. Leaving the
    // picks behind would let a check mark in this repository delete a branch that was picked
    // while looking at another one. The running batch is not reset here: it is asked of the
    // repository it started in, and it finishes there.
    setBulkMode(false);
    setBulkChecked(new Set());
    setBulkProgress(null);
    setBulkForce(false);
    setBulkBoth(false);
    setBulkNotice(null);
    setBulkRefusal(null);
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
    const seed = defaultCollapsedGroups(rows);
    // The seed is the list arriving, not the reader folding folders: mark the
    // prefixes it closes so this first fold plays no animation.
    instantFoldRef.current = seed;
    setCollapsed(seed);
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
   * The TAGS fold follows the remote fold's rule, matched to the tags themselves: a
   * search whose hits are tags opens the section, so the fold never hides a result
   * the tree just filtered down to. A plain branch search stays out of the tags —
   * thirty-six rows are news the reader opens on purpose, not a fold a branch query
   * should unfold.
   */
  useEffect(() => {
    if (!(selected?.type === "tag" || (query.length > 0 && filteredTags.length > 0))) return;
    setSectionCollapsed((current) => (current.tags ? { ...current, tags: false } : current));
  }, [filteredTags, query, selected]);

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
      const centre = () => {
        const box = scroller.getBoundingClientRect();
        const rowBox = row.getBoundingClientRect();
        const top = Math.max(0, scroller.scrollTop + (rowBox.top - box.top) - (box.height - rowBox.height) / 2);
        scroller.scrollTo({ top, behavior: "smooth" });
      };
      centre();
      // The row can mount **inside a fold in flight** — the reveal just opened the
      // folder and the section along the way. Measured against a box mid-animation,
      // the centre lands where the row sits at the start of the motion, and the row
      // slides as the box opens: so the centre is taken again when the box settles,
      // with a net for the transition the browser skips.
      const fold = row.closest<HTMLElement>('[data-fold="opening"]');
      if (fold) {
        const settle = () => centre();
        fold.addEventListener("transitionend", settle, { once: true });
        const timer = setTimeout(settle, SIDEBAR_FOLD_SETTLE_MS);
        return () => {
          fold.removeEventListener("transitionend", settle);
          clearTimeout(timer);
        };
      }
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
  // The reveal that found no row rides the panel's bottom status row, with the warning
  // triangle (2026-12, by request): the tree prints no notice line of its own.
  useGitStatusNotice(
    "branch-reveal",
    revealNotice ? { text: revealNotice, title: t("git.locateNoticeTitle") } : null,
  );

  const refreshAll = () => {
    branches.reload();
    remoteBranches.reload();
    tags.reload();
    dashboard.reload();
  };

  /**
   * The batch, rebuilt from the picked keys against the **current** answers.
   *
   * The keys are names, and names move under the tree: a watcher's refresh, a fetch, or a
   * delete that already happened can take the ref away. Deriving the plan from the reads —
   * never from what was picked when — is what keeps the press deleting the refs that are
   * there, and dropping the ones that are not.
   *
   * **Local branches, remote branches and tags are one batch**, each with the command that
   * actually removes it: `deleteBranch` for a local ref (with `force` from the strip's
   * switch), `deleteRemoteBranch` for a remote-tracking row (`git push origin --delete
   * feature`, the tracking ref under it), and `deleteBranch` with `force: true` for a tag,
   * exactly as the tag row's menu does (git has no "fully merged" test for a tag). The remote
   * rows go **last**: they are the network half, and the fast local deletes should be the
   * first news the status row prints.
   *
   * A picked local branch carries the **checkout** that holds it when it has one, and the
   * batch removes that first (2026-08, by request): one picked row is one line of the count
   * and one refusal, not two, because the checkout and the branch are one thing the reader
   * asked to be gone.
   */
  const bulkPlan = useMemo(() => {
    const items: BulkDeleteItem[] = [];
    if (bulkChecked.size === 0) return items;
    for (const branch of branches.data ?? []) {
      if (!branch || typeof branch.name !== "string" || !branch.name) continue;
      if (branch.isRemote) continue;
      if (!bulkChecked.has(bulkBranchKey(branch.name))) continue;
      if (!bulkBranchSelectable(branch)) continue;
      items.push({
        key: bulkBranchKey(branch.name),
        command: "deleteBranch",
        label: branch.name,
        params: { branch: branch.name, force: bulkForce },
        ...(branch.checkedOutWorktreePath ? { worktreePath: branch.checkedOutWorktreePath } : {}),
      });
    }
    for (const tag of tags.data ?? []) {
      if (!bulkChecked.has(bulkTagKey(tag.name))) continue;
      items.push({
        key: bulkTagKey(tag.name),
        command: "deleteBranch",
        label: tag.name,
        params: { branch: tag.name, force: true },
        hint: { key: "git.op.deleteTag", params: { tag: tag.name } },
      });
    }
    for (const row of remoteRows) {
      const remote = branchRemoteName(row.info);
      if (!bulkChecked.has(bulkRemoteKey(remote, row.name))) continue;
      items.push({
        key: bulkRemoteKey(remote, row.name),
        command: "deleteRemoteBranch",
        label: `${remote}/${row.name}`,
        params: { remote, branch: row.name },
      });
    }
    return items;
  }, [bulkChecked, bulkForce, branches.data, remoteRows, tags.data]);

  /** The way out of the picking list that is not the destructive press. */
  const leaveBulkDelete = () => {
    setBulkMode(false);
    setBulkChecked(new Set());
    setBulkProgress(null);
    // The switch is stated per batch. A force left on is a batch that destroys unmerged work
    // the next time the bin is pressed and the check mark is reached for.
    setBulkForce(false);
    // Coupling too: a Both left on quietly picks the remote half of every name the next batch
    // touches, and that is a push to the remote nobody picked row by row.
    setBulkBoth(false);
  };

  /**
   * The check mark's press: delete every picked ref, one git call at a time.
   *
   * Sequentially on purpose: `git branch -d` is checked per ref, the status row names one
   * branch at a time, and a batch that fires in parallel would answer in an order the
   * reader cannot follow. A refusal (the branch is not fully merged — git's own guard) does
   * not stop the batch: the count of what git refused is the news, and a run that died on
   * the first unmerged branch would leave the rest picked with no explanation.
   *
   * A picked branch that a **linked worktree** holds is two calls in one row (2026-08, by
   * request): the checkout goes first, through the app's own removal — it deregisters the
   * worktree, moves the folder to the system Trash, and prunes git's record — because
   * `git branch -d` refuses a branch a standing checkout holds. One row is one line of the
   * count and one refusal: the checkout and the branch are one thing the reader asked to be
   * gone, and a row whose checkout would not move does not also report a branch git refused.
   *
   * The words come from the operation table, as every other press's do: `describeGitOperation`
   * is the one funnel, and the tree has no label channel of its own for a single press. The
   * target is taken at the press, so a repository switch mid-batch cannot point the remaining
   * deletes at a different repository. The re-read is the batch's, not one per branch: five
   * deletes are one changed tree, and four refreshes of it are four requests in the queue. The
   * fetch of the remotes is the batch's too, for the same reason, and it runs **before** that
   * one re-read (a single press fetches inside its own command — `fetchRemotesAfterMutation`).
   */
  const runBulkDelete = async () => {
    const items = bulkPlan;
    const at = target;
    if (bulkRunning || items.length === 0 || !at) return;
    setBulkRunning(true);
    setBulkProgress({ done: 0, total: items.length });
    setBulkNotice({ text: t("git.bulkDeleteRunning", { done: 0, total: items.length }), tone: "info", ms: BULK_NOTICE_MS });
    setBulkRefusal(null);
    let deleted = 0;
    let refused = 0;
    let worktreesRemoved = 0;
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      // What stopped this row, in git's words, with the picked ref in front. One row reports
      // once, so a branch and the checkout that holds it are one news, not two.
      let refusal: string | null = null;
      // The checkout this row's press removed. Its delete is a different question for the
      // server than a bare `git branch -d`: the branch's standing checkout is gone, so git's
      // mergedness guard (which compares the ref against *this* checkout's HEAD, an unrelated
      // branch) would refuse the ordinary finished feature branch and leave the pair half-deleted
      // — folder in the Trash, ref on the tree. `worktreeRemoved` tells the server the fact, and
      // it completes the pair when the tip provably lives elsewhere.
      let checkoutRemoved: string | null = null;
      if (item.worktreePath) {
        const removal = operations.report(describeGitOperation(t, item.command, item.params, {
          key: "git.op.removeWorktree",
          params: { branch: item.label, folder: worktreeFolderName(item.worktreePath) },
        }));
        try {
          const removed = await removeProjectWorktree(at.cwd, item.worktreePath, bulkForce);
          if (removed.outcome === "needs-force") {
            // A checkout with uncommitted changes is git's refusal, and the branch under it
            // stays where it is: the row reports the refusal once, and the Force switch the
            // strip is showing is the way past it.
            refusal = `${item.label}: ${t("git.bulkDeleteWorktreeDirty")}`;
          } else {
            worktreesRemoved += 1;
            checkoutRemoved = item.worktreePath;
            invalidateProjectBranch(item.worktreePath);
            // The checkout is gone from git. A folder the system Trash would not take, or a
            // record git kept, is news about the half that did not finish: it is said on the
            // status row's warning channel, and git is never asked again for a worktree it
            // has already deregistered.
            const left = removed.trashError ?? removed.pruneError;
            if (left) setBulkRefusal(`${item.label}: ${left}`);
          }
        } catch (worktreeError) {
          refusal = `${item.label}: ${gitSentence(worktreeError)}`;
        } finally {
          operations.settle(removal);
        }
      }
      if (!refusal) {
        // `skipFetch`: the server fetches the remotes at the end of a single delete, and a
        // batch of ten is ten round trips to the remote for one changed tree. The batch runs
        // the fetch once, after its last ref, ahead of its single re-read.
        const params = {
          ...(checkoutRemoved ? { ...item.params, worktreeRemoved: true } : item.params),
          skipFetch: true,
        };
        const operation = operations.report(describeGitOperation(t, item.command, params, item.hint));
        try {
          await gitCommand(at, item.command, params);
          deleted += 1;
        } catch (deleteError) {
          // The row whose checkout went says so in the app's words: git's sentence names a
          // mergedness the press was never about, and says nothing about the folder that is
          // already in the Trash — which is the half the reader needs to know is gone.
          refusal = `${item.label}: ${checkoutRemoved && deleteError instanceof GitRequestError && deleteError.code === BranchShiftErrorCode.BRANCH_WORKTREE_UNMERGED
            ? t("git.bulkDeleteWorktreeUnmerged", { folder: worktreeFolderName(checkoutRemoved) })
            : gitSentence(deleteError)}`;
        } finally {
          operations.settle(operation);
        }
      }
      if (refusal) {
        refused += 1;
        // git's sentence, with the ref it is about in front: the count says how many rows
        // are still here, this says why, and a branch name the reader has to hunt for in a
        // toast is a name they will read as unrelated.
        setBulkRefusal(refusal);
      }
      setBulkProgress({ done: index + 1, total: items.length });
      setBulkNotice({ text: t("git.bulkDeleteRunning", { done: index + 1, total: items.length }), tone: "info", ms: BULK_NOTICE_MS });
    }
    // Fetch the remotes once for the whole batch, and only then read the repository again: the
    // deletes moved refs the panel reports from the remote-tracking refs, so a re-read of what
    // git knows locally answers with the ahead/behind the press was meant to change. The fetch
    // is not reported: the deletes already happened, and a remote that wants a credential is
    // not a batch that failed. `fetchAll` gets the fetch's own deadline for the same reason.
    await gitCommand(at, "fetchAll", {}, undefined, { timeoutMs: GIT_FETCH_DEADLINE_MS }).catch(() => null);
    await gitCommand(at, "refreshGitState").catch(() => null);
    refreshAll();
    onChanged();
    setBulkRunning(false);
    setBulkMode(false);
    setBulkChecked(new Set());
    setBulkProgress(null);
    setBulkForce(false);
    setBulkBoth(false);
    setBulkNotice(refused > 0
      ? { text: t("git.bulkDeletePartial", { deleted, failed: refused }), tone: "info", ms: BULK_NOTICE_MS }
      : worktreesRemoved > 0
        ? { text: t("git.bulkDeleteDoneWorktrees", { count: deleted, worktrees: worktreesRemoved }), tone: "success", ms: BULK_SUCCESS_STATUS_MS }
        : { text: t("git.bulkDeleteDone", { count: deleted }), tone: "success", ms: BULK_SUCCESS_STATUS_MS });
  };

  // The panel's status row is the panel's, so the tree hands the sentence up rather than
  // painting its own row inside the tree: the reader watches the foot of the view for what
  // git is doing, and a second place that reports the same work is two places to disbelieve.
  useEffect(() => {
    onStatusNotice?.(bulkNotice);
  }, [bulkNotice, onStatusNotice]);

  // A tree that goes away (the tab moved, the panel closed) takes its sentences with it.
  useEffect(() => () => {
    onStatusNotice?.(null);
    onStatusWarning?.(null);
  }, [onStatusNotice, onStatusWarning]);

  // The refusal goes up the same channel as the batch's summary, wearing the status row's
  // warning glyph, and clears itself: the tree paints no line of its own for it, so the foot
  // of the view is the one place that says which ref git would not delete and why.
  useEffect(() => {
    onStatusWarning?.(bulkRefusal);
    if (!bulkRefusal) return;
    const timer = setTimeout(() => setBulkRefusal(null), BULK_REFUSAL_STATUS_MS);
    return () => clearTimeout(timer);
  }, [bulkRefusal, onStatusWarning]);

  // The summary is a sentence about one press, not a banner to dismiss — the log's rule, and
  // the reveal notice's timer. **Every sentence carries its own length**: the progress line and
  // a batch with refusals stay the panel's longer eight seconds, a clean count is said for six
  // (2026-12, by request). While the batch runs the progress line is not a summary, so the
  // timer waits for the run to answer. The refusal has its own six-second timer above.
  useEffect(() => {
    if (!bulkNotice || bulkRunning) return;
    const timer = setTimeout(() => {
      setBulkNotice(null);
    }, bulkNotice.ms);
    return () => clearTimeout(timer);
  }, [bulkNotice, bulkRunning]);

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

  /** A local branch a **linked** checkout holds — not the current branch, not the project's own folder. */
  const worktreeHeld = (info: import("@/lib/git/types").BranchInfo) =>
    Boolean(info.checkedOutWorktreePath) && !info.checkedOutWorktreeIsMain;

  /**
   * The row menu's Delete for a branch a linked worktree holds (2026-08, by request): the same
   * pair the bulk delete runs. `git branch -d` refuses a branch a standing checkout holds, so a
   * press that means to delete the branch must remove the checkout **first**, and the checkout is
   * a folder the app made and can take back — through the app's own removal (deregister, folder to
   * the system Trash, `git worktree prune`), never a bare `git worktree remove`. The branch is
   * then asked for with `worktreeRemoved`, so the server completes the pair when the tip provably
   * lives elsewhere and refuses in words when it does not.
   *
   * No Force switch lives in a menu, so a checkout git will not move without one is the dead end
   * it is, said as one sentence: nothing is deleted, and the words name where the press that
   * answers it lives. A folder the Trash would not take, or a record git kept, is reported after
   * the branch's own news, because the branch is what the press was for.
   */
  const deleteWorktreeBranch = async (info: import("@/lib/git/types").BranchInfo) => {
    const checkout = info.checkedOutWorktreePath;
    if (!checkout || !target) return;
    const folder = worktreeFolderName(checkout);
    let removed: Awaited<ReturnType<typeof removeProjectWorktree>>;
    try {
      removed = await removeProjectWorktree(target.cwd, checkout, false);
    } catch (worktreeError) {
      setError(new GitRequestError("WORKTREE_REMOVE_FAILED", gitSentence(worktreeError)));
      return;
    }
    if (removed.outcome === "needs-force") {
      setError(new GitRequestError("WORKTREE_DIRTY", t("git.branchDeleteWorktreeDirty", { folder })));
      return;
    }
    invalidateProjectBranch(checkout);
    await act("deleteBranch", { branch: info.name, force: false, worktreeRemoved: true });
    const left = removed.trashError ?? removed.pruneError;
    if (left) setError(new GitRequestError("WORKTREE_PARTIAL", left));
  };

  /**
   * The row menu's **Open the worktree folder** (2026-07, by request): the folder in Finder
   * (macOS), Explorer (Windows) or the platform's file manager.
   *
   * It is deliberately not the row above it. `Open the worktree that holds it` moves the
   * conversation to that checkout inside the app; this press leaves the app alone and raises the
   * folder — the place an IDE's "open folder", a terminal's cwd and git's own worktree files live.
   *
   * The shells share the file list's "Reveal in Finder" route (`app/api/open-in-explorer`), on its
   * **folder** half: `cwd` asks the server to open a directory (`launchFileManager` → `/usr/bin/open`
   * on macOS, `explorer.exe` on Windows, `xdg-open` elsewhere), after the path is authorized
   * against the app's file roots — the file list's own half is `path`, which selects one item in
   * its folder. A desktop page asks its own process (`open_path`), because a browser cannot raise a
   * window on a machine it does not own. `cwd` is the half that keeps a **gone** folder honest: the
   * route answers `not-a-directory` rather than revealing a parent that is no longer there.
   *
   * The press answers in the tree's own notice line, every time. Silence is the bug this press
   * shipped with: a refusal that only reaches the panel's foot row is a press that looks unwired.
   */
  const openWorktreeFolder = async (folder: string) => {
    const manager = t(FILE_MANAGER_NAME_KEYS[fileManagerPlatformKey(fileManager.platform)]);
    try {
      if (isTauriDesktop()) {
        await openPathNative(folder);
      } else {
        const response = await fetch("/api/open-in-explorer", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cwd: folder }),
        });
        if (!response.ok) {
          const data = await response.json().catch(() => ({})) as { error?: string };
          throw new Error(data.error ?? `HTTP ${response.status}`);
        }
      }
      setFolderNotice(t("git.openWorktreeFolderDone", { manager }));
    } catch (error) {
      const code = gitSentence(error);
      const key = FILE_MANAGER_REFUSAL_KEYS[code];
      const sentence = key ? t(key) : code;
      setFolderNotice(t("git.openWorktreeFolderFailed", { message: sentence }));
      setError(new GitRequestError("OPEN_FOLDER_FAILED", sentence));
    }
  };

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

  /**
   * `AI Rebase the current branch onto it`: git's own rebase first, and when git
   * stops on a conflict the checkout is left **mid-rebase** and handed to the shell,
   * which starts the session that finishes it. A remote row rebases onto its
   * remote-tracking ref (`refs/remotes/origin/feature`) — as with `AI Merge`, naming
   * a *branch* by its short name would let git's DWIM invent a local one, and
   * rebasing onto a ref that is not there is not the question that was asked.
   */
  const aiRebase = async (row: GitBranchRow) => {
    const branch = row.remote ? row.info.fullRef : row.name;
    const displayRef = row.remote
      ? row.info.fullRef.replace(/^refs\/remotes\//, "")
      : row.name;
    const outcome = await run<AgentRebaseOutcome>("rebaseBranchForAgent", { branch }, {
      key: "git.op.rebaseBranchForAgent",
      params: { branch: displayRef },
    });
    await gitCommand(target, "refreshGitState").catch(() => null);
    refreshAll();
    onChanged();
    if (outcome) onAiRebase?.(outcome, displayRef);
  };

  /** The rebase's tooltip: both sides, the level the reader verifies at, and the plain push that publishes a clean rebase. */
  const aiRebaseTitle = (row: GitBranchRow) =>
    t("git.branchAiRebaseTitle", {
      branch: row.remote ? row.info.fullRef.replace(/^refs\/remotes\//, "") : row.name,
      current: currentBranchName ?? "HEAD",
      level: t(AI_REBASE_LEVEL_KEYS.short),
      verify: t(AI_REBASE_LEVEL_KEYS.verify),
    });

  /**
   * `AI Checkout and rebase onto the current branch`: check the row's branch out, then
   * rebase **it** onto the branch this checkout is on, and when git stops on a conflict
   * hand the checkout **mid-rebase** to a session that finishes it.
   *
   * The branch, not the panel, decides where this runs: a branch checked out in a linked
   * worktree is already current in its own folder, so the pair runs there and the outcome
   * names that folder (`outcome.cwd`). The row's display ref is therefore the **base** —
   * the branch named in "rebased X onto Y" is the one the pair replayed onto, and the
   * outcome already carries it (`targetBranch`). Naming the clicked row here would put
   * the two sides of the sentence the wrong way round.
   */
  const aiCheckoutRebase = async (row: GitBranchRow) => {
    const branch = row.name;
    const base = currentBranchName ?? "HEAD";
    const outcome = await run<AgentRebaseOutcome>("checkoutAndRebaseBranchForAgent", { branch, onto: base }, {
      key: "git.op.checkoutAndRebaseBranchForAgent",
      params: { branch, onto: base },
    });
    await gitCommand(target, "refreshGitState").catch(() => null);
    refreshAll();
    onChanged();
    if (outcome) onAiRebase?.(outcome, outcome.targetBranch || base);
  };

  /** The pair's tooltip: both sides, the level, the worktree rule, and the plain push that publishes a clean rebase. */
  const aiCheckoutRebaseTitle = (row: GitBranchRow) =>
    t("git.branchAiCheckoutAndRebaseTitle", {
      branch: row.name,
      current: currentBranchName ?? "HEAD",
      level: t(AI_REBASE_LEVEL_KEYS.short),
      verify: t(AI_REBASE_LEVEL_KEYS.verify),
    });

  const branchMenu = (row: GitBranchRow): GitMenuItem[] => {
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
        // The rebase git cannot finish is finished by a session, so a remote branch
        // is a target here too (the row rebases onto the remote-tracking ref), and a
        // row with no listed last commit is still a ref git can rebase onto.
        id: "ai-rebase",
        label: t("git.branchAiRebaseOnto"),
        title: aiRebaseTitle(row),
        disabled: current || Boolean(busy),
        onSelect: () => void aiRebase(row),
      },
      {
        id: "checkout-rebase",
        label: t("git.branchCheckoutAndRebase"),
        // The row says which branch moves onto which, because the pair is the half that
        // was broken: the base is the branch you are on, read **before** the checkout
        // moves, and `HEAD` after a checkout names the branch just checked out — the
        // no-op rebase this row used to run. The `onto` param is the running row's words;
        // the server resolves the base from its own checkout.
        title: t("git.branchCheckoutAndRebaseTitle", {
          branch: row.name,
          current: currentBranchName ?? "HEAD",
        }),
        disabled: current || row.remote || !row.info.lastCommitHash || Boolean(busy),
        onSelect: () => void act("checkoutAndRebase", { branch: row.name, onto: currentBranchName ?? "HEAD" }),
      },
      {
        // The same pair, and the rebase git cannot finish is finished by a session — in
        // the checkout that holds the branch, which for a worktree branch is that
        // worktree. Local rows only, like the plain pair: a remote row has no branch to
        // check out, and checking one out lands the reader on a detached HEAD.
        id: "ai-checkout-rebase",
        label: t("git.branchAiCheckoutAndRebase"),
        title: aiCheckoutRebaseTitle(row),
        disabled: current || row.remote || !row.info.lastCommitHash || Boolean(busy),
        onSelect: () => void aiCheckoutRebase(row),
      },
      { id: "sep3", label: "", separator: true },
      {
        // `New branch and Push` (2026-07, by request): the row names the whole press, because
        // the press is a pair — a branch cut from this row, then the push that **sets its
        // upstream**. The dialog keeps the switch, so the reader can stop at the branch.
        id: "new-branch",
        label: t("git.branchNewAndPush"),
        title: t("git.branchNewAndPushTitle", { branch: row.name }),
        onSelect: () => setDialog({ kind: "create", from: row.name, push: true }),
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
        // A remote row's Delete is the **remote's** delete. Its name in git's mouth is the short
        // one, so the local command this menu used to run (`git branch -d feature`, asked of an
        // `origin/feature` row) deleted a *local* branch of that name — a ref the reader was not
        // looking at, and the remote branch they meant stayed where it was.
        label: row.remote ? t("git.branchDeleteRemote") : t("git.branchDelete"),
        // A branch a linked checkout holds is deleted **with** that checkout, and the tip says so
        // in the folder's name: the press takes a folder, and a menu row labelled only "Delete"
        // hides the half of the press the reader cannot undo.
        title: !row.remote && worktreeHeld(row.info)
          ? t("git.branchDeleteWorktreeTitle", {
            name: row.info.name,
            folder: worktreeFolderName(row.info.checkedOutWorktreePath ?? ""),
          })
          : undefined,
        danger: true,
        disabled: current || Boolean(busy),
        onSelect: () => void (row.remote
          ? act("deleteRemoteBranch", { remote: remoteName, branch: row.name })
          : worktreeHeld(row.info)
            ? deleteWorktreeBranch(row.info)
            : act("deleteBranch", { branch: row.name, force: false })),
      },
    ];
    if (row.holderPath && onOpenWorktree) {
      // No hint. The row this menu belongs to already carries the branch's name, and the
      // worktree's folder is the same word again in parentheses — a longer label, wider
      // than the menu, that repeated the line above it. The path is in the row's own
      // tooltip and in the switcher's list.
      //
      // The folder row goes directly under it (2026-07, by request): the checkout press above
      // moves the conversation to that worktree **inside the app**, and this one leaves the app
      // alone and asks the file manager for the folder. It is drawn only where a window can
      // actually be raised on this computer (`fileManagerSupport`).
      const folderRows: GitMenuItem[] = fileManager.supported
        ? [{
            id: "open-worktree-folder",
            label: t("git.openWorktreeFolder"),
            // The path is the one thing the label cannot say, and it names the exact folder the
            // press opens — the same sentence the checkout row carries on hover.
            title: row.holderPath,
            onSelect: () => void openWorktreeFolder(row.holderPath!),
          }]
        : [];
      items.splice(3, 0, {
        id: "open-worktree",
        label: t("git.openWorktree"),
        // The path is the one thing the short label cannot say, so it rides on hover.
        title: row.holderPath,
        onSelect: () => onOpenWorktree(row.holderPath!),
      }, ...folderRows);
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

  /**
   * The section's rows, with the folders that are folding wrapped in their box.
   *
   * `flattenBranchTree` paints the tree flat; a fold needs a box, and a group's
   * children are the contiguous run that follows its row — the flatten's own order.
   * Only the **outermost** folding group owns a box: a nested box measured while its
   * ancestor sits at zero height would animate to a height that misses the inner
   * rows, so inside a folding box the nested groups paint plain and the one motion
   * belongs to the outer fold.
   */
  const renderBranchItems = (
    items: BranchListItem[],
    renderItem: (item: BranchListItem, index: number) => React.ReactNode,
  ): React.ReactNode[] => {
    const nodes: React.ReactNode[] = [];
    const foldingAncestor = (prefix: string) =>
      ancestorGroupPrefixes(prefix).some(
        (parent) => groupFold.closing.has(parent) || groupFold.opening.has(parent),
      );
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      nodes.push(renderItem(item, index));
      if (item.type !== "group") continue;
      const prefix = item.group.prefix;
      const closing = groupFold.closing.has(prefix) && groupKeepOpen.has(prefix);
      const opening = groupFold.opening.has(prefix);
      if ((!closing && !opening) || foldingAncestor(prefix)) continue;
      const children: BranchListItem[] = [];
      let next = index + 1;
      while (next < items.length && items[next].depth > item.depth) {
        children.push(items[next]);
        next += 1;
      }
      nodes.push(
        <div
          key={`fold-${prefix}`}
          className="git-group-children"
          data-fold={closing ? "closing" : "opening"}
          // The fold's height is measured and animated here (lib/sidebar-fold-motion.ts):
          // the rows below slide with the content from the first frame, and the closing
          // rows unmount when the height reaches zero, not on a timer.
          ref={(element) => {
            if (!element) return;
            applySidebarFold(element, {
              closed: closing,
              animateOpen: opening,
              onSettled: () => groupFold.settle(prefix),
            });
          }}
        >
          {renderBranchItems(children, renderItem)}
        </div>,
      );
      index = next - 1;
    }
    return nodes;
  };

  return (
    <div
      className={`git-branch-sidebar${bulkMode ? " is-bulk" : ""}`}
      data-git-section="branches"
      data-bulk-running={bulkRunning ? "true" : undefined}
      onKeyDown={(event) => {
        // Escape is the way out of the picking list. The only other press in that list is
        // the check mark that deletes, and a reader who opened it by accident must be able
        // to leave without reaching for a destructive press.
        if (event.key === "Escape" && bulkMode) {
          event.stopPropagation();
          leaveBulkDelete();
        }
      }}
    >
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
          {/* The bulk delete leads the row's presses (2026-08, by request). One plate, two
              faces: the **bin** opens the picking list and presses again to leave it, and while
              git has the batch the plate carries the turned arrow and answers nothing. The
              plate is **not** the delete: a glyph that changed what it was the moment it was
              pressed read as a different control, and 2026-08 moved the batch's own presses to
              the strip under the field, beside the count and the force switch. The bin wears
              the destructive ink (`is-danger`, the task card's Stop rule) while the list is
              closed and lifts to the accent while it is open, because a plate that removes
              things must not read like the `+` beside it. */}
          <GitIconButton
            label={
              bulkRunning
                ? t("git.bulkDeleteRunning", { done: bulkProgress?.done ?? 0, total: bulkProgress?.total ?? 0 })
                : bulkMode
                  ? t("git.bulkDeleteExit")
                  : t("git.bulkDeleteStart")
            }
            title={bulkMode && !bulkRunning ? t("git.bulkDeleteModeTitle") : undefined}
            danger={!bulkMode}
            active={bulkMode}
            disabled={bulkRunning || (!bulkMode && Boolean(busy))}
            onClick={() => {
              if (bulkMode) {
                leaveBulkDelete();
                return;
              }
              setBulkMode(true);
            }}
          >
            {bulkRunning ? <BulkDeleteSpinIcon /> : <TrashIcon />}
          </GitIconButton>
          <GitIconButton
            label={t("git.branchNew")}
            onClick={() => setDialog({ kind: "create", from: (branches.data?.find((branch) => branch.isCurrent)?.name) ?? "HEAD", push: false })}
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

      {/* The picking list's own strip: the switches for what git's own guard refuses (2026-08,
          by request). `git branch -d` refuses a branch with a commit its upstream has never
          seen — the ordinary shape of a finished feature branch — and a batch that only ever
          reports that refusal is a batch that cannot do the work it was opened for. The strip
          opens with **Force** (2026-12, by request): the count that used to lead it sat reading
          "0 selected" at the moment the reader has picked nothing, and the number is on the
          check mark's own label when it matters. */}
      {bulkMode ? (
        <div className="git-bulk-strip">
          <label className="git-check-row git-bulk-switch">
            <GitCheckbox
              label={t("git.bulkDeleteForce")}
              title={t("git.bulkDeleteForceTitle")}
              checked={bulkForce}
              disabled={bulkRunning}
              onChange={(checked) => setBulkForce(checked)}
            />
            <span>{t("git.bulkDeleteForce")}</span>
          </label>
          {/* `Both` after `Force` (2026-12, by request): the second half of the same sentence —
              what the batch deletes, then which halves of a name a box stands for. Its count is
              honest about the coupling: a picked name with a remote row is two of the count. */}
          <label className="git-check-row git-bulk-switch">
            <GitCheckbox
              label={t("git.bulkDeleteBoth")}
              title={t("git.bulkDeleteBothTitle")}
              checked={bulkBoth}
              disabled={bulkRunning}
              onChange={(checked) => setBulkBoth(checked)}
            />
            <span>{t("git.bulkDeleteBoth")}</span>
          </label>
          {/* The two presses that end the picking list, after the switches (2026-08, by request).
              The strip is where the reader's eye already is — the switches they just set — so the
              answer sits beside them: the check mark runs the batch, the cross leaves the list with
              nothing deleted. The
              cross is Escape made visible: the keyboard's way out was the only way out, and a
              reader who opened the bin by accident had to read a tooltip to find it. Both take
              the header plate's own guards — the check mark cannot fire on an empty plan, and
              while git has the batch neither press answers, because a cross mid-batch would
              clear the progress the run is still writing. */}
          <GitIconButton
            label={bulkPlan.length > 0
              ? t("git.bulkDeleteConfirm", { count: bulkPlan.length })
              : t("git.bulkDeleteNone")}
            danger
            disabled={bulkRunning || bulkPlan.length === 0}
            onClick={() => void runBulkDelete()}
          >
            <CheckIcon />
          </GitIconButton>
          <GitIconButton
            label={t("git.bulkDeleteCancel")}
            disabled={bulkRunning}
            onClick={leaveBulkDelete}
          >
            <CrossIcon />
          </GitIconButton>
        </div>
      ) : null}

      {/* A read git refused is not a line in the tree: it rides the panel's foot row with the
          warning triangle and the read-again press (`useGitReadStatusNotice`, 2026-12, by request). */}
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
      {/* A press git refused (`fatal: 'wt/x' is already used by worktree at '…'`) is not printed
          under the rows it was pressed on: `useGitMutation` reports it to the panel's foot row —
          the triangle, git's news on one line, the whole answer in the tip, the press that clears
          it (2026-12, by request). The branch column keeps showing branches. */}
      {/* A reveal that found no row, and the folder press's own sentence, no longer print a
          line here: both ride the panel's bottom status row with the warning triangle
          (`useGitStatusNotice` above, 2026-12, by request). */}
      {/* The batch's one refusal, in git's words, under the rows it is about. The status row
          counts (`Deleted 4 branches, 1 refused`); this is the sentence that names it. */}
      {/* The refusal is not printed here. It goes up to the panel's bottom status row, with
          the warning glyph, for six seconds — the tree's rule is that it paints no status row
          of its own, and the reader's eye is on the rows that did not go. */}

      <div className="git-tree-scroll" ref={treeScrollRef} role="tree" aria-label={t("git.branchesTitle")}>
        <TreeSection
          title={t("git.sectionLocal")}
          count={localRows.length}
          collapsedState={Boolean(sectionCollapsed.local)}
          onToggleSection={() => setSectionCollapsed((current) => ({ ...current, local: !current.local }))}
          closing={sectionFold.closing.has("local")}
          animateOpen={sectionFold.opening.has("local")}
          onSettled={() => sectionFold.settle("local")}
        >
          {renderBranchItems(localItems, (item, index) =>
            item.type === "group" ? (
              <GroupRow
                key={`g-${item.group.prefix}`}
                item={item}
                containsCurrent={currentGroupPrefixes.has(item.group.prefix)}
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
                busy={Boolean(busy) || bulkRunning}
                worktreePaths={worktreePaths}
                bulkMode={bulkMode}
                bulkChecked={bulkChecked.has(bulkBranchKey(item.row.name))}
                bulkSelectable={bulkBranchSelectable((item.row as GitBranchRow).info)}
                bulkSkipTitle={bulkSkipTitle((item.row as GitBranchRow).info)}
                bulkPickLabel={item.row.name}
                onToggleBulk={(checked) => toggleBulk(bulkBranchKey(item.row.name), checked)}
                onOpen={() => onSelect(identity(item.row as GitBranchRow, (item.row as GitBranchRow).info.fullRef))}
                onFavorite={() => toggleFavorite("local", item.row.name)}
                onMenu={(anchor, point) => open(anchor, branchMenu(item.row as GitBranchRow), point)}
              />
            ),
          )}
        </TreeSection>

        <TreeSection
          title={t("git.sectionRemote")}
          count={remoteRows.length}
          collapsedState={Boolean(sectionCollapsed.remote)}
          onToggleSection={() => setSectionCollapsed((current) => ({ ...current, remote: !current.remote }))}
          closing={sectionFold.closing.has("remote")}
          animateOpen={sectionFold.opening.has("remote")}
          onSettled={() => sectionFold.settle("remote")}
        >
          {renderBranchItems(remoteItems, (item, index) =>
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
                busy={Boolean(busy) || bulkRunning}
                worktreePaths={worktreePaths}
                // A remote row is in the batch, and its box deletes the branch **on the
                // remote** (`deleteRemoteBranch`, the pair the row's own ref names). Not the
                // local `deleteBranch` of the short name, which is what the row's menu used to
                // ask and what would have deleted a local branch the reader never picked.
                bulkMode={bulkMode}
                bulkChecked={bulkChecked.has(bulkRemoteKey(branchRemoteName((item.row as GitBranchRow).info), item.row.name))}
                bulkSelectable
                bulkSkipTitle=""
                bulkPickLabel={`${branchRemoteName((item.row as GitBranchRow).info)}/${item.row.name}`}
                onToggleBulk={(checked) => toggleBulk(bulkRemoteKey(branchRemoteName((item.row as GitBranchRow).info), item.row.name), checked)}
                onOpen={() => onSelect(identity(item.row as GitBranchRow, (item.row as GitBranchRow).info.fullRef))}
                onFavorite={() => toggleFavorite("remote", item.row.name)}
                onMenu={(anchor, point) => open(anchor, branchMenu(item.row as GitBranchRow), point)}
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
            closing={sectionFold.closing.has("tags")}
            animateOpen={sectionFold.opening.has("tags")}
            onSettled={() => sectionFold.settle("tags")}
          >
            {filteredTags.map((tag) => (
              <div
                key={tag.fullRef}
                data-branch-row-key={branchPanelRowKey("tag", tag.name)}
                className={`git-branch-row is-tag${selected?.type === "tag" && selected.name === tag.name ? " is-selected" : ""}${located?.type === "tag" && located.name === tag.name ? " is-located" : ""}${bulkMode ? " is-bulk" : ""}${bulkMode && bulkChecked.has(bulkTagKey(tag.name)) ? " is-checked" : ""}`}
                role="treeitem"
                aria-selected={selected?.type === "tag" && selected.name === tag.name}
                tabIndex={0}
                onClick={() => {
                  // In the picking list a row is a box, not the log's filter: the press picks,
                  // and a list that also moved the log under the reader's hand is two news.
                  if (bulkMode) {
                    toggleBulk(bulkTagKey(tag.name), !bulkChecked.has(bulkTagKey(tag.name)));
                    return;
                  }
                  onSelect({ type: "tag", name: tag.name, fullRef: tag.fullRef });
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  if (bulkMode) {
                    toggleBulk(bulkTagKey(tag.name), !bulkChecked.has(bulkTagKey(tag.name)));
                    return;
                  }
                  onSelect({ type: "tag", name: tag.name, fullRef: tag.fullRef });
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
                {bulkMode ? (
                  <span className="git-bulk-check">
                    <GitCheckbox
                      label={t("git.bulkDeletePick", { name: tag.name })}
                      checked={bulkChecked.has(bulkTagKey(tag.name))}
                      disabled={bulkRunning}
                      onChange={(checked) => toggleBulk(bulkTagKey(tag.name), checked)}
                    />
                  </span>
                ) : null}
                <span className="git-branch-mark"><TagIcon /></span>
                <span className="sidebar-project-context-menu-branch-name">{tag.name}</span>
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

      {/* The menu is a body-level popover: its box (220px+) is wider than this
          column, and as a DOM child of the sidebar it grew the tree's scroll width
          to the menu's right edge — the open animation's `focus()` then auto-scrolled
          the tree, the anchor moved, and the menu's own scroll rule closed it (the
          right-click on a branch row opened nothing). `anchorTo` returns viewport
          coordinates, which is exactly what a body-anchored absolute box wants, and
          with no scrollable ancestor the focus can no longer move the anchor.
          Same shape as the repository menu's portal (GitPanel.tsx). A body-anchored menu is a
          sibling of the panel columns, so it wears the page's popover layer: on the in-panel 70 it
          painted under the panel that opened it (the branch row's ⋮ opened nothing). */}
      {menu && typeof document !== "undefined"
        ? createPortal(<GitMenu menu={menu} onDone={close} layer="page" />, document.body)
        : null}

      {dialog ? (
        <GitDialog
          title={dialog.kind === "rename" ? t("git.branchRename") : dialog.kind === "tag" ? t("git.tagNew") : dialog.push ? t("git.branchNewAndPush") : t("git.branchNew")}
          onClose={() => setDialog(null)}
          width={420}
        >
          <BranchDialog
            dialog={dialog}
            onCancel={() => setDialog(null)}
            onSubmit={async (values) => {
              if (dialog.kind === "create") {
                // The pair is **one** command on the server, so the branch and its push share
                // one running line and one refresh; two `act` calls would re-read the panel
                // between them and show a branch that is not yet on the remote as the news.
                if (values.push) {
                  await act("createBranchAndPush", { name: values.name, startPoint: dialog.from, checkout: values.checkout });
                } else {
                  await act("createBranch", { name: values.name, startPoint: dialog.from, checkout: values.checkout });
                }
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
  closing,
  animateOpen,
  onSettled,
  onToggleSection,
  children,
}: {
  title: string;
  count: number;
  collapsedState: boolean;
  /** The section collapsed this render and is still mounted, shrinking to zero height. */
  closing: boolean;
  /** The section opened by the reader's press — the only opening that plays. */
  animateOpen: boolean;
  /** The closing box's height reached zero: its rows may go. */
  onSettled: () => void;
  onToggleSection: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className={`git-tree-section${collapsedState ? " is-collapsed" : ""}`}>
      <button type="button" className="git-tree-section-header" onClick={onToggleSection} aria-expanded={!collapsedState}>
        <span className={`sidebar-project-context-menu-branch-chevron${collapsedState ? " is-collapsed" : ""}`}>
          <ChevronIcon />
        </span>
        <span className="git-tree-section-title">{title}</span>
        <span className="git-tree-section-count">{count}</span>
      </button>
      {!collapsedState || closing ? (
        <div
          className="git-tree-section-body"
          data-fold={collapsedState ? "closing" : "opening"}
          // The section's fold, animated like the session sidebar's projects
          // (lib/sidebar-fold-motion.ts): the height is measured and set in pixels, the
          // rows below slide with the content from the first frame, and the closing rows
          // unmount when the height reaches zero, not on a timer.
          ref={(element) => {
            if (!element) return;
            applySidebarFold(element, { closed: collapsedState, animateOpen, onSettled });
          }}
        >
          {children}
        </div>
      ) : null}
    </div>
  );
}

function GroupRow({
  item,
  containsCurrent = false,
  onToggle,
}: {
  item: Extract<ReturnType<typeof flattenBranchTree>[number], { type: "group" }>;
  /** The checkout stands on a branch inside this folder (every level of its chain). */
  containsCurrent?: boolean;
  onToggle: () => void;
}) {
  return (
    <div
      className={`git-branch-row is-group${containsCurrent ? " is-current-group" : ""}`}
      role="treeitem"
      aria-expanded={!item.collapsed}
      aria-selected={false}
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
      <span className={`sidebar-project-context-menu-branch-chevron${item.collapsed ? " is-collapsed" : ""}`}>
        <ChevronIcon />
      </span>
      <span className="git-folder-mark"><FolderIcon /></span>
      <span className="sidebar-project-context-menu-branch-name">{item.label}</span>
      {/* The count belongs to the folder, so it wears the folder's name as its suffix:
          the number sat in the panel's far right column, 300px from the name that owns
          it, and the reader's eye had to cross the row to find which folder said "29". */}
      <span className="git-tree-section-count">{item.count}</span>
      {/* The folder the current checkout stands in carries the current branch's dot. */}
      {containsCurrent ? <span className="git-branch-current-mark" aria-hidden="true">•</span> : null}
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
  bulkMode,
  bulkChecked,
  bulkSelectable,
  bulkSkipTitle,
  bulkPickLabel,
  onToggleBulk,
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
  /** The bulk delete's picking list is open, so the row carries a box in front of its icon. */
  bulkMode: boolean;
  bulkChecked: boolean;
  /** Whether this row's box answers (the current branch and a branch the **main** checkout holds say no; a linked worktree's branch says yes and takes its checkout with it). */
  bulkSelectable: boolean;
  /** Why the box cannot answer, in the reader's words; empty when it can. */
  bulkSkipTitle: string;
  /** The name the box speaks: a remote row names the pair (`origin/feature`), a local row its own. */
  bulkPickLabel: string;
  onToggleBulk?: (checked: boolean) => void;
  onOpen: () => void;
  onFavorite: () => void;
  onMenu: (anchor: Element, point?: GitMenuPoint) => void;
}) {
  const { t } = useI18n();
  const info = row.info;
  const inOtherWorktree = Boolean(info.checkedOutWorktreePath);
  const pickThisRow = () => onToggleBulk?.(!bulkChecked);
  /**
   * What the box's tip promises. A plain branch names its own deletion; a branch a linked
   * checkout holds names the pair, because picking it removes that checkout too and a tip
   * that promised only the branch would hide the half of the press that takes a folder.
   */
  const bulkPickTitle = inOtherWorktree
    ? t("git.bulkDeletePickWorktree", { name: bulkPickLabel, folder: worktreeFolderName(info.checkedOutWorktreePath ?? "") })
    : t("git.bulkDeletePick", { name: bulkPickLabel });
  return (
    <div
      className={`git-branch-row sidebar-project-context-menu-branch${selected ? " is-selected" : ""}${located ? " is-located" : ""}${info.isCurrent ? " is-current" : ""}${bulkMode ? " is-bulk" : ""}${bulkMode && bulkChecked ? " is-checked" : ""}${bulkMode && !bulkSelectable ? " is-unselectable" : ""}`}
      data-branch-row-key={rowKey}
      role="treeitem"
      aria-selected={selected}
      tabIndex={0}
      style={{ paddingLeft: 8 + depth * 14 }}
      title={bulkMode && !bulkSelectable && bulkSkipTitle ? bulkSkipTitle : info.upstream ? `${info.name} → ${info.upstream}` : info.name}
      onClick={() => {
        if (bulkMode && bulkSelectable) {
          pickThisRow();
          return;
        }
        onOpen();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter") return;
        if (bulkMode && bulkSelectable) {
          pickThisRow();
          return;
        }
        onOpen();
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
      {bulkMode ? (
        <span className="git-bulk-check">
          <GitCheckbox
            label={bulkSelectable ? bulkPickTitle : bulkSkipTitle}
            checked={bulkChecked}
            disabled={!bulkSelectable || busy}
            title={bulkSelectable ? bulkPickTitle : bulkSkipTitle}
            onChange={(checked) => {
              if (!bulkSelectable) return;
              onToggleBulk?.(checked);
            }}
          />
        </span>
      ) : null}
      <span className="sidebar-project-context-menu-branch-mark">
        {info.isCurrent ? <BranchIcon /> : inOtherWorktree ? <WorktreeIcon /> : <BranchIcon />}
      </span>
      <span className="sidebar-project-context-menu-branch-name">{label}</span>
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
  dialog: { kind: "create"; from: string; push: boolean } | { kind: "rename"; name: string } | { kind: "tag"; from: string };
  onSubmit: (values: { name: string; checkout: boolean; push: boolean; message: string }) => void;
  onCancel: () => void;
  busy: boolean;
}) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [checkout, setCheckout] = useState(dialog.kind === "create");
  // The row menu opens the box with the push already on (it is the row the reader pressed);
  // the panel's `+` opens it with the push off. Either way it stays a switch, so the press that
  // says "and Push" can be stopped at the branch without closing the box.
  const [push, setPush] = useState(dialog.kind === "create" && dialog.push);
  const [message, setMessage] = useState("");
  const valid = name.trim().length > 0 && !name.trim().startsWith("-") && !/\s/.test(name.trim());
  return (
    <form
      className="git-dialog-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid && !busy) onSubmit({ name: name.trim(), checkout, push, message });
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
      {dialog.kind === "create" ? (
        <label className="git-check-row">
          <GitCheckbox label={t("git.branchPushAfter")} checked={push} onChange={setPush} />
          <span>{t("git.branchPushAfter")}</span>
        </label>
      ) : null}
      {dialog.kind === "tag" ? (
        <GitTextInput label={t("git.tagMessage")} value={message} onChange={setMessage} />
      ) : null}
      <div className="git-dialog-actions">
        <button type="button" className="git-inline-button" onClick={onCancel}>{t("git.cancel")}</button>
        <button type="submit" className="git-inline-button is-primary" disabled={!valid || busy}>
          {dialog.kind === "rename" ? t("git.branchRename") : dialog.kind === "tag" ? t("git.tagNew") : push ? t("git.branchNewAndPush") : t("git.branchNew")}
        </button>
      </div>
    </form>
  );
}

/**
 * The fold's chevron: painted pointing down, turned right by the parent span's
 * `is-collapsed` (`.sidebar-project-context-menu-branch-chevron`). One path, and the
 * rotation carries the animation — swapping the path swapped the glyph in one frame
 * and left the fold itself without motion.
 */
function ChevronIcon() {
  return (
    <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
      <path d="M2 4.5 L6 8.5 L10 4.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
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

/* The bulk delete's two faces on the plate, in the row's own 13px glyph box (the `+`'s and
   the fold's): the bin is the press that opens the picking list (and leaves it), and the
   turned arrow is the batch git has in hand. The check mark that deletes lives in the strip
   under the field, not on the plate. Named
   `BulkDeleteSpinIcon`, and not after the panel's shared refresh glyph: the branches
   header carries **no** read-again button of its own (`panel-reports-2.test.mjs`), and a
   glyph that spins here is the delete's progress, not a way to fetch. */
function TrashIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path
        d="M3.2 4.5h9.6M6.3 3.1h3.4M4.6 4.5l.5 7.9c0 .5.4.9.9.9h4c.5 0 .9-.4.9-.9l.5-7.9M6.7 6.5v5.1M9.3 6.5v5.1"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path d="M3.1 8.4l3.1 3.1L12.9 4.8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/* The picking list's way out: the cross beside the check mark that deletes. Drawn as the
   closing glyph of a task, not the search field's clear — the press closes the list and
   drops the picks. */
function CrossIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

/* The bulk delete's refusal is a sentence in the panel's status row, and its glyph is the
   shared `GitWarningIcon`; the tree keeps no glyph of its own for it. */

function BulkDeleteSpinIcon() {
  return (
    <span className="git-panel-spin" aria-hidden="true">
      <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
        <path d="M13 8a5 5 0 1 1-1.6-3.7M13 2.6V5.4H10.2" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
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
