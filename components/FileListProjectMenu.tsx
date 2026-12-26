"use client";

/**
 * The file list project picker is a single anchored panel. Selecting a category
 * or project replaces the panel contents; it never mounts a second popover.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { popClass } from "@/hooks/usePopTransition";
import type { AnchoredMenuPos } from "@/hooks/useAnchoredMenu";
import { getFileName } from "@/lib/file-paths";
import { RECENT_EXTERNAL_FOLDER_MAX, readRecentExternalFolders } from "@/lib/recent-external-folders";
import { fetchGitRepos, type GitRepoList } from "./git/git-api";
import { ProjectFolderIcon, WorktreeIcon } from "./GitIcons";

/**
 * One read per folder, shared: the worktree submenus and the external-folder
 * probe ask the same question of the same folders, and a repeat opening of the
 * menu is answered from here, not from the network. A refused read is dropped,
 * so the next opening tries the folder again.
 */
const repoCache = new Map<string, Promise<GitRepoList>>();

export function fetchGitReposCached(cwd: string): Promise<GitRepoList> {
  const hit = repoCache.get(cwd);
  if (hit) return hit;
  const pending = fetchGitRepos(cwd).catch((error) => {
    repoCache.delete(cwd);
    throw error;
  });
  repoCache.set(cwd, pending);
  return pending;
}

interface Props {
  /** The `useAnchoredMenu` box: the spot under the button, the exit, the outside-click owner. */
  menuRef: RefObject<HTMLDivElement | null>;
  pos: AnchoredMenuPos;
  width: number;
  maxHeight: string;
  closing: boolean;
  onClose: () => void;
  onOpenFolder: () => void;
  /** Every added project (the merged list), in the sidebar's order. */
  projectRows: { path: string; name: string }[];
  /** The folder the file list shows — the row that carries the check. */
  panelCwd: string | null;
  /** A picked project, worktree, or recent folder becomes the file list's folder. */
  onPickFolder: (root: string) => void;
  showGenerated: boolean;
  onToggleGenerated: () => void;
}

const ICON = { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.75, strokeLinecap: "round", strokeLinejoin: "round" } as const;

export function FileListProjectMenu({
  menuRef, pos, width, maxHeight, closing, onClose, onOpenFolder,
  projectRows, panelCwd, onPickFolder, showGenerated, onToggleGenerated,
}: Props) {
  const { t } = useI18n();
  const [portalReady, setPortalReady] = useState(false);
  useEffect(() => setPortalReady(true), []);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [menuAt, setMenuAt] = useState(pos);
  const [page, setPage] = useState<"root" | "recent" | "projects" | "worktrees">("root");
  const [subProject, setSubProject] = useState<string | null>(null);
  const [recentFolders] = useState<string[]>(() => readRecentExternalFolders());
  const [externalHidden, setExternalHidden] = useState<Set<string>>(() => new Set());
  const [worktreeList, setWorktreeList] = useState<GitRepoList | null>(null);
  const [worktreeLoading, setWorktreeLoading] = useState(false);
  const projectRootSet = useMemo(() => new Set(projectRows.map((row) => row.path)), [projectRows]);

  useEffect(() => {
    let cancelled = false;
    void Promise.all(readRecentExternalFolders().filter((path) => !projectRootSet.has(path)).map(async (path) => {
      try {
        const list = await fetchGitReposCached(path);
        const internal = list.repos.some((repo) => repo.isMainWorktree && projectRootSet.has(repo.rootPath));
        if (!cancelled && internal) setExternalHidden((current) => current.has(path) ? current : new Set([...current, path]));
      } catch { /* A failed probe does not prove that a folder is internal. */ }
    }));
    return () => { cancelled = true; };
  }, [projectRootSet]);

  const visibleRecents = useMemo(
    () => recentFolders.filter((path) => !projectRootSet.has(path) && !externalHidden.has(path)).slice(0, RECENT_EXTERNAL_FOLDER_MAX),
    [recentFolders, projectRootSet, externalHidden],
  );

  useEffect(() => {
    if (page !== "worktrees" || !subProject) {
      setWorktreeList(null);
      setWorktreeLoading(false);
      return;
    }
    let cancelled = false;
    setWorktreeLoading(true);
    setWorktreeList(null);
    void fetchGitReposCached(subProject)
      .then((list) => { if (!cancelled) setWorktreeList(list); })
      .catch(() => { if (!cancelled) setWorktreeList({ repos: [], activeId: subProject }); })
      .finally(() => { if (!cancelled) setWorktreeLoading(false); });
    return () => { cancelled = true; };
  }, [page, subProject]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const rect = panel.getBoundingClientRect();
    const margin = 8;
    const left = Math.max(margin, Math.min(pos.left, window.innerWidth - rect.width - margin));
    const top = Math.max(margin, Math.min(pos.top, window.innerHeight - rect.height - margin));
    setMenuAt((current) => Math.abs(current.left - left) < 0.5 && Math.abs(current.top - top) < 0.5 ? current : { left, top });
  }, [page, pos, visibleRecents, worktreeList, worktreeLoading]);
  const closeAll = useCallback(() => {
    setPage("root");
    setSubProject(null);
    onClose();
  }, [onClose]);
  const pick = useCallback((root: string) => {
    closeAll();
    onPickFolder(root);
  }, [closeAll, onPickFolder]);
  const back = useCallback(() => {
    if (page === "worktrees") { setPage("projects"); setSubProject(null); }
    else setPage("root");
  }, [page]);

  const chevron = (
    <svg className="git-repo-row-chevron" width="12" height="12" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m9 18 6-6-6-6" />
    </svg>
  );
  const backIcon = (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m15 18-6-6 6-6M9 12h12" />
    </svg>
  );
  const projectName = projectRows.find((project) => project.path === subProject)?.name ?? subProject?.split("/").pop() ?? subProject ?? "";

  return !portalReady || typeof document === "undefined" ? null : createPortal(
      <div ref={(node) => { panelRef.current = node; menuRef.current = node; }}
        className={`native-popover app-menu git-repo-menu file-list-project-menu${popClass(closing)}`}
        role="menu"
        aria-label={page === "root" ? t("files.openProjectFolderTitle") : page === "recent" ? t("files.recentExternalFolders") : page === "projects" ? t("files.projectsMenu") : projectName}
        style={{ position: "fixed", top: menuAt.top, left: menuAt.left, minWidth: page === "root" ? width : undefined, maxHeight }}>
        <div className="git-repo-menu-content">
          {page === "root" ? (
            <>
              <button type="button" role="menuitem" className="git-repo-row git-repo-project-row" onClick={() => { closeAll(); onOpenFolder(); }}>
                <span className="composer-plus-row-icon" aria-hidden="true"><svg {...ICON}><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" /></svg></span>
                <span className="git-repo-row-name">{t("files.openFolderMenu")}</span>
              </button>
              <button type="button" role="menuitem" aria-haspopup="menu" className="git-repo-row git-repo-project-row" onClick={() => setPage("recent")}>
                <span className="composer-plus-row-icon" aria-hidden="true"><svg {...ICON}><circle cx="12" cy="12" r="9" /><polyline points="12 7 12 12 15.5 14" /></svg></span>
                <span className="git-repo-row-name">{t("files.recentExternalFolders")}</span>{chevron}
              </button>
              <button type="button" role="menuitem" aria-haspopup="menu" className="git-repo-row git-repo-project-row" onClick={() => setPage("projects")}>
                <span className="composer-plus-row-icon" aria-hidden="true"><ProjectFolderIcon size={16} /></span>
                <span className="git-repo-row-name">{t("files.projectsMenu")}</span>{chevron}
              </button>
              <div className="app-menu-separator" role="separator" />
              <button type="button" role="menuitemcheckbox" aria-checked={showGenerated} className="git-repo-row git-repo-project-row" onClick={() => { closeAll(); onToggleGenerated(); }}>
                <span className="composer-plus-row-icon" aria-hidden="true"><svg {...ICON}><path d="M3 12s3.2-6 9-6 9 6 9 6-3.2 6-9 6-9-6-9-6Z" /><circle cx="12" cy="12" r="2.5" /></svg></span>
                <span className="git-repo-row-name">{t("files.showGenerated")}</span>
                {showGenerated ? <span className="git-repo-row-branch" aria-hidden="true"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg></span> : null}
              </button>
            </>
          ) : (
            <>
              <button type="button" className="git-repo-menu-page-title" onClick={back}>
                {backIcon}
                <span>{page === "recent" ? t("files.recentExternalFolders") : page === "projects" ? t("files.projectsMenu") : projectName}</span>
              </button>
              {page === "recent" ? (
                <>
                  {visibleRecents.map((path) => (
                    <button key={path} type="button" role="menuitemradio" aria-checked={path === panelCwd}
                      className={`git-repo-row${path === panelCwd ? " is-selected" : ""}`} title={path} onClick={() => pick(path)}>
                      <span className="composer-plus-row-icon" aria-hidden="true"><svg {...ICON}><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" /></svg></span>
                      <span className="git-repo-row-name">{getFileName(path) || path}</span><span className="git-repo-row-parent">{path}</span>
                    </button>
                  ))}
                  {!visibleRecents.length ? <div className="git-repo-row git-repo-empty">{t("files.recentExternalEmpty")}</div> : null}
                </>
              ) : page === "projects" ? (
                projectRows.map((project) => (
                  <button key={project.path} type="button" role="menuitem" aria-haspopup="menu"
                    className={`git-repo-row git-repo-project-row${project.path === panelCwd ? " is-selected" : ""}`}
                    title={project.path} onClick={() => { setSubProject(project.path); setPage("worktrees"); }}>
                    <span className="composer-plus-row-icon" aria-hidden="true"><ProjectFolderIcon size={16} /></span>
                    <span className="git-repo-row-name">{project.name}</span>{chevron}
                  </button>
                ))
              ) : (
                <>
                  {worktreeLoading && !worktreeList ? <div className="git-repo-row git-repo-empty">{t("git.repoLoading")}</div> : null}
                  {(worktreeList?.repos ?? []).map((repo) => (
                    <button key={repo.id} type="button" role="menuitemradio" aria-checked={repo.rootPath === panelCwd}
                      className={`git-repo-row${repo.rootPath === panelCwd ? " is-selected" : ""}`} title={repo.rootPath} onClick={() => pick(repo.rootPath)}>
                      <span className="composer-plus-row-icon" aria-hidden="true">{repo.isWorktree ? <WorktreeIcon size={16} /> : <ProjectFolderIcon size={16} />}</span>
                      <span className="git-repo-row-name">{repo.label}</span><span className="git-repo-row-branch">{repo.branch ?? t("git.detached")}</span>
                    </button>
                  ))}
                  {worktreeList && !worktreeList.repos.length ? <div className="git-repo-row git-repo-empty">{t("git.repoNone")}</div> : null}
                </>
              )}
            </>
          )}
        </div>
      </div>,
    document.body,
  );
}
