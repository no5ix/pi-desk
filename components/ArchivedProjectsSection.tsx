"use client";

// Fork-owned: the Archive group at the bottom of the sidebar's project list.
// Its header folds like the Chats section (folded by default, see
// lib/archived-projects.ts); the project rows inside are rendered by
// SessionSidebar (upstream-owned), which passes them in as children.

import type { ReactNode } from "react";
import { SidebarUnreadChip } from "./SidebarUnreadChip";
import type { TranslationParams } from "@/lib/i18n/types";

interface Props {
  count: number;
  expanded: boolean;
  runningCount: number;
  unreadCount: number;
  onToggle: () => void;
  /** Clears every unread mark inside the archive — the set `unreadCount` counted. */
  onMarkUnreadRead: () => void;
  t: (key: string, params?: TranslationParams) => string;
  children: ReactNode;
}

export function ArchivedProjectsSection({ count, expanded, runningCount, unreadCount, onToggle, onMarkUnreadRead, t, children }: Props) {
  return (
    <div className="sidebar-archive-section">
      <div className="sidebar-project-tree-header sidebar-chats-header sidebar-archive-header">
        <button
          type="button"
          className="sidebar-chats-title"
          data-sidebar-tree-row
          aria-expanded={expanded}
          title={t(expanded ? "sidebar.collapseArchive" : "sidebar.expandArchive")}
          onClick={onToggle}
        >
          <span className="sidebar-project-tree-title">{t("sidebar.archive")}</span>
          <span className="sidebar-project-tree-count">({count})</span>
        </button>
        {/* Folded, the header is the only place a running or unread session
            inside the archive can still be seen. The chips sit beside the fold
            button, never inside it: the unread number is a control of its own
            and a button cannot nest in a button. */}
        {!expanded && (
          <span className="sidebar-project-tree-meta">
            {runningCount > 0 && (
              <span className="sidebar-project-tree-chip is-running" title={t("sidebar.runningCount", { count: runningCount })}>
                {runningCount}
              </span>
            )}
            <SidebarUnreadChip
              count={unreadCount}
              label={t("sidebar.markAllRead", { count: unreadCount })}
              onMarkRead={onMarkUnreadRead}
            />
          </span>
        )}
      </div>
      {expanded && <div className="sidebar-archive-projects">{children}</div>}
    </div>
  );
}
