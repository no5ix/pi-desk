"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { IdeaShelfEntry, ShelveEntry, WorkingTreeFile } from "@/lib/git/types";
import { gitCommand, useGitMutation, useGitQuery, useGitReadStatusNotice, type GitTarget } from "../git-api";
import {
  GitCheckbox,
  GitCommitIcon,
  GitDialog,
  GitIdeaShelfIcon,
  GitIconButton,
  GitMenu,
  GitRefreshIcon,
  GitRowMenuButton,
  GitShelfIcon,
  GitState,
  GitTabs,
  GitTextInput,
  GitTrashIcon,
  GitUnshelveIcon,
  formatCommitTime,
  formatFullTime,
  statusLetter,
  useGitMenu,
  type GitMenuItem,
} from "../git-ui";

/**
 * The commit workflow — Branchshift's Commit panel, with its Shelf (git stash)
 * and Idea Shelf (`.idea/shelf`) tabs.
 *
 * The rows are the working tree as git sees it (`getWorkingTreeChanges`), split
 * into Staged / Changes / Unversioned / Conflicted, each with a checkbox.
 *
 * The page mounts on its tab, so opening the tab reads the working tree again: the rows
 * the panel already has paint the page, and git's answer replaces them. No timer (the
 * panel owns none) — the read is the mount, the watcher's burst, and the toolbar's
 * reload. The panel also hands the page a `reloadToken` (2026-12, by request): a manual
 * switch into the Commit tab bumps it, so the switch is answered the way the page's
 * `Read Again` press is — the working tree is read again — and the same bump re-reads
 * the panel's rows (the page's first paint) and the shell's changed-file badge.
 *
 * The checkbox is a **selection and nothing else** — ticking a row ticks a row. It runs
 * no `git add` and no `git restore --staged`, so ticking five files to read their diffs,
 * or ticking them and changing one's mind, leaves the index exactly as the reader left
 * it. Moving the index is an explicit press: Stage All / Unstage All in the toolbar, or
 * Stage / Unstage in a row's menu. The commit is what touches the repository: `commitChanges`
 * and `commitAndPush` are handed the ticked selection and Branchshift's `IndexTransaction`
 * prepares the index around the commit and restores it after, so a partial commit never
 * leaves the index in a state the user did not ask for.
 */

type PanelTab = "commit" | "shelf" | "idea";

/** The directory half of a working-tree path, trailing slash kept; "" at the root. */
function dirOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index < 0 ? "" : path.slice(0, index + 1);
}

interface Props {
  target: GitTarget;
  refreshToken: number;
  /**
   * The panel's commit-surface read token: bumped when the reader manually switches
   * into the Commit tab (2026-12, by request). The page folds it into the working
   * tree's read deps, so the switch is the toolbar's `Read Again` press answered
   * without the press; the page's mount already reads, and the token lands with it.
   */
  reloadToken: number;
  currentBranch: string | null;
  /**
   * The working tree the panel has already read, as this tab's **first paint**.
   *
   * The panel reads the working tree for the shell's changed-file badge; the Commit tab
   * reads the same command for its rows. The tab paints the panel's answer so the page
   * never flashes empty, and reads the repository for itself on every mount
   * (`seedPaintOnly`) — the page is mounted only while its tab is open, so switching to
   * Commit is the reader asking to see the working tree, and the list they get is what
   * git says now, not what it said when the panel was opened (2026-08, by request).
   * The branch tree's seed rule is the one that *takes* the answer and stays quiet; a
   * refresh is a real read there.
   */
  changesSeed?: WorkingTreeFile[] | null;
  onChanged: () => void;
  onOpenFile: (filePath: string) => void;
  onOpenFileDiff: (options: { label: string; filePath: string; staged: boolean }) => void;
}

/** The Recent fold's own length, from `.git-recent-fold`'s `grid-template-rows` transition
 *  in `app/native-theme.css`: the list unmounts exactly this long after it closes, so the
 *  collapse is the animation and not a jump. Keep the two numbers together. */
const RECENT_FOLD_MS = 220;

export function CommitPanel({
  target,
  refreshToken,
  reloadToken,
  currentBranch,
  changesSeed,
  onChanged,
  onOpenFile,
  onOpenFileDiff,
}: Props) {
  const { t } = useI18n();
  const [tab, setTab] = useState<PanelTab>("commit");
  return (
    <div className="git-commit-panel">
      <div className="git-panel-section-header">
        <GitTabs
          value={tab}
          onChange={setTab}
          ariaLabel={t("git.commitTitle")}
          items={[
            { id: "commit", label: t("git.tabCommit"), icon: <GitCommitIcon /> },
            { id: "shelf", label: t("git.tabShelf"), icon: <GitShelfIcon /> },
            { id: "idea", label: t("git.tabIdeaShelf"), icon: <GitIdeaShelfIcon /> },
          ]}
        />
      </div>
      {tab === "commit" ? (
        <CommitTab
          target={target}
          refreshToken={refreshToken}
          reloadToken={reloadToken}
          currentBranch={currentBranch}
          changesSeed={changesSeed}
          onChanged={onChanged}
          onOpenFile={onOpenFile}
          onOpenFileDiff={onOpenFileDiff}
        />
      ) : tab === "shelf" ? (
        <ShelfTab target={target} refreshToken={refreshToken} onChanged={onChanged} />
      ) : (
        <IdeaShelfTab target={target} refreshToken={refreshToken} onChanged={onChanged} />
      )}
    </div>
  );
}

// ── Commit ─────────────────────────────────────────────────────────

interface Selection {
  path: string;
  oldPath?: string;
  staged: boolean;
  status: WorkingTreeFile["status"];
}

function CommitTab({
  target,
  refreshToken,
  reloadToken,
  currentBranch,
  changesSeed,
  onChanged,
  onOpenFile,
  onOpenFileDiff,
}: Omit<Props, "tab">) {
  const { t } = useI18n();
  const { menu, open, close } = useGitMenu();
  // A press git refused is reported to the panel's foot row by the hook that ran it (2026-12, by
  // request), so this page destructures no `error` and prints no failure line over its file rows.
  const { run, busy } = useGitMutation(target);
  // The panel's read paints the rows; the read runs on every mount of this page, so the
  // tab switch that opens it is a real read of the working tree, and the panel's
  // `reloadToken` bump on that switch keeps this read and the panel's paint in step
  // (2026-12, by request: the switch answers like the `Read Again` press below).
  const changes = useGitQuery<WorkingTreeFile[]>(target, "getWorkingTreeChanges", {}, { deps: [refreshToken, reloadToken], seed: changesSeed, seedPaintOnly: true });
  /** The working tree git would not read is said in the panel's foot row, with the warning
   *  triangle, git's whole answer in the tip, and the press that asks for the read again. */
  useGitReadStatusNotice("commit-changes", changes.error, changes.reload);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState("");
  const [amend, setAmend] = useState(false);
  const [amendMessage, setAmendMessage] = useState<string | null>(null);
  const [showRecent, setShowRecent] = useState(false);
  // The fold's two states, as the Task Progress card keeps them: `recentMounted` keeps the
  // list in the tree while it closes, `recentOpen` is the class the grid transition reads.
  // Unmounting on the toggle made the panel jump shut; mounting it on the toggle made it
  // pop open at whatever height the still-empty list had, then grow again when the read
  // landed — the jitter. The list is also prefetched on mount (below), so the open
  // animates once, against the final rows.
  const [recentMounted, setRecentMounted] = useState(false);
  const [recentOpen, setRecentOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const messageRef = useRef<HTMLTextAreaElement | null>(null);

  // Prefetch the recent messages when the Commit tab mounts, so the Recent press only
  // folds the list open — the same reason the working-tree read runs on mount. A press
  // that fetched on click opened on the empty state and re-grew when git answered.
  // This goes through `useGitQuery`, not a hand-rolled effect: its request counter
  // survives the effect's re-run (StrictMode, a hidden view coming back) where a
  // `cancelled` flag plus a "already fetched this target" guard dropped the only
  // fetch and left the panel on "no recent messages" forever. The same refresh
  // bumps that re-read the working tree re-read these, so a commit made here
  // shows up in the list the next time it opens.
  const recentQuery = useGitQuery<string[]>(target, "getRecentCommitMessages", { count: 20 }, { deps: [refreshToken, reloadToken] });
  const recent = recentQuery.data ?? [];

  useEffect(() => {
    if (showRecent) {
      if (!recentMounted) {
        setRecentMounted(true);
        const openFrame = requestAnimationFrame(() => setRecentOpen(true));
        return () => cancelAnimationFrame(openFrame);
      }
      setRecentOpen(true);
      return;
    }
    setRecentOpen(false);
    if (!recentMounted) return;
    // The delay exists so the collapse is seen. A reduced-motion reader gets no
    // transition at all, so the list leaves at once rather than sitting closed.
    const fold = setTimeout(
      () => setRecentMounted(false),
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        && window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : RECENT_FOLD_MS,
    );
    return () => clearTimeout(fold);
  }, [showRecent, recentMounted]);

  const files = useMemo(() => changes.data ?? [], [changes.data]);
  const groups = useMemo(() => {
    const staged = files.filter((file) => file.staged);
    const conflicted = files.filter((file) => file.status === "conflicted");
    const changesGroup = files.filter((file) => !file.staged && file.status !== "untracked" && file.status !== "conflicted");
    const untracked = files.filter((file) => !file.staged && file.status === "untracked");
    return { staged, conflicted, changes: changesGroup, untracked };
  }, [files]);

  // A refresh keeps the ticked files that are still there.
  useEffect(() => {
    setChecked((current) => {
      const alive = new Set(files.map((file) => file.path));
      const next = new Set([...current].filter((path) => alive.has(path)));
      return next.size === current.size ? current : next;
    });
  }, [files]);

  useEffect(() => {
    if (!amend) return;
    if (amendMessage !== null) {
      setMessage(amendMessage);
      return;
    }
    void gitCommand<string>(target, "getAmendMessage").then((value) => {
      setAmendMessage(value);
      if (value) setMessage(value);
    }).catch(() => setAmendMessage(""));
  }, [amend, amendMessage, target]);

  /* One press, one git command, then the re-read. The operation is **named in the
   * panel's status row by the hook that runs it** (`useGitMutation` and
   * `lib/git/operation-labels.ts`): the tab has no words of its own to hand up, so a
   * press cannot be invisible and cannot name the running work with its menu label. */
  const act = async (command: string, params: Record<string, unknown> = {}) => {
    const result = await run(command, params);
    if (result === null) return;
    setChecked(new Set());
    if (command === "commitChanges" || command === "commitAndPush" || command === "amendCommit") {
      setMessage("");
      setAmend(false);
      setAmendMessage(null);
    }
    await gitCommand(target, "refreshGitState").catch(() => null);
    onChanged();
    changes.reload();
  };

  const selections = (): Selection[] =>
    files
      .filter((file) => checked.has(file.path))
      .map((file) => ({ path: file.path, oldPath: file.oldPath, staged: file.staged, status: file.status }));

  const commit = (andPush: boolean) => {
    const text = message.trim();
    if (!text) {
      messageRef.current?.focus();
      return;
    }
    const picked = selections();
    if (amend) {
      void act("amendCommit", { message: text });
      return;
    }
    void act(andPush ? "commitAndPush" : "commitChanges", {
      message: text,
      amend: false,
      selections: picked.length ? picked : files.map((file) => ({ path: file.path, oldPath: file.oldPath, staged: file.staged, status: file.status })),
    });
  };

  const toggle = (path: string, value: boolean) => {
    // Picking a row for the commit. Nothing runs against git: the reader selects files to
    // commit, and the index is theirs until they press Stage / Unstage (the toolbar, the
    // row's menu). A checkbox that staged was a press that rewrote the repository state
    // the reader was reading.
    setChecked((current) => {
      const next = new Set(current);
      if (value) next.add(path);
      else next.delete(path);
      return next;
    });
  };

  const groupChecked = (list: WorkingTreeFile[]) =>
    list.length > 0 && list.every((file) => checked.has(file.path));
  const groupSome = (list: WorkingTreeFile[]) => list.some((file) => checked.has(file.path));

  const toggleGroup = (list: WorkingTreeFile[], value: boolean) => {
    // A group's checkbox selects that group, the same rule as one row: the header of
    // "Untracked Files" picking its rows must neither stage the group ("all" staged the
    // *whole* working tree, the other groups included) nor unstage anything.
    setChecked((current) => {
      const next = new Set(current);
      for (const file of list) {
        if (value) next.add(file.path);
        else next.delete(file.path);
      }
      return next;
    });
  };

  const fileMenu = (file: WorkingTreeFile): GitMenuItem[] => {
    const list = [
      {
        id: "open",
        label: t("git.openFile"),
        onSelect: () => onOpenFile(file.path),
      },
      {
        id: "diff",
        label: t("git.fileDiff"),
        onSelect: () => onOpenFileDiff({ label: file.path, filePath: file.path, staged: file.staged }),
      },
      { id: "sep0", label: "", separator: true },
      {
        id: "stage",
        label: t("git.stage"),
        disabled: file.staged || Boolean(busy),
        onSelect: () => void act("stageFile", { filePath: file.path }),
      },
      {
        id: "unstage",
        label: t("git.unstage"),
        disabled: !file.staged || Boolean(busy),
        onSelect: () => void act("unstageFile", { filePath: file.path }),
      },
      { id: "sep1", label: "", separator: true },
      {
        id: "shelve",
        label: t("git.shelve"),
        disabled: Boolean(busy),
        onSelect: () => {
          const text = message.trim() || `${t("git.shelve")}: ${file.path}`;
          void act("shelveChanges", { message: text, filePaths: [file.path] });
        },
      },
      {
        id: "rollback",
        label: t("git.rollback"),
        danger: true,
        disabled: Boolean(busy) || file.status === "untracked" || file.staged,
        onSelect: () => void act("rollbackFile", { filePath: file.path }),
      },
      {
        id: "delete",
        label: t("git.deleteUntracked"),
        danger: true,
        disabled: Boolean(busy) || file.status !== "untracked",
        onSelect: () => void act("deleteFiles", { filePaths: [file.path] }),
      },
      { id: "sep2", label: "", separator: true },
      {
        id: "copy",
        label: t("git.copyPath"),
        onSelect: () => void navigator.clipboard?.writeText(file.path).catch(() => {}),
      },
    ];
    return list;
  };

  const picked = selections();
  const canCommit = Boolean(message.trim()) && !busy && (!amend || files.length >= 0);
  // Every group that has files stands collapsed: the toolbar's one collapse/expand press
  // reads its glyph and its tip from this, so it answers in both directions.
  const allCollapsed = (["staged", "conflicted", "changes", "untracked"] as const)
    .filter((key) => groups[key].length > 0)
    .every((key) => collapsed.has(key));

  return (
    <div className="git-commit-tab">
      <div className="git-commit-toolbar">
        <GitIconButton label={t("gitPanel.reload")} onClick={changes.reload} disabled={changes.loading}>
          <GitRefreshIcon />
        </GitIconButton>
        <GitIconButton
          label={t("git.rollbackSelected")}
          onClick={() => {
            // Untracked files roll back by deletion: git-service's rollbackFile
            // unlinks a file that is not in HEAD, so the selection needs no filter here.
            const paths = picked.filter((entry) => !entry.staged).map((entry) => entry.path);
            if (!paths.length) return;
            void act("rollbackFiles", { filePaths: paths });
          }}
          disabled={Boolean(busy) || picked.length === 0}
        >
          <RollbackIcon />
        </GitIconButton>
        <GitIconButton
          label={t("git.shelve")}
          onClick={() => {
            const text = message.trim() || `${t("git.shelve")}: ${currentBranch ?? "changes"}`;
            void act("shelveChanges", {
              message: text,
              filePaths: picked.length ? picked.map((entry) => entry.path) : undefined,
            });
          }}
          disabled={Boolean(busy) || files.length === 0}
        >
          <GitShelfIcon />
        </GitIconButton>
        <GitIconButton
          label={t("git.stageAll")}
          onClick={() => void act("stageAll")}
          disabled={Boolean(busy) || files.filter((file) => !file.staged).length === 0}
        >
          <StageAllIcon />
        </GitIconButton>
        <GitIconButton
          label={t("git.unstageAll")}
          onClick={() => void act("unstageAll")}
          disabled={Boolean(busy) || groups.staged.length === 0}
        >
          <UnstageAllIcon />
        </GitIconButton>
        {/* One press for the groups: every group collapsed reads as expand, anything
            standing reads as collapse, so the glyph and the tip answer the state. */}
        <GitIconButton
          label={t(allCollapsed ? "git.expandAll" : "git.collapseAll")}
          onClick={() => setCollapsed(allCollapsed ? new Set() : new Set(["staged", "changes", "untracked", "conflicted"]))}
        >
          <ExpandIcon collapsed={allCollapsed} />
        </GitIconButton>
      </div>

      {/* A refused press and a failed read are in the panel's foot row now, behind the warning
          glyph — this page keeps no failure line of its own (2026-12, by request). */}

      <div className="git-change-list" role="tree" aria-label={t("git.changesTitle")}>
        {changes.loading && !changes.data ? <GitState kind="loading" text={t("git.changesLoading")} /> : null}
        {!changes.loading && files.length === 0 ? <GitState kind="empty" text={t("git.changesEmpty")} /> : null}

        {([
          ["staged", t("git.groupStaged"), groups.staged],
          ["conflicted", t("git.groupConflicted"), groups.conflicted],
          ["changes", t("git.groupChanges"), groups.changes],
          ["untracked", t("git.groupUntracked"), groups.untracked],
        ] as Array<[string, string, WorkingTreeFile[]]>).map(([key, label, list]) => {
          if (!list.length) return null;
          const isCollapsed = collapsed.has(key);
          return (
            <div key={key} className={`git-change-group${isCollapsed ? " is-collapsed" : ""}`}>
              <div className="git-change-group-header" data-group={key}>
                <GitCheckbox
                  label={`${label}: ${t("git.selectAll", { count: list.length })}`}
                  checked={groupChecked(list)}
                  indeterminate={!groupChecked(list) && groupSome(list)}
                  onChange={(value) => toggleGroup(list, value)}
                />
                <button
                  type="button"
                  className="git-change-group-title"
                  onClick={() => setCollapsed((current) => {
                    const next = new Set(current);
                    if (next.has(key)) next.delete(key);
                    else next.add(key);
                    return next;
                  })}
                  aria-expanded={!isCollapsed}
                >
                  <span className="git-change-group-label">{label}</span>
                  <span className="git-change-group-count">{t("git.fileCount", { count: list.length })}</span>
                </button>
              </div>
              {isCollapsed ? null : list.map((file) => {
                const letter = statusLetter(file.status);
                const dir = dirOf(file.path);
                return (
                  <div
                    key={`${file.staged ? "s" : "w"}:${file.path}`}
                    className="git-change-row"
                    role="treeitem"
                    aria-selected={false}
                    tabIndex={0}
                    onDoubleClick={() => onOpenFileDiff({ label: file.path, filePath: file.path, staged: file.staged })}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      open(event.currentTarget, fileMenu(file));
                    }}
                  >
                    <GitCheckbox
                      label={`${file.path} — ${label}`}
                      checked={checked.has(file.path)}
                      onChange={(value) => toggle(file.path, value)}
                    />
                    <span className={`git-file-letter ${letter.className}`} title={file.status}>
                      {file.status === "untracked" ? "?" : letter.letter}
                    </span>
                    <button
                      type="button"
                      className="git-file-name"
                      title={file.path}
                      // A tap on a changed file asks for its change: the row is in the
                      // working tree's list of what moved, and the diff is what it moved
                      // by. The plain file stays one menu item away ("Open File").
                      onClick={() => onOpenFileDiff({ label: file.path, filePath: file.path, staged: file.staged })}
                    >
                      {file.path.split("/").pop()}
                    </button>
                    {/* The muted tail is the directory that puts the name somewhere. The full
                        path repeats the name it is already printed beside — a file at the
                        repository root read "prompts.md  prompts.md". */}
                    {dir ? <span className="git-file-path" title={file.path}>{dir}</span> : null}
                    {file.oldPath ? <span className="git-file-old" title={file.oldPath}>← {file.oldPath.split("/").pop()}</span> : null}
                    <GitRowMenuButton
                      label={t("git.rowMenu")}
                      items={fileMenu(file)}
                      onOpen={(anchor, _items, point) => open(anchor, fileMenu(file), point)}
                    />
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>

      <div className="git-message-area">
        <div className="git-message-head">
          <label className="git-check-row">
            <GitCheckbox label={t("git.amend")} checked={amend} onChange={setAmend} />
            <span>{t("git.amend")}</span>
          </label>
          <span className="git-toolbar-spacer" />
          <button
            type="button"
            className="git-inline-button"
            aria-expanded={showRecent}
            onClick={() => setShowRecent((value) => !value)}
          >
            {t("git.recentMessages")}
          </button>
        </div>
        {recentMounted ? (
          <div className={`git-recent-fold${recentOpen ? " is-open" : ""}`}>
            <div className="git-recent-fold-inner">
              <div className="git-recent-list" role="listbox" aria-label={t("git.recentMessages")}>
                {recent.length === 0 ? <div className="git-state git-state-empty">{t("git.recentEmpty")}</div> : null}
                {recent.map((entry, index) => (
                  <button
                    key={`${index}-${entry.slice(0, 12)}`}
                    type="button"
                    role="option"
                    aria-selected={false}
                    className="git-recent-row"
                    onClick={() => {
                      setMessage(entry);
                      setShowRecent(false);
                      messageRef.current?.focus();
                    }}
                  >
                    {entry.split("\n")[0]}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : null}
        <textarea
          ref={messageRef}
          className="git-message-input"
          value={message}
          placeholder={amend ? t("git.amendPlaceholder") : t("git.messagePlaceholder")}
          aria-label={t("git.messagePlaceholder")}
          rows={3}
          onChange={(event) => setMessage(event.target.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
              event.preventDefault();
              commit(false);
            }
          }}
        />
        <div className="git-message-actions">
          <span className="git-message-count">
            {picked.length ? t("git.selectedCount", { count: picked.length }) : t("git.selectedNone")}
          </span>
          <span className="git-toolbar-spacer" />
          {/* The two presses are glyphs, not words. The commit page lives in the panel's
              side column — 208px at the split's minimum — and "Commit and Push" / "Commit"
              were two thirds of that row in type, so the count of selected files and the
              words competed for the same 208px. The words stay where the reader aims: the
              tooltip, and the accessible name.
              Both wear the same plate. The commit glyph carried `is-primary`, so it sat on
              the accent fill while its neighbour beside it sat on the plain hover fill: two
              boxes of the same size, one of them lit, at the end of the same row, for two
              presses of one choice — commit, or commit and push. The accent is reserved for
              a lone primary press (the dialogs' Confirm, the merge banner's Continue). */}
          <button
            type="button"
            className="git-inline-button is-icon"
            disabled={!canCommit}
            onClick={() => commit(true)}
            title={t("git.commitPushHint")}
            aria-label={t("git.commitPush")}
          >
            <CommitPushIcon />
          </button>
          <button
            type="button"
            className="git-inline-button is-icon"
            disabled={!canCommit}
            onClick={() => commit(false)}
            title={`${amend ? t("git.amendCommit") : t("git.commit")} (${navigator.platform.toLowerCase().includes("mac") ? "⌘" : "Ctrl"}+Enter)`}
            aria-label={amend ? t("git.amendCommit") : t("git.commit")}
          >
            <CommitCheckIcon />
          </button>
        </div>
      </div>

      {menu ? <GitMenu menu={menu} onDone={close} /> : null}
    </div>
  );
}

// ── Shelf (git stash) ──────────────────────────────────────────────

function ShelfTab({
  target,
  refreshToken,
  onChanged,
}: Pick<Props, "target" | "refreshToken" | "onChanged">) {
  const { t } = useI18n();
  const { menu, open, close } = useGitMenu();
  // git's answer to a shelve, an apply, a drop: the hook reports it to the panel's foot row.
  const { run, busy } = useGitMutation(target);
  const shelves = useGitQuery<ShelveEntry[]>(target, "getShelves", {}, { deps: [refreshToken] });

  const act = async (command: string, params: Record<string, unknown> = {}) => {
    const result = await run(command, params);
    if (result === null) return;
    await gitCommand(target, "refreshGitState").catch(() => null);
    onChanged();
    shelves.reload();
  };

  const menuFor = (entry: ShelveEntry): GitMenuItem[] => [
    {
      id: "unshelve",
      label: t("git.unshelve"),
      disabled: Boolean(busy),
      onSelect: () => void act("unshelveChanges", { stashId: entry.id, drop: true }),
    },
    {
      id: "apply",
      label: t("git.applyKeep"),
      disabled: Boolean(busy),
      onSelect: () => void act("unshelveChanges", { stashId: entry.id, drop: false }),
    },
    { id: "sep1", label: "", separator: true },
    {
      id: "export",
      label: t("git.exportPatch"),
      onSelect: () => {
        void gitCommand<string>(target, "createPatchFromShelf", { stashId: entry.id })
          .then((patch) => navigator.clipboard?.writeText(patch))
          .catch(() => {});
      },
    },
    {
      id: "copy",
      label: t("git.copyMessage"),
      onSelect: () => void navigator.clipboard?.writeText(entry.message).catch(() => {}),
    },
    { id: "sep2", label: "", separator: true },
    {
      id: "delete",
      label: t("git.deleteShelf"),
      danger: true,
      disabled: Boolean(busy),
      onSelect: () => void act("deleteShelve", { stashId: entry.id }),
    },
  ];

  const fileMenuFor = (entry: ShelveEntry, filePath: string): GitMenuItem[] => [
    {
      id: "diff",
      label: t("git.fileDiff"),
      onSelect: () => {
        void gitCommand<string>(target, "showShelfFileDiff", { stashId: entry.id, filePath })
          .then((patch) => navigator.clipboard?.writeText(patch).catch(() => {}))
          .catch(() => {});
      },
    },
    {
      id: "unshelve-file",
      label: t("git.unshelveFile"),
      disabled: Boolean(busy),
      onSelect: () => void act("unshelveFile", { stashId: entry.id, filePath }),
    },
  ];

  // No toolbar: a shelf is created from the Commit tab (its "Shelve" press, its rows'
  // menus, its Stage All neighbourhood), where the reader can see the changes they put
  // away. A bare re-read and a blind "shelve everything now" button, over a list of what
  // is already away, asked for a press with no context.
  //
  // The row is the Idea Shelf's row, the second shelf of this panel: the message leads the
  // head, the age follows it, the two presses are glyphs — the shelf box with the work
  // lifting out of it (pop) and the bin in the destructive ink — and the files are listed
  // under the head and stay listed. A click that opened the file list was a hidden second
  // state: the tab's whole content (which files went away) was one guess
  // away, and the list the Idea Shelf shows at rest.
  //
  // The row's ⋮ went with it, and so did the dead 24px it left at the head's right end: the
  // kebab is `opacity: 0` at rest and 18px wide with `margin-left: auto`, so the bin — the
  // row's last visible press — sat a finger's width short of the panel's border while
  // nothing stood where it was. The presses the kebab carried (Apply & keep, export a
  // patch, copy the message) answer the head's right click, the app's other way to a row
  // menu; a file row keeps its own menu for its diff and its single-file unshelve.
  return (
    <div className="git-shelf-tab">
      {/* A refusal git answered for this tab is said in the panel's foot row, not over its rows. */}
      {shelves.loading && !shelves.data ? <GitState kind="loading" text={t("git.shelfLoading")} /> : null}
      {!shelves.loading && (shelves.data?.length ?? 0) === 0 ? (
        <GitState kind="empty" text={t("git.shelfEmpty")} />
      ) : null}
      <div className="git-shelf-list" role="list">
        {(shelves.data ?? []).map((entry) => (
          <div key={entry.id} className="git-shelf-row" role="listitem">
            <div
              className="git-shelf-head"
              onContextMenu={(event) => {
                event.preventDefault();
                open(event.currentTarget, menuFor(entry));
              }}
            >
              <span className="git-shelf-message" title={entry.message}>{entry.message}</span>
              <span className="git-shelf-meta">
                {entry.branch ? (
                  <span className="git-shelf-branch" title={entry.branch}>{entry.branch}</span>
                ) : null}
                <span title={formatFullTime(entry.date)}>{formatCommitTime(entry.date)}</span>
              </span>
              <GitIconButton
                label={t("git.unshelve")}
                disabled={Boolean(busy)}
                onClick={() => void act("unshelveChanges", { stashId: entry.id, drop: true })}
              >
                <GitUnshelveIcon />
              </GitIconButton>
              <GitIconButton
                label={t("git.deleteShelf")}
                danger
                disabled={Boolean(busy)}
                onClick={() => void act("deleteShelve", { stashId: entry.id })}
              >
                <GitTrashIcon />
              </GitIconButton>
            </div>
            <div className="git-shelf-files-list">
              {entry.files.map((filePath) => (
                <div
                  key={filePath}
                  className="git-file-row"
                  onContextMenu={(event) => {
                    event.preventDefault();
                    open(event.currentTarget, fileMenuFor(entry, filePath));
                  }}
                >
                  <span className="git-file-path">{filePath}</span>
                  <GitRowMenuButton
                    label={t("git.rowMenu")}
                    items={fileMenuFor(entry, filePath)}
                    onOpen={(anchor, _items, point) => open(anchor, fileMenuFor(entry, filePath), point)}
                  />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
      {menu ? <GitMenu menu={menu} onDone={close} /> : null}
    </div>
  );
}

// ── Idea Shelf ─────────────────────────────────────────────────────

function IdeaShelfTab({
  target,
  refreshToken,
  onChanged,
}: Pick<Props, "target" | "refreshToken" | "onChanged">) {
  const { t } = useI18n();
  // git's answer to an idea shelve, an apply, a drop: the hook reports it to the panel's foot row.
  const { run, busy } = useGitMutation(target);
  const shelves = useGitQuery<IdeaShelfEntry[]>(target, "getIdeaShelves", {}, { deps: [refreshToken] });
  const [importOpen, setImportOpen] = useState(false);
  const [patchName, setPatchName] = useState("");
  const [patchContent, setPatchContent] = useState("");

  const act = async (command: string, params: Record<string, unknown> = {}) => {
    const result = await run(command, params);
    if (result === null) return;
    await gitCommand(target, "refreshGitState").catch(() => null);
    onChanged();
    shelves.reload();
  };

  return (
    <div className="git-shelf-tab">
      <div className="git-commit-toolbar">
        <GitIconButton label={t("gitPanel.reload")} onClick={shelves.reload} disabled={shelves.loading}>
          <GitRefreshIcon />
        </GitIconButton>
        <GitIconButton label={t("git.importPatch")} onClick={() => setImportOpen(true)}>
          <ImportIcon />
        </GitIconButton>
      </div>
      {/* A refusal git answered for this tab is said in the panel's foot row, not over its rows. */}
      {shelves.loading && !shelves.data ? <GitState kind="loading" text={t("git.ideaLoading")} /> : null}
      {!shelves.loading && (shelves.data?.length ?? 0) === 0 ? (
        <GitState kind="empty" text={t("git.ideaEmpty")} />
      ) : null}
      <div className="git-shelf-list" role="list">
        {(shelves.data ?? []).map((entry) => (
          <div key={entry.name} className="git-shelf-row" role="listitem">
            <div className="git-shelf-head">
              <span className="git-shelf-message" title={entry.description || entry.name}>{entry.description || entry.name}</span>
              <span className="git-shelf-meta">
                <span title={formatFullTime(entry.date)}>{formatCommitTime(entry.date)}</span>
              </span>
              <GitIconButton
                label={t("git.unshelve")}
                disabled={Boolean(busy)}
                onClick={() => void act("ideaUnshelveChanges", { name: entry.name, drop: false })}
              >
                <GitUnshelveIcon />
              </GitIconButton>
              <GitIconButton
                label={t("git.deleteShelf")}
                danger
                disabled={Boolean(busy)}
                onClick={() => void act("deleteIdeaShelf", { name: entry.name })}
              >
                <GitTrashIcon />
              </GitIconButton>
            </div>
            <div className="git-shelf-files-list">
              {entry.files.map((filePath) => (
                <div key={filePath} className="git-file-row">
                  <span className="git-file-path">{filePath}</span>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>

      {importOpen ? (
        <GitDialog
          title={t("git.importPatch")}
          onClose={() => setImportOpen(false)}
          width={560}
          footer={
            <>
              <button type="button" className="git-inline-button" onClick={() => setImportOpen(false)}>
                {t("git.cancel")}
              </button>
              <button
                type="button"
                className="git-inline-button is-primary"
                disabled={busy === "importPatches" || !patchName.trim() || !patchContent.trim()}
                onClick={() => {
                  void act("importPatches", { name: patchName.trim(), patchContent });
                  setImportOpen(false);
                  setPatchName("");
                  setPatchContent("");
                }}
              >
                {t("git.importPatch")}
              </button>
            </>
          }
        >
          <GitTextInput label={t("git.shelfName")} value={patchName} onChange={setPatchName} autoFocus placeholder="from-clipboard" />
          <label className="git-field">
            <span className="git-field-label">{t("git.patchContent")}</span>
            <textarea
              className="git-message-input"
              rows={10}
              value={patchContent}
              aria-label={t("git.patchContent")}
              onChange={(event) => setPatchContent(event.target.value)}
            />
          </label>
          <p className="git-dialog-note">{t("git.importNote")}</p>
        </GitDialog>
      ) : null}
    </div>
  );
}

// ── icons ──────────────────────────────────────────────────────────

function StageAllIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path d="M2.6 8.4l3 3 7.8-7.8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function UnstageAllIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path d="M3.4 3.4l9.2 9.2M12.6 3.4l-9.2 9.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function RollbackIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path d="M3.2 7.4h6.4a3 3 0 0 1 0 6H5.4M3.2 7.4l2.6-2.6M3.2 7.4l2.6 2.6" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ImportIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path d="M8 2.4v7.2M4.8 6.8L8 10l3.2-3.2M2.8 12.8h10.4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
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

/* The commit row's two presses. The commit dot with the arrow rising out of it is a
   commit that goes to the remote; the plain check is the commit alone. Both are the
   view's own glyph kit — 16 box, 13px, 1.3 stroke — and the words stay in the tooltip
   and in the accessible name. */
function CommitPushIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <circle cx="8" cy="12" r="2.1" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M8 9.9V3.4M5.4 6l2.6-2.6L10.6 6" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function CommitCheckIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path d="M3 8.6l3.2 3.2L13 4.9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
