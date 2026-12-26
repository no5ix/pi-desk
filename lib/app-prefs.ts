/**
 * Unified app preference access. localStorage is a synchronous browser cache;
 * durable user preferences are synchronized to the canonical pi-desk-conf.json
 * through /api/pi-desk-config/preferences.
 */

export const APP_PREF_KEYS = {
  /** The composer's corner: "1" opens the card as a tall editor for a long prompt. */
  composerExpanded: "pi-composer-expanded",
  theme: "pi-theme",
  fonts: "pi-fonts",
  locale: "pi-locale",
  soundEnabled: "pi-sound-enabled",
  quoteSelectionEnabled: "pi-quote-selection-enabled",
  sidebarWidth: "pi-sidebar-width",
  rightPanelWidth: "pi-right-panel-width",
  unreadSessionIds: "pi-web:unread-session-ids",
  /** Project roots moved to the sidebar's Archive group (see lib/archived-projects.ts). */
  archivedProjects: "pi-web:archived-projects",
  /** "1" while the sidebar Archive group is unfolded; folded by default. */
  archiveExpanded: "pi-web:archive-expanded",
  /** Sidebar Projects pane layout: grouped project tree or chronological sessions. */
  projectViewMode: "pi-web:project-view-mode",
  /** "1" while the file tree also lists the folders the app hides by convention (node_modules, dist). */
  fileTreeShowGenerated: "pi-web:file-tree-show-generated",
  /**
   * Legacy: projects used to start unfolded and store the roots the reader folded.
   * A project is folded by default now, so this record says nothing about the roots
   * the reader unfolded; the sidebar purges it once and reads only `expandedProjectFolds`.
   */
  collapsedProjects: "pi-web:collapsed-projects",
  /** Project roots the reader unfolded in the sidebar tree; every project starts folded. */
  expandedProjectFolds: "pi-web:expanded-project-folds",
  /** Project root -> additional five-session pages shown past the preview cap. */
  expandedProjects: "pi-web:expanded-projects",
  /** "1" while the sidebar Chats section is folded. */
  collapsedChats: "pi-web:collapsed-chats",
  /** Session ids whose subagent / side chat rows the user unfolded (folded by default, #237). */
  expandedSubagentRows: "pi-web:expanded-subagent-rows",
  /** Projects header fold; independent of individual project/archive folds. */
  collapsedProjectsSection: "pi-web:collapsed-projects-section",
  /** Additional five-chat pages shown past the Chats preview cap. */
  chatSessionPages: "pi-web:chat-session-pages",
  /**
   * Migration source only, and nothing since: pins live on the server
   * (`lib/session-ui-state.ts`, read by `lib/sidebar-pins.ts`) so every browser
   * and device shows the same ones. The first sync pushes what an older build
   * kept here and deletes these keys (`hooks/useSidebarPins.ts`).
   */
  pinnedChats: "pi-web:pinned-chats",
  pinnedSessions: "pi-web:pinned-sessions",
  pinnedProjects: "pi-web:pinned-projects",
  /** "1" once this browser has pushed (or had nothing to push) its local pins. */
  pinsMigratedToServer: "pi-web:pins-migrated-to-server",
  /** "tree" shows the Git changes as folders (F2); anything else is the flat list. */
  changesViewMode: "pi-web:sidebar-changes-view-mode",
  /** Chat session ids hidden from the Chats section until "Show archived". */
  archivedChats: "pi-web:archived-chats",
  /** Project session ids hidden from their project until "Show archived" (#200). */
  archivedSessions: "pi-web:archived-sessions",
  updateSnooze: "pi-web:update-snooze",
  closeQuits: "pi-desktop-close-quits",
  notifyOnComplete: "pi-desktop-notify-on-complete",
  chatDrafts: "pi-chat-drafts-v1",
  /**
   * This browser's device id and the write tokens the composer-copy store handed
   * it (`lib/device-identity.ts`). The id is what makes two browsers on one Mac
   * two devices, and a token is the only thing that lets a device write its own
   * copy — it is never sent to another device.
   */
  deviceCopyIdentity: "pi-web:device-copy-identity",
  diffViewMode: "pi-diff-view-mode",
  /** Tasks page layout: "calendar" or the list (anything else). Browser-local only: deliberately absent from PERSISTED_APP_PREF_KEYS, so it is never synced to pi-desk-conf.json. */
  tasksMode: "pi-web:tasks-mode",
  /** Tasks calendar range: "week" or "month". */
  tasksCalendarView: "pi-web:tasks-calendar-view",
  /** Tasks calendar filter: project keys and `type:*` keys switched off. */
  tasksCalendarHidden: "pi-web:tasks-calendar-hidden",
  /**
   * The file list's `Open Project/Folder` menu keeps the folders opened from this
   * computer (`lib/recent-external-folders.ts`): the 30 most recent, and a folder
   * that is — or has become — the folder of an added project (or of one of its
   * worktrees) is dropped from the list when the menu reads it.
   */
  recentExternalFolders: "pi-web:recent-external-folders",
  /** The folder picker's remembered state: order, hidden folders, favourites, recents. */
  directoryPickerSort: "pi-web:directory-picker-sort",
  directoryPickerHidden: "pi-web:directory-picker-hidden",
  directoryPickerFavourites: "pi-web:directory-picker-favourites",
  directoryPickerRecent: "pi-web:directory-picker-recent",
  /** Last open session / cwd / file tabs for desktop cold-start restore. */
  workspace: "pi-workspace-v1",
  /**
   * The right panel's own memory: open, expanded, its folder, its tabs, its shells,
   * its file list, its Git view and its columns (`lib/panel-workspace.ts`). The
   * panel belongs to no conversation, so this outlives every session, project and
   * reload — and closing the panel, which is the panel's own state, not a reason to
   * forget what was in it.
   */
  panelWorkspace: "pi-web:panel-workspace-v1",
  /**
   * The Markdown editor's switches (list continuation, table of contents, table
   * formatting): one JSON record, read per command, from
   * `lib/editor/markdown/config.ts`. Settings › Markdown writes it.
   */
  markdownEditing: "pi-web:markdown-editing",
  /**
   * Settings › Editor: the Monaco option record — the global layer, the per
   * language layers, the per file globs. `lib/editor/settings/store.ts` reads and
   * validates it; `lib/editor/settings/apply.ts` turns it into Monaco options.
   */
  editorSettings: "pi-web:editor-settings",
  /**
   * Settings › Editor › Keyboard Shortcuts: the keybindings the user changed,
   * keyed by the command each entry retargets. `lib/editor/settings/keybindings.ts`.
   */
  editorKeybindings: "pi-web:editor-keybindings",
  /**
   * Settings › Editor: whether an editor writes a document by itself. Pi Desk's
   * own switch, not a Monaco option, so it lives beside the Monaco record and not
   * inside it. `lib/editor/auto-save-settings.ts` reads and writes it.
   */
  editorAutoSave: "pi-web:editor-auto-save",
  /**
   * The editor starts this browser reloaded by itself: the times of the reloads
   * `lib/editor/start-failure.ts` caused when a page's Monaco modules stopped
   * matching the server's, and a reload is the only repair. The budget is per
   * browser and per window, so a page that keeps failing stops reloading and
   * leaves the reader the row with its own Reload
   * (`components/CodeEditor.tsx`). Same shape as `public/offline-recovery.js`.
   */
  editorStaleReload: "pi-web:editor-stale-reload",
  thinkingExpanded: "pi-thinking-expanded",
  toolPreset: "pi-tool-preset",
  /**
   * Project root -> the folder the last fresh composer for that project opened
   * on (`lib/new-session-worktree-memory.ts`). A linked worktree is not a new
   * project, so the project's "+" has to answer with the checkout the reader
   * last worked in, not with the primary checkout. Browser-local by design,
   * like the sidebar folds: this machine's last place, not a preference every
   * device shares.
   */
  lastWorktreeByProject: "pi-web:last-worktree-by-project",
} as const;

export type AppPrefKey = (typeof APP_PREF_KEYS)[keyof typeof APP_PREF_KEYS];

/** Durable user preferences have one server-side home; browser storage is only a cache. */
export const PERSISTED_APP_PREF_KEYS: ReadonlySet<string> = new Set([
  "pi-locale",
  "pi-sound-enabled",
  "pi-quote-selection-enabled",
  "pi-sidebar-width",
  "pi-right-panel-width",
  "pi-web:project-view-mode",
  "pi-web:file-tree-show-generated",
  "pi-web:sidebar-changes-view-mode",
  "pi-desktop-close-quits",
  "pi-desktop-notify-on-complete",
  "pi-diff-view-mode",
  "pi-web:tasks-calendar-view",
  "pi-web:tasks-calendar-hidden",
  "pi-web:markdown-editing",
  "pi-web:editor-settings",
  "pi-web:editor-keybindings",
  "pi-web:editor-auto-save",
  "pi-thinking-expanded",
  "pi-tool-preset"
]);

let preferenceSyncTimer: ReturnType<typeof setTimeout> | undefined;
const pendingPreferenceSync = new Map<string, string | null>();

function queuePreferenceSync(key: string, value: string | null): void {
  if (!PERSISTED_APP_PREF_KEYS.has(key) || typeof window === "undefined") return;
  pendingPreferenceSync.set(key, value);
  if (preferenceSyncTimer) clearTimeout(preferenceSyncTimer);
  preferenceSyncTimer = setTimeout(() => {
    preferenceSyncTimer = undefined;
    const preferences = Object.fromEntries(pendingPreferenceSync);
    pendingPreferenceSync.clear();
    void fetch("/api/pi-desk-config/preferences", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ preferences }),
      keepalive: true,
    }).catch(() => {
      // localStorage remains a working cache while the server is unavailable.
    });
  }, 250);
}

export function applyPersistedAppPreferences(preferences: Record<string, unknown>): void {
  if (typeof window === "undefined") return;
  for (const [key, value] of Object.entries(preferences)) {
    if (!PERSISTED_APP_PREF_KEYS.has(key)) continue;
    try {
      if (typeof value === "string") window.localStorage.setItem(key, value);
      else if (value === null) window.localStorage.removeItem(key);
    } catch {}
  }
}

export function getPref(key: AppPrefKey): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function setPref(key: AppPrefKey, value: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value);
    queuePreferenceSync(key, value);
  } catch {
    // private mode / quota
  }
}

export function removePref(key: AppPrefKey): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(key);
    queuePreferenceSync(key, null);
  } catch {
    // ignore
  }
}

export function getPrefBool(key: AppPrefKey, fallback: boolean): boolean {
  const raw = getPref(key);
  if (raw === null) return fallback;
  return raw === "true";
}

export function setPrefBool(key: AppPrefKey, value: boolean): void {
  setPref(key, String(value));
}

export function getPrefJson<T>(key: AppPrefKey): T | null {
  const raw = getPref(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function setPrefJson(key: AppPrefKey, value: unknown): void {
  try {
    setPref(key, JSON.stringify(value));
  } catch {
    // ignore
  }
}
