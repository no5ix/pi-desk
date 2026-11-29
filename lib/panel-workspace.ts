import type { PersistedEditorGroup } from "./editor-groups.ts";
import type { FileViewerDisplayMode } from "./file-viewer-state.ts";

/**
 * The right panel's own memory.
 *
 * The panel is not the conversation's property. Its tabs, its file list, its Git
 * view, its shells, its split and its width belong to the panel, and nothing in the
 * conversation section or the left sidebar is allowed to take them away — not a
 * session switch, not a project switch, not a reload, not closing the panel. That
 * is only true if the panel remembers what it was showing, so this module is the one
 * record of it: written whenever the panel changes, read once at mount, before the
 * sidebar has reported a project and whatever the URL names.
 *
 * Two things deliberately stay out of the record:
 *  - An unsaved buffer and its dirty flag. The bytes are the editor's, and a
 *    reopened tab reads the file from disk; restoring a draft that outlived a
 *    reload would be a document the reader cannot find on disk.
 *  - Artifact and side-chat tabs. They name a session (`artifact:<session>:…`,
 *    `agent:<session>`) and are conversation content, so the conversation owns them.
 */

export const PANEL_WORKSPACE_KEY = "pi-web:panel-workspace-v1";

/**
 * The Git view's pinned tab id, shared with the shell (`GIT_PANEL_TAB_ID` in
 * `components/AppShell.tsx`): the record names the view by the same id the strip
 * answers, and an active tab of `git:panel` is restorable.
 */
export const PANEL_GIT_TAB_ID = "git:panel";

export const MAX_PANEL_FILE_TABS = 60;
export const MAX_PANEL_TERMINALS = 8;

/** One tab of the panel's tab strip that names a file on disk. */
export interface PersistedPanelFileTab {
  filePath: string;
  label: string;
  /** The session that opened it, for the tab's "Edited by this session" views. */
  sourceSessionId?: string | null;
  /** The diff this session recorded, rather than the working tree's. */
  diffSessionId?: string | null;
  /** The commit a commit-panel row opened. */
  diffCommitSha?: string | null;
  /** The other file of a "Select for Compare" pair. */
  compareWith?: string | null;
  /** The mode the tab was in: source, preview, diff, edit. */
  displayMode?: FileViewerDisplayMode;
  /**
   * The viewer's own switches: word wrap, and where the reader had scrolled.
   * Prose wraps by default and code does not, so a record that does not carry the
   * choice answers "off" for a code file the reader had wrapped — and a reload
   * turned the wrap off under them. The scroll is the same reader's place.
   */
  wrapLines?: boolean;
  scrollTop?: number;
  scrollLeft?: number;
  /** A PDF page the link that opened the tab asked for. */
  page?: number;
}

/**
 * One of the panel's shells. The id is kept so the record and the live tabs agree;
 * the pty itself is the server's and does not survive a reload, which is why the
 * restored tab says so (`components/TerminalPanel.tsx`).
 */
export interface PersistedPanelTerminalTab {
  id: string;
  cwd: string;
}

export interface PanelWorkspace {
  /** The panel itself. */
  open: boolean;
  expanded: boolean;
  /** The folder the file list, the Git view and a new shell belong to. */
  cwd: string | null;
  fileTreeOpen: boolean;
  gitOpen: boolean;
  /** The strip's active tab. A tab the record does not carry is not restored. */
  activeTabId: string | null;
  /** The strip's drag order. */
  tabOrder: string[];
  fileTabs: PersistedPanelFileTab[];
  terminalTabs: PersistedPanelTerminalTab[];
  /** The panel's columns (`lib/editor-groups.ts`). */
  groups: PersistedEditorGroup[];
  activeGroupId: string;
  splitRatio: number;
}

export const EMPTY_PANEL_WORKSPACE: PanelWorkspace = {
  open: false,
  expanded: false,
  cwd: null,
  fileTreeOpen: false,
  gitOpen: false,
  activeTabId: null,
  tabOrder: [],
  fileTabs: [],
  terminalTabs: [],
  groups: [],
  activeGroupId: "",
  splitRatio: 0.5,
};

/** A file tab's address, exactly as the shell builds it in `handleOpenFile`. */
export function panelFileTabId(tab: Pick<PersistedPanelFileTab, "filePath" | "compareWith">): string {
  return tab.compareWith
    ? `compare:${tab.filePath}:${tab.compareWith}`
    : `file:${tab.filePath}`;
}

/** An absolute path, on either platform. A relative one names nothing. */
function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

function readPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const path = value.trim();
  return isAbsolutePath(path) ? path : null;
}

function readBool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function readStringList(value: unknown, cap: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) continue;
    const id = item.trim();
    if (!out.includes(id)) out.push(id);
    if (out.length >= cap) break;
  }
  return out;
}

function readFileTabs(value: unknown): PersistedPanelFileTab[] {
  if (!Array.isArray(value)) return [];
  const tabs: PersistedPanelFileTab[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Record<string, unknown>;
    const filePath = readPath(record.filePath);
    if (!filePath) continue;
    const compareWith = readPath(record.compareWith);
    const tab: PersistedPanelFileTab = {
      filePath,
      label: typeof record.label === "string" && record.label.trim()
        ? record.label.trim()
        : (filePath.split(/[\\/]/).filter(Boolean).pop() ?? filePath),
      sourceSessionId: typeof record.sourceSessionId === "string" ? record.sourceSessionId : null,
      diffSessionId: typeof record.diffSessionId === "string" ? record.diffSessionId : null,
      diffCommitSha: typeof record.diffCommitSha === "string" ? record.diffCommitSha : null,
      compareWith,
    };
    const mode = record.initialDisplayMode ?? record.displayMode;
    if (mode === "source" || mode === "preview" || mode === "diff" || mode === "edit") {
      tab.displayMode = mode;
    }
    if (typeof record.page === "number" && Number.isFinite(record.page) && record.page > 0) {
      tab.page = Math.floor(record.page);
    }
    if (typeof record.wrapLines === "boolean") tab.wrapLines = record.wrapLines;
    if (typeof record.scrollTop === "number" && Number.isFinite(record.scrollTop) && record.scrollTop > 0) {
      tab.scrollTop = Math.floor(record.scrollTop);
    }
    if (typeof record.scrollLeft === "number" && Number.isFinite(record.scrollLeft) && record.scrollLeft > 0) {
      tab.scrollLeft = Math.floor(record.scrollLeft);
    }
    // The same file opened plainly and opened as a compare are two tabs; the same
    // file twice in one shape is one tab.
    if (tabs.some((existing) => panelFileTabId(existing) === panelFileTabId(tab))) continue;
    tabs.push(tab);
    if (tabs.length >= MAX_PANEL_FILE_TABS) break;
  }
  return tabs;
}

/** Shells are one per folder, the same rule the shell's own restore has always used. */
function readTerminalTabs(value: unknown): PersistedPanelTerminalTab[] {
  if (!Array.isArray(value)) return [];
  const tabs: PersistedPanelTerminalTab[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Record<string, unknown>;
    const cwd = readPath(record.cwd);
    if (!cwd) continue;
    const id = typeof record.id === "string" && /^[a-f0-9]{32}$/.test(record.id)
      ? record.id
      : null;
    if (tabs.some((existing) => existing.cwd === cwd || (id !== null && existing.id === id))) continue;
    tabs.push({ id: id ?? generateTerminalTabId(), cwd });
    if (tabs.length >= MAX_PANEL_TERMINALS) break;
  }
  return tabs;
}

function generateTerminalTabId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function readGroups(value: unknown): PersistedEditorGroup[] {
  if (!Array.isArray(value)) return [];
  const groups: PersistedEditorGroup[] = [];
  for (const raw of value.slice(0, 2)) {
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Record<string, unknown>;
    const tabIds = readStringList(record.tabIds, MAX_PANEL_FILE_TABS + MAX_PANEL_TERMINALS);
    const activeTabId = typeof record.activeTabId === "string" && tabIds.includes(record.activeTabId)
      ? record.activeTabId
      : (tabIds[0] ?? null);
    groups.push({ tabIds, activeTabId });
  }
  return groups;
}

/**
 * A record from disk, made safe. Every field falls back to the panel's own default,
 * and a record that is not an object at all is no record: the caller restores
 * nothing rather than restoring a panel of holes.
 */
export function readPanelWorkspace(raw: string | null | undefined): PanelWorkspace | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const fileTabs = readFileTabs(record.fileTabs);
  const terminalTabs = readTerminalTabs(record.terminalTabs);
  const workspace: PanelWorkspace = {
    open: readBool(record.open, false),
    expanded: readBool(record.expanded, false),
    cwd: readPath(record.cwd),
    fileTreeOpen: readBool(record.fileTreeOpen, false),
    gitOpen: readBool(record.gitOpen, false),
    activeTabId: typeof record.activeTabId === "string" && record.activeTabId.trim()
      ? record.activeTabId.trim()
      : null,
    tabOrder: readStringList(record.tabOrder, MAX_PANEL_FILE_TABS + MAX_PANEL_TERMINALS),
    fileTabs,
    terminalTabs,
    groups: readGroups(record.groups),
    activeGroupId: typeof record.activeGroupId === "string" ? record.activeGroupId : "",
    splitRatio: typeof record.splitRatio === "number" ? record.splitRatio : 0.5,
  };
  workspace.activeTabId = panelActiveTabId(workspace);
  const restored = new Set([
    ...fileTabs.map(panelFileTabId),
    ...terminalTabs.map((tab) => tab.id),
    ...(workspace.gitOpen ? [PANEL_GIT_TAB_ID] : []),
  ]);
  workspace.tabOrder = workspace.tabOrder.filter((id) => restored.has(id));
  return workspace;
}

/**
 * The strip's active tab, as the restored panel can honour it.
 *
 * An artifact, a side chat, or an untitled buffer is not in the record — those are
 * the conversation's, and they come back on their own. So an active tab naming one
 * of them is dropped here, and the panel opens on the last file, then a shell, then
 * the Git view: what the reader can actually see again.
 */
export function panelActiveTabId(workspace: PanelWorkspace): string | null {
  const active = workspace.activeTabId;
  const fileIds = new Set(workspace.fileTabs.map(panelFileTabId));
  const terminalIds = new Set(workspace.terminalTabs.map((tab) => tab.id));
  if (active && (fileIds.has(active) || terminalIds.has(active))) return active;
  if (active === PANEL_GIT_TAB_ID && workspace.gitOpen) return active;
  const lastFile = workspace.fileTabs.at(-1);
  if (lastFile) return panelFileTabId(lastFile);
  const lastTerminal = workspace.terminalTabs.at(-1);
  if (lastTerminal) return lastTerminal.id;
  return workspace.gitOpen ? PANEL_GIT_TAB_ID : null;
}
