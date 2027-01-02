"use client";

import { useEffect, useRef, useState } from "react";
import { getFileIcon } from "./FileIcons";
import { SideChatIcon } from "./SideChatIcon";
import { AppPopoverMenu, type AppPopoverMenuItem } from "./AppPopoverMenu";
import { useAnchoredMenu } from "@/hooks/useAnchoredMenu";
import { useI18n } from "@/hooks/useI18n";
import type { FileViewerDisplayMode, FileViewerState } from "@/lib/file-viewer-state";
import type { DocumentPersistence } from "@/lib/editor/document-persistence";
import type { IndentSetting } from "@/lib/editor/document-settings";

export interface Tab {
  id: string;
  label: string;
  filePath: string;
  /** "side": a side chat opened beside the main chat (C1). "git": the panel's
   * Git view — a pinned tab, so closing it hides the view and the tab stays.
   * "untitled": a buffer with no path on disk (the `Untitled-1` tab): nothing
   * is read, watched, diffed or auto-saved, and Cmd/S+S asks where to write it. */
  kind?: "terminal" | "artifact" | "side" | "git" | "untitled";
  /** A count the tab carries beside its label: the Git view wears the number of
   * files the working tree changed, because that is what decides opening it. */
  badge?: number | null;
  closing?: boolean;
  sourceSessionId?: string | null;
  /** Open the diff a session recorded for this file (`GET /api/sessions/[id]/file-diff`). */
  diffSessionId?: string | null;
  /** The commit a commit-panel file row opened: the Diff mode reads that commit. */
  diffCommitSha?: string | null;
  /**
   * The checkout the diff was asked for, when the click came from the Git view.
   *
   * The Git view reads **its own** repository, which is not the file list's folder;
   * the Diff mode of a tab opened from a Git row must ask `/api/git/diff` under that
   * repository. Asking under the panel's folder is what answered "outside the project
   * the panel has open" for a file the Git view had just listed.
   */
  diffCwd?: string | null;
  /** The other file of a "Select for Compare" pair (`GET /api/files/compare`). */
  compareWith?: string | null;
  /**
   * The path of a **temp file's** last comparison snapshot (`lib/temp-compare-store.ts`).
   *
   * A temp file has no path of its own, so a comparison press writes its buffer to this
   * path and the pair is then two paths. Keeping the answer on the tab is what makes the
   * next press overwrite the same snapshot and the menu's "marked" read the truth — the
   * marked baseline is this tab's snapshot, not a path the tab never had.
   */
  compareSnapshotPath?: string | null;
  initialDisplayMode?: FileViewerDisplayMode;
  /** PDF page requested by the link that opened this tab (`#page=N`). */
  page?: number;
  /** Scroll the viewer to this line: a workspace search result the reader clicked. */
  revealLine?: number;
  /** The request that asked for that line, so the same result clicked twice jumps twice. */
  revealToken?: number;
  /** Unsaved edits in the file this tab holds: the tab says so, and closing asks. */
  dirty?: boolean;
  /**
   * The document was picked on this device through the browser ("Open File"): bytes
   * and a name, no path — no browser reports where a picked file lives. The header
   * shows the name and says so where a desktop tab shows a path.
   */
  browserPicked?: boolean;
  /**
   * Where this document's text lives, and what a Save may therefore promise: a path
   * in the workspace, a file the native shell handed out, a browser-picked file with
   * a handle that writes back, the same without a handle, or nothing at all.
   *
   * `kind: "untitled"` and `browserPicked` cannot say this between them, and the tab
   * is what the save key reads. `Untitled-3` with a path is a scratch buffer that has
   * been saved; a picked file with a name is a document whose Save opens a panel
   * every time. The name is not the fact — see `lib/editor/document-persistence.ts`.
   */
  persistence?: DocumentPersistence;
  /** The buffer, kept by the shell so a tab switch does not lose it. */
  draft?: string | null;
  /**
   * The syntax this document is read in, chosen in the header's menu.
   *
   * It lives on the tab, not on the editor: the panel shows one document at a time,
   * so a setting kept on the shared editor is one setting for every file that passes
   * through it, and opening a Markdown file would re-colour the TypeScript beside it.
   * `null` (absent) means "the extension's own", which is what a file opens with.
   */
  languageOverride?: string | null;
  /**
   * How this document indents, chosen in the header's menu. `null` (absent) means
   * "the file's own, as the editor detects it" — the behaviour worth keeping, and the
   * one a reader's choice replaces. A tab stop, never a rewrite of the file.
   */
  indentOverride?: IndentSetting | null;
  viewerState?: FileViewerState;
  viewerRevision?: number;
}

interface Props {
  tabs: Tab[];
  activeTabId: string;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  /**
   * The `+` menu's rows. The shell owns the actions and the words, because the
   * rows reach outside the tab bar: a terminal, a file picked in the OS panel,
   * a folder adopted as a project, a temp file with no path yet. The `+`
   * renders only when there is at least one row.
   */
  openMenuItems?: readonly AppPopoverMenuItem[];
  /** A2: drop `source` before or after `target`; tabs drag only when it is set. */
  onReorderTab?: (source: string, target: string, after: boolean) => void;
  /**
   * A tab's own menu, built by the shell for the tab under the pointer.
   *
   * The rows reach outside the bar — the panel's split, the other group, the
   * comparison, a buffer the shell owns and closing asks about — so the shell owns
   * them and the bar only draws them, exactly as it draws the `+` menu's rows. A
   * right-click, the menu key, or Shift+F10 on a focused tab opens it.
   */
  buildTabMenu?: (tab: Tab) => readonly AppPopoverMenuItem[];
  /** The menu's name for the accessibility tree. */
  tabMenuLabel?: string;
}

export function TabBar({ tabs, activeTabId, onSelectTab, onCloseTab, openMenuItems, onReorderTab, buildTabMenu, tabMenuLabel }: Props) {
  const { t } = useI18n();
  const barRef = useRef<HTMLDivElement>(null);
  const draggedId = useRef<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; after: boolean } | null>(null);
  const openMenu = useAnchoredMenu({ minWidth: 260 });
  const tabMenu = useAnchoredMenu({ minWidth: 260 });
  const [tabMenuTab, setTabMenuTab] = useState<Tab | null>(null);

  // Flag which edges have tabs scrolled past them; the CSS turns each flag
  // into a fade, so a tab sliding under the chips beside the bar dissolves
  // instead of being cut off at a hard edge.
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const update = () => {
      const max = bar.scrollWidth - bar.clientWidth;
      bar.toggleAttribute("data-overflow-start", bar.scrollLeft > 1);
      bar.toggleAttribute("data-overflow-end", bar.scrollLeft < max - 1);
    };
    update();
    bar.addEventListener("scroll", update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(bar);
    for (const child of Array.from(bar.children)) observer.observe(child);
    return () => {
      bar.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, [tabs]);

  // The scrollbar is hidden, so a newly opened or activated tab would otherwise
  // stay out of sight past the edge.
  useEffect(() => {
    const bar = barRef.current;
    if (!bar || !activeTabId) return;
    const tab = Array.from(bar.querySelectorAll<HTMLElement>("[data-tab-id]"))
      .find((element) => element.dataset.tabId === activeTabId);
    tab?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTabId, tabs.length]);

  // A plain mouse wheel only scrolls vertically; map it onto the row.
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      if (bar.scrollWidth <= bar.clientWidth) return;
      event.preventDefault();
      bar.scrollBy({ left: event.deltaY, behavior: "instant" });
    };
    bar.addEventListener("wheel", onWheel, { passive: false });
    return () => bar.removeEventListener("wheel", onWheel);
  }, []);

  return (
    <div ref={barRef} className="file-tab-bar" role="tablist" aria-label="Open files">
      {tabs.map((tab) => {
        const isActive = tab.id === activeTabId;
        // The Git view's tab is pinned: it belongs beside the file list's own
        // control, it is a glyph and a count and nothing else, and the strip's
        // drag order has no power over it. Its content is a repository, not a
        // document, so it is never dragged into a column, never dropped on, and
        // never closed by the strip's × — the tab is the view's place in the bar.
        const isPinned = tab.kind === "git";
        return (
          <div
            key={tab.id}
            className={`file-tab${isActive ? " is-active" : ""}${tab.kind === "git" ? " file-tab--git" : ""}${dropTarget?.id === tab.id ? (dropTarget.after ? " is-drop-after" : " is-drop-before") : ""}`}
            role="tab"
            aria-label={tab.kind === "terminal" ? t("terminal.tabLabel", { name: tab.label }) : tab.kind === "side" ? `${t("sideChat.tabLabel")}: ${tab.label}` : tab.kind === "git" ? (tab.badge ? `${t("gitPanel.tabLabel")} — ${t("sidebar.changedFiles", { count: tab.badge })}` : t("gitPanel.tabLabel")) : tab.label}
            aria-selected={isActive}
            aria-controls={tab.kind === "git" ? "git-panel" : undefined}
            tabIndex={isActive || (!activeTabId && tabs[0].id === tab.id) ? 0 : -1}
            data-tab-id={tab.id}
            data-pinned={isPinned ? "true" : undefined}
            title={tab.kind === "git" && tab.badge ? `${tab.filePath} — ${t("sidebar.changedFiles", { count: tab.badge })}` : tab.kind === "untitled" ? t("files.untitledTitle") : tab.filePath}
            draggable={Boolean(onReorderTab) && !isPinned}
            onDragStart={(event) => {
              if (!onReorderTab) return;
              draggedId.current = tab.id;
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("text/plain", tab.id);
            }}
            onDragOver={(event) => {
              if (!onReorderTab) return;
              if (!draggedId.current || draggedId.current === tab.id) return;
              // A pinned tab is not a drop point: a tab dropped on it would land at
              // the strip's head, which is exactly the place the drag must not take.
              if (isPinned) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              const rect = event.currentTarget.getBoundingClientRect();
              const after = event.clientX >= rect.left + rect.width / 2;
              setDropTarget((prev) => prev?.id === tab.id && prev.after === after ? prev : { id: tab.id, after });
            }}
            onDrop={(event) => {
              if (!draggedId.current || draggedId.current === tab.id) return;
              if (isPinned) return;
              event.preventDefault();
              event.stopPropagation();
              const rect = event.currentTarget.getBoundingClientRect();
              onReorderTab?.(draggedId.current, tab.id, event.clientX >= rect.left + rect.width / 2);
              draggedId.current = null;
              setDropTarget(null);
            }}
            onDragLeave={(event) => {
              if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
              setDropTarget((prev) => prev?.id === tab.id ? null : prev);
            }}
            onDragEnd={() => { draggedId.current = null; setDropTarget(null); }}
            onKeyDown={(event) => {
              if (event.target !== event.currentTarget) return;
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onSelectTab(tab.id);
              } else if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
                event.preventDefault();
                const index = tabs.findIndex((item) => item.id === tab.id);
                const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
                  : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
                onSelectTab(tabs[next].id);
                (event.currentTarget.parentElement?.children[next] as HTMLElement)?.focus();
              }
            }}
            onClick={() => onSelectTab(tab.id)}
            onContextMenu={(event) => {
              if (!buildTabMenu) return;
              // The tab is the subject of the menu, and the menu is the tab's own
              // affordance: no second control surface in a 28-pixel strip.
              event.preventDefault();
              event.stopPropagation();
              setTabMenuTab(tab);
              tabMenu.toggle(event.currentTarget);
            }}
            onMouseDown={(event) => {
              if (event.button === 1) event.preventDefault();
            }}
            onAuxClick={(event) => {
              if (event.button !== 1) return;
              event.preventDefault();
              event.stopPropagation();
              onCloseTab(tab.id);
            }}
          >
            <span className="file-tab-icon">
              {tab.kind === "terminal" ? (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" />
                </svg>
              ) : tab.kind === "side" ? (
                <SideChatIcon size={14} />
              ) : tab.kind === "artifact" ? (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 3 3 8l9 5 9-5-9-5Z" /><path d="m3 13 9 5 9-5" />
                </svg>
              ) : tab.kind === "git" ? (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <line x1="6" y1="4" x2="6" y2="15" />
                  <circle cx="18" cy="6" r="2.6" />
                  <circle cx="6" cy="18" r="2.6" />
                  <path d="M18 9a9 9 0 0 1-9 9" />
                </svg>
              ) : tab.kind === "untitled" ? (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" />
                  <path d="M14 3v5h5" />
                  <path d="M12 12v5" /><path d="M9.5 14.5h5" />
                </svg>
              ) : getFileIcon(tab.label, 13)}
            </span>
            <span className="file-tab-label" title={tab.filePath}>
              {tab.label}
            </span>
            {tab.badge ? (
              <span
                className="file-tab-badge"
                aria-hidden="true"
                data-count={tab.badge}
                title={t("sidebar.changedFiles", { count: tab.badge })}
              >
                {tab.badge > 99 ? "99+" : tab.badge}
              </span>
            ) : null}
            {/* One trailing slot, 20px wide and always there, so a keystroke never
                widens the tab and shoves every tab beside it along the strip. It
                carries the unsaved mark and the close `×` in the same place, never
                both: a dirty tab wears the dot alone, because a `×` printed beside a
                dot reads as a saved document the pointer can close. The dot becomes
                the `×` under the pointer, so closing an unsaved buffer is still one
                press. A clean document keeps the same box, invisible. */}
            <span
              className={`file-tab-trailing${tab.dirty ? " is-dirty" : " is-clean"}`}
              title={tab.dirty ? t("files.editorDirty") : undefined}
            >
              {/* The `×` is first in the row so a keyboard focus on it can take the
                  dot's place with a sibling rule. */}
              <button
                className="file-tab-close"
                draggable={false}
                onDragStart={(event) => event.stopPropagation()}
                disabled={tab.closing}
                hidden={isPinned}
                onClick={(e) => { e.stopPropagation(); onCloseTab(tab.id); }}
                title={t(tab.kind === "terminal" ? "terminal.close" : tab.kind === "git" ? "gitPanel.hide" : "i18n.close")}
                aria-label={`${t(tab.kind === "terminal" ? "terminal.close" : tab.kind === "git" ? "gitPanel.hide" : "i18n.close")} ${tab.label}`}
              >
                <svg width="12" height="12" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
                  <line x1="2" y1="2" x2="8" y2="8" />
                  <line x1="8" y1="2" x2="2" y2="8" />
                </svg>
              </button>
              <span
                className={`file-tab-dirty${tab.dirty ? " is-dirty" : " is-clean"}`}
                role={tab.dirty ? "img" : undefined}
                aria-label={tab.dirty ? t("files.editorDirty") : undefined}
                aria-hidden={tab.dirty ? undefined : true}
              />
            </span>
          </div>
        );
      })}
      {openMenuItems && openMenuItems.length > 0 && (
        <div className="file-tab-add-anchor">
          <button
            type="button"
            className="file-tab-add"
            title={t("tabBar.openMenuTitle")}
            aria-label={t("tabBar.openMenu")}
            aria-haspopup="menu"
            aria-expanded={openMenu.open}
            onClick={(event) => openMenu.toggle(event.currentTarget)}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          </button>
        </div>
      )}
      {openMenu.mounted && openMenu.pos && (
        <AppPopoverMenu
          menuRef={openMenu.menuRef}
          pos={openMenu.pos}
          closing={openMenu.closing}
          label={t("tabBar.openMenuTitle")}
          items={openMenuItems ?? []}
          width={openMenu.width}
          maxHeight={openMenu.maxHeight}
          onClose={openMenu.close}
        />
      )}
      {tabMenu.mounted && tabMenu.pos && tabMenuTab && buildTabMenu && (
        <AppPopoverMenu
          menuRef={tabMenu.menuRef}
          pos={tabMenu.pos}
          closing={tabMenu.closing}
          label={tabMenuLabel ?? t("tabBar.openMenuTitle")}
          items={buildTabMenu(tabMenuTab)}
          width={tabMenu.width}
          maxHeight={tabMenu.maxHeight}
          onClose={() => {
            tabMenu.close();
            setTabMenuTab(null);
          }}
        />
      )}
    </div>
  );
}
