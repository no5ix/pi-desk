"use client";

// Fork-owned: the right panel's own memory. The panel is not the conversation's —
// its tabs, file list, Git view, shells, split and open state survive a session
// switch, a project switch, closing the panel, and a reload — so this hook is the
// one writer and the one reader of that record (lib/panel-workspace.ts).

import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { APP_PREF_KEYS, getPref, setPrefJson } from "@/lib/app-prefs";
import { wrapsByDefault } from "@/lib/file-viewer-state";
import { UNTITLED_DEFAULT_LANGUAGE } from "@/lib/untitled-tab";
import { isPathlessDocument, persistenceForTab } from "@/lib/editor/document-persistence";
import {
  MAX_PANEL_DOCUMENT_TEXT,
  panelActiveTabId,
  panelFileTabId,
  readPanelWorkspace,
  type PanelGitTab,
  type PanelWorkspace,
} from "@/lib/panel-workspace";
import {
  createEditorLayout,
  layoutFromPersisted,
  persistedEditorLayout,
  type EditorLayout,
} from "@/lib/editor-groups";
import {
  TERMINAL_TABS_KEY,
  restoreTerminalTabs,
  type TerminalTab,
} from "@/components/terminal-tab-state";
import type { Tab } from "@/components/TabBar";

interface UsePanelWorkspaceOptions {
  panelCwd: string | null;
  /** The Git view's own folder, recorded beside the file list's. */
  panelGitCwd: string | null;
  rightPanelOpen: boolean;
  rightPanelExpanded: boolean;
  fileTreeOpen: boolean;
  gitPanelOpen: boolean;
  /** The Git view's page, recorded beside its open state. */
  gitPanelTab: PanelGitTab;
  panelTabOrder: string[];
  fileTabs: Tab[];
  terminalTabs: TerminalTab[];
  activeFileTabId: string | null;
  editorLayout: EditorLayout;
  setPanelCwd: Dispatch<SetStateAction<string | null>>;
  setPanelGitCwd: Dispatch<SetStateAction<string | null>>;
  setRightPanelOpen: Dispatch<SetStateAction<boolean>>;
  setRightPanelExpanded: Dispatch<SetStateAction<boolean>>;
  setFileTreeOpen: Dispatch<SetStateAction<boolean>>;
  setGitPanelOpen: Dispatch<SetStateAction<boolean>>;
  setGitPanelTab: Dispatch<SetStateAction<PanelGitTab>>;
  setPanelTabOrder: Dispatch<SetStateAction<string[]>>;
  setFileTabs: Dispatch<SetStateAction<Tab[]>>;
  setTerminalTabs: Dispatch<SetStateAction<TerminalTab[]>>;
  setActiveFileTabId: Dispatch<SetStateAction<string | null>>;
  setEditorLayout: Dispatch<SetStateAction<EditorLayout>>;
}

/** The record the panel leaves behind, from what the panel is showing right now. */
export function panelWorkspaceRecord(options: UsePanelWorkspaceOptions): PanelWorkspace {
  const layout = persistedEditorLayout(options.editorLayout);
  return {
    open: options.rightPanelOpen,
    expanded: options.rightPanelExpanded,
    cwd: options.panelCwd,
    gitCwd: options.panelGitCwd,
    fileTreeOpen: options.fileTreeOpen,
    gitOpen: options.gitPanelOpen,
    gitTab: options.gitPanelTab,
    activeTabId: options.activeFileTabId,
    tabOrder: [...options.panelTabOrder],
    // A document the disk does not know is recorded beside the file tabs, with its
    // text. A file tab is a pointer to bytes on disk; a scratch buffer and a file the
    // browser picked have no bytes on disk, and a record that skipped them threw the
    // draft away at the reload — `Untitled-1` came back empty, and the picked file
    // came back as nothing at all.
    documentTabs: options.fileTabs
      .filter((tab) => tab.kind === "untitled" && isPathlessDocument(tab.persistence, tab.filePath))
      .map((tab) => ({
        id: tab.id,
        label: tab.label,
        // Capped on the way in, as the reader caps it on the way out: a device's
        // storage is a shared budget, and one enormous buffer should not spend all of
        // it on a record the reader would refuse.
        text: (tab.draft ?? "").slice(0, MAX_PANEL_DOCUMENT_TEXT),
        persistence: persistenceForTab(tab),
        // The document's two switches ride with its words. A file tab re-derives its
        // language and wrap from its path on the next open; a pathless document has no
        // path, so a record carrying only the text reopened the reader's Markdown buffer
        // as plaintext, unwrapped, on every reload.
        language: tab.languageOverride ?? null,
        wrapLines: tab.viewerState?.wrapLines,
      })),
    fileTabs: options.fileTabs
      // A terminal, an artifact, a side chat and a pathless document are not file
      // tabs: the first three carry their own kind and the last has no path.
      .filter((tab) => !tab.kind && typeof tab.filePath === "string" && tab.filePath)
      .map((tab) => ({
        filePath: tab.filePath,
        label: tab.label,
        sourceSessionId: tab.sourceSessionId ?? null,
        diffSessionId: tab.diffSessionId ?? null,
        diffCommitSha: tab.diffCommitSha ?? null,
        diffCwd: tab.diffCwd ?? null,
        compareWith: tab.compareWith ?? null,
        displayMode: tab.initialDisplayMode ?? tab.viewerState?.displayMode,
        // Whether the reader chose that view, or the shell's default put it there. Only the
        // first is restored as a choice on the next open.
        displayModePicked: tab.viewerState?.displayModePicked ?? tab.initialDisplayMode !== undefined,
        wrapLines: tab.viewerState?.wrapLines,
        scrollTop: tab.viewerState?.scrollTop,
        scrollLeft: tab.viewerState?.scrollLeft,
        // The outline is the reader's, so the panel remembers it: the record is
        // what a reload reads, and the tab list is what a tab switch reads.
        tocOpen: tab.viewerState?.tocOpen,
        page: tab.page,
      })),
    terminalTabs: options.terminalTabs.map((tab) => ({ id: tab.id, cwd: tab.cwd })),
    groups: layout.groups,
    activeGroupId: layout.activeGroupId,
    splitRatio: layout.ratio,
  };
}

/**
 * The record's pathless documents, in the shape the shell's strip holds.
 *
 * The tab comes back **dirty** when it has text: the record is the only place this
 * buffer exists, and a tab that claimed to be saved would let the reader close it
 * without a word and take the text with it. `initialDisplayMode: "edit"` is the
 * document's only view — there is nothing on disk to read, diff, or preview.
 *
 * A handle the browser handed out is not in the record (it is a grant to one tab in
 * one page), so a picked file that used to write back comes back read-only and its
 * Save opens the panel again. The name and the bytes come back; the grant does not.
 */
function documentTabsFromWorkspace(workspace: PanelWorkspace): Tab[] {
  return workspace.documentTabs.map((tab): Tab => ({
    id: tab.id,
    label: tab.label,
    filePath: "",
    kind: "untitled",
    persistence: tab.persistence,
    browserPicked: tab.persistence === "browser-file-handle" || tab.persistence === "browser-file-readonly",
    draft: tab.text,
    dirty: tab.text !== "",
    initialDisplayMode: "edit",
    // A scratch buffer with no recorded pick reopens in the kind a new temp file opens
    // in, so a reload answers the same question the `+` menu's row answers. A picked
    // browser file takes no default: its name is the only hint, and the header's menu is
    // the one that decides.
    languageOverride: tab.language ?? (tab.persistence === "scratch" ? UNTITLED_DEFAULT_LANGUAGE : null),
    // The record's switches, with the document's kind answering what the record does not
    // carry: `wrapLines: undefined` is "never pressed", and the viewer's prose default
    // wraps it. `displayMode: "edit"` is this document's only view.
    viewerState: {
      displayMode: "edit",
      displayModePicked: true,
      wrapLines: tab.wrapLines,
      scrollTop: 0,
      scrollLeft: 0,
      tocOpen: false,
    },
    viewerRevision: 0,
  }));
}

/** The tabs of a record, in the shape the shell's strip holds. */
function fileTabsFromWorkspace(workspace: PanelWorkspace): Tab[] {
  return workspace.fileTabs.map((tab): Tab => ({
    id: panelFileTabId(tab),
    label: tab.label,
    filePath: tab.filePath,
    sourceSessionId: tab.sourceSessionId ?? null,
    diffSessionId: tab.diffSessionId ?? null,
    diffCommitSha: tab.diffCommitSha ?? null,
    diffCwd: tab.diffCwd ?? null,
    compareWith: tab.compareWith ?? null,
    // The record is not a caller's open hint. Its view is restored as a **choice** only
    // when the record says the reader chose it; a view the record inherited from the shell's
    // default goes back to the default, which is how a moved default reaches a tab that has
    // a record from before the move.
    initialDisplayMode: tab.displayModePicked ? tab.displayMode : undefined,
    page: tab.page,
    // The tab's own viewer switches, not a stand-in. Prose wraps by default and
    // code does not, so a record that carries no choice falls in with the file's
    // default; a record that says "wrapped" must reopen wrapped, which is what the
    // reader left. `viewerState` is only asserted when the mode is known, so a tab
    // that never mounted a viewer keeps the viewer's own file-kind defaults.
    viewerState: tab.displayMode
      ? {
          displayMode: tab.displayMode,
          displayModePicked: tab.displayModePicked === true,
          wrapLines: tab.wrapLines ?? wrapsByDefault(tab.filePath),
          scrollTop: tab.scrollTop ?? 0,
          scrollLeft: tab.scrollLeft ?? 0,
          tocOpen: tab.tocOpen ?? false,
        }
      : undefined,
    viewerRevision: 0,
  }));
}

function terminalTabsFromWorkspace(workspace: PanelWorkspace): TerminalTab[] {
  return workspace.terminalTabs.map((tab) => ({ id: tab.id, cwd: tab.cwd, restored: true }));
}

/** A tab switch, a scroll, a keystroke in an editor's draft: the record is written
 *  after the panel settles, not per change — the record is small, but a write per
 *  keystroke is a JSON stringify of the whole panel on every key. A reader who keeps
 *  scrolling must not starve the write forever, so a change older than the max wait
 *  lands at once: a reload must never read a record from before the last second. */
const PANEL_WRITE_DEBOUNCE_MS = 250;
const PANEL_WRITE_MAX_WAIT_MS = 1000;

export interface PanelWorkspaceRestore {
  /** True once the panel's record has been read (and applied, when there was one). */
  hydrated: boolean;
  /** True when the record named a folder: the panel already owns a project. */
  hadCwd: boolean;
}

/**
 * Read the panel's record once, at mount, then keep it current.
 *
 * The read is a layout effect: the panel must be showing what it was showing
 * before the first paint, so a reload never flashes an empty panel and the shell's
 * own effects never see a panel of nothing that they then have to "fix".
 */
export function usePanelWorkspace(options: UsePanelWorkspaceOptions): PanelWorkspaceRestore {
  const [workspaceHydrated, setWorkspaceHydrated] = useState(false);
  const [hadCwd, setHadCwd] = useState(false);
  const {
    panelCwd, panelGitCwd, rightPanelOpen, rightPanelExpanded, fileTreeOpen, gitPanelOpen, gitPanelTab,
    panelTabOrder, fileTabs, terminalTabs, activeFileTabId, editorLayout,
    setPanelCwd, setPanelGitCwd, setRightPanelOpen, setRightPanelExpanded, setFileTreeOpen, setGitPanelOpen, setGitPanelTab,
    setPanelTabOrder, setFileTabs, setTerminalTabs, setActiveFileTabId, setEditorLayout,
  } = options;

  useLayoutEffect(() => {
    const workspace = readPanelWorkspace(getPref(APP_PREF_KEYS.panelWorkspace));
    if (workspace) {
      const tabs = [...fileTabsFromWorkspace(workspace), ...documentTabsFromWorkspace(workspace)];
      const shells = terminalTabsFromWorkspace(workspace);
      const activeTabId = panelActiveTabId(workspace);
      const tabIds = [...tabs.map((tab) => tab.id), ...shells.map((tab) => tab.id)];
      const layout = layoutFromPersisted(
        { groups: workspace.groups, activeGroupId: workspace.activeGroupId, ratio: workspace.splitRatio },
        tabIds,
      ) ?? createEditorLayout(tabIds, activeTabId && tabIds.includes(activeTabId) ? activeTabId : (tabIds[0] ?? null));
      if (workspace.cwd) {
        setPanelCwd(workspace.cwd);
        setHadCwd(true);
      }
      // The Git view's folder comes back as itself. A record from the build that had
      // one folder for both views seeds it from that folder, so the upgrade does not
      // open the Git view on nothing; after that the two are moved apart.
      setPanelGitCwd(workspace.gitCwd ?? workspace.cwd);
      setFileTabs(tabs);
      setTerminalTabs(shells);
      setEditorLayout(layout);
      setActiveFileTabId(activeTabId);
      setPanelTabOrder(workspace.tabOrder.filter((id) => tabIds.includes(id)));
      setRightPanelOpen(workspace.open);
      setRightPanelExpanded(workspace.open && workspace.expanded);
      setFileTreeOpen(workspace.fileTreeOpen);
      setGitPanelOpen(workspace.gitOpen && Boolean(workspace.gitCwd ?? workspace.cwd));
      setGitPanelTab(workspace.gitTab);
    } else {
      // An older build kept the panel's shells, and whether the panel was open, in
      // this tab's sessionStorage. Adopt them so the first load of this build
      // reopens the panel the reader left, then never consults that record again.
      try {
        const saved = restoreTerminalTabs(window.sessionStorage.getItem(TERMINAL_TABS_KEY));
        if (saved.tabs.length) {
          setTerminalTabs(saved.tabs);
          setRightPanelOpen(saved.open);
          if (saved.activeId) setActiveFileTabId(saved.activeId);
        }
      } catch {
        // Storage blocked: the panel starts as an empty panel.
      }
    }
    setWorkspaceHydrated(true);
    // Mount-only by design: the panel's record is read once, and every later change
    // is the panel's own (or nothing's) — a session switch must never re-read it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const latestRecordRef = useRef<PanelWorkspace | null>(null);
  const pendingSinceRef = useRef<number | null>(null);
  useEffect(() => {
    if (!workspaceHydrated) return;
    const record = panelWorkspaceRecord(options);
    latestRecordRef.current = record;
    const first = pendingSinceRef.current ?? Date.now();
    pendingSinceRef.current = first;
    const elapsed = Date.now() - first;
    const wait = elapsed >= PANEL_WRITE_MAX_WAIT_MS ? 0 : Math.min(PANEL_WRITE_DEBOUNCE_MS, PANEL_WRITE_MAX_WAIT_MS - elapsed);
    const id = window.setTimeout(() => {
      pendingSinceRef.current = null;
      setPrefJson(APP_PREF_KEYS.panelWorkspace, record);
    }, wait);
    return () => window.clearTimeout(id);
    // The record is exactly these fields; the options object is new every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    workspaceHydrated,
    panelCwd, panelGitCwd, rightPanelOpen, rightPanelExpanded, fileTreeOpen, gitPanelOpen, gitPanelTab,
    panelTabOrder, fileTabs, terminalTabs, activeFileTabId, editorLayout,
  ]);
  // A reload never runs React cleanups, so a change made in the debounce window is
  // lost with the page: the reader toggles word wrap, reloads, and the editor comes
  // back with the wrap off. `pagehide` is what a reload and a tab close both fire, and
  // it is the last moment the page can write.
  useEffect(() => {
    const flush = () => {
      if (latestRecordRef.current) setPrefJson(APP_PREF_KEYS.panelWorkspace, latestRecordRef.current);
    };
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, []);
  // Leave the page (a desktop window close, a hard navigation) with the record
  // written, not with a pending timer: the panel's memory is the point of it.
  useEffect(() => () => {
    if (latestRecordRef.current) setPrefJson(APP_PREF_KEYS.panelWorkspace, latestRecordRef.current);
  }, []);

  return { hydrated: workspaceHydrated, hadCwd };
}
