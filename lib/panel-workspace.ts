import type { DocumentPersistence } from "./editor/document-persistence.ts";
import type { PersistedEditorGroup } from "./editor-groups.ts";
import { compareTabId } from "./file-compare-ui.ts";
import { isFileViewerDisplayMode, type FileViewerDisplayMode } from "./file-viewer-state.ts";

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
/**
 * The Git view's page: the branch tree, the commits log, the commit workflow.
 *
 * The page belongs to the panel, not to the repository. The picker remounts the view
 * to read the new repository — that is the one automatic reload the shell pins — and a
 * page that reset with it sent the reader who was on the commit workflow to the branch
 * tree on every switch. The page rides this record, the same way the view's folder does.
 */
export type PanelGitTab = "log" | "branches" | "commit";

export const MAX_PANEL_FILE_TABS = 60;
export const MAX_PANEL_TERMINALS = 8;
/**
 * A pathless document is the record's own responsibility: it has no file to read
 * back, so its text is written here. Twelve of them, and a text cap per document,
 * keep the record inside what a browser lets an app keep.
 */
export const MAX_PANEL_DOCUMENT_TABS = 12;
export const MAX_PANEL_DOCUMENT_TEXT = 200_000;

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
  /** The checkout a Git view row opened the diff against (not the panel's folder). */
  diffCwd?: string | null;
  /** The other file of a "Select for Compare" pair. */
  compareWith?: string | null;
  /** The mode the tab was in: preview, diff, or edit. */
  displayMode?: FileViewerDisplayMode;
  /**
   * True when the reader chose that mode: a row of the header's File Mode menu, or a
   * caller that opened the file in that view. A mode the tab inherited from the shell's
   * default is not a choice, so the record must not outrank the default on the next open —
   * a record written from the old default is how a file stayed in a view nobody picked.
   * A record from before the flag carries it only when it names the view the file was
   * opened in, which was a caller's request.
   */
  displayModePicked?: boolean;
  /**
   * The viewer's own switches: word wrap, and where the reader had scrolled.
   * Prose wraps by default and code does not, so a record that does not carry the
   * choice answers "off" for a code file the reader had wrapped — and a reload
   * turned the wrap off under them. The scroll is the same reader's place.
   */
  wrapLines?: boolean;
  scrollTop?: number;
  scrollLeft?: number;
  /**
   * The Markdown outline, left open on this tab. The column is the reader's
   * switch: the tab bar, the conversation and a reload all remount the viewer, and
   * a record that did not carry the choice closed a column the reader had opened.
   */
  tocOpen?: boolean;
  /** A PDF page the link that opened the tab asked for. */
  page?: number;
}

/**
 * A document the disk does not know: a scratch buffer (`Untitled-1`), or a file
 * picked on this device in the browser, which reports a name and bytes and no path.
 *
 * A file tab is a pointer — the record names a path, and the reopened tab reads the
 * bytes from disk. A pathless document has nothing to read back, so the record
 * carries the text, and a reload is the difference between a draft that outlived the
 * tab and a draft that never existed.
 *
 * `persistence` says what a Save may promise (see `lib/editor/document-persistence`).
 * A browser's live write handle is **not** recorded: it is a grant to one tab in one
 * page, and writing it to a device's storage would be writing a key the user handed
 * to a tab. So a handle-backed document comes back as a read-only document and its
 * Save opens the panel again — the honest answer, and the one the browser allows.
 */
export interface PersistedPanelDocumentTab {
  /** The shell's id for the tab, so the record and the live tabs agree. */
  id: string;
  label: string;
  /** The buffer. The document has no file, so this is its file. */
  text: string;
  persistence: DocumentPersistence;
  /**
   * The syntax the header's language menu left this document in.
   *
   * A file tab needs no such field: its extension answers the same question on every
   * open. A pathless document has no extension, so the record is the only place a pick
   * survives a reload — and a buffer whose text came back in Markdown while its words
   * were written as Markdown came back uncoloured. Absent means never chosen, and that
   * reopens on the document's own default (`UNTITLED_DEFAULT_LANGUAGE`).
   */
  language?: string | null;
  /**
   * Word wrap, as the header's toggle left it. Absent means never chosen, and the
   * document's kind answers it (a scratch buffer wraps: `resolveInitialWrapLines`).
   */
  wrapLines?: boolean;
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
  /** The folder the file list and a new shell belong to. */
  cwd: string | null;
  /**
   * The folder the **Git view** reads, on its own.
   *
   * It is not `cwd`: the Git view's switcher picks a repository or a worktree, and
   * that is the view's own business — the file list keeps showing the folder it was
   * given. The two are recorded apart for the same reason the panel is recorded apart
   * from the conversation: a panel that moves two views on one click has two views
   * the reader cannot point at independently.
   */
  gitCwd: string | null;
  fileTreeOpen: boolean;
  gitOpen: boolean;
  /** Which page the Git view shows. Restored, so a repository switch lands where the reader left. */
  gitTab: PanelGitTab;
  /** The strip's active tab. A tab the record does not carry is not restored. */
  activeTabId: string | null;
  /** The strip's drag order. */
  tabOrder: string[];
  fileTabs: PersistedPanelFileTab[];
  /** The documents with no path, in the order the strip lists them. */
  documentTabs: PersistedPanelDocumentTab[];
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
  gitCwd: null,
  fileTreeOpen: false,
  gitOpen: false,
  gitTab: "branches",
  activeTabId: null,
  tabOrder: [],
  fileTabs: [],
  documentTabs: [],
  terminalTabs: [],
  groups: [],
  activeGroupId: "",
  splitRatio: 0.5,
};

/** A file tab's address, exactly as the shell builds it in `handleOpenFile`. */
export function panelFileTabId(tab: Pick<PersistedPanelFileTab, "filePath" | "compareWith">): string {
  // The comparison's id is the pair's canonical form (`lib/file-compare-ui.ts`),
  // so a restored `b ↔ a` record lands on the same address the shell opens for
  // `a ↔ b` — two spellings of one pair, one tab.
  return tab.compareWith
    ? compareTabId(tab.filePath, tab.compareWith)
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
      diffCwd: typeof record.diffCwd === "string" ? record.diffCwd : null,
      compareWith,
    };
    // Prefer a supported explicit open hint, then a supported reported mode.
    // An obsolete hint must not hide a valid mode the viewer saved alongside it.
    const initialMode = isFileViewerDisplayMode(record.initialDisplayMode)
      ? record.initialDisplayMode
      : undefined;
    const reportedMode = isFileViewerDisplayMode(record.displayMode)
      ? record.displayMode
      : undefined;
    const mode = initialMode ?? reportedMode;
    if (mode) {
      tab.displayMode = mode;
      // A record that names the view the file was **opened** in carries a caller's request,
      // which is a choice. A record that only reports the mode the viewer was showing may
      // carry the shell's default, so it is a choice only when the record says so; a record
      // from before the flag exists is not, and the moved default reaches it.
      tab.displayModePicked = typeof record.displayModePicked === "boolean"
        ? record.displayModePicked
        : initialMode !== undefined;
    }
    if (typeof record.page === "number" && Number.isFinite(record.page) && record.page > 0) {
      tab.page = Math.floor(record.page);
    }
    if (typeof record.wrapLines === "boolean") tab.wrapLines = record.wrapLines;
    if (typeof record.tocOpen === "boolean") tab.tocOpen = record.tocOpen;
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

const PERSISTED_DOCUMENT_KINDS: readonly DocumentPersistence[] = [
  "scratch",
  "browser-file-readonly",
  "browser-file-handle",
];

/** The shell's own ids for pathless documents — see `nextUntitledDocumentId`. */
const PANEL_DOCUMENT_TAB_ID = /^untitled:[A-Za-z0-9-]{1,64}$/;

/**
 * The pathless documents, made safe.
 *
 * A tab id is the shell's own `untitled:*` shape; a record that names a tab the
 * shell cannot rebuild is dropped, because a restored tab whose id nobody owns is a
 * tab no control can close. The text is capped per document and per record: a
 * document of twenty megabytes is not a draft, and a record that cannot be written
 * loses every other tab in the panel with it.
 */
function readDocumentTabs(value: unknown): PersistedPanelDocumentTab[] {
  if (!Array.isArray(value)) return [];
  const tabs: PersistedPanelDocumentTab[] = [];
  let budget = MAX_PANEL_DOCUMENT_TEXT * MAX_PANEL_DOCUMENT_TABS;
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Record<string, unknown>;
    const id = typeof record.id === "string" && PANEL_DOCUMENT_TAB_ID.test(record.id)
      ? record.id
      : null;
    const label = typeof record.label === "string" && record.label.trim()
      ? record.label.trim()
      : null;
    const text = typeof record.text === "string" ? record.text : null;
    // A workspace file, a native file, a path: none of those is a pathless document,
    // and a record that claims one of them is a record of something the disk owns.
    const persistence = PERSISTED_DOCUMENT_KINDS.includes(record.persistence as DocumentPersistence)
      ? (record.persistence as DocumentPersistence)
      : null;
    if (!id || !label || text === null || persistence === null) continue;
    const room = Math.min(text.length, MAX_PANEL_DOCUMENT_TEXT, budget);
    if (text.length > 0 && room <= 0) break;
    if (tabs.some((existing) => existing.id === id)) continue;
    const language = typeof record.language === "string" && record.language.trim()
      ? record.language.trim()
      : null;
    // Only a press of the toggle is a choice; anything else means "ask the document's
    // kind", which is the rule that opened a wrapped buffer before the record existed.
    const wrapLines = typeof record.wrapLines === "boolean" ? record.wrapLines : undefined;
    tabs.push({ id, label, text: text.slice(0, room), persistence, language, wrapLines });
    budget -= room;
    if (tabs.length >= MAX_PANEL_DOCUMENT_TABS) break;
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
/** A page the record names, or the page the panel has always started on. */
function readGitTab(value: unknown): PanelGitTab {
  return value === "log" || value === "branches" || value === "commit" ? value : "branches";
}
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
  const documentTabs = readDocumentTabs(record.documentTabs);
  const terminalTabs = readTerminalTabs(record.terminalTabs);
  const workspace: PanelWorkspace = {
    open: readBool(record.open, false),
    expanded: readBool(record.expanded, false),
    cwd: readPath(record.cwd),
    gitCwd: readPath(record.gitCwd),
    fileTreeOpen: readBool(record.fileTreeOpen, false),
    gitOpen: readBool(record.gitOpen, false),
    gitTab: readGitTab(record.gitTab),
    activeTabId: typeof record.activeTabId === "string" && record.activeTabId.trim()
      ? record.activeTabId.trim()
      : null,
    tabOrder: readStringList(record.tabOrder, MAX_PANEL_FILE_TABS + MAX_PANEL_TERMINALS),
    fileTabs,
    documentTabs,
    terminalTabs,
    groups: readGroups(record.groups),
    activeGroupId: typeof record.activeGroupId === "string" ? record.activeGroupId : "",
    splitRatio: typeof record.splitRatio === "number" ? record.splitRatio : 0.5,
  };
  workspace.activeTabId = panelActiveTabId(workspace);
  const restored = new Set([
    ...fileTabs.map(panelFileTabId),
    ...documentTabs.map((tab) => tab.id),
    ...terminalTabs.map((tab) => tab.id),
    ...(workspace.gitOpen ? [PANEL_GIT_TAB_ID] : []),
  ]);
  workspace.tabOrder = workspace.tabOrder.filter((id) => restored.has(id));
  return workspace;
}

/**
 * The strip's active tab, as the restored panel can honour it.
 *
 * An artifact or a side chat is not in the record — those are the conversation's,
 * and they come back on their own. So an active tab naming one of them is dropped
 * here, and the panel opens on the last file, then a draft, then a shell, then the
 * Git view: what the reader can actually see again.
 *
 * A pathless document **is** in the record, text and all, and it is the one thing a
 * reload used to throw away: a buffer with no path has nowhere else to live, so the
 * draft the reader was writing was gone at the refresh.
 */
export function panelActiveTabId(workspace: PanelWorkspace): string | null {
  const active = workspace.activeTabId;
  const fileIds = new Set(workspace.fileTabs.map(panelFileTabId));
  const documentIds = new Set(workspace.documentTabs.map((tab) => tab.id));
  const terminalIds = new Set(workspace.terminalTabs.map((tab) => tab.id));
  if (active && (fileIds.has(active) || documentIds.has(active) || terminalIds.has(active))) return active;
  if (active === PANEL_GIT_TAB_ID && workspace.gitOpen) return active;
  const lastFile = workspace.fileTabs.at(-1);
  if (lastFile) return panelFileTabId(lastFile);
  const lastDocument = workspace.documentTabs.at(-1);
  if (lastDocument) return lastDocument.id;
  const lastTerminal = workspace.terminalTabs.at(-1);
  if (lastTerminal) return lastTerminal.id;
  return workspace.gitOpen ? PANEL_GIT_TAB_ID : null;
}
