"use client";

/**
 * The file list's `Open Project/Folder` menu (2026-01, by request): three parts.
 *
 * 1. `Open Folder` — the existing row: a folder from this computer, unchanged.
 * 2. `Recent External Folders` — a row whose submenu slides out to the left with
 *    the folders opened from this computer, the 30 most recent
 *    (`lib/recent-external-folders.ts`). A folder that is the folder of an added
 *    project — and, once the git read answers, a folder that is one of an added
 *    project's worktrees — is not external and drops out of the list.
 * 3. `Projects` — the new GitViewWorktree UI, the Git view's switcher design
 *    (components/GitPanel.tsx): every added project, and pressing one slides its
 *    checkouts — every worktree with the primary checkout — out to the left.
 *    Pressing a worktree opens that folder in the file list.
 *
 * The rows are the composer hub's design (components/ComposerPlusMenu.tsx) on the
 * switcher's surfaces (`.git-repo-menu`, `.git-repo-submenu`): icon, name, and
 * the chevron that says a list sits behind it, pointing at the side the list
 * slides out on. The whole menu is window-level fixed — the panel clips, and a
 * menu placed inside it is cut at the panel's edge — and every submenu's right
 * edge lands on its parent's left edge, so the slide leaves from the menu.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useI18n } from "@/hooks/useI18n";
import { popClass } from "@/hooks/usePopTransition";
import type { AnchoredMenuPos } from "@/hooks/useAnchoredMenu";
import { MENU_GAP } from "@/lib/menu-placement";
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

/** The entering frame, per submenu: mounted hidden, slid in by the next frame. */
function useEntering(active: boolean): boolean {
  const [entering, setEntering] = useState(false);
  useEffect(() => {
    if (!active) {
      setEntering(false);
      return;
    }
    setEntering(true);
    const frame = window.requestAnimationFrame(() => setEntering(false));
    return () => window.cancelAnimationFrame(frame);
  }, [active]);
  return entering;
}

const ICON = { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.75, strokeLinecap: "round", strokeLinejoin: "round" } as const;

export function FileListProjectMenu({
  menuRef, pos, width, maxHeight, closing, onClose, onOpenFolder,
  projectRows, panelCwd, onPickFolder, showGenerated, onToggleGenerated,
}: Props) {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const recentRef = useRef<HTMLDivElement | null>(null);
  const projectsRef = useRef<HTMLDivElement | null>(null);
  const worktreesRef = useRef<HTMLDivElement | null>(null);
  const [recentOpen, setRecentOpen] = useState(false);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [subProject, setSubProject] = useState<string | null>(null);
  const [recentFolders] = useState<string[]>(() => readRecentExternalFolders());
  const [externalHidden, setExternalHidden] = useState<Set<string>>(() => new Set());
  const [worktreeList, setWorktreeList] = useState<GitRepoList | null>(null);
  const [worktreeLoading, setWorktreeLoading] = useState(false);
  const [recentAt, setRecentAt] = useState<AnchoredMenuPos | null>(null);
  const [projectsAt, setProjectsAt] = useState<AnchoredMenuPos | null>(null);
  const [worktreesAt, setWorktreesAt] = useState<AnchoredMenuPos | null>(null);
  // The placement effect compares the spot it computed against the spot the
  // submenu wears — through refs, so the comparison is not a dependency of the
  // effect that writes it (a state dep would make the effect re-place its own
  // answer every time it settles).
  const recentAtRef = useRef<AnchoredMenuPos | null>(null);
  const projectsAtRef = useRef<AnchoredMenuPos | null>(null);
  const worktreesAtRef = useRef<AnchoredMenuPos | null>(null);
  const recentEntering = useEntering(recentOpen);
  const projectsEntering = useEntering(projectsOpen);
  const worktreesEntering = useEntering(subProject !== null);

  const projectRootSet = useMemo(() => new Set(projectRows.map((row) => row.path)), [projectRows]);

  // Which recents are external is a git question: the folder of an added project
  // drops by path; a folder whose repository's primary checkout is an added
  // project is one of its worktrees, and drops when the read answers. A folder
  // git will not open stays visible — "external" is proven, not assumed.
  useEffect(() => {
    let cancelled = false;
    void Promise.all(
      readRecentExternalFolders()
        .filter((path) => !projectRootSet.has(path))
        .map(async (path) => {
          try {
            const list = await fetchGitReposCached(path);
            const worktreeOfProject = list.repos.some(
              (repo) => repo.isMainWorktree && projectRootSet.has(repo.rootPath),
            );
            if (!cancelled && worktreeOfProject) {
              setExternalHidden((current) => (current.has(path) ? current : new Set([...current, path])));
            }
          } catch {
            // Keep it visible; the read will answer next time.
          }
        }),
    );
    return () => {
      cancelled = true;
    };
  }, [projectRootSet]);

  const visibleRecents = useMemo(
    () => recentFolders.filter((path) => !projectRootSet.has(path) && !externalHidden.has(path)).slice(0, RECENT_EXTERNAL_FOLDER_MAX),
    [recentFolders, projectRootSet, externalHidden],
  );

  // The project's checkouts (the new GitViewWorktree UI): read once per project.
  useEffect(() => {
    if (!subProject) {
      setWorktreeList(null);
      return;
    }
    let cancelled = false;
    setWorktreeLoading(true);
    setWorktreeList(null);
    void fetchGitReposCached(subProject)
      .then((list) => {
        if (!cancelled) setWorktreeList(list);
      })
      .catch(() => {
        if (!cancelled) setWorktreeList({ repos: [], activeId: subProject });
      })
      .finally(() => {
        if (!cancelled) setWorktreeLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [subProject]);

  // Every submenu hangs to its parent's left — its right edge on the parent's
  // left edge, so the slide leaves from the menu — pulled into the window by
  // the rule the root follows.
  useLayoutEffect(() => {
    const margin = MENU_GAP;
    const root = rootRef.current;
    const place = (parent: HTMLElement | null, box: HTMLElement | null) => {
      if (!root || !parent || !box) return null;
      const p = parent.getBoundingClientRect();
      const b = box.getBoundingClientRect();
      let left = p.left - MENU_GAP - b.width;
      if (left < margin) {
        left = Math.max(margin, Math.min(p.left, window.innerWidth - b.width - margin));
      }
      const top = Math.max(margin, Math.min(p.top, window.innerHeight - b.height - margin));
      return { top, left };
    };
    const commit = (
      setter: (next: AnchoredMenuPos | null) => void,
      currentRef: { current: AnchoredMenuPos | null },
      next: AnchoredMenuPos | null,
    ) => {
      if (!next) {
        if (currentRef.current) {
          currentRef.current = null;
          setter(null);
        }
        return;
      }
      const current = currentRef.current;
      if (!current || Math.abs(current.top - next.top) > 0.5 || Math.abs(current.left - next.left) > 0.5) {
        currentRef.current = next;
        setter(next);
      }
    };
    commit(setRecentAt, recentAtRef, recentOpen ? place(root, recentRef.current) : null);
    commit(setProjectsAt, projectsAtRef, projectsOpen ? place(root, projectsRef.current) : null);
    commit(setWorktreesAt, worktreesAtRef, subProject ? place(projectsRef.current, worktreesRef.current) : null);
  }, [recentOpen, projectsOpen, subProject, visibleRecents, worktreeList, worktreeLoading, pos, projectsAt]);

  const closeAll = useCallback(() => {
    setRecentOpen(false);
    setProjectsOpen(false);
    setSubProject(null);
    onClose();
  }, [onClose]);

  const pick = useCallback((root: string) => {
    closeAll();
    onPickFolder(root);
  }, [closeAll, onPickFolder]);

  const chevron = (
    <svg
      className="git-repo-row-chevron"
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
      <path d="m15 6-6 6 6 6" />
    </svg>
  );

  return (
    <div ref={menuRef} className="file-list-project-menu-host">
      <div
        ref={rootRef}
        className={`native-popover app-menu git-repo-menu file-list-project-menu${popClass(closing)}`}
        role="menu"
        aria-label={t("files.openProjectFolderTitle")}
        style={{ top: pos.top, left: pos.left, minWidth: width, maxHeight }}
      >
        {/* 1. The existing row: a folder from this computer. */}
        <button
          type="button"
          role="menuitem"
          className="git-repo-row git-repo-project-row"
          onClick={() => {
            closeAll();
            onOpenFolder();
          }}
        >
          <span className="composer-plus-row-icon" aria-hidden="true">
            <svg {...ICON}><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" /></svg>
          </span>
          <span className="git-repo-row-name">{t("files.openFolderMenu")}</span>
        </button>

        {/* 2. The recent externals, in their own submenu to the left. */}
        <button
          type="button"
          role="menuitem"
          aria-haspopup="menu"
          aria-expanded={recentOpen}
          className={`git-repo-row git-repo-project-row${recentOpen ? " is-open" : ""}`}
          onClick={() => {
            setProjectsOpen(false);
            setSubProject(null);
            setRecentOpen((value) => !value);
          }}
        >
          <span className="composer-plus-row-icon" aria-hidden="true">
            <svg {...ICON}><circle cx="12" cy="12" r="9" /><polyline points="12 7 12 12 15.5 14" /></svg>
          </span>
          <span className="git-repo-row-name">{t("files.recentExternalFolders")}</span>
          {chevron}
        </button>

        {/* 3. The projects — the new GitViewWorktree UI. */}
        <button
          type="button"
          role="menuitem"
          aria-haspopup="menu"
          aria-expanded={projectsOpen}
          className={`git-repo-row git-repo-project-row${projectsOpen ? " is-open" : ""}`}
          onClick={() => {
            setRecentOpen(false);
            setSubProject(null);
            setProjectsOpen((value) => !value);
          }}
        >
          <span className="composer-plus-row-icon" aria-hidden="true">
            <ProjectFolderIcon size={16} />
          </span>
          <span className="git-repo-row-name">{t("files.projectsMenu")}</span>
          {chevron}
        </button>

        <div className="app-menu-separator" role="separator" />

        {/* The tree's generated-folders switch stays in the menu, where the rows
            that name the tree live (it rode the old menu and nothing about it moved). */}
        <button
          type="button"
          role="menuitemcheckbox"
          aria-checked={showGenerated}
          className="git-repo-row git-repo-project-row"
          onClick={() => {
            closeAll();
            onToggleGenerated();
          }}
        >
          <span className="composer-plus-row-icon" aria-hidden="true">
            <svg {...ICON}><path d="M3 12s3.2-6 9-6 9 6 9 6-3.2 6-9 6-9-6-9-6Z" /><circle cx="12" cy="12" r="2.5" /></svg>
          </span>
          <span className="git-repo-row-name">{t("files.showGenerated")}</span>
          {showGenerated ? (
            <span className="git-repo-row-branch" aria-hidden="true">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M20 6 9 17l-5-5" />
              </svg>
            </span>
          ) : null}
        </button>
      </div>

      {recentOpen ? (
        <div
          ref={recentRef}
          className={`native-popover app-menu git-repo-menu git-repo-submenu${recentEntering ? " is-entering" : ""}`}
          role="menu"
          aria-label={t("files.recentExternalFolders")}
          style={recentAt ? { top: recentAt.top, left: recentAt.left } : { visibility: "hidden" }}
        >
          <div className="git-repo-menu-header">
            <span>{t("files.recentExternalFolders")}</span>
          </div>
          {visibleRecents.map((path) => (
            <button
              key={path}
              type="button"
              role="menuitemradio"
              aria-checked={path === panelCwd}
              className={`git-repo-row${path === panelCwd ? " is-selected" : ""}`}
              title={path}
              onClick={() => pick(path)}
            >
              <span className="composer-plus-row-icon" aria-hidden="true">
                <svg {...ICON}><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" /></svg>
              </span>
              <span className="git-repo-row-name">{getFileName(path) || path}</span>
              <span className="git-repo-row-parent">{path}</span>
            </button>
          ))}
          {!visibleRecents.length ? (
            <div className="git-repo-row git-repo-empty">{t("files.recentExternalEmpty")}</div>
          ) : null}
        </div>
      ) : null}

      {projectsOpen ? (
        <div
          ref={projectsRef}
          className={`native-popover app-menu git-repo-menu git-repo-submenu${projectsEntering ? " is-entering" : ""}`}
          role="menu"
          aria-label={t("files.projectsMenu")}
          style={projectsAt ? { top: projectsAt.top, left: projectsAt.left } : { visibility: "hidden" }}
        >
          <div className="git-repo-menu-header">
            <span>{t("files.projectsMenu")}</span>
          </div>
          {projectRows.map((project) => (
            <button
              key={project.path}
              type="button"
              role="menuitemradio"
              aria-checked={project.path === panelCwd}
              aria-haspopup="menu"
              aria-expanded={subProject === project.path}
              className={`git-repo-row git-repo-project-row${project.path === panelCwd ? " is-selected" : ""}${subProject === project.path ? " is-open" : ""}`}
              title={project.path}
              onClick={() => setSubProject((current) => (current === project.path ? null : project.path))}
            >
              <span className="composer-plus-row-icon" aria-hidden="true">
                <ProjectFolderIcon size={16} />
              </span>
              <span className="git-repo-row-name">{project.name}</span>
              {chevron}
            </button>
          ))}
        </div>
      ) : null}

      {subProject ? (
        <div
          ref={worktreesRef}
          className={`native-popover app-menu git-repo-menu git-repo-submenu${worktreesEntering ? " is-entering" : ""}`}
          role="menu"
          aria-label={projectRows.find((project) => project.path === subProject)?.name ?? subProject}
          style={worktreesAt ? { top: worktreesAt.top, left: worktreesAt.left } : { visibility: "hidden" }}
        >
          <div className="git-repo-menu-header">
            <span>{projectRows.find((project) => project.path === subProject)?.name ?? subProject.split("/").pop() ?? subProject}</span>
          </div>
          {worktreeLoading && !worktreeList ? (
            <div className="git-repo-row git-repo-empty">{t("git.repoLoading")}</div>
          ) : null}
          {(worktreeList?.repos ?? []).map((repo) => (
            <button
              key={repo.id}
              type="button"
              role="menuitemradio"
              aria-checked={repo.rootPath === panelCwd}
              className={`git-repo-row${repo.rootPath === panelCwd ? " is-selected" : ""}`}
              title={repo.rootPath}
              onClick={() => pick(repo.rootPath)}
            >
              <span className="composer-plus-row-icon" aria-hidden="true">
                {repo.isWorktree ? <WorktreeIcon size={16} /> : <ProjectFolderIcon size={16} />}
              </span>
              <span className="git-repo-row-name">{repo.label}</span>
              <span className="git-repo-row-branch">
                {repo.branch ?? t("git.detached")}
              </span>
            </button>
          ))}
          {worktreeList && !worktreeList.repos.length ? (
            <div className="git-repo-row git-repo-empty">{t("git.repoNone")}</div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

