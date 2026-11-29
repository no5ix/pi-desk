"use client";

// Fork-owned: the right panel's own memory. The panel is not the conversation's —
// its tabs, file list, Git view, shells, split and open state survive a session
// switch, a project switch, closing the panel, and a reload — so this hook is the
// one writer and the one reader of that record (lib/panel-workspace.ts).

import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { APP_PREF_KEYS, getPref, setPrefJson } from "@/lib/app-prefs";
import {
  panelActiveTabId,
  panelFileTabId,
  readPanelWorkspace,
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
  rightPanelOpen: boolean;
  rightPanelExpanded: boolean;
  fileTreeOpen: boolean;
  gitPanelOpen: boolean;
  panelTabOrder: string[];
  fileTabs: Tab[];
  terminalTabs: TerminalTab[];
  activeFileTabId: string | null;
  editorLayout: EditorLayout;
  setPanelCwd: Dispatch<SetStateAction<string | null>>;
  setRightPanelOpen: Dispatch<SetStateAction<boolean>>;
  setRightPanelExpanded: Dispatch<SetStateAction<boolean>>;
  setFileTreeOpen: Dispatch<SetStateAction<boolean>>;
  setGitPanelOpen: Dispatch<SetStateAction<boolean>>;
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
    fileTreeOpen: options.fileTreeOpen,
    gitOpen: options.gitPanelOpen,
    activeTabId: options.activeFileTabId,
    tabOrder: [...options.panelTabOrder],
    fileTabs: options.fileTabs
      // A terminal, an artifact, a side chat and an untitled buffer are not file
      // tabs: the first three carry their own kind and the last has no path.
      .filter((tab) => !tab.kind && typeof tab.filePath === "string" && tab.filePath)
      .map((tab) => ({
        filePath: tab.filePath,
        label: tab.label,
        sourceSessionId: tab.sourceSessionId ?? null,
        diffSessionId: tab.diffSessionId ?? null,
        diffCommitSha: tab.diffCommitSha ?? null,
        compareWith: tab.compareWith ?? null,
        displayMode: tab.initialDisplayMode ?? tab.viewerState?.displayMode,
        page: tab.page,
      })),
    terminalTabs: options.terminalTabs.map((tab) => ({ id: tab.id, cwd: tab.cwd })),
    groups: layout.groups,
    activeGroupId: layout.activeGroupId,
    splitRatio: layout.ratio,
  };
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
    compareWith: tab.compareWith ?? null,
    initialDisplayMode: tab.displayMode,
    page: tab.page,
    viewerState: tab.displayMode
      ? { displayMode: tab.displayMode, wrapLines: false, scrollTop: 0, scrollLeft: 0 }
      : undefined,
    viewerRevision: 0,
  }));
}

function terminalTabsFromWorkspace(workspace: PanelWorkspace): TerminalTab[] {
  return workspace.terminalTabs.map((tab) => ({ id: tab.id, cwd: tab.cwd, restored: true }));
}

/** A tab switch, a scroll, a keystroke in an editor's draft: the record is written
 *  after the panel settles, not per change — the record is small, but a write per
 *  keystroke is a JSON stringify of the whole panel on every key. */
const PANEL_WRITE_DEBOUNCE_MS = 250;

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
    panelCwd, rightPanelOpen, rightPanelExpanded, fileTreeOpen, gitPanelOpen,
    panelTabOrder, fileTabs, terminalTabs, activeFileTabId, editorLayout,
    setPanelCwd, setRightPanelOpen, setRightPanelExpanded, setFileTreeOpen, setGitPanelOpen,
    setPanelTabOrder, setFileTabs, setTerminalTabs, setActiveFileTabId, setEditorLayout,
  } = options;

  useLayoutEffect(() => {
    const workspace = readPanelWorkspace(getPref(APP_PREF_KEYS.panelWorkspace));
    if (workspace) {
      const tabs = fileTabsFromWorkspace(workspace);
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
      setFileTabs(tabs);
      setTerminalTabs(shells);
      setEditorLayout(layout);
      setActiveFileTabId(activeTabId);
      setPanelTabOrder(workspace.tabOrder.filter((id) => tabIds.includes(id)));
      setRightPanelOpen(workspace.open);
      setRightPanelExpanded(workspace.open && workspace.expanded);
      setFileTreeOpen(workspace.fileTreeOpen);
      setGitPanelOpen(workspace.gitOpen && Boolean(workspace.cwd));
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
  useEffect(() => {
    if (!workspaceHydrated) return;
    const record = panelWorkspaceRecord(options);
    latestRecordRef.current = record;
    const id = window.setTimeout(() => {
      setPrefJson(APP_PREF_KEYS.panelWorkspace, record);
    }, PANEL_WRITE_DEBOUNCE_MS);
    return () => window.clearTimeout(id);
    // The record is exactly these fields; the options object is new every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    workspaceHydrated,
    panelCwd, rightPanelOpen, rightPanelExpanded, fileTreeOpen, gitPanelOpen,
    panelTabOrder, fileTabs, terminalTabs, activeFileTabId, editorLayout,
  ]);
  // Leave the page (a desktop window close, a hard navigation) with the record
  // written, not with a pending timer: the panel's memory is the point of it.
  useEffect(() => () => {
    if (latestRecordRef.current) setPrefJson(APP_PREF_KEYS.panelWorkspace, latestRecordRef.current);
  }, []);

  return { hydrated: workspaceHydrated, hadCwd };
}
