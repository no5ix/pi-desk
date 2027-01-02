"use client";

import { useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo, Fragment, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useRouter, useSearchParams } from "next/navigation";
import dynamic from "next/dynamic";
import { useGlobalKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { useNativeAppMenu } from "@/hooks/useNativeAppMenu";
import { selectProjectDirectoryNative } from "./ProjectPicker";
import { SessionSidebar } from "./SessionSidebar";
import { ChatWindow } from "./ChatWindow";
import { AppNoticeShelf } from "./AppNoticeShelf";
import { TopbarMoreMenu } from "./TopbarMoreMenu";
import { appNotify, updateAppNotice } from "@/lib/notification-store";
import { applyPanelWidthFold } from "@/lib/panel-fold-motion";
import { useScheduledRunNotifications } from "@/hooks/useScheduledRunNotifications";
import type { ChatScrollPosition } from "@/lib/chat-scroll-position";
import { clearDraft, registerDraftMirror } from "@/lib/draft-store";
import { isPinnedPanelTabId, movePanelTab, orderPanelTabs } from "@/lib/panel-tab-order";
import {
  activeGroup,
  closeTabs,
  collapseToSingleGroup,
  createEditorLayout,
  dropGroup,
  focusGroup,
  groupById,
  groupOfTab,
  isSplit,
  moveTab,
  moveTabWithinGroup,
  openInGroup,
  showTab,
  splitGroup,
  swapTab,
  withSplitRatio,
  type EditorGroup,
  type EditorLayout,
} from "@/lib/editor-groups";
import { TabBar, type Tab } from "./TabBar";
import {
  compareSelectAction,
  compareSourceAfterDelete,
  compareSourceAfterMove,
  compareTabId,
  compareTabLabel,
  compareWithBaselineAction,
} from "@/lib/file-compare-ui";
import { snapshotTempCompareDocument } from "@/lib/temp-compare-snapshot";
import { LazyTerminalPanel as TerminalPanel, preloadTerminalPanel } from "./LazyTerminalPanel";
import { errorMessage } from "@/lib/errors";

// Heavy, rarely-used surfaces are code-split out of the main bundle. The
// config modals may never be opened at all; FileViewer drags in markdown +
// syntax highlighting a second time and only matters once a file tab opens.
const FileViewer = dynamic(() => import("./FileViewer").then((m) => m.FileViewer), { ssr: false });
// The panel's Git view (branch tree → commits → diff) is opened by a button, not painted
// on load: it drags in the file viewer's diff view, so it is loaded on the first tap.
const GitPanel = dynamic(() => import("./GitPanel").then((m) => m.GitPanel), { ssr: false });
const FileExplorer = dynamic(() => import("./FileExplorer").then((m) => m.FileExplorer), { ssr: false });
const WorkspaceSearchPanel = dynamic(() => import("./WorkspaceSearchPanel").then((m) => m.WorkspaceSearchPanel), { ssr: false });
const TasksView = dynamic(() => import("./tasks/TasksView").then((m) => m.TasksView), { ssr: false });
const ScheduledView = dynamic(() => import("./scheduled/ScheduledView").then((m) => m.ScheduledView), { ssr: false });
// The Resource dashboard is a page, so it is a chunk: Monaco's model registry and the runtime's
// report are only pulled by the reader who opens it, never by the conversation's own bundle.
const ResourceDashboard = dynamic(() => import("./resources/ResourceDashboard").then((m) => m.ResourceDashboard), { ssr: false });
// The default-closed overlays and top-bar panels (upstream #2069): Settings drags in every
// settings section (MCP config, editors, fonts), the trust dialog only exists when a fresh
// folder needs trusting, and the system/tools panels a header button opens. None is painted
// until opened, so none ships in the initial chunk.
const SettingsPanel = dynamic(() => import("./SettingsPanel").then((m) => m.SettingsPanel), { ssr: false });
const ProjectTrustDialog = dynamic(() => import("./ProjectTrustDialog").then((m) => m.ProjectTrustDialog), { ssr: false });
const SystemPromptPanel = dynamic(() => import("./SystemPromptPanel").then((m) => m.SystemPromptPanel), { ssr: false });
const UserFirstPromptPanel = dynamic(() => import("./SystemPromptPanel").then((m) => m.UserFirstPromptPanel), { ssr: false });
const ToolDefinitionsPanel = dynamic(() => import("./ToolDefinitionsPanel").then((m) => m.ToolDefinitionsPanel), { ssr: false });
import { openFileTab, saveFileViewerState, setTabCompareSnapshot, setTabDraft, setTabDirty, setTabIndent, setTabLanguage } from "./file-tab-state";
import { keepDocumentTitle } from "@/lib/document-title";
import type { ProjectTrustFailure } from "./ProjectTrustDialog";
import { BranchNavigator, hasSessionBranches } from "./BranchNavigator";
import { TopbarElapsed } from "./TopbarElapsed";
import { TopbarSupervisorSwitch } from "./TopbarSupervisorSwitch";
import { PageKindGlyph, type PageKind } from "./PageKindIcon";
import { TasksModeSwitch, type TasksMode } from "./tasks/TasksModeSwitch";
import type { Mode as ScheduledViewMode } from "./scheduled/ScheduledView";
import { TopbarSubagents, countSubagents, countSideChats } from "./TopbarSubagents";
import { TopbarBackgroundTasksButton } from "./TopbarBackgroundTasksButton";
import { WebAuthLogoutButton } from "./WebAuthLogoutButton";
import { TopbarRuntimeStatus } from "./TopbarRuntimeStatus";
import { BackgroundTasksRunningProvider } from "./BackgroundTasksRunningContext";
import { useBackgroundTasksRunning } from "../hooks/useBackgroundTasksRunning";
import { BackgroundTasksPanel } from "./BackgroundTasksPanel";
import { TopbarBranchChip } from "./TopbarBranchChip";
import { TopbarEvaluatorChip } from "./TopbarEvaluatorChip";
import { TopbarProjectChip } from "./TopbarProjectChip";
import { TopbarContextChip } from "./TopbarContextChip";
import { UpdateReminder } from "./UpdateReminder";
import { useTheme } from "@/hooks/useTheme";
import { useFonts } from "@/hooks/useFonts";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { APP_PREF_KEYS, getPref, getPrefBool, getPrefJson, setPref } from "@/lib/app-prefs";
import { useViewportHeight } from "@/hooks/useViewportHeight";
import { useStandaloneSafeArea } from "@/hooks/useStandaloneSafeArea";
import { useResizablePanel } from "@/hooks/useResizablePanel";
import { useDesktopConnection } from "@/lib/desktop-connection";
import { isTauriDesktop, setCloseQuitsNative } from "@/lib/desktop-native";
import { canUseNativeMenu, menuPointBelow, showNativeMenu } from "@/lib/desktop-menu";
import { useNativeContextMenu } from "@/hooks/useNativeContextMenu";
import { DomContextMenuHost } from "./DomContextMenuHost";
import {
  encodeFilePathForApi,
  getFileName,
  getRelativeFilePath,
} from "@/lib/file-paths";
import { buildFileActionItems } from "@/lib/file-action-items";
import { requestFileOperation } from "@/lib/file-ops-client";
import { revealFileLabel } from "@/lib/file-context-menu";
import { openGitHubBlamePage } from "./git/git-api";
import { ChatConfirmDialog } from "./ChatConfirmDialog";
import { RenameFileDialog } from "./RenameFileDialog";
import { isPathInside } from "@/lib/file-links";
import { buildAtMentionText, buildFileAtMentionsText } from "@/lib/file-fuzzy";
import { PRODUCT_NAME } from "@/lib/branding";
import { isImeComposing } from "@/lib/ime";
import {
  resolveInitialNavigation,
  type PersistedWorkspace,
} from "@/lib/workspace-state";
import { useDesktopWorkspaceTabs } from "@/hooks/useDesktopWorkspaceTabs";
import { useWorkspaceAvailability } from "@/hooks/useWorkspaceAvailability";
import { WindowControls, useDesktopChrome, useReportDesktopReady, useWindowDrag } from "./desktop";
import { usePopTransition, useShownWhileClosing } from "@/hooks/usePopTransition";
import { ExtensionStatusList, visibleExtensionStatuses } from "./ExtensionStatusLine";
import { AgentSessionPanel, sessionTitle } from "./AgentSessionPanel";
import { SessionChatPanel } from "./SessionChatPanel";
import { newTerminalTab, type TerminalTab } from "./terminal-tab-state";
import { focusTerminalComposerFromTouch, focusTerminalInputFromTouch } from "@/lib/terminal-focus";
import { artifactPanelTab, artifactTabId, upsertArtifactTab, type ArtifactTab } from "./artifact-tabs";
import { ArtifactPanel } from "./ArtifactPanel";
import { ArtifactsView } from "./artifacts/ArtifactsView";
import { setArtifactOpener, useArtifactTitles } from "@/lib/artifact-store";
import { useAudio } from "@/hooks/useAudio";
import { copyText } from "@/lib/clipboard";
import { sendAgentCommand } from "@/lib/agent-client";
import {
  claimExtensionAttentionNotification,
  shouldShowBrowserNotification,
  showBrowserNotification,
} from "@/lib/browser-notifications";
import { setupPushSubscription } from "@/lib/push-client";
import { withTabOpen } from "@/lib/initial-navigation";
import { clearTabOpenSession, getTabOpen, setTabOpenNewSession, setTabOpenSession } from "@/lib/tab-session";
import { mergeCatalogRow } from "./session-catalog-helpers";
import { rekeyDraft } from "@/lib/draft-store";
import {
  clearLastOpen,
  getLastOpenSession,
  setLastOpenSession,
  workspaceKeyOf,
} from "@/lib/workspace-memory";
import {
  getDefaultRightPanelWidth,
  getRightPanelMaxWidth,
  getSidebarMaxWidth,
  MOBILE_MAX_WIDTH,
  RIGHT_PANEL_FALLBACK_WIDTH,
  RIGHT_PANEL_MAX_WIDTH,
  RIGHT_PANEL_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SPLIT_PANEL_MIN_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from "@/lib/panel-layout";
import { PANEL_GIT_TAB_ID, type PanelGitTab } from "@/lib/panel-workspace";
import {
  forgetNewSessionWorktreeForProject,
  forgetNewSessionWorktreePath,
  rememberNewSessionWorktree,
  resolveProjectRowTarget,
  resolveRememberedCheckout,
} from "@/lib/new-session-worktree-memory";
import { usePanelWorkspace } from "@/hooks/usePanelWorkspace";
import { useOverlayScrollbarScroll } from "@/hooks/useOverlayScrollbar";
import type { BlockingExtensionUiRequest, CacheWarmingInfo, ExtensionStatusItem, LeafChangeOptions, SessionInfo, SessionTreeNode, SessionWorkspaceKind } from "@/lib/types";
import { shouldShowUsageBreakdown, UNATTRIBUTED_USAGE_KEY } from "@/lib/usage-breakdown";
import { cacheWarmingRows } from "@/lib/cache-warming-display";
import type { McpErrorResponse, ProjectTrustStatus } from "@/lib/api-types";
import type { ChatInputHandle } from "./ChatInput";
import type { FileExplorerHandle } from "./FileExplorer";
import { useProjectBranch, useProjectIdentity, invalidateProjectBranch } from "@/hooks/useProjectBranch";
import type { SessionStatsInfo } from "@/lib/pi-types";
import type { FileViewerState } from "@/lib/file-viewer-state";
import {
  needsSaveTarget,
  persistencePathNoteKey,
  persistenceForTab,
  isPathlessDocument,
  writesThroughShell,
  type DocumentPersistence,
} from "@/lib/editor/document-persistence";
import type { ToolEntry } from "@/lib/tool-presets";
import { planAiMerge, planAiMergePush, type AiMergeRiskLevel } from "@/lib/ai-merge";
import { planAiRebase } from "@/lib/ai-rebase";
import { publishGitViewStatusNotice } from "./git/git-status-bridge";
import { gitOperationErrorSummary } from "@/lib/git/operation-labels";
import {
  createAgentHandoffSession,
  createAiMergeSession,
  pushMergedBranch,
  sendAgentHandoffPrompt,
  sendAiMergePrompt,
} from "@/lib/ai-merge-session";
import {
  forgetWebSaveHandle,
  recallWebSaveHandle,
  writeWithHandle,
} from "@/lib/browser-save";
import { closeEditorDocumentsNotIn, reportEditorDocumentText } from "@/lib/editor/model-registry";
import type { IndentSetting } from "@/lib/editor/document-settings";
import {
  orderProjectMenuRoots,
  readAddedProjects,
  removeAddedProject,
  upsertAddedProject,
  writeAddedProjects,
} from "@/lib/added-projects";
import type { AgentMergeOutcome, AgentRebaseOutcome } from "@/lib/git/types";
import {
  buildProjectTabUrl,
  nextUntitledIndex,
  stripFileListParam,
  untitledIndexOfTabId,
  untitledTabId,
  UNTITLED_DEFAULT_LANGUAGE,
} from "@/lib/untitled-tab";
import { languageForPath } from "@/lib/editor/language";
import { chooseProjectDirectory } from "@/lib/project-directory-pick";
import {
  isSaveableFileName,
  serverFileExists,
  suggestedSaveFileName,
  writeBufferToServerFile,
} from "@/lib/save-untitled-file";
import { joinFilePath } from "@/lib/file-paths";
import { type AppPopoverMenuItem } from "./AppPopoverMenu";
import { FileListProjectMenu } from "./FileListProjectMenu";
import { DirectoryPicker } from "./DirectoryPicker";
import { SaveFileNameDialog } from "./SaveFileNameDialog";
import { useAnchoredMenu } from "@/hooks/useAnchoredMenu";
import { countEvaluatorRuns, getSessionFamily, isHiddenRelation, sideChatTitle } from "@/lib/session-family";
import { clearSendLaterDockPage, markSendLaterDockPage } from "@/lib/send-later";
import { createSideChat, deleteSideChat } from "@/lib/side-chat-client";
import { addSideTab, pruneSideTabs, readSideTabs, SIDE_TABS_KEY, writeSideTabs, type SideTab } from "@/lib/side-tabs";
import { getLastSettingsSection, type SettingsSection } from "@/lib/settings-navigation";
import { readJsonOrThrow } from "@/lib/fetch-json";
import { archivedProjectRootFor, restoreProjectRoot } from "@/lib/archived-projects";
import { recordRecentExternalFolder } from "@/lib/recent-external-folders";
import { getProjectDisplayName } from "@/lib/project-display";
import {
  AGENT_PANEL_EDGE_GUTTER,
  SESSION_STATS_STACK_WIDTH,
  SYSTEM_PROMPT_PANEL_WIDTH,
  TOOLS_PANEL_WIDTH,
  placeAgentsPanel,
  placeHeaderCard,
  BACKGROUND_TASKS_PANEL_WIDTH,
} from "@/lib/top-panel-placement";

type SessionCopyField = "file" | "id" | "projectDir" | "gitBranch" | "gitWorktree";
/** A page covering the chat area, named by `?view=`. */
type WorkspaceView = "tasks" | "scheduled" | "artifacts" | "resources" | null;

function parseWorkspaceView(value: string | null | undefined): WorkspaceView {
  return value === "tasks" || value === "scheduled" || value === "artifacts" || value === "resources" ? value : null;
}
type AutoNameStatus =
  | { kind: "idle" }
  | { kind: "naming" }
  | { kind: "success" }
  | { kind: "error"; message: string };
const FILE_TREE_DEFAULT_WIDTH = 300;
// The Agents panel's width and its drop live in lib/top-panel-placement.ts, where the
// placement is measured: a card hangs below the header and keeps a gutter from the
// column's edges, so its corners and its shadow sit on the page.
const FILE_TREE_MIN_WIDTH = 160;
const FILE_TREE_MAX_WIDTH = 520;
const FILE_TREE_PREVIEW_MIN_WIDTH = 240;
// Below this panel width the tree steps aside while a file or terminal is
// shown: the viewer's toolbar (path, mode switch, actions) needs ~320px, and a
// tree at its minimum beside it left the preview clipped. The minimum is the
// tree's own row (its name and four 24px controls) at the width a reader can
// still scan, and the reader drags it as narrow as that: 220px was the floor
// the row's width happened to land on, not a choice about the tree.
const FILE_TREE_AUTO_COLLAPSE_WIDTH = FILE_TREE_MIN_WIDTH + 320;
/**
 * How long the settings dialog is kept mounted after a close, so its exit
 * animation plays: the shared `native-backdrop-out` / `native-modal-out`
 * keyframes in `app/native-theme.css` run for `--dur-base` (180ms). Same length
 * as `DIRECTORY_PICKER_CLOSE_MS`, the other dialog that animates out.
 */
const SETTINGS_EXIT_MS = 180;

/**
 * The right panel's Git tab. A pinned tab, not a file: its id never becomes the
 * panel's active file tab, so the file and terminal tabs keep their own
 * activation and the view's open state stays the single `gitPanelOpen` flag the
 * strip's glyph, the file tabs and the keepalive already share.
 */
const GIT_PANEL_TAB_ID = PANEL_GIT_TAB_ID;

/** One empty project list for the composer's chip when a session owns the row:
 *  a fresh `[]` per shell render defeats `memo(ChatWindow)` on every beat. */
const NO_PROJECT_OPTIONS: string[] = [];


/** The `+` menu's glyphs: a terminal, a file, a folder, a blank document. */
const MENU_ICON = {
  width: 14,
  height: 14,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.75,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

function OpenMenuTerminalIcon() {
  return (
    <svg {...MENU_ICON}>
      <polyline points="4 17 10 11 4 5" />
      <line x1="12" y1="19" x2="20" y2="19" />
    </svg>
  );
}

function OpenMenuFileIcon() {
  return (
    <svg {...MENU_ICON}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" />
      <path d="M14 3v5h5" />
    </svg>
  );
}

function OpenMenuFolderIcon() {
  return (
    <svg {...MENU_ICON}>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
    </svg>
  );
}

function OpenMenuTempFileIcon() {
  return (
    <svg {...MENU_ICON}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" />
      <path d="M14 3v5h5" />
      <path d="M12 12v5" />
      <path d="M9.5 14.5h5" />
    </svg>
  );
}

function parkedNewSessionDraftKey(cwd: string): string {
  return `parked-new:${cwd}`;
}

/**
 * The panel's "show this tab" setter: a tab id, `null`, or the functional form
 * the close handlers already used. It is a type because the panel's active tab is
 * no longer a `useState` — it is the active group's answer, and the writers keep
 * the shape they had.
 */
type ActiveTabSetter = (next: string | null | ((current: string | null) => string | null)) => void;

export function AppShell() {

  const router = useRouter();
  const searchParams = useSearchParams();
  const [desktopMode] = useState(() => isTauriDesktop());
  const [persistedWorkspace] = useState(() => (
    desktopMode ? getPrefJson<PersistedWorkspace>(APP_PREF_KEYS.workspace) : null
  ));
  const [initialNavigation, setInitialNavigation] = useState(() => resolveInitialNavigation(searchParams, persistedWorkspace));
  // Subscribed for its side effects only: this hook installs the shared theme
  // store's listener for the app's lifetime, so an "auto" preference keeps
  // following OS scheme changes and the resolved palette keeps being mirrored
  // into the desktop config while the settings dialog is closed. The sidebar's
  // sun/moon toggle was removed — theme selection lives in Settings → General.
  useTheme();
  useFonts();
  const { locale, t: translate } = useI18n();
  const isMobile = useIsMobile();
  useViewportHeight();
  // An installed iPhone app draws the status bar over the page and reports the
  // top inset as 0; the attribute this sets is what native-theme.css's shell
  // insets hang on.
  useStandaloneSafeArea();

  // Once the user has granted notification permission, register a Web Push
  // subscription so the server can notify backgrounded PWAs (notably iOS,
  // which suspends page JS and never receives the SSE completion event).
  useEffect(() => {
    if (typeof window === "undefined" || !("Notification" in window)) return;
    if (Notification.permission !== "granted") return;
    void setupPushSubscription(locale);
  }, [locale]);
  // Audio ownership lives here (not in ChatWindow) so the completion tone can
  // also fire for tasks finishing in a non-active workspace whose ChatWindow
  // is not mounted. ChatWindow receives the audio callbacks as props.
  const { soundEnabled, onSoundToggle, playDoneSound, unlockAudio, soundEnabledRef } = useAudio();
  const [quoteSelectionEnabled, setQuoteSelectionEnabled] = useState(true);
  useEffect(() => {
    // Opt-out pref: absent storage means enabled (default on).
    setQuoteSelectionEnabled(getPrefBool(APP_PREF_KEYS.quoteSelectionEnabled, true));
  }, []);
  const handleQuoteSelectionChange = useCallback((enabled: boolean) => {
    setQuoteSelectionEnabled(enabled);
    setPref(APP_PREF_KEYS.quoteSelectionEnabled, String(enabled));
  }, []);
  const notifiedAttentionRequestIdsRef = useRef(new Set<string>());
  // The browser's completion tone belongs to a notification that is being delivered. A
  // scheduled run raises one of its own (the desktop row, the browser notification), so
  // this is its tone. A session that finishes in a background tab plays nothing here: the
  // app that runs Pi announces that run (lib/task-completion-server.ts — the macOS row,
  // the phone push, the ntfy message), and a page tone stacked on top of that announced
  // every background run unasked.
  const handleScheduledRunDone = useCallback(() => {
    if (soundEnabledRef.current) playDoneSound();
  }, [playDoneSound, soundEnabledRef]);
  const [selectedSession, setSelectedSession] = useState<SessionInfo | null>(null);
  const [chatWorkspaceCwd, setChatWorkspaceCwd] = useState<string | null>(null);
  const [newSessionWorkspaceKind, setNewSessionWorkspaceKind] = useState<SessionWorkspaceKind>("project");
  // Resolve the hidden chat cwd independently of the sidebar's session poll so
  // a chat URL or restored blank composer is classified on the first render.
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/chat-workspace", { cache: "no-store", signal: controller.signal })
      .then((response) => response.ok ? response.json() as Promise<{ cwd?: string }> : null)
      .then((data) => {
        if (data?.cwd) setChatWorkspaceCwd(data.cwd);
      })
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
      });
    return () => controller.abort();
  }, []);
  // The Scheduled and Artifacts pages cover the chat area without unmounting
  // it, so the open session keeps its state. At most one is open (`?view=`).
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>(() => parseWorkspaceView(searchParams?.get("view")));
  const tasksOpen = workspaceView === "tasks";
  // The Tasks page's mode (list | calendar) is the header's: the switch rides the title row
  // beside the page's name (see the title-line render below), so the shell owns the value and
  // the persisted pref, and TasksView only reads the mode. The key stays out of
  // PERSISTED_APP_PREF_KEYS (lib/app-prefs.test.mjs pins that).
  const [tasksMode, setTasksMode] = useState<TasksMode>(() => (getPref(APP_PREF_KEYS.tasksMode) === "calendar" ? "calendar" : "list"));
  const handleTasksModeChange = useCallback((next: TasksMode) => {
    setTasksMode(next);
    setPref(APP_PREF_KEYS.tasksMode, next);
  }, []);
  const scheduledOpen = workspaceView === "scheduled";
  const artifactsOpen = workspaceView === "artifacts";
  const resourcesOpen = workspaceView === "resources";
  const pageOpen = workspaceView !== null;
  // Read by restoreWorkspaceContext and handleSelectSession; those identities
  // must not change when a page opens.
  const pageOpenRef = useRef(pageOpen);
  pageOpenRef.current = pageOpen;
  // A shell-driven `router.replace` lands in a transition commit **later** than
  // the state it belongs to. The URL→state effect below (keyed on searchParams)
  // must not read the address bar in that window: between the two commits the URL
  // still names the session the page has just left. Measured on the project row's
  // “+”: handleNewSession cleared the selection, the effect saw the stale
  // `?session=` before the `?cwd=` write landed, and handleOpenSession(isRestore)
  // reopened the old conversation — the “+” appeared to do nothing. Every shell URL
  // write marks itself in flight; any searchParams commit releases the flag; while
  // it is set the effect follows only navigation the shell did not write
  // (Back/Forward, a pasted link). Declared before every replace site so the
  // callbacks can name it.
  const urlWritePendingRef = useRef(false);
  const replaceUrl = useCallback((url: string) => {
    const path = window.location.pathname;
    const target = url.startsWith("?")
      ? `${path}${url}`
      : url.startsWith("/")
        ? url
        : `${path}?${url}`;
    // A write to the URL the address bar already carries lands no searchParams
    // commit, so it must never arm the in-flight flag — a flag with no landing
    // commit would mute the URL→state effect for the rest of the page's life.
    if (target === `${path}${window.location.search}`) return;
    urlWritePendingRef.current = true;
    router.replace(url, { scroll: false });
  }, [router]);
  useEffect(() => {
    urlWritePendingRef.current = false;
  }, [searchParams]);
  const [explorerUploadBusy, setExplorerUploadBusy] = useState(false);
  const fileExplorerRef = useRef<FileExplorerHandle>(null);
  // Overlay-style scrollbar: the file list's thumb is painted only while the tree is moving,
  // so the column at rest carries no bar. `is-scrolling` is the state and the sheet in
  // app/native-theme.css paints the thumb; `hooks/useOverlayScrollbar.ts` owns the beat it
  // fades on, which is one implementation for the file list, the sidebar's tree, the
  // Artifacts list and the Git view.
  const fileTreeScrollRef = useRef<HTMLDivElement>(null);
  const handleFileTreeScroll = useOverlayScrollbarScroll<HTMLDivElement>();
  // The panel is a preview surface; keep the file index hidden until asked for.
  const [fileTreeOpen, setFileTreeOpen] = useState(false);
  // The File List column opens and closes as a slide (lib/panel-fold-motion.ts).
  // The column stays mounted; `closed` is the only phase that hides it. A user
  // toggle sets `entering` / `leaving` in the same event as visibility, while
  // automatic workspace restores settle directly at full width without animation.
  const [fileTreeFoldPhase, setFileTreeFoldPhase] = useState<"open" | "entering" | "leaving" | "closed">("closed");
  const fileTreePanelRef = useRef<HTMLDivElement>(null);
  // Measured width of the panel body; drives the narrow-panel auto-collapse.
  const [panelBodyWidth, setPanelBodyWidth] = useState(0);
  const panelBodyObserverRef = useRef<ResizeObserver | null>(null);
  const panelBodyRef = useCallback((node: HTMLDivElement | null) => {
    panelBodyObserverRef.current?.disconnect();
    panelBodyObserverRef.current = null;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      setPanelBodyWidth(Math.round(entry.contentRect.width));
    });
    observer.observe(node);
    panelBodyObserverRef.current = observer;
  }, []);
  // The user reopened the tree while the panel is narrow; cleared whenever the
  // panel crosses the threshold, so widening and narrowing again re-collapses.
  const [fileTreeNarrowOverride, setFileTreeNarrowOverride] = useState(false);
  /**
   * The two numbers behind the Git button's badge.
   *
   * The file list reports the changed files of **its** folder; the Git view reports
   * the changed files of **its own** repository (`gitCwd`). The panel's two folders
   * are independent by design, so the tree's number is not the number the Git
   * button may wear: the badge is the reason to open the view, and the view lists
   * the files of the checkout it reads. The view's number therefore wins **while
   * the view is on screen**. It cannot win after that: the view reads its working
   * tree with `enabled: active`, a hidden view keeps its answer on the shelf and
   * reports nothing (the panel's keep-in-memory rule), so the number it last handed
   * out is a number from the last time the reader had the view open — and the badge
   * is read from the editor, where the view is by definition closed. A commit and
   * push made in the view left the badge at the old count: 0 files in the Commit
   * panel, 5 on the way in. While the view is hidden the tree's live count is the
   * badge, and the shell moves the tree's read when the view mutates the repository
   * (`onRepositoryChanged`), so the two follow one gesture.
   */
  const [treeChangesCount, setTreeChangesCount] = useState(0);
  const [gitViewChangesCount, setGitViewChangesCount] = useState<number | null>(null);
  const [sessionCatalog, setSessionCatalog] = useState<SessionInfo[]>([]);
  const [availableProjectRoots, setAvailableProjectRoots] = useState<string[]>([]);
  /**
   * The folders the user opened through `Open Project/Folder`, by canonical path.
   * The sidebar's list is derived from the sessions on disk, so a folder adopted
   * with a clean composer is not in it — and `Open Folder` creates no session, so
   * the folder the user just chose vanished on the next restart (see
   * lib/added-projects.ts).
   */
  const [addedProjectRoots, setAddedProjectRoots] = useState<string[]>(() => readAddedProjects());
  useEffect(() => {
    writeAddedProjects(addedProjectRoots);
  }, [addedProjectRoots]);
  const handleSessionsChange = useCallback((sessions: SessionInfo[]) => {
    setSessionCatalog((previous) => {
      if (previous === sessions) return previous;
      // The sidebar reports its list on its own cadence; the same conversations
      // arrive as a fresh array. A new identity here re-renders the shell (and
      // the chat page through `selectedSession`) a couple of times a second
      // with nothing changed — the beats that land on a 220 ms card fold and
      // stutter it. Same content, same array, no render.
      if (
        previous.length === sessions.length &&
        JSON.stringify(previous) === JSON.stringify(sessions)
      ) {
        return previous;
      }
      return sessions;
    });
    // The sidebar hydrates metadata after the selected session has already
    // mounted. Merge that update into the active session without changing the
    // ChatWindow key or restarting its history load.
    setSelectedSession((current) => {
      if (!current) return current;
      const refreshed = sessions.find((session) => session.id === current.id);
      return refreshed ? mergeCatalogRow(current, refreshed) : current;
    });
  }, []);
  const sessionsWithSelection = useMemo(() => {
    if (!selectedSession) return sessionCatalog;
    return [
      ...sessionCatalog.filter((session) => session.id !== selectedSession.id),
      selectedSession,
    ];
  }, [selectedSession, sessionCatalog]);
  const activeSessionFamily = useMemo(
    () => getSessionFamily(sessionsWithSelection, selectedSession?.id),
    [selectedSession?.id, sessionsWithSelection],
  );
  const [runningSessionIds, setRunningSessionIds] = useState<Set<string>>(() => new Set());
  // **Send now**'s optimistic running mark: the conversation the chat page put at work at the
  // click. The scheduler's run reaches the running feed (`/api/agent/running/events`) seconds
  // later, and that feed alone keeps the mark after this frame; the send's failure path clears
  // it with null. One conversation at a time — the page sends one prompt per click.
  const [sendNowRunningId, setSendNowRunningId] = useState<string | null>(null);
  useEffect(() => {
    if (sendNowRunningId && runningSessionIds.has(sendNowRunningId)) setSendNowRunningId(null);
  }, [runningSessionIds, sendNowRunningId]);
  const handleRunningSessionIdsChange = useCallback((ids: Set<string>) => {
    setRunningSessionIds((previous) => {
      if (previous.size === ids.size && [...ids].every((id) => previous.has(id))) return previous;
      return ids;
    });
  }, []);
  // The temporary id distinguishes consecutive fresh composers in one cwd.
  const [newSessionCwd, setNewSessionCwd] = useState<string | null>(null);
  const [newSessionDraftId, setNewSessionDraftId] = useState("initial");
  const activeNewSessionDraftKeyRef = useRef<string | null>(null);
  const [initialCwdStatus, setInitialCwdStatus] = useState<"idle" | "validating" | "ready" | "error">(
    () => initialNavigation.requestedCwd ? "validating" : "idle",
  );
  const [initialCwdError, setInitialCwdError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [sessionKey, setSessionKey] = useState(0);
  const sessionScrollPositionsRef = useRef(new Map<string, ChatScrollPosition>());
  const handleSessionScrollPositionChange = useCallback((sessionId: string, position: ChatScrollPosition) => {
    sessionScrollPositionsRef.current.set(sessionId, position);
  }, []);
  const [searchTarget, setSearchTarget] = useState<{ sessionId: string; entryId: string; blockIndex?: number } | null>(null);
  const handleSearchTargetHandled = useCallback((target: { sessionId: string; entryId: string }) => {
    setSearchTarget((current) => current === target ? null : current);
  }, []);
  // A finished run's signal to the file tabs: a diff a run moved re-reads. The file list
  // is deliberately **not** on this channel any more — the report was that opening the
  // Git view or the file list read them again by themselves, so the tree keeps what it
  // listed and answers only its folder, its switches and its own refresh button
  // (components/FileExplorer.tsx).
  const [explorerRefreshKey, setExplorerRefreshKey] = useState(0);
  // The panel's Git view: one open flag, and the view itself owns its three levels
  // (components/GitPanel.tsx). Nothing is read while it is closed — the view reads on
  // open, and its buttons are the only other way a git command runs.
  const [gitPanelOpen, setGitPanelOpen] = useState(false);
  const [gitPanelTab, setGitPanelTab] = useState<PanelGitTab>("branches");
  const [settingsSection, setSettingsSection] = useState<SettingsSection | null>(null);
  // The dialog animates in and out. Closing therefore keeps the panel mounted for
  // SETTINGS_EXIT_MS: unmounting it on the click would drop the sheet mid-fade and
  // the disappearance would not be seen. Same duration as the CSS exit keyframe.
  const [settingsClosing, setSettingsClosing] = useState(false);
  const settingsExitRef = useRef<number | null>(null);
  // Shortcuts open their section; only the plain Settings button opens a phone's list of sections (P1).
  const [settingsOpenAtHome, setSettingsOpenAtHome] = useState(false);
  useNativeContextMenu();
  const [modelsRefreshKey, setModelsRefreshKey] = useState(0);
  const closeSettings = useCallback(() => {
    if (!settingsSection || settingsClosing) return;
    setSettingsOpenAtHome(false);
    setModelsRefreshKey((key) => key + 1);
    setSettingsClosing(true);
    settingsExitRef.current = window.setTimeout(() => {
      settingsExitRef.current = null;
      setSettingsSection(null);
      setSettingsClosing(false);
    }, SETTINGS_EXIT_MS);
  }, [settingsClosing, settingsSection]);
  // Opening a section during an exit re-uses the mounted panel: the timer is the only
  // thing that unmounts it, so cancelling the exit belongs to the open, next to the
  // state it changes. It must not live in an effect watching `[settingsClosing,
  // settingsSection]`: while the exit plays the section is *still* the one being closed,
  // so such an effect cancelled every close the moment it started — the sheet snapped
  // back into its entrance, which read as a dialog that would not close and had no
  // animation at all.
  const openSettings = useCallback((section: SettingsSection) => {
    if (settingsExitRef.current !== null) {
      window.clearTimeout(settingsExitRef.current);
      settingsExitRef.current = null;
    }
    setSettingsClosing(false);
    setSettingsSection(section);
  }, []);
  useEffect(() => () => {
    if (settingsExitRef.current !== null) window.clearTimeout(settingsExitRef.current);
  }, []);
  const topMoreCloseRef = useRef<(() => void) | null>(null);
  const topMoreOpenRef = useRef(false);
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
  const shortcutHelpDialogRef = useRef<HTMLDivElement | null>(null);
  const [projectTrust, setProjectTrust] = useState<ProjectTrustStatus | null>(null);
  const [projectTrustDialogOpen, setProjectTrustDialogOpen] = useState(false);
  const [projectTrustBusy, setProjectTrustBusy] = useState(false);
  const [projectTrustError, setProjectTrustError] = useState<ProjectTrustFailure | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(() => !initialNavigation.sidebarCollapsed);
  const desktopSidebarOpenRef = useRef(!initialNavigation.sidebarCollapsed);
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  const [rightPanelExpanded, setRightPanelExpanded] = useState(false);
  // The badge's live source: the Git view's own number while the view is on screen,
  // the file list's live count the moment it is not (see the two numbers above).
  const changesCount = rightPanelOpen && gitPanelOpen && gitViewChangesCount !== null
    ? gitViewChangesCount
    : treeChangesCount;
  /**
   * The Git view ran a git command that moved the repository: a stage, a commit, a
   * push, a shelve.
   *
   * The file list's changed-file marks and its count follow files on disk, and a
   * commit changes no working file — the tree's watchers stay quiet, so the tree
   * keeps listing the files that are now committed. The shell is the only one that
   * knows the view ran the command, and the tree's count is the badge's live number
   * while the Git view is closed, so one press asks the tree to look again.
   */
  const handleGitRepositoryChanged = useCallback(() => {
    fileExplorerRef.current?.refresh();
    // The file tabs' diffs are the same news. A commit, a stage, an unstage, a
    // stash or a checkout moves what `git diff` answers for every open file, and
    // moves no file-watcher event, so a Diff tab left open after the reader
    // committed kept painting the change the commit had just retired. This is an
    // event — the Git view says it ran a command — not a poll.
    setExplorerRefreshKey((key) => key + 1);
  }, []);
  const rightPanelFullWidth = rightPanelOpen && rightPanelExpanded && !isMobile;
  /**
   * The phone's expanded panel is not a wider column: the card is the screen.
   * The strip's expand button is kept on the phone for exactly this, and the CSS
   * answers `right-panel-full-width` at phone width with the viewport. The desktop
   * rule (`!isMobile`) used to keep the class off the phone, so the button was
   * pressed, its state moved, and the card did not change.
   *
   * One expand control in the right bar, and it is this one: the Git view's header
   * carries no second one.
   */
  const rightPanelViewportFull = rightPanelOpen && rightPanelExpanded && isMobile;
  const rightPanelExpandedVisual = rightPanelFullWidth || rightPanelViewportFull;
  useEffect(() => {
    const preload = () => {
      // A failed speculative load must not make the on-demand loader's state
      // sticky; opening the panel below retries the same import.
      void preloadTerminalPanel().catch(() => {});
    };
    if (rightPanelOpen) {
      preload();
      return;
    }
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(preload, { timeout: 2_000 });
      return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(preload, 1_000);
    return () => window.clearTimeout(id);
  }, [rightPanelOpen]);
  useEffect(() => {
    // A closed panel starts unexpanded.
    if (!rightPanelOpen) setRightPanelExpanded(false);
  }, [rightPanelOpen]);
  useEffect(() => {
    // Crossing the phone/desktop boundary changes what "expanded" means — a
    // column that spans the chat, or the whole viewport — so a crossing starts
    // fresh rather than carrying a state whose meaning moved.
    setRightPanelExpanded(false);
  }, [isMobile]);
  const [mobileSidebarReady, setMobileSidebarReady] = useState(false);
  // The desktop window has no native title bar. macOS keeps its traffic lights
  // and only needs the top bar inset for them; other platforms get the buttons
  // from <WindowControls />, which renders nothing in a browser build.
  const desktopChrome = useDesktopChrome();
  // The macOS traffic lights float over the window's top-left corner (Overlay
  // title bar), so whichever 48px row sits there makes room for them. The
  // sidebar header owns that corner while the sidebar is open; the top bar does
  // when it is hidden (or on the drawer layout); a file panel that covers the
  // window (full width, or the mobile layout) covers the top bar too, so its tab
  // strip takes over — and becomes the window's drag handle, since the top bar
  // it hides was the only other one.
  const macLightsOverTopbar = desktopChrome.isMacOS && (!sidebarOpen || isMobile);
  const macLightsOverPanel = desktopChrome.isMacOS && rightPanelOpen && (rightPanelFullWidth || isMobile);
  const windowDrag = useWindowDrag();
  const sidebarWidthRef = useRef(SIDEBAR_DEFAULT_WIDTH);
  const rightPanelWidthRef = useRef(RIGHT_PANEL_FALLBACK_WIDTH);
  const fileTreeWidthRef = useRef(FILE_TREE_DEFAULT_WIDTH);
  const getResponsiveRightPanelWidth = useCallback(
    () => typeof window === "undefined"
      ? RIGHT_PANEL_FALLBACK_WIDTH
      : getDefaultRightPanelWidth(window.innerWidth),
    [],
  );
  const getResponsiveSidebarMaxWidth = useCallback(
    () => typeof window === "undefined"
      ? SIDEBAR_MAX_WIDTH
      : getSidebarMaxWidth({
        viewportWidth: window.innerWidth,
        rightPanelOpen,
        rightPanelWidth: rightPanelWidthRef.current,
      }),
    [rightPanelOpen],
  );
  const getResponsiveRightPanelMaxWidth = useCallback(
    () => typeof window === "undefined"
      ? RIGHT_PANEL_MAX_WIDTH
      : getRightPanelMaxWidth({
        viewportWidth: window.innerWidth,
        sidebarOpen,
        sidebarWidth: sidebarWidthRef.current,
      }),
    [sidebarOpen],
  );
  const sidebarResizer = useResizablePanel({
    ariaLabel: translate("layout.resizeSidebar"),
    cssVariable: "--sidebar-width",
    defaultWidth: SIDEBAR_DEFAULT_WIDTH,
    getMaxWidth: getResponsiveSidebarMaxWidth,
    growthDirection: "right",
    maxWidth: SIDEBAR_MAX_WIDTH,
    minWidth: SIDEBAR_MIN_WIDTH,
    storageKey: "pi-sidebar-width",
    widthRef: sidebarWidthRef,
  });
  const rightPanelResizer = useResizablePanel({
    ariaLabel: translate("layout.resizeFilePanel"),
    cssVariable: "--right-panel-width",
    defaultWidth: RIGHT_PANEL_FALLBACK_WIDTH,
    getDefaultWidth: getResponsiveRightPanelWidth,
    getMaxWidth: getResponsiveRightPanelMaxWidth,
    growthDirection: "left",
    maxWidth: RIGHT_PANEL_MAX_WIDTH,
    minWidth: RIGHT_PANEL_MIN_WIDTH,
    storageKey: "pi-right-panel-width",
    widthRef: rightPanelWidthRef,
  });
  const getFileTreeMaxWidth = useCallback(
    () => {
      // The panel's **measured** width is the truth for the tree's cap. The
      // resizer's own width is not: expanding the panel to full width changes
      // the CSS, not `pi-right-panel-width`, so a tree capped by that number
      // stayed welded to `FILE_TREE_MIN_WIDTH` after a min-width panel was
      // expanded, and its divider dragged for nothing. The measurement also
      // covers the phone (the panel is the viewport) and the compact layout.
      const availablePanelWidth = panelBodyWidth > 0
        ? panelBodyWidth
        : typeof window === "undefined"
          ? rightPanelWidthRef.current
          : window.innerWidth < MOBILE_MAX_WIDTH
            ? window.innerWidth
            : window.innerWidth < SPLIT_PANEL_MIN_WIDTH
              ? Math.min(560, window.innerWidth - 48)
              : rightPanelWidthRef.current;
      return Math.max(
        FILE_TREE_MIN_WIDTH,
        Math.min(
          FILE_TREE_MAX_WIDTH,
          availablePanelWidth - FILE_TREE_PREVIEW_MIN_WIDTH,
        ),
      );
    },
    // The measurement is what makes the cap move when the panel is expanded,
    // narrowed by the viewport, or dragged; `useResizablePanel` re-clamps the
    // tree whenever this callback's identity changes.
    [panelBodyWidth],
  );
  const fileTreeResizer = useResizablePanel({
    ariaLabel: translate("layout.resizeFileTree"),
    cssVariable: "--file-tree-width",
    defaultWidth: FILE_TREE_DEFAULT_WIDTH,
    getMaxWidth: getFileTreeMaxWidth,
    // The tree sits at the panel's left edge (CSS order), so it grows rightward.
    growthDirection: "right",
    maxWidth: FILE_TREE_MAX_WIDTH,
    minWidth: FILE_TREE_MIN_WIDTH,
    storageKey: "pi-file-tree-width",
    widthRef: fileTreeWidthRef,
  });
  const reclampSidebarWidth = sidebarResizer.reclampWidth;
  const reclampRightPanelWidth = rightPanelResizer.reclampWidth;
  const reclampFileTreeWidth = fileTreeResizer.reclampWidth;
  const rightPanelWidth = rightPanelResizer.width;
  // On mobile the sidebar is an overlay drawer; hide it by default so the chat
  // is visible on load. Runs once the breakpoint resolves after hydration.
  useEffect(() => {
    setSidebarOpen(isMobile ? false : desktopSidebarOpenRef.current);
  }, [isMobile]);
  // The panel never closes itself. The old width listener that closed it when the
  // viewport crossed under the split width is gone: a panel that vanishes because
  // the window was resized, because a session was clicked, because the last tab
  // was closed, is the regression this pins. On a phone the open panel becomes the
  // full-viewport card (`rightPanelViewportFull`), so it stays where the reader put
  // it, and only the panel's own controls — the topbar's toggle, the strip's `×`,
  // the backdrop, `⌘\` — take it away.
  useEffect(() => {
    setMobileSidebarReady(true);
  }, []);
  useEffect(() => {
    if (!rightPanelOpen) return;
    reclampSidebarWidth();
    reclampRightPanelWidth();
    reclampFileTreeWidth();
  }, [reclampFileTreeWidth, reclampRightPanelWidth, reclampSidebarWidth, rightPanelOpen, rightPanelWidth]);
  const chatInputRef = useRef<ChatInputHandle | null>(null);
  const [pendingQuotePrompt, setPendingQuotePrompt] = useState<{ sessionId: string; text: string } | null>(null);
  /**
   * A prompt a panel asked the shell to send as the **first** message of a new
   * session in a project (`AI Merge`). The chat sends it once, through the same
   * one-shot `initialPrompt` the quote and the side chat use, and it is cleared
   * when the send starts, so a tab switch never re-sends it.
   */
  const [pendingAutoPrompt, setPendingAutoPrompt] = useState<{ cwd: string; text: string } | null>(null);
  /** The file list's `Open Project/Folder` menu: a folder, then the projects. */
  const filesProjectMenu = useAnchoredMenu({ minWidth: 292 });
  /**
   * The web's folder window. A browser has no OS panel, so the app's own
   * folder window (`components/DirectoryPicker`, the one "Add project" uses)
   * answers for it, and the path goes through `/api/cwd/validate` before it is
   * adopted. `newTab` is the tab bar's gesture — the web opens the new project
   * in a tab of its own — while the file list's row replaces this project.
   */
  const [webFolder, setWebFolder] = useState<{ newTab: boolean } | null>(null);
  const [webFolderPickBusy, setWebFolderPickBusy] = useState(false);
  const [webFolderPickError, setWebFolderPickError] = useState<string | null>(null);
  /**
   * The web's file window, the file sibling of the folder window above: the same
   * `DirectoryPicker` in `mode="file"`, listing the server's files beside its
   * folders. The browser's "Open File…" used to open the device's own sheet, which
   * reports bytes and a name and never a path; this window reads the server's own
   * disk, so its answer is a path — and the tab it opens is a normal file tab that
   * reads and auto-saves there. The file's folder goes through
   * `/api/cwd/validate` before the tab names it, exactly like the folder window's.
   */
  const [webFilePick, setWebFilePick] = useState(false);
  const [webFilePickBusy, setWebFilePickBusy] = useState(false);
  const [webFilePickError, setWebFilePickError] = useState<string | null>(null);
  /**
   * The temp file's save, in its two windows: the app's folder window (which
   * folder), then the name window (what the file is called). The folder window's
   * request carries the tab and its buffer, because the windows close and reopen
   * and the bytes must survive both — the buffer lives on the tab, and a tab is
   * never rewritten by a dialog the reader cancelled.
   */
  const [saveTargetPick, setSaveTargetPick] = useState<{ tabId: string; buffer: string; suggestedName: string } | null>(null);
  const [saveTargetBusy, setSaveTargetBusy] = useState(false);
  const [saveTargetError, setSaveTargetError] = useState<string | null>(null);
  /** The name window: the folder it validated, plus the same request. */
  const [saveNamePrompt, setSaveNamePrompt] = useState<{ tabId: string; buffer: string; directory: string; suggestedName: string } | null>(null);
  const [saveNameBusy, setSaveNameBusy] = useState(false);
  const [saveNameError, setSaveNameError] = useState<string | null>(null);
  /** The folder holds a file with the typed name, so the commit becomes "Save over it". */
  const [saveNameExists, setSaveNameExists] = useState(false);
  const fileListParamAppliedRef = useRef(false);
  const topBarRef = useRef<HTMLDivElement>(null);
  /**
   * The header's own width, measured, and the phone's compact rule at that width.
   *
   * The header's responsive rules are keyed to 640px of *window*, and the window is
   * not the header: an open right panel and the sidebar take the width, so a 1500px
   * window can leave a 500px header. At that width the row's non-shrinking chips
   * (the clock, the subagent counts, the tasks chip, the context ring) spill past
   * the title column and the actions get clipped. Measuring the bar is what lets
   * the existing mobile rule answer at the width the header really has.
   */
  const [headerCompact, setHeaderCompact] = useState(false);
  useEffect(() => {
    const bar = topBarRef.current;
    if (!bar) return;
    const measure = (width: number) => setHeaderCompact(width <= MOBILE_MAX_WIDTH);
    measure(bar.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) measure(entry.contentRect.width);
    });
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);
  // The header's subagent count, which opens the Agents panel. The card is placed under
  // this chip, so the shell has to know where it is; it is null when the family is empty
  // (the chip renders nothing) and the placement falls back to centring under the header.
  const topbarSubagentsRef = useRef<HTMLElement | null>(null);
  // The Background Tasks card hangs under this button (lib/top-panel-placement.ts).
  const topbarTasksRef = useRef<HTMLButtonElement | null>(null);
  // Branch navigator state — populated by ChatWindow via onBranchDataChange
  const [branchTree, setBranchTree] = useState<SessionTreeNode[]>([]);
  const [branchActiveLeafId, setBranchActiveLeafId] = useState<string | null>(null);
  const [branchSwitchLocked, setBranchSwitchLocked] = useState(false);
  const branchLeafChangeFnRef = useRef<((leafId: string | null, options?: LeafChangeOptions) => void) | null>(null);
  const sessionHasBranches = hasSessionBranches(branchTree);

  const handleBranchDataChange = useCallback((tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null, options?: LeafChangeOptions) => void, locked: boolean) => {
    setBranchTree(tree);
    setBranchActiveLeafId(activeLeafId);
    setBranchSwitchLocked(locked);
    branchLeafChangeFnRef.current = onLeafChange;
  }, []);

  const handleBranchLeafChange = useCallback((leafId: string | null, options?: LeafChangeOptions) => {
    branchLeafChangeFnRef.current?.(leafId, options);
  }, []);

  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);
  const [systemTools, setSystemTools] = useState<ToolEntry[] | null>(null);
  const [systemInfoLoading, setSystemInfoLoading] = useState(false);
  const systemInfoLoaderRef = useRef<((kind: "system" | "tools") => Promise<void>) | null>(null);
  const systemInfoLoadIdRef = useRef(0);

  const handleSystemPromptChange = useCallback((prompt: string | null) => {
    setSystemPrompt(prompt);
    setSystemInfoLoading(false);
  }, []);

  const handleSystemToolsChange = useCallback((tools: ToolEntry[] | null) => {
    setSystemTools(tools);
  }, []);

  const handleSystemInfoLoaderChange = useCallback((
    loader: ((kind: "system" | "tools") => Promise<void>) | null,
  ) => {
    systemInfoLoadIdRef.current += 1;
    systemInfoLoaderRef.current = loader;
    setSystemInfoLoading(false);
  }, []);

  // Session stats (tokens + cost) — populated by ChatWindow, used by the stats panel and ring hover summary
  const [sessionStats, setSessionStats] = useState<SessionStatsInfo | null>(null);
  const [autoNameStatus, setAutoNameStatus] = useState<AutoNameStatus>({ kind: "idle" });
  const autoNameTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoNameInFlightRef = useRef(new Set<string>());
  const autoNameNoticeIdsRef = useRef(new Map<string, string>());
  const activeSessionIdRef = useRef<string | null>(selectedSession?.id ?? null);
  activeSessionIdRef.current = selectedSession?.id ?? null;
  const handleSessionStatsChange = useCallback((stats: SessionStatsInfo | null) => {
    setSessionStats(stats);
  }, []);

  useEffect(() => {
    if (desktopMode) {
      void setCloseQuitsNative(getPrefBool(APP_PREF_KEYS.closeQuits, false));
    }
  }, [desktopMode]);

  // Context usage — populated by ChatWindow, used by the stats panel and ring
  const [contextUsage, setContextUsage] = useState<{ percent: number | null; contextWindow: number; tokens: number | null } | null>(null);
  const handleContextUsageChange = useCallback((usage: { percent: number | null; contextWindow: number; tokens: number | null } | null) => {
    setContextUsage(usage);
  }, []);

  // The session's `ctx.ui.setStatus` lines (LSP, background tasks) — populated by
  // ChatWindow. They read in the Session stats card: the strip under the composer
  // is the extension widgets' only, so a status no longer takes a row of the
  // conversation at the bottom of the window.
  const [extensionStatuses, setExtensionStatuses] = useState<ExtensionStatusItem[]>([]);
  const handleExtensionStatusesChange = useCallback((statuses: ExtensionStatusItem[]) => {
    setExtensionStatuses(statuses);
  }, []);

  // When the open conversation's last prompt was sent — populated by ChatWindow,
  // and the header's live clock (TopbarElapsed) counts from it. The chat reports
  // null as it unmounts, so a session switch never leaves the clock running from
  // the session that was left.
  const [lastPromptAt, setLastPromptAt] = useState<number | null>(null);
  const handleLastPromptChange = useCallback((timestamp: number | null) => {
    setLastPromptAt(timestamp);
  }, []);

  // Single active panel — only one dropdown open at a time
  const [activeTopPanel, setActiveTopPanel] = useState<"agents" | "branches" | "system" | "tools" | "session" | "tasks" | "firstPrompt" | null>(null);
  // The running-task index for the controls that are not the card: the composer's disc and the
  // sidebar's running mark (hooks/useBackgroundTasksRunning.ts).
  const bgTasksRunning = useBackgroundTasksRunning();
  // The conversation's own numbers, for the controls that belong to one conversation: the
  // composer's stop disc, the sidebar's row marks and the title row's chip — all three answer for
  // the conversation on screen, which is the set the card the chip opens lists.
  const bgTasksRunningCount = bgTasksRunning.runningIn(selectedSession?.id);
  const bgTasksUnseenFailed = bgTasksRunning.unseenFailedIn(selectedSession?.id);
  const [topPanelPos, setTopPanelPos] = useState<{ top: number; left: number; width: number; floating?: boolean } | null>(null);
  // The header's cards (Agents, System prompt, Tools, Session stats) are mounted by the
  // chip that opens them. The wrapper is held for the shared exit animation, and keeps the
  // card it was showing for its length: a wrapper that lost its panel mid-exit animates an
  // empty box. Closing clears `activeTopPanel`, so both the flag and the card are kept.
  const topPanelPop = usePopTransition(activeTopPanel !== null);
  const shownTopPanel = useShownWhileClosing(activeTopPanel, topPanelPop.closing);

  // The session's live one-liner: `↑44k · ↓3k · $1.20 · 17.3% ctx`. The More menu's row
  // carries it and the Session stats card's head carries it, so it is built once.
  const statsSummary = useMemo(() => {
    const fmt = (n: number) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(0)}k` : String(n);
    const tokens = sessionStats?.tokens;
    const cost = sessionStats?.cost ?? 0;
    const parts: string[] = [];
    if (tokens && tokens.input > 0) parts.push(`↑${fmt(tokens.input)}`);
    if (tokens && tokens.output > 0) parts.push(`↓${fmt(tokens.output)}`);
    if (cost > 0) parts.push(cost >= 0.01 ? `$${cost.toFixed(2)}` : "<$0.01");
    if (contextUsage?.contextWindow && contextUsage.percent !== null) {
      parts.push(`${contextUsage.percent.toFixed(1)}% ctx`);
    }
    return parts.length > 0 ? parts.join(" · ") : translate("appshell.statsHint");
  }, [sessionStats, contextUsage, translate]);

  // A card with only extension statuses is worth opening too: an extension that
  // sets a status has something to say before the session has any usage.
  const extensionStatusLines = useMemo(() => visibleExtensionStatuses(extensionStatuses), [extensionStatuses]);
  const sessionPanelHasContent = Boolean(sessionStats) || Boolean(contextUsage) || extensionStatusLines.length > 0;

  // The header's context chip reads the live reading when there is one and the conversation's
  // own numbers when there is not. `contextUsage` comes only from the runtime's `get_state`, so
  // it is null for every conversation the runtime does not hold (a completed session opened from
  // the sidebar, a subagent run, a side chat, anything after the runtime restarted) and for a
  // model whose limits the registry does not know. The stats the chat reports to the shell are
  // read from the session file on every read, live or not, so they are the fallback: the ring
  // shows what is known instead of vanishing. The Session stats card's `Context` row already
  // reads it in this order; the chip must not be the one place that depends on the live read.
  const headerContextUsage = contextUsage ?? sessionStats?.contextUsage ?? null;

  useEffect(() => {
    if (!sessionHasBranches) {
      setActiveTopPanel((panel) => panel === "branches" ? null : panel);
    }
  }, [sessionHasBranches]);

  // The Agents panel stays open without members: its main row starts a side chat (C1).
  const hasAgentsFamily = Boolean(activeSessionFamily);
  useEffect(() => {
    if (!hasAgentsFamily) {
      setActiveTopPanel((panel) => panel === "agents" ? null : panel);
    }
  }, [hasAgentsFamily]);

  useEffect(() => {
    if (rightPanelFullWidth) setActiveTopPanel(null);
  }, [rightPanelFullWidth]);

  const toggleTopPanel = useCallback((
    panel: "agents" | "branches" | "system" | "tools" | "session" | "tasks" | "firstPrompt",
  ) => {
    if (isMobile) setSidebarOpen(false);
    topMoreCloseRef.current?.();
    setActiveTopPanel((cur) => cur === panel ? null : panel);
  }, [isMobile]);

  const handleSystemInfoToggle = useCallback((
    panel: "system" | "tools",
  ) => {
    const opening = activeTopPanel !== panel;
    toggleTopPanel(panel);
    if (!opening || systemInfoLoading) return;

    const load = systemInfoLoaderRef.current;
    if (!load) return;
    const loadId = ++systemInfoLoadIdRef.current;
    setSystemInfoLoading(true);
    void load(panel).catch((error) => {
      console.error("Failed to load system information:", error);
    }).finally(() => {
      if (systemInfoLoadIdRef.current === loadId) {
        setSystemInfoLoading(false);
      }
    });
  }, [activeTopPanel, systemInfoLoading, toggleTopPanel]);

  // Cache warming moves on its own between runs (scheduled → refreshing → stopped), so the
  // panel asks the live wrapper again each time it opens. GET never starts a dormant session.
  const [panelCacheWarming, setPanelCacheWarming] = useState<CacheWarmingInfo | null>(null);
  const sessionPanelSessionId = shownTopPanel === "session" ? selectedSession?.id ?? null : null;
  useEffect(() => {
    setPanelCacheWarming(null);
    if (!sessionPanelSessionId) return;
    let cancelled = false;
    fetch(`/api/agent/${encodeURIComponent(sessionPanelSessionId)}`)
      .then((res) => res.json() as Promise<{ running?: boolean; state?: { cacheWarming?: CacheWarmingInfo } }>)
      .then((data) => {
        if (!cancelled && data.state?.cacheWarming) setPanelCacheWarming(data.state.cacheWarming);
      })
      .catch(() => { /* the snapshot from the last state sync stays */ });
    return () => { cancelled = true; };
  }, [sessionPanelSessionId]);

  const openSessionStatsPanel = useCallback(() => {
    if (isMobile) setSidebarOpen(false);
    setActiveTopPanel("session");
  }, [isMobile]);

  // The composer opens the task card too: the extension's `/bg-tasks` opens its task manager in
  // the terminal, and this card is the app's surface for it (lib/background-tasks/command.ts).
  const openBackgroundTasksPanel = useCallback(() => {
    if (isMobile) setSidebarOpen(false);
    setActiveTopPanel("tasks");
  }, [isMobile]);

  // The composer opens Settings too: a bare /mcp opens Settings › MCP (useAgentSession).
  const openSettingsSection = useCallback((section: SettingsSection) => {
    openSettings(section);
  }, [openSettings]);

  const handleSidebarToggle = useCallback(() => {
    if (isMobile) setActiveTopPanel(null);
    setSidebarOpen((open) => {
      const next = !open;
      if (!isMobile) desktopSidebarOpenRef.current = next;
      return next;
    });
  }, [isMobile]);

  // The panel is a preview layer; the composer remains the home base. The
  // overlay and backslash shortcut both use this same exit.
  // Also leaves full width, like the toggle: reopening into full width would
  // cover the topbar toggle again. Mobile skips the focus so closing the
  // panel does not pop the software keyboard.
  const handleRightPanelClose = useCallback(() => {
    if (isMobile) setActiveTopPanel(null);
    topMoreCloseRef.current?.();
    setRightPanelOpen(false);
    setRightPanelExpanded(false);
    if (!isMobile) chatInputRef.current?.focus();
  }, [isMobile]);

  const handleRightPanelExpandToggle = useCallback(() => {
    setActiveTopPanel(null);
    setRightPanelExpanded((expanded) => !expanded);
  }, []);


  useEffect(() => {
    if (!activeTopPanel) return;

    const handlePointerDown = (event: MouseEvent) => {
      // Panel DOM lives under topBarRef (fixed-position child); treat the whole
      // top bar — including toggle buttons — as inside so toggles stay reliable.
      if (!topBarRef.current?.contains(event.target as Node)) setActiveTopPanel(null);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isImeComposing(event)) setActiveTopPanel(null);
    };

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [activeTopPanel]);

  useEffect(() => {
    if (!activeTopPanel || !topBarRef.current) return;
    const update = () => {
      const topBarRect = topBarRef.current!.getBoundingClientRect();
      // The top bar spans exactly the center column: the sidebar and the
      // file panel are full-height siblings of the main column, so its rect is
      // already clear of both and the dropdowns can use it as-is.
      const left = topBarRect.left;
      const available = topBarRect.width;
      if (activeTopPanel === "agents") {
        // A card, so it opens where its control is: under the header's subagent count on
        // a desktop or a pad, centred under the header on a phone (lib/top-panel-
        // placement.ts). `topbarSubagentsRef` is null when the family is empty — no chip,
        // no anchor, so the placement centres.
        setTopPanelPos(placeAgentsPanel(topBarRect, topbarSubagentsRef.current?.getBoundingClientRect() ?? null, isMobile));
        return;
      }
      if (activeTopPanel === "tasks") {
        // The Background Tasks card opens where its control is: under the task chip in the row
        // under the title, the same rule the Agents card follows (and centred under the header
        // on a phone). It is a monitor, so it keeps its own width — not the column's.
        setTopPanelPos(placeAgentsPanel(topBarRect, topbarTasksRef.current?.getBoundingClientRect() ?? null, isMobile, BACKGROUND_TASKS_PANEL_WIDTH));
        return;
      }
      if (activeTopPanel === "system" || activeTopPanel === "tools" || activeTopPanel === "session" || activeTopPanel === "firstPrompt") {
        // The three read-only panels are opened from the More button at the header's right
        // end, so they open as cards under it — the same card the Agents panel wears, and
        // the same rule on a phone: centred on the page. They used to be sheets: full
        // column width, welded to the bar's bottom, squared off, with a hairline facing
        // the conversation.
        setTopPanelPos(placeHeaderCard(
          topBarRect,
          isMobile,
          // The prompt is prose and the tool list is two panes: both keep a reading width.
          // The stats card is three columns of numbers, so it takes the conversation's
          // whole width and lays its columns out for the width it gets.
          (activeTopPanel === "system" || activeTopPanel === "firstPrompt") ? SYSTEM_PROMPT_PANEL_WIDTH
            : activeTopPanel === "tools" ? TOOLS_PANEL_WIDTH
              : "fill",
        ));
        return;
      }
      setTopPanelPos({ top: topBarRect.bottom, left, width: available });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(topBarRef.current);
    // A viewport change that leaves the bar's box the same size (a window that only grows
    // shorter, a phone keyboard) does not fire the observer, and a card placed by the old
    // height now hangs past the page. The card's own max-height keeps it inside the viewport.
    window.addEventListener("resize", update);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [activeTopPanel, isMobile]);

  // Files unmount when inactive; workspace terminals stay mounted until closed.
  const [fileTabs, setFileTabs] = useState<Tab[]>([]);
  /**
   * The tabs whose browser handed over a **live** file handle, in this page's memory.
   *
   * `lib/browser-save.ts` keeps the handles keyed by tab id, in a Map the render
   * cannot watch. The render has to know which documents can write themselves — the
   * control's word, and whether the viewer gets a writer at all — so the ids are
   * mirrored here. A reload drops them (a `FileSystemFileHandle` is not
   * serializable), and the tab's Save goes back to asking the panel: the browser's
   * rule, and the reason the mirror is state and not a constant.
   */
  const [liveSaveHandles, setLiveSaveHandles] = useState<Set<string>>(() => new Set());
  const markSaveHandleLive = useCallback((tabId: string) => {
    setLiveSaveHandles((prev) => (prev.has(tabId) ? prev : new Set(prev).add(tabId)));
  }, []);
  const forgetSaveHandle = useCallback((tabId: string) => {
    forgetWebSaveHandle(tabId);
    setLiveSaveHandles((prev) => {
      if (!prev.has(tabId)) return prev;
      const next = new Set(prev);
      next.delete(tabId);
      return next;
    });
  }, []);
  /**
   * The tabs as the tab-addressed decisions see them, read through a ref.
   *
   * "Is this file already open?" is a question a click answers, not a value the
   * render depends on. Reading it from a dependency list would rebuild every file
   * handler on every keystroke (each keystroke writes a tab's draft), and the
   * Markdown preview's memo, and the panel with it.
   */
  const fileTabsRef = useRef<Tab[]>(fileTabs);
  fileTabsRef.current = fileTabs;
  /**
   * The panel's editor groups (`lib/editor-groups.ts`). One group is the panel as
   * it has always been; two are the split, side by side, each with its own tab
   * strip and its own active tab.
   *
   * This is the only record of which column is active and what each column shows.
   * `activeFileTabId` below is its reader, and `setActiveFileTabId` its writer, so
   * the panel has one answer to "which editor is this?" — not a tab id in the
   * shell, a per-group id in the layout, and a strip that agrees with neither.
   */
  const [editorLayout, setEditorLayout] = useState<EditorLayout>(() => createEditorLayout());
  /** The tab the panel shows: the active tab of the active group. */
  const activeFileTabId = activeGroup(editorLayout).activeTabId;
  /**
   * "Show this tab", in the shape every caller already used.
   *
   * A tab the layout holds is shown in the column that holds it (that column becomes
   * the active one); a tab nobody holds joins the active column. A `null` clears the
   * active column's answer and leaves every other column showing what it was —
   * closing the last file in the left column has never emptied the right one.
   */
  // The identity is stable (an empty dependency list, and every write is a
  // functional `setEditorLayout`), so listing `setActiveFileTabId` in a hook's
  // dependencies never re-fires it: the callbacks and effects that take it cannot
  // capture a stale one, and the layout is read at the moment of the write.
  const setActiveFileTabId = useCallback<ActiveTabSetter>((next) => {
    setEditorLayout((prev) => {
      const active = activeGroup(prev);
      const value = typeof next === "function" ? next(active.activeTabId) : next;
      if (value === null) {
        return {
          ...prev,
          groups: prev.groups.map((group) => (group.id === active.id ? { ...group, activeTabId: null } : group)),
        };
      }
      return showTab(prev, value);
    });
  }, []);
  const panelIsSplit = isSplit(editorLayout);
  const [terminalTabs, setTerminalTabs] = useState<TerminalTab[]>([]);
  const [artifactTabs, setArtifactTabs] = useState<ArtifactTab[]>([]);
  // artifactPanelTab reads each tab's newest title; this re-renders when one changes.
  useArtifactTitles(artifactTabs);
  // A2: the order the user dragged the tabs into; tabs opened since go last.
  const [panelTabOrder, setPanelTabOrder] = useState<string[]>([]);
  // C1: side chats open as right-panel tabs, kept per main session in this
  // browser tab (sessionStorage); only the shown family's tabs are listed.
  const [sideTabs, setSideTabs] = useState<SideTab[]>([]);
  const [sideTabsRestored, setSideTabsRestored] = useState(false);
  // The first message a just-forked side chat's tab sends, once.
  const [sideChatPrompts, setSideChatPrompts] = useState<Record<string, string>>({});
  const familyRootId = activeSessionFamily?.root.id ?? null;
  const familyMembers = activeSessionFamily?.subagents;
  const visibleSideTabs = useMemo(
    () => sideTabs.filter((tab) => tab.parentId === familyRootId),
    [familyRootId, sideTabs],
  );
  // Two shells in one project: the strip names both by the folder, so the second reads
  // as the first. Shells in the same folder are numbered in the order they were opened;
  // a lone shell keeps the folder's name alone.
  const terminalPanelTabs = useMemo(() => {
    const perCwd = new Map<string, number>();
    for (const tab of terminalTabs) perCwd.set(tab.cwd, (perCwd.get(tab.cwd) ?? 0) + 1);
    const seen = new Map<string, number>();
    return terminalTabs.map((tab) => {
      const name = getFileName(tab.cwd) || tab.cwd;
      const n = (seen.get(tab.cwd) ?? 0) + 1;
      seen.set(tab.cwd, n);
      return {
        id: tab.id,
        label: (perCwd.get(tab.cwd) ?? 1) > 1 ? `${name} ${n}` : name,
        filePath: tab.cwd,
        kind: "terminal" as const,
        closing: Boolean(tab.closing),
      };
    });
  }, [terminalTabs]);
  const activeSideTab = visibleSideTabs.find((tab) => `agent:${tab.sessionId}` === activeFileTabId) ?? null;
  // The panel's tab list is built below, once the workspace kind is known: the
  // Git view is a tab of that bar, and a chat has no repository to tab into.
  // The panel's own memory — its tabs, shells, file list, Git view, columns, folder
  // and open state — is read at mount and rewritten on every change by
  // `usePanelWorkspace` (hooks/usePanelWorkspace.ts, lib/panel-workspace.ts). The
  // shells used to live in this tab's sessionStorage, which is why a reload of a
  // *new* browser tab lost them and a project switch could overwrite them.

  // An open file's buffer belongs to its tab: the panel renders one viewer at a
  // time, so a tab switch unmounts the editor. The draft and the dirty flag ride
  // on the tab record, and closing a dirty tab asks first.
  // The tab's id is the answer's address, and only a tab that holds a buffer wants
  // one. The reducers below refuse an address they do not recognise: a viewer mounted
  // for a terminal tab (its `filePath` is the shell's cwd) used to report a dirty
  // state here, `prev.map` answered a new array, and the shell rendered, re-fired the
  // report, and rendered again — React's "Maximum update depth exceeded", at every
  // load that restored a terminal tab. `components/file-tab-state.ts` is the rule.
  const handleFileDraftChange = useCallback((tabId: string, draft: string | null) => {
    setFileTabs((prev) => setTabDraft(prev, tabId, draft));
  }, []);

  const handleFileDirtyChange = useCallback((tabId: string, dirty: boolean) => {
    setFileTabs((prev) => setTabDirty(prev, tabId, dirty));
  }, []);
  /**
   * The document settings, kept on the tab. The menu reports a choice and the tab
   * carries it, so the next tab the reader opens is not wearing this file's language,
   * and this tab keeps the choice across a switch and a reload.
   */
  const handleFileLanguageChange = useCallback((tabId: string, language: string | null) => {
    setFileTabs((prev) => setTabLanguage(prev, tabId, language));
  }, []);
  const handleFileIndentChange = useCallback((tabId: string, indent: IndentSetting | null) => {
    setFileTabs((prev) => setTabIndent(prev, tabId, indent));
  }, []);

  const handleFileViewerStateChange = useCallback((
    tabId: string,
    viewerRevision: number,
    viewerState: FileViewerState,
  ) => {
    setFileTabs((prev) => saveFileViewerState(prev, tabId, viewerRevision, viewerState));
  }, []);

  // Same path format as the chat input's @ autocomplete.
  const handleAtMention = useCallback((relativePath: string, isDir: boolean) => {
    chatInputRef.current?.insertText(buildAtMentionText(relativePath, isDir));
    // The panel keeps its place: a mention is a hand-off to the composer, not a
    // request to close what the reader was looking at. Only the phone's sidebar
    // drawer, which covers the composer, steps aside.
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);

  // "Insert into chat" from a session row's menu: the composer inserts the session's `#` mention
  // at its own caret, with its own label rule and its own label -> session target, so the mention
  // is the equal of one picked from the composer's `#` autocomplete and the send path resolves it
  // (lib/session-reference.ts). Nothing is sent: the prompt stays the user's.
  const handleInsertSessionMention = useCallback((session: SessionInfo) => {
    chatInputRef.current?.insertSessionMention(session);
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);

  const handleAtMentions = useCallback((relativePaths: string[]) => {
    const mentions = buildFileAtMentionsText(relativePaths);
    if (mentions) chatInputRef.current?.insertText(mentions);
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);

  useEffect(() => {
    if (desktopMode) {
      void setCloseQuitsNative(getPrefBool(APP_PREF_KEYS.closeQuits, false));
    }
  }, [desktopMode]);

  const { state: connectionState, retry: retryConnection } = useDesktopConnection(desktopMode);

  const initialSessionId = initialNavigation.sessionId;
  const [activeCwd, setActiveCwd] = useState<string | null>(null);
  /**
   * The folder the right panel owns: its file list, its Git view, and the folder a
   * new shell starts in.
   *
   * It is the panel's, not the conversation's. The only writers are the panel's own
   * record (a reload reopens the folder the reader left), the file list's
   * `Open Project/Folder`, and the one-time seed below for a panel that has never
   * had a folder of its own. Picking a session, switching a project, opening a chat,
   * and opening the panel itself never move it.
   */
  const [panelCwd, setPanelCwd] = useState<string | null>(null);
  /**
   * The folder the **Git view** reads, and its own.
   *
   * The Git view's head switches a repository, a worktree, a project; that is the
   * view's own move, and the file list keeps showing the folder it was given. The
   * file list's `Open Project/Folder` is the mirror image: it moves the tree and
   * never the repository the Git view has open. Two views the reader switches on
   * their own need two folders, so the panel owns two and records both — a single
   * shared folder made one click move a panel view the click never named.
   */
  const [gitCwd, setGitCwd] = useState<string | null>(null);
  const { hydrated: panelWorkspaceRestored } = usePanelWorkspace({
    panelCwd,
    panelGitCwd: gitCwd,
    rightPanelOpen,
    rightPanelExpanded,
    fileTreeOpen,
    gitPanelOpen,
    gitPanelTab,
    panelTabOrder,
    fileTabs,
    terminalTabs,
    activeFileTabId,
    editorLayout,
    setPanelCwd,
    setPanelGitCwd: setGitCwd,
    setRightPanelOpen,
    setRightPanelExpanded,
    setFileTreeOpen,
    setGitPanelOpen,
    setGitPanelTab,
    setPanelTabOrder,
    setFileTabs,
    setTerminalTabs,
    setActiveFileTabId,
    setEditorLayout,
  });
  const activeProjectKeyRef = useRef<string | null>(null);
  /**
   * A document with no tab is a closed document: its Monaco model goes.
   *
   * The editor keeps its text buffer in Monaco's page-global model registry, keyed by the
   * tab id, because the panel renders one viewer per group — switching tabs unmounts the
   * widget, and the words, the caret and the undo stack have to survive that. That is also
   * why nothing disposes the model: `editor.dispose()` deliberately leaves a model it did
   * not create alone, so every file read during a day left a live document behind, with
   * its buffer, its tokenization, its undo stack and its view-model, unreferenced for the
   * rest of the page's life.
   *
   * The tab list is the app's one list of open documents, so the rule is stated against
   * it. Naming each close path instead — close one, close to the right, close the others,
   * close the group, a temp tab converted over a duplicate, a workspace reset — is a list
   * every new close affordance silently forgets to extend.
   *
   * This runs after the closed viewer's own teardown (React cleans up the unmounted child
   * before the parent's effects), so the model is already unreferenced and disposal is
   * safe; a document an editor is somehow still showing is closed but not disposed, and
   * its teardown finishes the job. Reading it costs a set of the open ids and a walk of a
   * registry that holds at most one entry per open document.
   */
  useEffect(() => {
    if (!panelWorkspaceRestored) return;
    closeEditorDocumentsNotIn(new Set(fileTabs.map((tab) => tab.id)));
  }, [fileTabs, panelWorkspaceRestored]);

  /**
   * Where each open document's text lives, answered to the model registry.
   *
   * The registry parks a document's Monaco model when the reader leaves its tab, and a
   * byte budget decides what the parking lot may keep. The registry cannot answer that
   * question by itself: it holds a buffer, and the question is about everything outside it.
   * The tab record is the only place that knows — `tab.draft` is the full text of a
   * document with unsaved edits, and a tab with a path the disk can read back is a document
   * whose clean words the disk already owns. A scratch buffer with no path and no draft has
   * neither, and its parked copy is the document.
   *
   * So the shell reports, and the registry keeps a copy of a document's words **only** when
   * nothing else holds them: parking an ordinary read-only file costs its name and its
   * language, and a save frees the parked bytes at once. The report is per tab and
   * idempotent (an answer the registry already has changes nothing), and the walk is over
   * the open tabs — a dozen lookups on a tab-list change, and no budget scan at all while
   * the parking lot is inside its bound.
   */
  useEffect(() => {
    if (!panelWorkspaceRestored) return;
    for (const tab of fileTabs) {
      // The panel renders an editor for these tabs and nothing else; a terminal tab's
      // `filePath` is the shell's cwd, and reporting it as a document is how a shell
      // started to be treated like a buffer.
      if (!(tab.kind === "untitled" || (!tab.kind && tab.filePath))) continue;
      reportEditorDocumentText(tab.id, {
        dirty: Boolean(tab.dirty),
        shellHoldsText: typeof tab.draft === "string",
        diskBacked: !isPathlessDocument(persistenceForTab(tab), tab.filePath ?? ""),
      });
    }
  }, [fileTabs, panelWorkspaceRestored]);

  const activeWorkspaceKind: SessionWorkspaceKind = (() => {
    if (selectedSession) {
      return selectedSession.workspaceKind
        ?? (chatWorkspaceCwd && selectedSession.cwd === chatWorkspaceCwd ? "chat" : "project");
    }
    const cwd = newSessionCwd ?? activeCwd;
    if (cwd && chatWorkspaceCwd && cwd === chatWorkspaceCwd) return "chat";
    return newSessionWorkspaceKind;
  })();
  const isChatWorkspaceActive = activeWorkspaceKind === "chat";
  // Project-scoped chrome (trust, pickers, window title) must never receive the
  // hidden chat workspace path.
  const visibleProjectCwd = isChatWorkspaceActive ? null : activeCwd;
  // The title row's background-tasks chip, for the conversation the header is showing.
  //
  // Its numbers are the **conversation's**, the same numbers the card it opens lists. The card
  // answers for one conversation (`app/api/background-tasks` takes a session id), so the sum over
  // the folder's live conversations was a number the reader could never check where the control
  // pointed: the chip breathed `1` over a card that said "No background tasks", and the fresh
  // composer wore a chip for work the conversation on screen had none of. Which sibling of the
  // project is busy is the sidebar's per-row running mark, and that is where it is read.
  const bgTasksChipRunning = bgTasksRunningCount;
  const bgTasksChipUnseenFailed = bgTasksUnseenFailed;
  // Nothing running and no unacknowledged failure is a conversation with no background work to
  // monitor, so the header wears no chip at all: a permanent `0` on every conversation is a badge
  // that says "nothing" in the row that only carries news. The chip stays mounted while its card is
  // open, so the card the user is reading never loses the control it hangs under.
  const bgTasksHasNews = bgTasksChipRunning > 0 || bgTasksChipUnseenFailed > 0;
  // A chat that owns a folder: the conversation's own folder, which the chat may
  // open files from. It is not the panel's folder — the panel owns `panelCwd`, and
  // a chat, like every other conversation, has no way to move it.
  const chatFolderCwd = isChatWorkspaceActive && selectedSession?.chatFolder ? selectedSession.cwd : null;
  // The conversation's folder, used for one thing only: seeding the panel's own
  // folder on the first load, for a panel that has never had one (below).
  const conversationCwd = visibleProjectCwd ?? chatFolderCwd;
  // The panel's first folder, once. A record from a previous visit carries it; only
  // a panel that has never had one falls in with the project the conversation
  // happens to be in. After that the conversation has no way to move it: a session
  // switch, a project switch and a chat are not news to the panel.
  const panelCwdSeededRef = useRef(false);
  useEffect(() => {
    if (panelCwd !== null) {
      panelCwdSeededRef.current = true;
      return;
    }
    if (panelCwdSeededRef.current || !panelWorkspaceRestored || !conversationCwd) return;
    panelCwdSeededRef.current = true;
    setPanelCwd(conversationCwd);
  }, [conversationCwd, panelCwd, panelWorkspaceRestored]);
  /**
   * The Git view's first folder, once: the folder the panel already shows, falling
   * back to the conversation's project for a panel that has never had one. After the
   * seed the file list has no way to move it — only the Git view's own switcher does.
   * A folder the probe reported gone clears the seed, so the view falls back on the
   * panel's folder rather than leaving its own button with nothing to open.
   */
  const gitCwdSeededRef = useRef(false);
  useEffect(() => {
    if (gitCwd !== null) {
      gitCwdSeededRef.current = true;
      return;
    }
    if (gitCwdSeededRef.current || !panelWorkspaceRestored) return;
    const seed = panelCwd ?? conversationCwd;
    if (!seed) return;
    gitCwdSeededRef.current = true;
    setGitCwd(seed);
  }, [conversationCwd, gitCwd, panelCwd, panelWorkspaceRestored]);
  // The panel's folders come back from the panel's own record, and a folder is only
  // listable when the server's file-access allow-list knows it — the sessions on disk,
  // the project roots, and the folders a picker validated. The conversation used to be
  // the thing that carried a folder into that list; the panel is on its own now, so a
  // restored folder is probed the way the pickers probe one, once, before the view that
  // reads it is asked to. A folder that answers "gone" is reported with its reason and
  // left, not listed as an empty folder. Each of the panel's two folders is probed on
  // its own, because each is a different view's folder.
  const panelProbeRef = useRef<{ panel: string | null; git: string | null }>({ panel: null, git: null });
  /**
   * The folders `/api/cwd/validate` has accepted in this tab.
   *
   * Every way of naming a folder for the panel asks the server first — the project
   * menu's row probes through `handleSelectKnownProject`, the folder window probes in
   * `handleWebFolderSelect`, the desktop's sheet grants access as it is picked. The
   * panel probe asked a **second** time for the same path, and the panel paid for it
   * (below). So an accepted path is written down here and the second ask is skipped:
   * a switch to a project the reader was in a minute ago costs no round-trip.
   */
  const validatedFoldersRef = useRef<Set<string>>(new Set());
  /** Remember a folder the server accepted, by the path the pick adopted. */
  const rememberValidatedFolder = useCallback((cwd: string) => {
    validatedFoldersRef.current.add(cwd);
  }, []);
  /**
   * The folder each view is allowed to read, and the reason the panel stopped jumping.
   *
   * The gate used to be a boolean over the *requested* folder, and every pick cleared
   * it for the probe's whole round-trip. `{panelFolder && (` is the explorer column's
   * only mount condition, so the request unmounted the file list — its toolbar, its
   * tree, its column — and rebuilt the whole thing the moment the answer landed. One
   * click on a project row was a flash of an empty panel and a re-read tree, and the
   * Git view's repository switch had the same hole.
   *
   * The listed folder is its own state now. A probe in flight leaves the folder that is
   * on screen exactly where it is, and the new folder takes the panel when the server
   * has accepted it, so the panel changes once: from the old tree to the new one. A
   * folder the server refuses still leaves its view (the warning names the reason) and
   * is never listed as an empty folder.
   */
  const [panelListedCwd, setPanelListedCwd] = useState<string | null>(null);
  const [gitListedCwd, setGitListedCwd] = useState<string | null>(null);
  useEffect(() => {
    const folders: readonly {
      key: "panel" | "git";
      cwd: string | null;
      setListed: (cwd: string | null) => void;
      forget: () => void;
    }[] = [
      { key: "panel", cwd: panelCwd, setListed: setPanelListedCwd, forget: () => setPanelCwd(null) },
      { key: "git", cwd: gitCwd, setListed: setGitListedCwd, forget: () => { gitCwdSeededRef.current = false; setGitCwd(null); } },
    ];
    for (const folder of folders) {
      const asked = folder.cwd;
      if (panelProbeRef.current[folder.key] === asked) continue;
      panelProbeRef.current[folder.key] = asked;
      if (!asked) {
        folder.setListed(null);
        continue;
      }
      if (validatedFoldersRef.current.has(asked)) {
        // The pickers asked already: the panel takes the folder in this commit, with no
        // request in front of it and nothing on screen taken away.
        folder.setListed(asked);
        continue;
      }
      // A folder the panel has never been given (a restored record, a `?files=1` tab):
      // probe it, and keep showing what is already there while the answer is on its way.
      void (async () => {
        const picked = await chooseProjectDirectory(asked);
        // A folder the reader picked in the meantime owns the answer.
        if (panelProbeRef.current[folder.key] !== asked) return;
        if (picked.status !== "picked") {
          setAddedProjectRoots((list) => removeAddedProject(list, asked));
          appNotify.warning({
            message: translate("files.projectUnavailable", { path: asked, reason: picked.reason }),
          });
          folder.forget();
          folder.setListed(null);
          return;
        }
        validatedFoldersRef.current.add(asked);
        validatedFoldersRef.current.add(picked.cwd);
        folder.setListed(picked.cwd);
      })();
    }
  }, [panelCwd, gitCwd, translate]);
  // The folders the panel's views may read: each view's own folder, and only once the
  // probe answered. The record keeps the folders themselves, so a probe in flight never
  // writes an empty panel into the panel's memory, and never blanks the panel either.
  const panelFolder = panelListedCwd;
  // The Git view's folder, gated the same way. It is not `panelFolder`: the file list's
  // pick and the Git view's pick are separate gestures with separate answers.
  const gitFolder = gitListedCwd;
  // A new repository is a new number. The view remounts on `gitFolder` (its key), and
  // its first read lands a frame later: the count of the checkout it left is not a
  // fact about this one, so the badge goes back to the file list's number until the
  // view reports its own.
  useEffect(() => {
    setGitViewChangesCount(null);
  }, [gitFolder]);
  /**
   * Whether a worker conversation is running in the repository the Git view has
   * open — the signal behind the Commit page's 8-second auto-refresh (the clock
   * lives in `GitPanel`).
   *
   * The sidebar's running set (`/api/agent/running/events`, reported up as
   * `runningSessionIds`) names the conversations at work; a conversation belongs to
   * this repository when it runs in this checkout's folder, and this folder's
   * running background tasks (`bgTasksRunning.projectCounts`, the task card's
   * counts) are work of the same folder. The clock stops when the run ends.
   *
   * `lib/paths.ts`'s `samePath` is server-only (fs/path), and the browser's own
   * `process.platform` is never "win32"; the drive-letter shape names a Windows
   * path on its own, so case folds exactly where the filesystem ignores case.
   */
  const gitPanelWorkerRunning = useMemo(() => {
    if (!gitFolder) return false;
    if (bgTasksRunning.projectCounts(gitFolder).running > 0) return true;
    const folderKey = (p: string) => {
      const norm = p.replace(/\\/g, "/").replace(/\/+$/, "");
      return /^[a-zA-Z]:\//.test(norm) ? norm.toLowerCase() : norm;
    };
    const gitKey = folderKey(gitFolder);
    for (const session of sessionsWithSelection) {
      if (runningSessionIds.has(session.id) && folderKey(session.cwd) === gitKey) return true;
    }
    return false;
  }, [gitFolder, runningSessionIds, sessionsWithSelection, bgTasksRunning]);
  // The Git view is **not** a tab of the bar: it is the strip's button, right after
  // the file list's toggle, and that button wears the count of changed files (the
  // number that decides opening the view). A view that opens from the tab row is
  // picked beside the documents and closes only by its own row; the button sits with
  // the panel's other views, and picking any tab hands the content area back
  // (`handleSelectPanelTab`). The record still stores the view's id
  // (`PANEL_GIT_TAB_ID`) for its open state, and the keepalive below keeps the
  // repository read, so switching tabs is not a reason to read it again.
  const panelTabs: Tab[] = useMemo(() => orderPanelTabs([...fileTabs, ...terminalPanelTabs, ...artifactTabs.map(artifactPanelTab), ...visibleSideTabs.map((tab) => {
    const member = familyMembers?.find((session) => session.id === tab.sessionId);
    const label = member ? sideChatTitle(member, translate("sideChat.title"), familyMembers ?? []) : translate("sideChat.title");
    return { id: `agent:${tab.sessionId}`, label, filePath: label, kind: "side" as const };
  })], panelTabOrder), [fileTabs, terminalPanelTabs, artifactTabs, visibleSideTabs, familyMembers, translate, panelTabOrder]);
  const panelTabById = useMemo(() => new Map(panelTabs.map((tab) => [tab.id, tab])), [panelTabs]);
  /**
   * The Git button's words: what pressing it does now, and the number that is the
   * reason to press it. The count is in the label, not only on the badge (the badge
   * is `aria-hidden`, the way the tab's count was), so the number is spoken.
   */
  const gitPanelTitle = translate(gitPanelOpen ? "gitPanel.hide" : "gitPanel.show")
    + (changesCount > 0 ? ` — ${translate("sidebar.changedFiles", { count: changesCount })}` : "");
  /**
   * The tabs a drag may not move: the Git view.
   *
   * The row is the view's own way in and out, appended after the documents, and the
   * app re-appends it each time the view opens. An order that put it elsewhere is an
   * order the app overwrites, and a drop beside it is a place that does not exist —
   * so the strip's drag refuses both, and says nothing (see `lib/panel-tab-order.ts`).
   */
  const pinnedPanelTabIds = useMemo(
    () => new Set(panelTabs.filter((tab) => tab.kind === "git").map((tab) => tab.id)),
    [panelTabs],
  );
  /**
   * Every tab the panel lists, in the column that holds it. The Git view is the
   * panel's own tab, not an editor, so it rides in the strip of the first column
   * and is never moved, split, or closed by a group.
   */
  const tabsForGroup = useCallback((group: EditorGroup): Tab[] => {
    const owned = new Set(group.tabIds);
    const list = panelTabs.filter((tab) => (tab.id === GIT_PANEL_TAB_ID
      ? group.id === editorLayout.groups[0]?.id
      : owned.has(tab.id)));
    return list;
  }, [editorLayout.groups, panelTabs]);
  /**
   * A tab the layout has never heard of joins the active column.
   *
   * Tabs arrive from many places — a restored workspace, a session's saved tabs,
   * the side-chat store, an artifact a message finished — and every one of them
   * appends to the shell's list. Without this, a tab that appears without being
   * activated is in the shell's list and in no column, which is a tab no strip
   * lists: the record exists, the panel cannot show it, and no control can close it.
   */
  const panelTabIdsForLayout = panelTabs.map((tab) => (tab.id === GIT_PANEL_TAB_ID ? "" : tab.id)).join("\n");
  useEffect(() => {
    setEditorLayout((prev) => {
      let next = prev;
      for (const tabId of panelTabIdsForLayout.split("\n")) {
        if (!tabId || groupOfTab(next, tabId)) continue;
        next = openInGroup(next, tabId, { activate: false });
      }
      return next === prev ? prev : next;
    });
  }, [panelTabIdsForLayout]);
  // A closed tab leaves the saved order, so reopening it appends it like any new tab.
  const panelTabIds = panelTabs.map((tab) => tab.id).join("\n");
  useEffect(() => {
    const open = new Set(panelTabIds.split("\n"));
    setPanelTabOrder((order) => order.every((id) => open.has(id)) ? order : order.filter((id) => open.has(id)));
  }, [panelTabIds]);
  const projectPickerStartCwd = isChatWorkspaceActive
    ? null
    : selectedSession?.cwd ?? newSessionCwd ?? activeCwd;
  // Until the server tells us the hidden chat cwd, an invalid URL cwd cannot
  // be classified. Keep it out of the error card rather than risk showing the
  // internal Chat workspace path during the first paint.
  const showInitialRequestedCwd = Boolean(
    chatWorkspaceCwd
      && initialNavigation.requestedCwd
      && initialNavigation.requestedCwd !== chatWorkspaceCwd,
  );
  // A chat is a conversation, and the panel is not a conversation: the panel keeps
  // showing its own tabs, its own folder and its own Git view while one is open.
  // The reset this effect used to run — close the panel, clear the file tabs, fold
  // the file list, on entry, on every chat session change, and on unmount — is what
  // threw the workbench away on the way into a chat. A chat's own policy lives on
  // the server (`lib/chat-workspace-policy.ts`) and in `handleOpenFile`, which
  // refuses a path outside the folders the panel and the chat own.
  // True once the initial ?session= URL param has been resolved (or confirmed absent)
  const [initialSessionRestored, setInitialSessionRestored] = useState<boolean>(() => !initialSessionId);
  // sessionStorage is empty during SSR. Applying the tab's remembered session
  // in the useState initializer made the first client tree differ from the
  // server HTML (sidebar "select project" vs ""). Restore after mount instead.
  useLayoutEffect(() => {
    const next = withTabOpen(initialNavigation, getTabOpen());
    if (next === initialNavigation) return;
    setInitialNavigation(next);
    if (next.sessionId) setInitialSessionRestored(false);
  }, [initialNavigation]);
  // Suppresses sessionKey bump in handleCwdChange during the initial URL restore
  const suppressCwdBumpRef = useRef(false);
  // Guards the async workspace restore so a slow response from an earlier
  // switch cannot resurrect a session into a project the user already left.
  const workspaceRestoreTokenRef = useRef(0);

  const invalidateWorkspaceRestore = useCallback(() => {
    workspaceRestoreTokenRef.current += 1;
  }, []);

  // Persist every active-session transition, including new and forked sessions
  // that bypass the sidebar selection handler. Transient sessions do not yet
  // carry projectKey, so use the active project identity until hydration.
  // The workspace memory is shared by every tab; the tab memory keeps this
  // tab's own session so a reload does not follow another tab's last pick.
  // New session is a selection too: remember the composer cwd so reload stays
  // on that UI instead of resurrecting the previous chat.
  useEffect(() => {
    if (selectedSession) {
      const projectKey = selectedSession.projectKey
        ?? activeProjectKeyRef.current
        ?? workspaceKeyOf(selectedSession);
      setLastOpenSession(projectKey, selectedSession.id);
      setTabOpenSession(selectedSession.id);
      return;
    }
    if (newSessionCwd) setTabOpenNewSession(newSessionCwd);
  }, [newSessionCwd, selectedSession]);

  useEffect(() => {
    const requestedCwd = initialNavigation.requestedCwd;
    if (!requestedCwd) return;

    const controller = new AbortController();
    setInitialCwdStatus("validating");
    setInitialCwdError(null);

    void fetch("/api/cwd/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: requestedCwd }),
      signal: controller.signal,
    })
      .then(async (response) => {
        const data = await response.json().catch(() => ({})) as {
          cwd?: string;
          error?: string;
          workspaceKind?: SessionWorkspaceKind;
        };
        if (!response.ok || !data.cwd) {
          throw new Error(data.error ?? `HTTP ${response.status}`);
        }

        // The sidebar will notify us when it adopts this cwd. Avoid remounting
        // the just-created empty chat during that initial synchronization.
        suppressCwdBumpRef.current = true;
        const draftId = `initial:${requestedCwd}`;
        setNewSessionDraftId(draftId);
        activeNewSessionDraftKeyRef.current = `new:${draftId}:${data.cwd}`;
        // A New Session draft that outlived a reload comes back to this project's composer: the
        // parked key is where lib/draft-store.ts keeps it, and the composer takes it over now,
        // before the composer mounts and reads its own key.
        rekeyDraft(parkedNewSessionDraftKey(data.cwd), `new:${draftId}:${data.cwd}`);
        setNewSessionCwd(data.cwd);
        if (data.workspaceKind === "chat") {
          setChatWorkspaceCwd(data.cwd);
          setNewSessionWorkspaceKind("chat");
        }
        setInitialCwdStatus("ready");
        // `?files=1` (the web's "Open Folder" opens the new project in a tab of
        // its own, at this URL): the file list is the point of that tab, so it
        // opens with it, and the folder this tab was opened for is the folder the
        // panel takes — the gesture names it, which is the only way the panel's own
        // folder moves. A plain `?cwd=` is a project pick on the conversation, and
        // the panel keeps its folder through that. The flag then leaves the URL, so
        // the tab's own reload restores the layout the user left.
        if (initialNavigation.fileListOpen && !fileListParamAppliedRef.current) {
          fileListParamAppliedRef.current = true;
          setPanelCwd(data.cwd);
          setFileTreeOpen(true);
          setRightPanelOpen(true);
          const nextSearch = stripFileListParam(window.location.search);
          replaceUrl(nextSearch ? `${window.location.pathname}${nextSearch}` : window.location.pathname);
        }
        if (!new URLSearchParams(window.location.search).get("cwd")) {
          replaceUrl(`?cwd=${encodeURIComponent(data.cwd)}`);
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setInitialCwdError(errorMessage(error));
        setInitialCwdStatus("error");
      });

    return () => controller.abort();
  }, [initialNavigation, replaceUrl]);

  // Restore the workspace's last open session after switching to it. Called
  // from handleCwdChange once the outgoing context has been reset. The session
  // is looked up against the live list so a deleted or drifted session falls
  // back to the default welcome page instead of erroring.
  const restoreWorkspaceContext = useCallback((projectKey: string, cwd: string) => {
    const token = ++workspaceRestoreTokenRef.current;
    const lastOpenSessionId = getLastOpenSession(projectKey);
    if (!lastOpenSessionId) return;
    const adopt = (d: { sessions: SessionInfo[] } | null) => {
      if (token !== workspaceRestoreTokenRef.current) return; // stale switch
      const s = d?.sessions.find((x) => x.id === lastOpenSessionId);
      if (!s) {
        // The list loaded but the remembered session is gone — forget it.
        // When the list itself failed (d === null) keep the memory so a
        // later switch retries the restore.
        if (d) clearLastOpen(projectKey);
        return;
      }
      if (workspaceKeyOf(s) !== projectKey) {
        // Defensive: the remembered session drifted out of this workspace.
        clearLastOpen(projectKey);
        return;
      }
      // Keep the temporary composer's draft in its cwd, even when the
      // remembered session belongs to another worktree of this project.
      const activeDraftKey = activeNewSessionDraftKeyRef.current;
      if (activeDraftKey) {
        rekeyDraft(activeDraftKey, parkedNewSessionDraftKey(cwd));
      }
      activeNewSessionDraftKeyRef.current = null;
      // Selecting the session must remount the chat with the session
      // present: useAgentSession loads content in a mount-only effect, so
      // the null-session welcome mount from the switch would never load
      // the restored session's messages.
      setSelectedSession(s);
      setSessionKey((k) => k + 1);
      // A direct Scheduled / Artifacts URL can restore its hidden workspace while
      // sessions load. That fills the chat but must not switch the visible page.
      if (!pageOpenRef.current) {
        if (new URLSearchParams(window.location.search).get("session") !== s.id) {
          replaceUrl(`?session=${encodeURIComponent(s.id)}`);
        }
      }
    };
    // Fast path: the sidebar already delivered the catalogue — restore
    // without waiting on a fresh /api/sessions round trip.
    if (sessionCatalog.length > 0) {
      adopt({ sessions: sessionCatalog });
      return;
    }
    void fetch("/api/sessions")
      .then((r) => (r.ok ? (r.json() as Promise<{ sessions: SessionInfo[] }>) : null))
      .then(adopt)
      .catch(() => {
        // Network hiccup: keep the remembered session for a later retry.
      });
  }, [replaceUrl, sessionCatalog]);

  const handleCwdChange = useCallback((
    cwd: string | null,
    projectRoot?: string | null,
    projectKey?: string | null,
    workspaceKind?: SessionWorkspaceKind,
  ) => {
    invalidateWorkspaceRestore();
    const currentFreshCwd = newSessionCwd ?? activeCwd;
    setActiveCwd(cwd);
    if (workspaceKind) setNewSessionWorkspaceKind(workspaceKind);
    // Skip if cwd is null (initial mount).
    if (!cwd) return;
    const newProject = workspaceKind === "chat" ? cwd : projectKey ?? projectRoot ?? cwd;
    const currentProject = activeProjectKeyRef.current
      ?? (selectedSession ? workspaceKeyOf(selectedSession) : null);
    activeProjectKeyRef.current = newProject;

    // Keep the project identity in sync during the initial URL restore without
    // remounting the just-created or restored chat.
    if (suppressCwdBumpRef.current) {
      suppressCwdBumpRef.current = false;
      return;
    }
    // The server may hydrate a normalized key after a custom cwd is already
    // active. Updating identity for the exact same cwd is not a user switch.
    if (currentFreshCwd === cwd && currentProject !== newProject) return;
    // Existing sessions stay open when the worktree selector moves within the
    // same project. A fresh composer must remount when its effective cwd moves,
    // otherwise its already-created runtime would keep sending to the old cwd.
    if (
      currentProject === newProject
      && (selectedSession !== null || currentFreshCwd === cwd)
    ) {
      return;
    }
    // Clicking a session of another project also moves the effective cwd — as a
    // side effect of opening it, not as a project-picker switch. The click has
    // already committed, so `selectedSession` here IS the clicked session: keep it
    // open. The panel is not the conversation's, so the switch leaves its tabs, its
    // folder and its open state exactly as the reader left them.
    if (selectedSession && (selectedSession.projectRoot ?? selectedSession.cwd) === newProject) {
      return;
    }
    // Close any session that belongs to a different project — it no longer
    // matches the selected project directory.
    const previousDraftKey = activeNewSessionDraftKeyRef.current;
    if (previousDraftKey && currentFreshCwd) {
      rekeyDraft(previousDraftKey, parkedNewSessionDraftKey(currentFreshCwd));
    }
    const draftId = typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const draftKey = `new:${draftId}:${cwd}`;
    rekeyDraft(parkedNewSessionDraftKey(cwd), draftKey);
    setNewSessionDraftId(draftId);
    activeNewSessionDraftKeyRef.current = draftKey;
    setSelectedSession(null);
    setNewSessionCwd((prev) => {
      if (prev && prev !== cwd) return null;
      return prev;
    });
    setBranchTree([]);
    setBranchActiveLeafId(null);
    setBranchSwitchLocked(false);
    setSystemPrompt(null);
    setSystemTools(null);
    setSystemInfoLoading(false);
    setActiveTopPanel(null);
    if (currentProject !== newProject) {
      // A project switch changes the conversation, not the panel. The tabs, the file
      // list's folder, the Git view and the shells stay as they were — `panelCwd` is
      // the panel's own folder and nothing a session or a project does touches it.
      // Restore the workspace's last open session, or keep the welcome page.
      restoreWorkspaceContext(newProject, cwd);
    }
    // This callback also runs when the sidebar picks its default project on a
    // direct Scheduled / Artifacts URL. There is no explicit navigation away
    // from that page yet, so retain the URL that made it visible.
    if (!pageOpenRef.current) {
      replaceUrl(typeof window !== "undefined" ? window.location.pathname : "/");
    }
  }, [activeCwd, invalidateWorkspaceRestore, newSessionCwd, replaceUrl, selectedSession, restoreWorkspaceContext]);

  const handleSelectSession = useCallback((session: SessionInfo, isRestore = false, entryId?: string, blockIndex?: number) => {
    // Picking a session means leaving Scheduled / Artifacts; a cold-start restore must not.
    if (!isRestore) setWorkspaceView(null);
    setNewSessionWorkspaceKind(
      session.workspaceKind
      ?? (chatWorkspaceCwd && session.cwd === chatWorkspaceCwd ? "chat" : "project"),
    );
    setSearchTarget(entryId ? { sessionId: session.id, entryId, blockIndex } : null);
    invalidateWorkspaceRestore();
    const activeDraftKey = activeNewSessionDraftKeyRef.current;
    const activeDraftCwd = newSessionCwd ?? (selectedSession === null ? activeCwd : null);
    if (activeDraftKey && activeDraftCwd) {
      rekeyDraft(activeDraftKey, parkedNewSessionDraftKey(activeDraftCwd));
    }
    activeNewSessionDraftKeyRef.current = null;
    // Adopt an explicitly selected session before the sidebar reports its cwd.
    const projectKey = workspaceKeyOf(session);
    if (activeProjectKeyRef.current !== projectKey) {
      // Only the header's own cards belong to the conversation: a session of another
      // project closes the card that was open over the old one. The panel keeps its
      // tabs, its folder, its Git view and its open state — a project switch is not
      // a reason to forget what the reader had open.
      setActiveTopPanel(null);
    }
    activeProjectKeyRef.current = projectKey;
    // Re-clicking the already-open session must not remount the chat and
    // re-run the full load/positioning cycle. Only skip when the effective
    // cwd context already matches — otherwise a pending cwd move still needs
    // the full re-select flow.
    if (!isRestore && selectedSession) {
      const sameProject =
        workspaceKeyOf(selectedSession) === workspaceKeyOf(session);
      if (selectedSession.id === session.id && sameProject) {
        if (isMobile) setSidebarOpen(false);
        return;
      }
    }
    setNewSessionCwd(null);
    setSelectedSession(session);
    // Do not bump sessionKey here — ChatWindow stays mounted and swaps
    // session data in place so the fixed input dock does not flash.
    setBranchTree([]);
    setBranchActiveLeafId(null);
    setBranchSwitchLocked(false);
    branchLeafChangeFnRef.current = null;
    setSystemPrompt(null);
    setSessionStats(null);
    setContextUsage(null);
    setActiveTopPanel(null);
    topMoreCloseRef.current?.();
    setSystemTools(null);
    setSystemInfoLoading(false);
    setInitialSessionRestored(true);
    // On mobile, collapse the overlay drawer so the chat is revealed after pick.
    if (isMobile && !isRestore) setSidebarOpen(false);
    if (isRestore) {
      // Suppress the redundant sessionKey bump that would come from the
      // onCwdChange effect firing after setSelectedCwd in the sidebar
      suppressCwdBumpRef.current = true;
    }
    // Skip router.replace when the URL already has this session — calling
    // replace in production Next.js triggers a Suspense remount loop.
    // Tab-memory restore lands on `/` and must write `?session=` so reload
    // and copy-link keep this session.
    if (isRestore && pageOpenRef.current) {
      // A cold-start restore behind the Scheduled / Artifacts page leaves `?view=` alone.
    } else if (!isRestore || new URLSearchParams(window.location.search).get("session") !== session.id) {
      replaceUrl(`?session=${encodeURIComponent(session.id)}`);
    }
  }, [activeCwd, chatWorkspaceCwd, invalidateWorkspaceRestore, replaceUrl, isMobile, newSessionCwd, selectedSession]);

  // A project's new session opens on the checkout the reader last worked in
  // (`lib/new-session-worktree-memory.ts`): a linked worktree is not a new
  // project, and every entry that names a project — the sidebar row's "+",
  // the composer's project chip, the native menu, the keyboard shortcut —
  // means "the project's fresh composer", whose checkout is the remembered
  // one. An explicit pick (the worktree picker, a removed worktree's fallback,
  // a native folder dialog) names the folder and is taken verbatim.
  // The session catalog answers the project a folder belongs to — the only
  // attribution the shell's project gestures have. Null means the catalog does
  // not know the folder (a worktree with no session is a real checkout), which
  // is no evidence; a folder the catalog attributes to another project is a
  // contaminated memory, and the gesture lands on the clicked project's own
  // checkout instead (self-heal, lib/new-session-worktree-memory.ts).
  const attributeProjectFromCatalog = useCallback((folder: string): string | null => {
    for (const session of sessionCatalog) {
      if (session.cwd === folder) return session.projectRoot ?? session.cwd;
    }
    return null;
  }, [sessionCatalog]);
  const resolveNewSessionProjectCwd = useCallback((cwd: string, kind: SessionWorkspaceKind): string => (
    kind === "project" ? (resolveRememberedCheckout(cwd, attributeProjectFromCatalog) ?? cwd) : cwd
  ), [attributeProjectFromCatalog]);
  const handleNewSession = useCallback((
    sessionId: string,
    cwd: string,
    workspaceKind?: SessionWorkspaceKind,
  ) => {
    const resolvedWorkspaceKind = workspaceKind
      ?? (chatWorkspaceCwd && cwd === chatWorkspaceCwd ? "chat" : newSessionWorkspaceKind);
    setWorkspaceView(null);
    invalidateWorkspaceRestore();
    setNewSessionWorkspaceKind(resolvedWorkspaceKind);
    // "New task" is an explicit reset. A cwd-based blank-task draft would
    // otherwise be reloaded immediately when the composer remounts (legacy
    // key scheme kept for drafts written by older builds).
    clearDraft(`new:${cwd}`);
    // "New session" is the clean page: the folder's scheduled prompts keep their sidebar
    // row (the clock row titles the send) and the page that scheduled them keeps the
    // waiting card - a fresh New session of the folder reopens neither (the report "when i
    // try to open another new session page, it would incorrectly open the previous new
    // session").
    clearSendLaterDockPage(cwd);
    const draftKey = `new:${sessionId}:${cwd}`;
    rekeyDraft(parkedNewSessionDraftKey(cwd), draftKey);
    activeNewSessionDraftKeyRef.current = draftKey;
    setNewSessionDraftId(sessionId);
    setSelectedSession(null);
    setNewSessionCwd(cwd);
    // A second click in the same cwd must still create a clean composer. The
    // cwd-derived session identity alone cannot distinguish those blank tasks.
    setSessionKey((key) => key + 1);
    setBranchTree([]);
    setBranchActiveLeafId(null);
    branchLeafChangeFnRef.current = null;

    setBranchSwitchLocked(false);
    setSystemPrompt(null);
    setSessionStats(null);
    setContextUsage(null);
    setSystemTools(null);
    setSystemInfoLoading(false);
    setActiveTopPanel(null);
    // A chat is a conversation, and the panel is not one of its parts: a new chat
    // leaves the panel's tabs, folder, file list and open state where they are.
    if (isMobile) setSidebarOpen(false);
    replaceUrl(`?cwd=${encodeURIComponent(cwd)}`);
  }, [chatWorkspaceCwd, invalidateWorkspaceRestore, replaceUrl, isMobile, newSessionWorkspaceKind]);

  // The sidebar's project roots, kept for the shell's own pickers. The list is
  // compared by content and the previous array is returned when nothing moved,
  // so a report of the same projects is no news and schedules no render. (The
  // sidebar keeps its reported list reference stable for the same reason; a
  // new array on every render of either side is a render loop.)
  const handleProjectsChange = useCallback((projectRoots: string[]) => {
    setAvailableProjectRoots((previous) => (
      previous.length === projectRoots.length && previous.every((root, index) => root === projectRoots[index])
        ? previous
        : projectRoots
    ));
  }, []);

  // The keyboard shortcut and the app menu start a session in the active cwd,
  // which is an archived project while one of its sessions is open. Those stay
  // readable; a new one waits until the project is restored (sidebar rule).
  const blockArchivedNewSession = useCallback((cwd: string): boolean => {
    const root = archivedProjectRootFor(cwd, sessionCatalog);
    if (!root) return false;
    appNotify.info({ message: translate("sidebar.projectArchivedNewSession", { name: getProjectDisplayName(root, [root]) }) });
    return true;
  }, [sessionCatalog, translate]);

  // The composer's branch chip (components/ComposerBranchMenu.tsx). A branch
  // switch leaves the folder alone — the checkout the composer sits in changes
  // under the new session — so the caches that name it are dropped and the
  // session list re-read.
  const handleComposerBranchSwitched = useCallback(() => {
    invalidateProjectBranch(activeCwd ?? "");
    setRefreshKey((key) => key + 1);
  }, [activeCwd]);

  // A worktree made from a branch is where the work goes: the new session moves
  // to `<repo>-worktrees/<branch>`, and the folder it was opened from keeps the
  // branch it was on. Picking an existing worktree moves the session the same way.
  const handleComposerWorktreeCreated = useCallback((path: string, branch: string) => {
    invalidateProjectBranch(path);
    handleNewSession(`worktree-${Date.now()}`, path, "project");
    setRefreshKey((key) => key + 1);
    appNotify.success({ message: translate("sidebar.worktreeCreated", { branch, path }) });
  }, [handleNewSession, translate]);

  const handleComposerWorktreeSelected = useCallback((path: string) => {
    invalidateProjectBranch(path);
    handleNewSession(`worktree-${Date.now()}`, path, "project");
    setRefreshKey((key) => key + 1);
  }, [handleNewSession]);

  const handleComposerWorktreeRemoved = useCallback((path: string, fallbackRoot: string | null) => {
    invalidateProjectBranch(path);
    // A deleted checkout must not stay remembered: the project's next "+" has to
    // land on a folder that exists (the sidebar and Git-panel removals clear the
    // record inside `removeProjectWorktree`).
    forgetNewSessionWorktreePath(path);
    // The composer was looking at the folder that just went away, so it moves to
    // the project's main checkout — a composer pointed at a deleted folder is a
    // composer that cannot start a session.
    if (fallbackRoot && !selectedSession && activeCwd === path) {
      handleNewSession(`worktree-${Date.now()}`, fallbackRoot, "project");
    }
    setRefreshKey((key) => key + 1);
  }, [activeCwd, handleNewSession, selectedSession]);

  const handleSelectProjectFromComposer = useCallback(async () => {
    if (!desktopMode || isChatWorkspaceActive) return;
    try {
      const cwd = await selectProjectDirectoryNative(projectPickerStartCwd, "");
      if (!cwd) return;
      // Picking a folder is the explicit "add project" gesture: it restores an archived one.
      const archivedRoot = archivedProjectRootFor(cwd, sessionCatalog);
      if (archivedRoot) restoreProjectRoot(archivedRoot);
      handleNewSession(`project-${Date.now()}`, resolveNewSessionProjectCwd(cwd, "project"), "project");
    } catch (error) {
      console.error("Failed to switch project:", error);
    }
  }, [desktopMode, handleNewSession, isChatWorkspaceActive, projectPickerStartCwd, resolveNewSessionProjectCwd, sessionCatalog]);

  // Stable identities for the composer's project picks: the chat page is memoized
  // (`memo(ChatWindow)`), so a fresh arrow per shell beat would re-render it every
  // time the shell commits its own news.
  const handleComposerProjectSelect = useCallback(() => {
    void handleSelectProjectFromComposer();
  }, [handleSelectProjectFromComposer]);

  const openModelsSettings = useCallback(() => {
    openSettings("models");
  }, [openSettings]);

  const consumeInitialPrompt = useCallback(() => {
    setPendingQuotePrompt(null);
    setPendingAutoPrompt(null);
  }, []);

  const handleNativeMenuAction = useCallback((payload: string) => {
    if (payload === "new-session") {
      const workspaceKind: SessionWorkspaceKind = isChatWorkspaceActive ? "chat" : "project";
      const cwd = isChatWorkspaceActive ? chatWorkspaceCwd : activeCwd;
      if (cwd && (isChatWorkspaceActive || !blockArchivedNewSession(cwd))) {
        handleNewSession(
          `native-menu-${Date.now()}`,
          resolveNewSessionProjectCwd(cwd, workspaceKind),
          workspaceKind,
        );
      }
      return;
    }
    if (payload === "settings-general" || payload === "settings-models") {
      setActiveTopPanel(null);
      topMoreCloseRef.current?.();
      openSettings(payload === "settings-general" ? "general" : "models");
    }
  }, [activeCwd, blockArchivedNewSession, chatWorkspaceCwd, handleNewSession, isChatWorkspaceActive, openSettings, resolveNewSessionProjectCwd]);

  const openSettingsAtLastSection = useCallback(() => {
    setActiveTopPanel(null);
    topMoreCloseRef.current?.();
    // P1: the plain Settings button opens a phone's Settings on its list of sections.
      setSettingsOpenAtHome(true);
      // A project-only section without a project falls back to General (SettingsPanel re-checks).
      openSettings(getLastSettingsSection(
        isChatWorkspaceActive ? null : selectedSession?.cwd ?? newSessionCwd ?? activeCwd,
      ));
    }, [activeCwd, isChatWorkspaceActive, newSessionCwd, openSettings, selectedSession]);

  const toggleShortcutHelp = useCallback(() => {
    setShortcutHelpOpen((open) => {
      if (!open) {
        setActiveTopPanel(null);
        topMoreCloseRef.current?.();
      }
      return !open;
    });
  }, []);

  // The native macOS menu is the only reliable route when the webview has no
  // focused element. Route its custom items back through the same app state.
  useNativeAppMenu(handleNativeMenuAction);

  // Global keyboard shortcuts (handles Esc, Ctrl+Alt+N etc.)
  useGlobalKeyboardShortcuts({
    onNewSession: settingsSection || shortcutHelpOpen
      ? undefined
      : (cwd: string) => {
        if (!isChatWorkspaceActive && blockArchivedNewSession(cwd)) return;
        const workspaceKind: SessionWorkspaceKind = isChatWorkspaceActive ? "chat" : "project";
        handleNewSession(
          `kb-${Date.now()}`,
          resolveNewSessionProjectCwd(cwd, workspaceKind),
          workspaceKind,
        );
      },
    activeCwd: isChatWorkspaceActive ? chatWorkspaceCwd : activeCwd,
    // Only while open: a closed panel must leave \ and focus alone.
    onCloseRightPanel: rightPanelOpen && !shortcutHelpOpen ? handleRightPanelClose : undefined,
    // Already open: leave it where it is.
    onOpenSettings: settingsSection ? undefined : openSettingsAtLastSection,
    onShortcutHelp: settingsSection ? undefined : toggleShortcutHelp,
    onToggleSidebar: settingsSection || shortcutHelpOpen ? undefined : handleSidebarToggle,
    onFocusComposer: settingsSection || shortcutHelpOpen ? undefined : () => chatInputRef.current?.focus(),
    onOpenWorkspaceSearch: settingsSection || shortcutHelpOpen ? undefined : () => openWorkspaceSearch(),
  });

  useEffect(() => {
    if (!shortcutHelpOpen) return;
    const dialog = shortcutHelpDialogRef.current;
    const opener = document.activeElement;
    dialog?.focus({ preventScroll: true });
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        setShortcutHelpOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = dialog?.querySelectorAll<HTMLElement>(`
        button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])
      `);
      if (!focusable?.length) return;
      event.preventDefault();
      const next = event.shiftKey ? focusable[focusable.length - 1] : focusable[0];
      next.focus({ preventScroll: true });
    };
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
      const focusable = opener as (Element & Partial<HTMLElement>) | null;
      if (focusable?.isConnected && typeof focusable.focus === "function") {
        focusable.focus({ preventScroll: true });
      }
    };
  }, [shortcutHelpOpen]);

  // Client-built transient SessionInfo (new session / fork) lacks the
  // server-computed projectKey, which the same-project check in
  // handleCwdChange relies on. Hydrate it from the session list so switching
  // worktrees right after creating a session doesn't close the chat.
  const hydrateSelectedSession = useCallback((sessionId: string) => {
    void fetch("/api/sessions", { cache: "no-store" })
      .then((r) => (r.ok ? (r.json() as Promise<{ sessions: SessionInfo[] }>) : null))
      .then((d) => {
        const full = d?.sessions.find((s) => s.id === sessionId);
        if (!full) return;
        setSelectedSession((prev) => (
          prev?.id === sessionId
            ? mergeCatalogRow(prev, full)
            : prev
        ));
      })
      .catch(() => {});
  }, []);

  const handleOpenSession = useCallback(async (sessionId: string, entryId?: string, isRestore = false) => {
    // Prefer the catalogue the sidebar already delivered: selecting from it
    // avoids a full detail round trip just to obtain the SessionInfo.
    const catalogued = sessionCatalog.find((s) => s.id === sessionId);
    if (catalogued && !catalogued.transient) {
      handleSelectSession(catalogued, isRestore, entryId);
      return;
    }
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { cache: "no-store" });
      const data = await response.json() as { info?: SessionInfo; error?: string };
      if (!response.ok || !data.info) throw new Error(data.error ?? `HTTP ${response.status}`);
      handleSelectSession(data.info, isRestore, entryId);
    } catch (error) {
      console.error("[pi-web] failed to open session:", error instanceof Error ? error.message : error);
    }
  }, [handleSelectSession, sessionCatalog]);

  // URL → state. Every selection writes `?session=` with router.replace, so a
  // history entry carries the URL of the conversation the reader stood on, and the
  // browser's Back changes the address bar while the page keeps rendering the
  // conversation the last click chose (measured on a phone: open a subagent run,
  // tap Back — the URL names the parent session, the transcript on screen is the
  // subagent's, and the parent's report reads as "no report in this session").
  // When the URL names a conversation the page is not showing, follow it. Mount is
  // initialNavigation's job; our own replaces find `selectedSession` already there,
  // and a replace still in flight is skipped by the flag above (the shell's own
  // write is not news; the URL in that window names the conversation the page has
  // already left).
  const urlSessionId = searchParams?.get("session") ?? null;
  const urlSessionSyncRef = useRef(true);
  useEffect(() => {
    if (urlSessionSyncRef.current) {
      urlSessionSyncRef.current = false;
      return;
    }
    if (urlWritePendingRef.current) return; // the shell is mid-write; the URL is the old news
    if (!urlSessionId) return;
    if (selectedSession?.id === urlSessionId) return;
    // isRestore: the URL already names the conversation (the reader arrived by
    // Back/Forward), so the selection must not re-write it — a replace whose URL
    // is already the current one is the production Suspense remount loop.
    void handleOpenSession(urlSessionId, undefined, true);
  }, [urlSessionId, selectedSession, handleOpenSession]);

  const openWorkspaceView = useCallback((view: Exclude<WorkspaceView, null>) => {
    setWorkspaceView(view);
    if (isMobile) setSidebarOpen(false);
    // Skip the replace when the URL already says so (see handleSelectSession).
    if (new URLSearchParams(window.location.search).get("view") !== view) {
      replaceUrl(`?view=${view}`);
    }
  }, [isMobile, replaceUrl]);
  const handleOpenTasks = useCallback(() => openWorkspaceView("tasks"), [openWorkspaceView]);
  // The Scheduled page's mode. The shell owns it so the header can carry the page's back
  // control: a task's detail puts "All tasks" in the header's leftmost corner, and the click
  // moves the page back. Opening a task by id (Tasks calendar, sidebar row) is one write.
  const [scheduledMode, setScheduledMode] = useState<ScheduledViewMode>({ kind: "list" });
  const handleOpenScheduled = useCallback(() => {
    setScheduledMode({ kind: "list" });
    openWorkspaceView("scheduled");
  }, [openWorkspaceView]);
  const handleOpenScheduledTask = useCallback((taskId: string) => {
    setScheduledMode({ kind: "detail", id: taskId });
    openWorkspaceView("scheduled");
  }, [openWorkspaceView]);
  /**
   * A sidebar Send Later row's click.
   *
   * The row names a conversation the prompt waits in, so the click opens **that conversation**: its
   * chat is where the waiting prompt reads as the dashed bubble and where the reader keeps working,
   * the same page every other sidebar row opens (the report: a Send Later sent from the new-session
   * page opened the Scheduled task detail instead of the conversation).
   *
   * A conversation pi has never prompted has no `.jsonl` file, so the detail read is the test for
   * what can be opened: the runtime's live session answers it, and a session the runtime has
   * released answers "not found". With nothing to open, the task's own page on the Scheduled page
   * is the one place the words and the moment can still be read, so the click goes there.
   */
  const handleOpenSendLaterRow = useCallback(async (session: SessionInfo) => {
    const sendLater = session.sendLater;
    if (!sendLater) return;
    const sessionId = sendLater.sessionId;
    if (sessionId) {
      const catalogued = sessionCatalog.find((item) => item.id === sessionId);
      if (catalogued && !catalogued.transient) {
        handleSelectSession(catalogued, false);
        return;
      }
      const read = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { cache: "no-store" })
        .then((response) => (response.ok ? (response.json() as Promise<{ info?: SessionInfo }>) : null))
        .catch(() => null);
      if (read?.info) {
        handleSelectSession(read.info, false);
        return;
      }
    }
    // The send's own row opens the page that hosts the send: the folder's New Session page
    // carrying the waiting card - the reader's words, the moment, the pictures. The task's
    // admin page on the Scheduled tab is the last resort, not the first answer (the report
    // "when i click that new session title on the left sidebar, it ... should open" the
    // page with the card). Mark the page, then open it fresh.
    const folderCwd = session.cwd;
    if (folderCwd) {
      // Fresh, not resumed: a parked new-session record belongs to the page the reader left,
      // and a record from a page that has already sent carries that run's session identity —
      // the fresh page's flush check promotes it, the row's click jumps the page to
      // `?session=`, and the send's card page never opens. Drop the parked record, then open.
      clearDraft(parkedNewSessionDraftKey(folderCwd));
      handleNewSession(`send-later-${sendLater.taskId}`, folderCwd, session.workspaceKind);
      markSendLaterDockPage(folderCwd, sendLater.taskId);
      return;
    }
    handleOpenScheduledTask(sendLater.taskId);
  }, [handleNewSession, handleOpenScheduledTask, handleSelectSession, sessionCatalog]);
  // Stable identity for the memoized sidebar's row.
  const handleOpenSendLaterRowForSidebar = useCallback((session: SessionInfo) => {
    void handleOpenSendLaterRow(session);
  }, [handleOpenSendLaterRow]);
  const handleOpenArtifacts = useCallback(() => openWorkspaceView("artifacts"), [openWorkspaceView]);
  // The Resource Management Dashboard, opened from the sidebar row under Artifacts. Same page
  // mechanism as every other page of this row: `workspaceView` holds at most one page, the URL
  // carries it, and picking a session leaves it (`handleSelectSession`).
  const handleOpenResource = useCallback(() => openWorkspaceView("resources"), [openWorkspaceView]);

  // Validated and allow-listed like any project pick, which /api/models needs for the new folder.
  const handleBrowseScheduledFolder = useCallback(
    () => selectProjectDirectoryNative(projectPickerStartCwd, ""),
    [projectPickerStartCwd],
  );

  // Called by ChatWindow when a new session gets its real id from pi
  const handleSessionCreated = useCallback((session: SessionInfo, sourceDraftKey: string) => {
    setRefreshKey((k) => k + 1);
    if (activeNewSessionDraftKeyRef.current !== sourceDraftKey) return;
    // The fresh composer's parked checkout was chosen to WORK in: starting the
    // session consumes it, so the project's next "+" opens the primary checkout
    // until a fresh composer parks on a worktree again. Keyed by the created
    // session's server-side project root — a read that cannot lag the composer.
    forgetNewSessionWorktreeForProject(session.projectRoot ?? session.cwd);
    invalidateWorkspaceRestore();
    activeNewSessionDraftKeyRef.current = null;
    setNewSessionCwd(null);
    setSelectedSession(session);
    hydrateSelectedSession(session.id);
    replaceUrl(`?session=${encodeURIComponent(session.id)}`);
  }, [invalidateWorkspaceRestore, replaceUrl, hydrateSelectedSession]);

  const deliverSessionNotification = useCallback(({
    targetSession,
    title,
    body,
    tag,
  }: {
    targetSession: SessionInfo | null;
    title: string;
    body: string;
    tag?: string;
  }) => {
    if (!("Notification" in window)) return;

    const fire = () => {
      const sessionUrl = targetSession ? `/?session=${encodeURIComponent(targetSession.id)}` : "/";
      void showBrowserNotification({
        title,
        body,
        sessionUrl,
        tag,
        onClick: () => {
          window.focus();
          if (targetSession) handleSelectSession(targetSession);
        },
      });
    };

    if (Notification.permission === "granted") {
      fire();
      void setupPushSubscription(locale);
    } else if (Notification.permission === "default") {
      // Safari rejects `requestPermission()` outside a user gesture with
      // NotAllowedError, and this path is a run finishing with nobody clicking, so the
      // refusal is the normal answer. Swallow it: the unhandled rejection was the
      // `[browser] NotAllowedError` the dev log printed once per finished run, and a
      // notice the browser will not grant is no news to the reader.
      void Notification.requestPermission().then((p) => {
        if (p === "granted") {
          fire();
          void setupPushSubscription(locale);
        }
      }).catch(() => undefined);
    }
  }, [handleSelectSession, locale]);

  const handleAgentEnd = useCallback(() => {
    setRefreshKey((k) => k + 1);
    setExplorerRefreshKey((k) => k + 1);
    if (selectedSession) hydrateSelectedSession(selectedSession.id);
    // A finished task is announced by the app that runs Pi (Settings › General › Local
    // notification, lib/task-completion-server.ts: the Notification Center row, the phone
    // push, the ntfy message), which says it once per run with no page in the loop. The
    // page adds no notification of its own — the same run landing in Notification Center
    // twice, once from the tab, read as a bug. The completion sound is this page's own.
  }, [hydrateSelectedSession, selectedSession]);

  // Scheduled runs have their own notification (success or failure, which task, why).
  // The desktop app shows it natively; a browser tab uses the same path as session completion.
  useScheduledRunNotifications({
    onSound: handleScheduledRunDone,
    deliverInBrowser: (notification) => {
      if (!shouldShowBrowserNotification()) return;
      void (async () => {
        const { sessionId } = notification;
        let targetSession: SessionInfo | null = sessionId ? sessionCatalog.find((s) => s.id === sessionId) ?? null : null;
        if (!targetSession && sessionId) {
          const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { cache: "no-store" }).catch(() => null);
          const data = response?.ok ? await response.json().catch(() => null) as { info?: SessionInfo } | null : null;
          targetSession = data?.info ?? null;
        }
        deliverSessionNotification({ targetSession, title: notification.title, body: notification.body, tag: notification.tag });
      })();
    },
  });

  const handleAttentionNeeded = useCallback((request: BlockingExtensionUiRequest) => {
    if (isHiddenRelation(selectedSession?.relation)) return;
    if (!shouldShowBrowserNotification()) return;
    if (!claimExtensionAttentionNotification(request, notifiedAttentionRequestIdsRef.current)) return;

    deliverSessionNotification({
      targetSession: selectedSession,
      title: translate("i18n.attentionNeeded"),
      body: request.method === "custom"
        ? translate("i18n.extensionInputNeeded")
        : request.title,
      tag: `pi-extension-ui:${request.id}`,
    });
  }, [deliverSessionNotification, selectedSession, translate]);

  const handleAutoName = useCallback(async () => {
    const sessionId = selectedSession?.id;
    if (!sessionId || autoNameInFlightRef.current.has(sessionId)) return;
    autoNameInFlightRef.current.add(sessionId);
    if (autoNameTimerRef.current) clearTimeout(autoNameTimerRef.current);
    setAutoNameStatus({ kind: "naming" });
    const progress = { message: translate("title.generatingNotice"), type: "info" as const, persistent: true, action: undefined };
    const previousNoticeId = autoNameNoticeIdsRef.current.get(sessionId);
    const noticeId = previousNoticeId && updateAppNotice(previousNoticeId, progress)
      ? previousNoticeId
      : appNotify.info(progress);
    autoNameNoticeIdsRef.current.set(sessionId, noticeId);

    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/auto-name`, {
        method: "POST",
        signal: AbortSignal.timeout(105_000),
      });
      const body = (await response.json().catch(() => ({}))) as { title?: string; error?: string };
      if (!response.ok || !body.title) {
        throw new Error(body.error || `HTTP ${response.status}`);
      }

      const title = body.title.trim();
      if (!title) throw new Error(translate("title.emptyResponse"));
      const completed = { message: translate("title.updatedNotice", { title }), type: "success" as const, persistent: false };
      if (!updateAppNotice(noticeId, completed)) appNotify.success(completed);
      setRefreshKey((key) => key + 1);
      if (activeSessionIdRef.current !== sessionId) return;
      setSelectedSession((current) => current?.id === sessionId ? { ...current, name: title } : current);
      setSessionStats((current) => current?.sessionId === sessionId ? { ...current, sessionName: title } : current);
      setAutoNameStatus({ kind: "success" });
      autoNameTimerRef.current = setTimeout(() => setAutoNameStatus({ kind: "idle" }), 1800);
    } catch (error) {
      const detail = errorMessage(error);
      const authenticationFailed = /\b401\b|authentication[_ ](?:error|fails?)|invalid[_ ]api[_ ]?key/i.test(detail);
      const message = authenticationFailed
        ? translate("title.authError")
        : error instanceof Error && error.name === "TimeoutError"
          ? translate("title.timeoutNotice")
          : translate("title.errorNotice", { error: detail });
      const failed = {
        message, type: "error" as const, persistent: true,
        action: { label: translate("title.modelSettings"), run: () => openSettings("models") },
      };
      if (!updateAppNotice(noticeId, failed)) appNotify.error(failed);
      if (activeSessionIdRef.current !== sessionId) return;
      setAutoNameStatus({ kind: "error", message });
      autoNameTimerRef.current = setTimeout(() => setAutoNameStatus({ kind: "idle" }), 5000);
    } finally {
      autoNameInFlightRef.current.delete(sessionId);
    }
  }, [openSettings, selectedSession?.id, translate]);

  useEffect(() => {
    if (autoNameTimerRef.current) clearTimeout(autoNameTimerRef.current);
    setAutoNameStatus(selectedSession?.id && autoNameInFlightRef.current.has(selectedSession.id) ? { kind: "naming" } : { kind: "idle" });
  }, [selectedSession?.id]);

  const handleSessionForked = useCallback((newSessionId: string) => {
    invalidateWorkspaceRestore();
    activeNewSessionDraftKeyRef.current = null;
    setRefreshKey((k) => k + 1);
    setNewSessionCwd(null);
    setSelectedSession((prev) => ({
      ...(prev ?? { path: "", cwd: "", created: "", modified: "", messageCount: 0, firstMessage: "" }),
      id: newSessionId,
      transient: false,
    }));
    hydrateSelectedSession(newSessionId);
    replaceUrl(`?session=${encodeURIComponent(newSessionId)}`);
  }, [invalidateWorkspaceRestore, replaceUrl, hydrateSelectedSession]);

  // The Artifacts page's "continue in new chat": like the quote flow, a fork at
  // the artifact's entry that sends the prompt once it opens. The source may
  // not be the session shown, so the fork is opened from its own info.
  const handleContinueArtifact = useCallback(async (
    sourceSessionId: string,
    sourceEntryId: string,
    prompt: string,
  ) => {
    const result = await sendAgentCommand<{ newSessionId?: string }>(sourceSessionId, {
      type: "fork_branch",
      entryId: sourceEntryId,
    });
    if (!result?.newSessionId) throw new Error(translate("chat.quoteForkFailed"));
    const response = await fetch(`/api/sessions/${encodeURIComponent(result.newSessionId)}`, { cache: "no-store" });
    const data = await response.json().catch(() => ({})) as { info?: SessionInfo; error?: string };
    if (!response.ok || !data.info) throw new Error(data.error ?? translate("chat.quoteForkFailed"));
    setPendingQuotePrompt({ sessionId: result.newSessionId, text: prompt });
    setRefreshKey((k) => k + 1);
    handleSelectSession(data.info);
  }, [handleSelectSession, translate]);

  const handleInitialRestoreDone = useCallback(() => {
    setInitialSessionRestored(true);
  }, []);

  const handleSessionDeleted = useCallback((sessionId: string) => {
    invalidateWorkspaceRestore();
    setRefreshKey((k) => k + 1);
    if (selectedSession?.id === sessionId) {
      clearTabOpenSession(sessionId);
      const cwd = selectedSession.cwd;
      const wasChat = isChatWorkspaceActive || selectedSession.workspaceKind === "chat";
      const draftId = typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      setNewSessionDraftId(draftId);
      activeNewSessionDraftKeyRef.current = cwd ? `new:${draftId}:${cwd}` : null;
      setSelectedSession(null);
      setNewSessionCwd(cwd ?? null);
      // A chat is a conversation; the panel is not part of one, so deleting its
      // last chat leaves the panel exactly as it was.
      if (wasChat) setNewSessionWorkspaceKind("chat");
      setBranchTree([]);
      setBranchActiveLeafId(null);
      setBranchSwitchLocked(false);
      setSystemPrompt(null);
      setSystemTools(null);
      setSystemInfoLoading(false);
      setActiveTopPanel(null);
      replaceUrl(cwd ? `?cwd=${encodeURIComponent(cwd)}` : (typeof window !== "undefined" ? window.location.pathname : "/"));
    }
  }, [invalidateWorkspaceRestore, isChatWorkspaceActive, selectedSession, replaceUrl]);

  const handleOpenFile = useCallback((
    filePath: string,
    fileName: string,
    options?: { sourceSessionId?: string | null; modeHint?: "diff" | "edit"; page?: number; revealLine?: number; revealToken?: number; diffSessionId?: string | null; diffCommitSha?: string | null; diffCwd?: string | null; compareWith?: string | null },
  ) => {
    // A chat reads only its own folder. The panel's folder is the panel's, and a
    // file the panel is showing is always openable in the panel.
    if (
      isChatWorkspaceActive
      && !(chatFolderCwd && isPathInside(filePath, chatFolderCwd))
      && !(panelCwd && isPathInside(filePath, panelCwd))
    ) return;
    const sourceSessionId = options?.sourceSessionId;
    const modeHint = options?.modeHint;
    const diffSessionId = options?.diffSessionId;
    const diffCommitSha = options?.diffCommitSha;
    const diffCwd = options?.diffCwd;
    const compareWith = options?.compareWith;
    const page = options?.page;
    // A compare tab is its own view: the same file opened plainly is a different
    // question, and one tab id cannot carry both. The id is the pair's canonical
    // form, so marking B and comparing it with A lands on the tab that already
    // shows A and B, rather than opening a second viewer over the same pair.
    const tabId = compareWith ? compareTabId(filePath, compareWith) : `file:${filePath}`;
    setFileTabs((prev) => openFileTab(prev, {
      fileName,
      filePath,
      modeHint,
      page,
      revealLine: options?.revealLine,
      revealToken: options?.revealToken,
      sourceSessionId,
      diffSessionId,
      diffCommitSha,
      diffCwd,
      compareWith,
      tabId,
    }));
    setActiveFileTabId(tabId);
    setRightPanelOpen(true);
    // The file's tab is the point of opening a file, so the Git view steps out of
    // the panel's content area: a click in the file list while the Git view was open
    // used to select a tab the reader could not see, because the view kept the area.
    setGitPanelOpen(false);
    // On mobile the file panel is full-screen; close the drawer so it shows.
    if (isMobile) setSidebarOpen(false);
  }, [chatFolderCwd, isChatWorkspaceActive, isMobile, panelCwd, setActiveFileTabId]);

  const [copiedSessionField, setCopiedSessionField] = useState<SessionCopyField | null>(null);
  const sessionCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleCopySessionField = useCallback((field: SessionCopyField, value: string) => {
    void copyText(value).then(() => {
      if (sessionCopyTimerRef.current) clearTimeout(sessionCopyTimerRef.current);
      setCopiedSessionField(field);
      sessionCopyTimerRef.current = setTimeout(() => setCopiedSessionField(null), 1400);
    });
  }, []);

  const handleOpenLinkedFile = useCallback((filePath: string, page?: number) => {
    handleOpenFile(filePath, getFileName(filePath), { sourceSessionId: selectedSession?.id ?? null, page });
  }, [handleOpenFile, selectedSession?.id]);

  // A written-file row opens the change the session made, not the file as it
  // stands: the card's counts are the session's own, and a change the agent
  // committed has no working-tree diff to show.
  const handleOpenSessionFileDiff = useCallback((filePath: string, sessionId?: string) => {
    const session = sessionId ?? selectedSession?.id ?? null;
    handleOpenFile(filePath, getFileName(filePath), {
      modeHint: "diff",
      sourceSessionId: session,
      diffSessionId: session,
    });
  }, [handleOpenFile, selectedSession?.id]);

  const handleOpenTerminal = useCallback((cwd: string, options?: { newTab?: boolean }) => {
    // A shell belongs to the panel, not to the conversation: it opens in the folder
    // the panel owns, or the folder a sidebar row explicitly asked for. A chat is a
    // conversation, so it no longer gets a veto over the panel's shells — the shell
    // is not the chat's, and the chat's own policy is enforced on the server.
    if (!cwd) return;
    // The tab strip's `+` asks for a shell, so it gets one. It used to reuse the tab
    // this project already had: on a phone with one terminal open, the button's tap
    // moved the focus into that shell's input field and the strip stayed exactly as it
    // was, which is the "the + does nothing" the user reported. Opening the panel is
    // the other case, and it keeps the project's existing shell.
    const existing = options?.newTab ? undefined : terminalTabs.find((tab) => tab.cwd === cwd);
    const tab = existing ?? newTerminalTab(cwd);
    // The reader asked for this shell, so it is activated when it lands: the tab carries the
    // token its panel consumes (`TerminalTab.activate`), and reopening a mounted shell re-raises
    // it by bumping that token.
    if (existing) {
      setTerminalTabs((tabs) => tabs.map((item) => (item.id === tab.id ? { ...item, activate: (item.activate ?? 0) + 1 } : item)));
    } else {
      tab.activate = 1;
      setTerminalTabs((tabs) => [...tabs, tab]);
    }
    setActiveFileTabId(tab.id);
    setRightPanelOpen(true);
    // An explicit terminal request hands the content area back from the Git view,
    // the same way picking any tab does (`handleSelectPanelTab`): while the Git
    // view holds the area the terminal tab's body stays hidden, so clicking
    // "Open Terminal" with the Git view active looked like a dead button.
    setGitPanelOpen(false);
    if (isMobile) setSidebarOpen(false);
    // A tab that is already mounted has a field to take the focus, and this tap is the gesture
    // iOS demands for the phone's keyboard: on a phone that field is the command line (editable
    // while the shell connects, so the keyboard follows it), on a mouse-driven device it is
    // xterm's own helper field. A tab created here has neither yet: its panel mounts after the
    // gesture ended, and its `activate` token is what activates it then.
    if (existing && !focusTerminalComposerFromTouch(existing.id)) focusTerminalInputFromTouch(existing.id);
  }, [terminalTabs, isMobile, setActiveFileTabId]);
  // Opening the panel opens the panel, and nothing else: it does not switch the
  // folder the file list, the Git view or a shell is on, it does not create a shell,
  // and it does not touch the conversation. What is shown is what the reader left
  // there, restored from the panel's own record. Desktop: a panel with nothing open at
  // all gets the file list, so the button never lands on an empty box. Phone: the panel
  // covers the conversation, so expanding it is not a request to see the tree — the
  // panel's empty state carries its own "Show File List" button, and that is where a
  // phone asks for the tree.
  const handleRightPanelToggle = useCallback(() => {
    if (isMobile) {
      setSidebarOpen(false);
      setActiveTopPanel(null);
    }
    topMoreCloseRef.current?.();
    if (rightPanelOpen) {
      setRightPanelExpanded(false);
      setRightPanelOpen(false);
      return;
    }
    if (!isMobile && panelTabs.length === 0 && !fileTreeOpen) setFileTreeOpen(true);
    setRightPanelOpen(true);
    // A shell the panel is already showing has an input field to take the focus,
    // and this tap is the gesture iOS demands for the phone's keyboard. A shell that
    // is not the shown tab gets nothing: opening a panel is not a request to move
    // into a shell.
    const shownTerminal = terminalTabs.find((tab) => tab.id === activeFileTabId && !tab.closing);
    if (shownTerminal && !focusTerminalComposerFromTouch(shownTerminal.id)) focusTerminalInputFromTouch(shownTerminal.id);
  }, [activeFileTabId, fileTreeOpen, isMobile, panelTabs, rightPanelOpen, terminalTabs]);

  // Opening the panel with a shell shown activates that shell on a phone: the tap opened the
  // panel in order to type, and the command line is the field the phone's keyboard follows. The
  // guard is the flip, not the state: a panel a page load restored open, with a shell restored
  // from the record, never raises a keyboard by itself.
  const panelOpenRef = useRef(rightPanelOpen);
  useEffect(() => {
    const wasOpen = panelOpenRef.current;
    panelOpenRef.current = rightPanelOpen;
    if (wasOpen || !rightPanelOpen) return;
    const shown = terminalTabs.find((tab) => tab.id === activeFileTabId && !tab.closing);
    if (shown) setTerminalTabs((tabs) => tabs.map((item) => (item.id === shown.id ? { ...item, activate: (item.activate ?? 0) + 1 } : item)));
  }, [activeFileTabId, rightPanelOpen, terminalTabs]);

  // Message cards open artifacts through lib/artifact-store. An automatic open
  // (a streamed artifact just finished) is skipped on mobile, where the panel
  // would cover the reply that is still being read.
  useEffect(() => setArtifactOpener((request) => {
    if (isChatWorkspaceActive) return;
    if (request.auto && isMobile) return;
    setArtifactTabs((tabs) => upsertArtifactTab(tabs, request, Date.now()));
    setActiveFileTabId(artifactTabId(request.sessionId, request.identifier));
    if (request.reveal !== false) setRightPanelOpen(true);
  }), [isChatWorkspaceActive, isMobile, setActiveFileTabId]);

  const selectedSessionId = selectedSession?.id ?? null;
  // Read by the effect that drops an out-of-family active tab, without re-running
  // that effect on every tab change.
  const panelTabsRef = useRef({ fileTabs, terminalTabs });
  // Artifact tabs are panel content, so a session switch leaves them alone: every
  // tab names the session its artifact came from (`artifact:<session>:…`) and the
  // viewer reads that session's file, so the reader reopens what they opened. The
  // prune this effect used to run dropped every other session's artifact tabs the
  // moment the sidebar moved.
  useEffect(() => {
    panelTabsRef.current = { fileTabs, terminalTabs };
  });

  const handleTerminalClosed = (tab: TerminalTab) => {
    const replacement = tab.closing === "restart" ? newTerminalTab(tab.cwd) : null;
    const remaining = terminalTabs.filter((item) => item.id !== tab.id);
    setTerminalTabs((tabs) => tabs.flatMap((item) => item.id !== tab.id ? [item] : replacement ? [replacement] : []));
    if (replacement) {
      // A restart is the same tab with a new shell, so the reader stays on it. The
      // shell's id is the tab's id, so the tab changes identity, and the close-then-
      // show pair gets that wrong: `closeTabs` falls the column back to the tab that
      // is last in its strip, and the "keep the active tab unless it is the tab that
      // closed" updater reads the layout **after** that write — it is handed the
      // fallback, never the closed id, so it keeps the fallback. Restart terminal
      // landed on a document while the restarted shell sat mounted, listed, and
      // hidden. Swap the ids in one write, in the closed tab's own slot, and carry
      // the strip's order with them so the row does not jump to the end either.
      setEditorLayout((prev) => swapTab(prev, tab.id, replacement.id));
      setPanelTabOrder((order) => order.map((id) => (id === tab.id ? replacement.id : id)));
      return;
    }
    setEditorLayout((prev) => closeTabs(prev, [tab.id]));
    setActiveFileTabId((current) => current !== tab.id ? current : remaining.at(-1)?.id ?? fileTabs.at(-1)?.id ?? null);
    // Closing a shell does not close the panel: the tabs that are left are what the
    // reader opened, and a panel that empties itself is not theirs to lose.
  };

  const handleCloseFileTab = useCallback((tabId: string) => {
    if (tabId.startsWith("agent:")) {
      const sessionId = tabId.slice("agent:".length);
      const remaining = visibleSideTabs.filter((tab) => tab.sessionId !== sessionId);
      setSideTabs((tabs) => tabs.filter((tab) => tab.sessionId !== sessionId));
      setEditorLayout((prev) => closeTabs(prev, [tabId]));
      setActiveFileTabId((cur) => cur !== tabId ? cur : fileTabs.at(-1)?.id ?? terminalTabs.at(-1)?.id ?? artifactTabs.at(-1)?.id ?? (remaining.at(-1) ? `agent:${remaining.at(-1)!.sessionId}` : null));
      return;
    }
    if (artifactTabs.some((tab) => tab.id === tabId)) {
      const remaining = artifactTabs.filter((tab) => tab.id !== tabId);
      setArtifactTabs(remaining);
      setEditorLayout((prev) => closeTabs(prev, [tabId]));
      setActiveFileTabId((cur) => cur !== tabId ? cur : remaining.at(-1)?.id ?? fileTabs.at(-1)?.id ?? terminalTabs.at(-1)?.id ?? null);
      return;
    }
    if (terminalTabs.some((tab) => tab.id === tabId)) {
      setTerminalTabs((tabs) => tabs.map((tab) => tab.id === tabId && !tab.closing ? { ...tab, closing: "close" } : tab));
      return;
    }
    const closing = fileTabs.find((tab) => tab.id === tabId);
    if (closing?.dirty && !window.confirm(translate("files.editorCloseUnsaved"))) return;
    setEditorLayout((prev) => closeTabs(prev, [tabId]));
    setFileTabs((prev) => prev.filter((t) => t.id !== tabId));
    // A closed document's browser handle is nobody's business: keeping it holds a
    // grant to a file no tab points at, and a tab id reused later would inherit it.
    forgetSaveHandle(tabId);
    setActiveFileTabId((cur) => {
      if (cur !== tabId) return cur;
      const remaining = fileTabs.filter((t) => t.id !== tabId);
      return remaining.at(-1)?.id ?? terminalTabs.at(-1)?.id ?? artifactTabs.at(-1)?.id ?? null;
    });
  }, [fileTabs, terminalTabs, artifactTabs, visibleSideTabs, forgetSaveHandle, setActiveFileTabId, translate]);

  // --- C1: side chats in right-panel tabs ---
  // Restored once from this browser tab, then written back on every change.
  useEffect(() => {
    try {
      setSideTabs(readSideTabs(window.sessionStorage.getItem(SIDE_TABS_KEY)));
    } catch {
      // Private mode or blocked storage: tabs live for this page only.
    }
    setSideTabsRestored(true);
  }, []);
  useEffect(() => {
    if (!sideTabsRestored) return;
    try {
      const value = writeSideTabs(sideTabs);
      if (value === null) window.sessionStorage.removeItem(SIDE_TABS_KEY);
      else window.sessionStorage.setItem(SIDE_TABS_KEY, value);
    } catch {
      // Best-effort, as above.
    }
  }, [sideTabs, sideTabsRestored]);

  // A deleted side chat's tab goes once the catalog no longer lists it; a
  // just-forked one waits until the catalog has shown it.
  const seenSideIdsRef = useRef(new Set<string>());
  useEffect(() => {
    if (sessionCatalog.length === 0) return;
    const ids = new Set(sessionCatalog.map((session) => session.id));
    for (const tab of sideTabs) if (ids.has(tab.sessionId)) seenSideIdsRef.current.add(tab.sessionId);
    setSideTabs((tabs) => pruneSideTabs(tabs, ids, seenSideIdsRef.current));
  }, [sessionCatalog, sideTabs]);

  // One session, one chat: the main chat showing a side chat closes its tab.
  useEffect(() => {
    if (!selectedSessionId || !sideTabs.some((tab) => tab.sessionId === selectedSessionId)) return;
    setSideTabs((tabs) => tabs.filter((tab) => tab.sessionId !== selectedSessionId));
  }, [selectedSessionId, sideTabs]);

  // Another family's side tab is not listed: leave it for the latest other tab.
  useEffect(() => {
    if (!activeFileTabId?.startsWith("agent:") || activeSideTab) return;
    setActiveFileTabId(panelTabsRef.current.fileTabs.at(-1)?.id ?? panelTabsRef.current.terminalTabs.at(-1)?.id ?? null);
  }, [activeFileTabId, activeSideTab, setActiveFileTabId]);

  const openSideTab = useCallback((sessionId: string, parentId: string) => {
    setSideTabs((tabs) => addSideTab(tabs, { sessionId, parentId }));
    setActiveFileTabId(`agent:${sessionId}`);
    setRightPanelOpen(true);
    if (isMobile) setSidebarOpen(false);
  }, [isMobile, setActiveFileTabId]);

  // `/side`, the composer's Side chat button, "Ask in side chat" and the Agents panel.
  const handleSideSession = useCallback((session: SessionInfo, prompt: string | null) => {
    const parentId = session.relation?.kind === "side" ? session.relation.parentSessionId : null;
    if (!parentId) return;
    if (prompt) setSideChatPrompts((prompts) => ({ ...prompts, [session.id]: prompt }));
    // The sidebar reloads, so the family (and the Agents panel) lists it.
    setRefreshKey((key) => key + 1);
    // A fork that returns after the main chat moved on joins its parent's saved
    // tabs instead of opening beside the session now shown.
    if (parentId === familyRootId) openSideTab(session.id, parentId);
    else setSideTabs((tabs) => addSideTab(tabs, { sessionId: session.id, parentId }));
  }, [familyRootId, openSideTab]);

  const handleToggleSideTab = useCallback((sessionId: string) => {
    if (!familyRootId) return;
    const tabId = `agent:${sessionId}`;
    if (rightPanelOpen && activeFileTabId === tabId) handleCloseFileTab(tabId);
    else openSideTab(sessionId, familyRootId);
  }, [activeFileTabId, familyRootId, handleCloseFileTab, openSideTab, rightPanelOpen]);

  const handleNewSideChat = useCallback(async (): Promise<string | null> => {
    if (!familyRootId) return translate("sideChat.error.noSession");
    const result = await createSideChat(familyRootId, translate);
    if ("error" in result) return result.error;
    handleSideSession(result.session, null);
    return null;
  }, [familyRootId, handleSideSession, translate]);

  const handleDeleteSideChat = useCallback(async (sessionId: string): Promise<string | null> => {
    const failure = await deleteSideChat(sessionId);
    if (failure) return failure.error;
    if (sideTabs.some((tab) => tab.sessionId === sessionId)) handleCloseFileTab(`agent:${sessionId}`);
    setRefreshKey((key) => key + 1);
    // The main chat showing it goes back to the parent, as the Main agent row does.
    if (selectedSession?.id === sessionId && activeSessionFamily) handleSelectSession(activeSessionFamily.root);
    return null;
  }, [activeSessionFamily, handleCloseFileTab, handleSelectSession, selectedSession?.id, sideTabs]);

  const handleViewFullHistory = useCallback(() => {
    if (!selectedSession) return;
    // Absolute URL so Tauri's open_external_url (http/https only) can hand the
    // page to the system browser for inline viewing — not a save dialog.
    const exportUrl = new URL(
      `/api/sessions/${encodeURIComponent(selectedSession.id)}/export?inline=1`,
      window.location.origin,
    ).href;
    void import("@/lib/desktop-native").then(({ openExternal }) => {
      void openExternal(exportUrl).catch((error) => {
        console.error("Failed to open full history:", error);
      });
    });
  }, [selectedSession]);

  // Show chat area if a session is selected, or if we have a cwd to start a new session in
  const effectiveNewSessionCwd = newSessionCwd ?? (selectedSession === null && activeCwd ? activeCwd : null);
  const newSessionDraftKey = selectedSession === null && effectiveNewSessionCwd
    ? `new:${newSessionDraftId}:${effectiveNewSessionCwd}`
    : null;
  useLayoutEffect(() => {
    activeNewSessionDraftKeyRef.current = newSessionDraftKey;
  }, [newSessionDraftKey]);
  // A New Session draft crosses a reload through the project's parked key (lib/draft-store.ts):
  // the composer's own key carries a per-composer id that a reload mints anew, so the pair is
  // mirrored while this composer is the page's fresh one. Creating the session rekeys the parked
  // draft into the session, and the project's stored copy goes with it.
  useLayoutEffect(() => {
    if (!newSessionDraftKey || !effectiveNewSessionCwd) return;
    return registerDraftMirror(newSessionDraftKey, parkedNewSessionDraftKey(effectiveNewSessionCwd));
  }, [newSessionDraftKey, effectiveNewSessionCwd]);
  const showChat = selectedSession !== null || effectiveNewSessionCwd !== null;
  const projectTrustCwd = isChatWorkspaceActive
    ? null
    : selectedSession?.cwd ?? effectiveNewSessionCwd;
  // While restoring initial session from URL, don't show the placeholder
  const showPlaceholder = initialSessionRestored && !showChat;
  // Hovering the conversation's title on a hover-capable device opens its first-prompt
  // card: the title names the conversation, the first prompt is what it is about. A touch
  // device has no hover, so there the card stays the More menu's item.
  const [titleHoverOk, setTitleHoverOk] = useState(false);
  useEffect(() => {
    setTitleHoverOk(window.matchMedia("(hover: hover) and (pointer: fine)").matches);
  }, []);
  // The hover card closes on a beat, not on the title's own leave: the pointer travels
  // from the title down into the card, and closing at the leave made the card vanish
  // before the reader could reach it. The card's own enter cancels the timer; its leave
  // closes at once, and any other close path (Escape, outside click, another panel)
  // makes the timed close a no-op.
  const hoverCloseTimerRef = useRef<number | null>(null);
  const cancelFirstPromptHoverClose = useCallback(() => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);
  const handleTitleHoverEnter = useCallback(() => {
    cancelFirstPromptHoverClose();
    if (!titleHoverOk || !showChat || pageOpen || !selectedSession || topMoreOpenRef.current) return;
    setActiveTopPanel((cur) => (cur === null ? "firstPrompt" : cur));
  }, [titleHoverOk, showChat, pageOpen, selectedSession, cancelFirstPromptHoverClose]);
  const handleTitleHoverLeave = useCallback(() => {
    cancelFirstPromptHoverClose();
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = null;
      setActiveTopPanel((cur) => (cur === "firstPrompt" ? null : cur));
    }, 250);
  }, [cancelFirstPromptHoverClose]);
  const handleTopPanelHoverLeave = useCallback(() => {
    cancelFirstPromptHoverClose();
    setActiveTopPanel((cur) => (cur === "firstPrompt" ? null : cur));
  }, [cancelFirstPromptHoverClose]);
  useEffect(() => cancelFirstPromptHoverClose, [cancelFirstPromptHoverClose]);
  // The sidebar list carries a clipped firstMessage, so the panel reads the complete prompt
  // from the session detail read (info.firstMessage), once per session and cached; until the
  // read lands (or if it fails) the clipped value is what the card shows.
  const firstPromptFullRef = useRef(new Map<string, string>());
  const [firstPromptFull, setFirstPromptFull] = useState<string | null>(null);
  useEffect(() => {
    const id = shownTopPanel === "firstPrompt" ? selectedSession?.id ?? null : null;
    setFirstPromptFull(null);
    if (!id) return;
    const cache = firstPromptFullRef.current;
    const cached = cache.get(id);
    if (cached !== undefined) {
      setFirstPromptFull(cached);
      return;
    }
    let cancelled = false;
    void fetch(`/api/sessions/${id}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { info?: { firstMessage?: unknown } } | null) => {
        const text = data?.info?.firstMessage;
        if (typeof text !== "string" || !text || cancelled) return;
        if (cache.size >= 100) cache.clear();
        cache.set(id, text);
        setFirstPromptFull(text);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [shownTopPanel, selectedSession?.id]);
  // No chat to wait for: the placeholder is the final first screen. (A restored
  // chat reports from ChatWindow once its history has loaded.)
  useReportDesktopReady(showPlaceholder, "placeholder");

  // The conversation's cold-start memory, and nothing else: which chat to reopen.
  // The right panel is not part of a conversation, so its tabs, its folder, its file
  // list, its Git view and its open state live in the panel's own record
  // (`usePanelWorkspace`, called above) and survive the session, the project, the
  // panel closing and a reload — on the web as well as in the desktop shell.
  useDesktopWorkspaceTabs({
    desktopMode,
    sessionId: selectedSession?.id ?? null,
    cwd: isChatWorkspaceActive ? null : selectedSession?.cwd ?? newSessionCwd ?? activeCwd,
  });

  const { workspaceAvailability, unavailableWorkspace, recheckWorkspace } = useWorkspaceAvailability(projectTrustCwd, setModelsRefreshKey);

  useEffect(() => {
    setProjectTrust(null);
    setProjectTrustDialogOpen(false);
    setProjectTrustError(null);
    if (!projectTrustCwd) return;
    // Wait for the folder check: a cwd that is gone is refused here as `cwd-denied`,
    // which is not a trust problem worth reporting.
    if (workspaceAvailability === null) return;
    if (workspaceAvailability !== "available" && workspaceAvailability !== "unknown") return;

    const controller = new AbortController();
    // The answer also lists the project's MCP servers (`mcpFile`, `mcpServers`), unused here: the
    // trust dialog fetches the listing again when it opens, since the file can change in between.
    fetch(`/api/project-trust?cwd=${encodeURIComponent(projectTrustCwd)}`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        const data = await readJsonOrThrow<ProjectTrustStatus>(response);
        setProjectTrust(data);
      })
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        console.error("Failed to load project trust:", error);
      });
    return () => controller.abort();
  }, [projectTrustCwd, workspaceAvailability]);

  const handleTrustProject = useCallback(async () => {
    if (!projectTrustCwd || projectTrustBusy) return;
    setProjectTrustBusy(true);
    setProjectTrustError(null);
    try {
      const response = await fetch("/api/project-trust", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: projectTrustCwd }),
      });
      const data = await response.json() as ProjectTrustStatus & Partial<McpErrorResponse>;
      if (!response.ok || data.error) {
        // The dialog translates the reason; the English error is only its diagnostic.
        setProjectTrustError({ error: data.error ?? `HTTP ${response.status}`, ...(data.reason ? { reason: data.reason } : {}) });
        return;
      }
      setProjectTrust(data);
      setProjectTrustDialogOpen(false);
      setModelsRefreshKey((key) => key + 1);
      setSessionKey((key) => key + 1);
    } catch (error) {
      setProjectTrustError({ error: errorMessage(error) });
    } finally {
      setProjectTrustBusy(false);
    }
  }, [projectTrustBusy, projectTrustCwd]);

  // The restricted-mode banner and Settings › MCP's trust notice open the same dialog.
  const openProjectTrustDialog = useCallback(() => {
    setProjectTrustError(null);
    setProjectTrustDialogOpen(true);
  }, []);

  // Settings › MCP added a project server: `.pi/mcp.json` alone makes a folder require trust, and a
  // fresh folder was trusted in the same step. Every mounted section reloads in place on the new
  // status (projectTrustReloadKey); nothing was rebuilt, so the chat needs no new session key.
  const handleProjectTrustChanged = useCallback((cwd: string, status: ProjectTrustStatus) => {
    if (cwd === projectTrustCwd) setProjectTrust(status);
  }, [projectTrustCwd]);

  // A narrow panel collapses the tree only while something is being viewed;
  // with nothing open the tree is the panel's whole content. The preference
  // (fileTreeOpen) is untouched, so a wider panel brings the tree back.
  //
  // An unmeasured panel is not a wide one. The measurement comes from a
  // ResizeObserver on the panel body, and a dev-mode mount runs the ref's cleanup
  // (which disconnects the observer and leaves the width at 0) before its second
  // effect re-attaches it. With the width read as 0 the tree kept its 300px column in
  // a 538px panel, the document's column fell to 240px, the Markdown outline's fixed
  // 268px column took all of that, and Monaco mounted 0 wide — every character on a
  // line of its own, which reads as an empty file, in an editor that never re-lays
  // out because its box never changes size again. The panel's own resizer width is
  // known at the first render, so the narrow test answers before any measurement.
  const panelMeasuredWidth = panelBodyWidth || rightPanelWidth;
  const fileTreeNarrow = panelMeasuredWidth > 0 && panelMeasuredWidth < FILE_TREE_AUTO_COLLAPSE_WIDTH;
  const [fileTreeNarrowSeen, setFileTreeNarrowSeen] = useState(fileTreeNarrow);
  if (fileTreeNarrowSeen !== fileTreeNarrow) {
    setFileTreeNarrowSeen(fileTreeNarrow);
    setFileTreeNarrowOverride(false);
  }
  const panelHasViewer = Boolean(activeFileTabId && panelTabs.some((tab) => tab.id === activeFileTabId));
  const fileTreeAutoCollapsed = fileTreeNarrow && panelHasViewer && !fileTreeNarrowOverride;
  const fileTreeShown = fileTreeOpen && !fileTreeAutoCollapsed;
  const handleFileTreeToggle = () => {
    if (fileTreeShown) {
      setFileTreeOpen(false);
      setFileTreeNarrowOverride(false);
      setFileTreeFoldPhase("leaving");
    } else {
      setFileTreeOpen(true);
      if (fileTreeAutoCollapsed) setFileTreeNarrowOverride(true);
      setFileTreeFoldPhase("entering");
    }
  };
  // Keep the phase synchronized with automatic visibility changes (for example,
  // the narrow-panel auto-collapse). User toggles set the phase directly in the
  // click handler, avoiding an extra passive-effect render and a stale gesture flag.
  // A non-gesture restore from closed to shown is immediate; an already-running
  // transition is left alone so a rapid reversal can replace it from live width.
  useEffect(() => {
    setFileTreeFoldPhase((prev) => {
      if (fileTreeShown) return prev === "closed" ? "open" : prev;
      if (prev === "open" || prev === "entering") return "leaving";
      return prev;
    });
  }, [fileTreeShown]);
  // Run the width engine after React has committed visibility and data-fold styles,
  // but before paint. A stable element ref avoids coupling animation startup to
  // callback-ref detach/attach cycles caused by unrelated AppShell renders.
  useLayoutEffect(() => {
    const element = fileTreePanelRef.current;
    if (!element || (fileTreeFoldPhase !== "entering" && fileTreeFoldPhase !== "leaving")) return;
    const phase = fileTreeFoldPhase;
    applyPanelWidthFold(element, {
      closed: phase === "leaving",
      animateOpen: phase === "entering",
      onSettled: () => {
        setFileTreeFoldPhase((current) => {
          if (current !== phase) return current;
          return phase === "leaving" ? "closed" : "open";
        });
      },
    });
  }, [fileTreeFoldPhase]);
  // The Git view takes the panel's content area, so opening it opens the panel; a chat
  // has no repository (visibleProjectCwd is null there), so it never sees this. Opening
  // a file from the view hands the panel back to the file's tab. The Git tab is the
  // only way in, so this is one-way: the tab closes the view, nothing else does.
  // useCallback: `handleOpenGitCommits` below lists this as a dependency, and an inline arrow
  // would re-forge that stable reference on every shell render.
  const handleGitPanelOpen = useCallback(() => {
    if (isMobile) setSidebarOpen(false);
    topMoreCloseRef.current?.();
    setGitPanelOpen(true);
    setRightPanelOpen(true);
  }, [isMobile]);
  const [gitLogRequest, setGitLogRequest] = useState(0);
  // The Git tab is the view's way in and out of the panel's content area. Picking
  // it takes that area from the file, terminal, artifact and side-chat tabs;
  // picking one of those hands it back. Closing the tab hides the view — the tab
  // is pinned to the repository, so it stays in the bar. The view itself is never
  // unmounted by a tab switch (the keepalive), so this is a look away, not a reload.
  /**
   * The strip's Git button: the view's one way in and out.
   *
   * It sits after the file list's toggle, wears the changed-file count, and is the
   * view's own on/off — press it while the view is shown and the view goes away,
   * press it again and the view comes back with the repository it had already read
   * (the keepalive keeps the panel mounted, so this is a look away, not a reload).
   */
  const handleGitPanelToggle = useCallback(() => {
    if (gitPanelOpen) {
      setGitPanelOpen(false);
      return;
    }
    if (isMobile) setSidebarOpen(false);
    topMoreCloseRef.current?.();
    setGitPanelOpen(true);
    setRightPanelOpen(true);
  }, [gitPanelOpen, isMobile]);

  const handleSelectPanelTab = useCallback((tabId: string) => {
    if (tabId === GIT_PANEL_TAB_ID) {
      // The record can name the Git view as the panel's active tab (its open state
      // is stored under that id). It is the strip's button now, so pressing it goes
      // through the button's own handler.
      handleGitPanelToggle();
      return;
    }
    // The panel shows one thing at a time: picking any tab hands the content area
    // back from the Git view, so a reader switching tabs never has to put the Git
    // view away first.
    setGitPanelOpen(false);
    setActiveFileTabId(tabId);
  }, [handleGitPanelToggle, setActiveFileTabId]);
  const handleClosePanelTab = useCallback((tabId: string) => {
    if (tabId === GIT_PANEL_TAB_ID) {
      setGitPanelOpen(false);
      return;
    }
    handleCloseFileTab(tabId);
  }, [handleCloseFileTab]);

  /**
   * Which tab a strip lights, given the tab it would light by itself.
   *
   * The panel shows one thing at a time, and the lit tab is how the strip says which.
   * While the Git view holds the content area the strip's Git button is lit, so a file
   * row lit at the same time says two documents are on screen — the reader clicks the
   * row they can see and nothing moves. Passing the Git view's own id lights nothing:
   * the view is the strip's **button** now, so that id is never a row in the strip.
   * Picking any row clears `gitPanelOpen` (`handleSelectPanelTab`), so the button goes
   * dark in the same click the tab lights — one lit thing in the panel, both directions.
   */
  const stripActiveTabId = useCallback(
    (tabId: string | null | undefined): string => (gitPanelOpen ? GIT_PANEL_TAB_ID : tabId) ?? "",
    [gitPanelOpen],
  );

  // ── "Select for Compare" / "Compare with X" ─────────────────────────────
  /**
   * The file the reader marked as a comparison's baseline, and the presses that
   * use it.
   *
   * The shell owns the mark. The file tree's row menu and a tab's menu both offer
   * the two presses, and a mark kept inside the file tree is invisible to the tab
   * bar — two surfaces, two answers to "compare with what". One piece of state, in
   * one place: the marked row wears its own "marked" hint, opening the pair clears
   * the mark so the next pair
   * starts clean, a rename takes the mark with the file and a delete drops it
   * (`lib/file-compare-ui.ts` holds those rules, and their tests).
   */
  const [compareSource, setCompareSource] = useState<string | null>(null);

  /** Open the comparison: the marked baseline on the left, `right` on the right. */
  const handleCompareFiles = useCallback((left: string, right: string) => {
    handleOpenFile(left, compareTabLabel(left, right), { modeHint: "diff", compareWith: right });
    // The pair is open. The next "Compare with" marks a new baseline, so a stale
    // mark cannot silently become one side of the next comparison.
    setCompareSource(null);
  }, [handleOpenFile]);

  /**
   * The workflow's first press, for every surface that offers it: mark this file.
   *
   * No notice is raised. The state is legible where it is read — the row menu's
   * "marked" hint on the file and on the tabs, and "Compare with" lighting up on
   * the rest — so a toast naming the mark on every press was noise.
   */
  const handleCompareSelect = useCallback((target: string) => {
    const action = compareSelectAction(compareSource, target);
    setCompareSource(action.kind === "clear" ? null : target);
  }, [compareSource]);

  /**
   * The workflow's second press: open the marked baseline against this file. The
   * row is drawn disabled when the answer is `null` — nothing is marked, or the
   * press landed on the marked file itself — and a disabled row is never a press
   * that does something, so this returns without a notice.
   */
  const handleCompareWith = useCallback((target: string) => {
    const action = compareWithBaselineAction(compareSource, target);
    if (action?.kind !== "compare") return;
    handleCompareFiles(action.left, action.right);
  }, [compareSource, handleCompareFiles]);

  /**
   * The two comparison presses on a **temp file** (`Untitled-2`).
   *
   * The comparison is a pair of paths and this tab has none, so the press first writes
   * the buffer's bytes into the app's own compare folder and the pair is then two paths
   * like any pair: the snapshot is the right side of the sentence the reader pressed.
   * The path rides on the tab, so the next press overwrites the same snapshot and the
   * row's "marked" names this buffer. A refusal is one sentence in a notice — the mark
   * stays where it was and no tab opens on an empty file.
   */
  const handleTempCompareAction = useCallback(async (tab: Tab, press: "select" | "compare") => {
    const snapshot = await snapshotTempCompareDocument(tab, tab.draft ?? "");
    if (!snapshot.ok) {
      appNotify.error({ message: translate("files.compareTempFailed", { message: snapshot.message }) });
      return;
    }
    setFileTabs((prev) => setTabCompareSnapshot(prev, tab.id, snapshot.path));
    if (press === "select") {
      handleCompareSelect(snapshot.path);
      return;
    }
    handleCompareWith(snapshot.path);
  }, [handleCompareSelect, handleCompareWith, translate]);

  /**
   * Raise a search in the explorer's search box: the strip's magnifier and
   * ⌥⇧F / Alt+Shift+F. The token counts presses, so the same shortcut twice is a
   * fresh request (the box opens, the mode is set, the field takes the caret) and
   * not a no-op on a request the explorer already answered.
   */
  const [explorerSearchOpen, setExplorerSearchOpen] = useState(false);
  const [panelSearchRequest, setPanelSearchRequest] = useState<{ mode: "names" | "content"; token: number } | null>(null);
  const openWorkspaceSearch = useCallback((mode: "names" | "content" = "content") => {
    setGitPanelOpen(false);
    setFileTreeOpen(true);
    setRightPanelOpen(true);
    if (isMobile) setSidebarOpen(false);
    setPanelSearchRequest((prev) => ({ mode, token: (prev?.token ?? 0) + 1 }));
  }, [isMobile]);

  // ── the workspace search panel ───────────────────────────────────────────
  /**
   * The tabs holding unsaved buffers, as the replace sees them: a list for the
   * request, a set for the rows that mark themselves "unsaved here".
   *
   * The list is read at the moment a replace is pressed, from a ref, so the panel's
   * callback does not change identity every time a keystroke makes a tab dirty —
   * and a tab that went dirty between the search and the replace is refused by the
   * file's own name, not by a list the panel remembered.
   */
  const dirtyFilePathsRef = useRef<string[]>([]);
  useEffect(() => {
    dirtyFilePathsRef.current = fileTabs
      .filter((tab) => tab.dirty && tab.filePath)
      .map((tab) => tab.filePath as string);
  }, [fileTabs]);
  const getDirtyPaths = useCallback(() => dirtyFilePathsRef.current, []);
  const dirtyPathSet = useMemo(
    () => new Set(fileTabs.filter((tab) => tab.dirty && tab.filePath).map((tab) => tab.filePath as string)),
    [fileTabs],
  );
  const isDirtyPath = useCallback((filePath: string) => dirtyPathSet.has(filePath), [dirtyPathSet]);

  /**
   * A result row: the file, in the panel, at the line the match is on.
   *
   * The token numbers each request. The line is the address and the token is the
   * asking, so the same row clicked twice (or a row in a file that is already the
   * active tab) moves the viewer again instead of restating a line it already has.
   */
  const revealTokenRef = useRef(0);
  const handleOpenSearchResult = useCallback((absolutePath: string, _relativePath: string, line: number) => {
    setGitPanelOpen(false);
    revealTokenRef.current += 1;
    handleOpenFile(absolutePath, getFileName(absolutePath) || absolutePath, {
      revealLine: line,
      revealToken: revealTokenRef.current,
    });
  }, [handleOpenFile]);

  // ── the panel's editor groups: split, move, focus, close ────────────────
  /**
   * Split the panel, taking one tab into a column of its own (`tabId`, or the
   * active tab of the column the control was pressed in).
   *
   * The tab **moves**. A copy would be two editors on one document, and this app's
   * editors own their unsaved buffer: two views would be two drafts, one save, and
   * a strip that says "unsaved" in one column and not the other.
   */
  const handleSplitEditor = useCallback((tabId?: string, groupId?: string) => {
    setEditorLayout((prev) => splitGroup(prev, groupId ?? prev.activeGroupId, tabId ? { tabId } : {}));
    setGitPanelOpen(false);
    setRightPanelOpen(true);
  }, []);

  /** Back to one column, with every tab of every column kept. */
  const handleCloseSplit = useCallback(() => {
    setEditorLayout((prev) => collapseToSingleGroup(prev));
  }, []);

  const handleMoveTabToGroup = useCallback((tabId: string, groupId: string) => {
    setEditorLayout((prev) => moveTab(prev, tabId, groupId));
    setGitPanelOpen(false);
  }, []);

  /** A press anywhere in a column makes it the column that takes the next tab. */
  const handleFocusGroup = useCallback((groupId: string) => {
    setEditorLayout((prev) => (prev.activeGroupId === groupId ? prev : focusGroup(prev, groupId)));
  }, []);

  const handleSplitRatioChange = useCallback((ratio: number) => {
    setEditorLayout((prev) => withSplitRatio(prev, ratio));
  }, []);

  /**
   * Close one column. Its tabs go the way every tab goes — the shell owns the
   * buffers, so a dirty editor is asked about first — and the column leaves only
   * once nothing is left in it. A tab the reader kept, because they said no to
   * losing its edits, keeps the split: closing the split never closes a document.
   */
  const handleCloseGroup = useCallback((groupId: string) => {
    const group = groupById(editorLayout, groupId);
    if (!group) return;
    for (const tabId of [...group.tabIds]) handleCloseFileTab(tabId);
    setEditorLayout((prev) => {
      const remaining = groupById(prev, groupId);
      return remaining && remaining.tabIds.length === 0 ? dropGroup(prev, groupId) : prev;
    });
  }, [editorLayout, handleCloseFileTab]);

  /** Close every tab of a column except one. */
  const handleCloseOtherTabsInGroup = useCallback((groupId: string, keepTabId: string) => {
    const group = groupById(editorLayout, groupId);
    if (!group) return;
    for (const tabId of [...group.tabIds]) {
      if (tabId !== keepTabId) handleCloseFileTab(tabId);
    }
  }, [editorLayout, handleCloseFileTab]);

  /** Close the tabs to the right of one tab in its column. */
  const handleCloseTabsToRight = useCallback((groupId: string, fromTabId: string) => {
    const group = groupById(editorLayout, groupId);
    if (!group) return;
    const index = group.tabIds.indexOf(fromTabId);
    if (index === -1) return;
    for (const tabId of [...group.tabIds.slice(index + 1)]) handleCloseFileTab(tabId);
  }, [editorLayout, handleCloseFileTab]);

  /* ─── one file tab's file actions: the file list's rows, answered for the tab ─── */

  /**
   * The folder a tab's path is read against: the panel's file list, and the project
   * behind it. "Copy Relative Path" and "mention" speak in this folder's coordinates,
   * exactly as the tree's rows do.
   */
  const tabPathBase = panelFolder ?? visibleProjectCwd ?? undefined;

  /**
   * The Git view's file-history handler lives in the Git view's own block, below the
   * tab menu, so the menu reaches it through a ref: a row is pressed long after the
   * render that built the menu, and the ref carries the handler that owns the Git view.
   */
  const openGitFileHistoryRef = useRef<(filePath: string) => void>(() => {});

  // "Reveal in Finder" is answered by the desktop shell, or by a server on this
  // computer; a phone's page is told it cannot. Same probe the file list runs, so the
  // tab's row is disabled in exactly the places the tree's row is.
  const [canRevealInFinder, setCanRevealInFinder] = useState(false);
  useEffect(() => {
    void import("@/lib/desktop-native")
      .then(({ isRevealAvailable }) => isRevealAvailable())
      .then(setCanRevealInFinder)
      .catch(() => setCanRevealInFinder(false));
  }, []);

  const revealTabFile = useCallback((filePath: string) => {
    const action = revealFileLabel(translate);
    void import("@/lib/desktop-native")
      .then(({ revealItemInDir }) => revealItemInDir(filePath))
      .catch((error: unknown) => appNotify.error({
        message: translate("files.opFailed", {
          action,
          error: error instanceof Error ? error.message : String(error),
        }),
      }));
  }, [translate]);

  const copyTabPath = useCallback((filePath: string, relative: boolean) => {
    const text = relative ? (getRelativeFilePath(filePath, tabPathBase) || filePath) : filePath;
    void copyText(text)
      .then(() => appNotify.success({ message: translate(relative ? "files.relativePathCopied" : "files.pathCopied") }))
      .catch(() => appNotify.error({ message: translate("files.copyFailed") }));
  }, [tabPathBase, translate]);

  const downloadTabFile = useCallback((filePath: string) => {
    const anchor = document.createElement("a");
    anchor.href = `/api/files/${encodeFilePathForApi(filePath)}?type=download`;
    anchor.download = "";
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  }, []);

  const blameTabFile = useCallback((filePath: string) => {
    const cwd = tabPathBase;
    if (!cwd) {
      appNotify.warning({ message: translate("files.gitBlameNoFolder") });
      return;
    }
    void openGitHubBlamePage({ cwd }, filePath, translate("files.gitBlameNoGithub"))
      .catch((error: unknown) => appNotify.error({
        message: error instanceof Error ? error.message : String(error),
      }));
  }, [tabPathBase, translate]);

  /**
   * "Rename" on a tab has no row to edit in place — the file may not even be in the
   * tree the panel is showing — so the name is asked in a dialog that wears the app's
   * confirmation surface.
   */
  const [tabRename, setTabRename] = useState<{ path: string; name: string } | null>(null);
  const [tabRenameBusy, setTabRenameBusy] = useState(false);
  const [tabRenameError, setTabRenameError] = useState<string | null>(null);

  const commitTabRename = useCallback((filePath: string, name: string) => {
    const node = getFileName(filePath);
    if (!name || name === node) {
      setTabRename(null);
      setTabRenameError(null);
      return;
    }
    setTabRenameBusy(true);
    void requestFileOperation(filePath, { op: "rename", name })
      .then((payload) => {
        const movedTo = typeof payload.path === "string" && payload.path
          ? payload.path
          : filePath.slice(0, filePath.length - node.length) + name;
        // The tabs follow the file. A tab left at the old path is a tab that reads a
        // file the disk no longer has. A comparison's tab keeps its own label (it
        // names a pair), so its path is the only thing moved.
        setFileTabs((prev) => prev.map((tab) => (tab.filePath !== filePath
          ? tab
          : {
            ...tab,
            filePath: movedTo,
            label: tab.compareWith || tab.diffSessionId ? tab.label : getFileName(movedTo),
          })));
        setCompareSource((prev) => compareSourceAfterMove(prev, filePath, movedTo));
        setTabRename(null);
        setTabRenameError(null);
        appNotify.success({ message: translate("files.renameDone", { name }) });
      })
      .catch((error: unknown) => setTabRenameError(translate("files.opFailed", {
        action: translate("files.rename"),
        error: error instanceof Error ? error.message : String(error),
      })))
      .finally(() => setTabRenameBusy(false));
  }, [translate]);

  /** "Delete" asks the same question the file list asks a row, in the same words. */
  const [tabDelete, setTabDelete] = useState<{ path: string; name: string } | null>(null);
  const [tabDeleteBusy, setTabDeleteBusy] = useState(false);
  const [tabDeleteError, setTabDeleteError] = useState<string | null>(null);

  const performTabDelete = useCallback(() => {
    if (!tabDelete) return;
    const target = tabDelete;
    setTabDeleteBusy(true);
    void requestFileOperation(target.path, { op: "delete" })
      .then(() => {
        // Every tab showing the file goes through the shell's own close: that is the
        // control which asks about unsaved edits, so a delete never quietly takes a
        // dirty buffer with it.
        for (const tab of fileTabs.filter((item) => item.filePath === target.path)) handleCloseFileTab(tab.id);
        setCompareSource((prev) => compareSourceAfterDelete(prev, target.path));
        setTabDelete(null);
        setTabDeleteError(null);
        appNotify.success({ message: translate("files.deleteDone", { name: target.name }) });
      })
      .catch((error: unknown) => setTabDeleteError(translate("files.opFailed", {
        action: translate("files.delete"),
        error: error instanceof Error ? error.message : String(error),
      })))
      .finally(() => setTabDeleteBusy(false));
  }, [fileTabs, handleCloseFileTab, tabDelete, translate]);

  /**
   * A tab's own menu: the panel's actions on this tab, and the comparison's two
   * presses. The bar draws the rows; the shell owns what they do.
   */
  const buildTabMenu = useCallback((tab: Tab): AppPopoverMenuItem[] => {
    const group = groupOfTab(editorLayout, tab.id);
    const groupIndex = group ? editorLayout.groups.findIndex((item) => item.id === group.id) : 0;
    const other = group ? editorLayout.groups.find((item) => item.id !== group.id) : editorLayout.groups[1];
    const items: AppPopoverMenuItem[] = [];
    if (tab.kind !== "git") {
      items.push({
        id: "split",
        label: translate("editorGroup.splitRight"),
        title: translate("editorGroup.splitRightHint"),
        onSelect: () => handleSplitEditor(tab.id, group?.id),
      });
      if (other) {
        items.push({
          id: "move",
          label: translate("editorGroup.moveTo", { side: groupIndex === 0 ? 2 : 1 }),
          onSelect: () => handleMoveTabToGroup(tab.id, other.id),
        });
      }
      if (group && editorLayout.groups.length > 1) {
        items.push({
          id: "closeGroup",
          label: translate("editorGroup.closeGroup"),
          title: translate("editorGroup.closeGroupHint"),
          onSelect: () => handleCloseGroup(group.id),
        });
      }
    }
    const isFileTab = tab.kind === undefined || tab.kind === "untitled";
    if (isFileTab && tab.filePath) {
      // The file's own rows, the list the file tree's row menu draws
      // (`lib/file-action-items.ts`): right-clicking the tab answers with the same
      // menu as right-clicking the file it shows — the two comparison rows and all.
      // The tab's own actions stay where they were — Split Right above, Close and
      // Close Others below.
      const filePath = tab.filePath;
      const comparePair = compareWithBaselineAction(compareSource, filePath);
      items.push({ id: "separator-compare", label: "", separator: true });
      items.push(...buildFileActionItems(translate, {
        compareSelect: {
          label: translate("files.compareSelect"),
          hint: compareSource === filePath ? translate("files.compareMarked") : undefined,
          onSelect: () => handleCompareSelect(filePath),
        },
        compareWith: comparePair?.kind === "compare" ? {
          label: translate("files.compareWith", { name: getFileName(comparePair.left) }),
          onSelect: () => handleCompareWith(filePath),
        } : {
          label: translate("files.compareWithSelected"),
          title: translate("files.compareWithSelectedHint"),
          disabled: true,
          onSelect: () => {},
        },
        reveal: {
          label: revealFileLabel(translate),
          title: canRevealInFinder ? undefined : translate("files.desktopOnly"),
          disabled: !canRevealInFinder,
          onSelect: () => revealTabFile(filePath),
        },
        copyPath: { onSelect: () => copyTabPath(filePath, false) },
        copyRelativePath: { onSelect: () => copyTabPath(filePath, true) },
        rename: {
          onSelect: () => {
            setTabRenameError(null);
            setTabRename({ path: filePath, name: getFileName(filePath) });
          },
        },
        remove: {
          onSelect: () => {
            setTabDeleteError(null);
            setTabDelete({ path: filePath, name: getFileName(filePath) });
          },
        },
        history: { onSelect: () => openGitFileHistoryRef.current(filePath) },
        blame: { onSelect: () => blameTabFile(filePath) },
        // A chat has no composer of the project's to mention a file into.
        mention: isChatWorkspaceActive ? undefined : {
          onSelect: () => handleAtMention(getRelativeFilePath(filePath, tabPathBase) || filePath, false),
        },
        download: { onSelect: () => downloadTabFile(filePath) },
      }));
    }
    if (tab.kind === "untitled") {
      // A temp file has no path, so none of the file rows above apply to it: Reveal, the
      // Git rows, Rename and Delete have nothing to name. The two comparison rows do —
      // the press writes the buffer into the app's own compare folder first
      // (`lib/temp-compare-store.ts`) and the pair is then two paths. A temp tab with no
      // menu for comparison was the report "right-clicking my temp file gives me no
      // Select for Compare and no Compare with the file I marked".
      const snapshotPath = tab.compareSnapshotPath ?? null;
      const markedTemp = compareSource && compareSource !== snapshotPath ? compareSource : null;
      items.push({ id: "separator-compare", label: "", separator: true });
      items.push(...buildFileActionItems(translate, {
        compareSelect: {
          label: translate("files.compareSelect"),
          hint: compareSource && compareSource === snapshotPath
            ? translate("files.compareMarked")
            : undefined,
          onSelect: () => void handleTempCompareAction(tab, "select"),
        },
        compareWith: markedTemp ? {
          label: translate("files.compareWith", { name: getFileName(markedTemp) }),
          onSelect: () => void handleTempCompareAction(tab, "compare"),
        } : {
          label: translate("files.compareWithSelected"),
          title: translate("files.compareWithSelectedHint"),
          disabled: true,
          onSelect: () => {},
        },
      }));
    }
    if (tab.kind !== "git") {
      items.push({ id: "separator-close", label: "", separator: true });
      items.push({ id: "close", label: translate("i18n.close"), onSelect: () => handleClosePanelTab(tab.id) });
      if (group && group.tabIds.length > 1) {
        items.push({
          id: "closeOthers",
          label: translate("tabMenu.closeOthers"),
          onSelect: () => handleCloseOtherTabsInGroup(group.id, tab.id),
        });
        const index = group.tabIds.indexOf(tab.id);
        if (index >= 0 && index < group.tabIds.length - 1) {
          items.push({
            id: "closeToRight",
            label: translate("tabMenu.closeToRight"),
            onSelect: () => handleCloseTabsToRight(group.id, tab.id),
          });
        }
      }
    }
    return items;
  }, [
    blameTabFile, canRevealInFinder, compareSource, copyTabPath, downloadTabFile, editorLayout,
    handleCloseGroup, handleCloseOtherTabsInGroup, handleClosePanelTab, handleCloseTabsToRight,
    handleAtMention, handleCompareSelect, handleCompareWith, handleMoveTabToGroup, handleSplitEditor, handleTempCompareAction, isChatWorkspaceActive, revealTabFile, tabPathBase, translate,
  ]);

  /** Drag the divider between the two columns. */
  const editorGroupsRef = useRef<HTMLDivElement | null>(null);
  const groupDragRef = useRef(false);
  const handleGroupResizeMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (!groupDragRef.current) return;
    const row = editorGroupsRef.current;
    if (!row) return;
    const rect = row.getBoundingClientRect();
    if (rect.width <= 0) return;
    handleSplitRatioChange((event.clientX - rect.left) / rect.width);
  }, [handleSplitRatioChange]);

  /** One column's tab strip — the split wears one per column, the panel has its own.
   *  The strip needs no column number: the lit-row rule (`stripActiveTabId`) is the
   *  panel's, and the whole editor-group row is hidden while the Git view is shown. */
  const renderGroupStrip = (group: EditorGroup) => (
    <div className="editor-group-strip">
      <TabBar
        tabs={tabsForGroup(group)}
        activeTabId={stripActiveTabId(group.activeTabId)}
        onSelectTab={handleSelectPanelTab}
        onCloseTab={handleClosePanelTab}
        openMenuItems={tabOpenMenuItems}
        onReorderTab={(source, target, after) => {
          // A pinned row is not a tab to drag and not a slot to drop into: the app
          // appends the Git view itself, so an order that moved it is an order the
          // app overwrites, and a cross-column drop would put the view in a column
          // with no document of its own to show.
          if (isPinnedPanelTabId(source, pinnedPanelTabIds) || isPinnedPanelTabId(target, pinnedPanelTabIds)) return;
          setPanelTabOrder(movePanelTab(panelTabs.map((tab) => tab.id), source, target, after, pinnedPanelTabIds));
          setEditorLayout((prev) => {
            const from = groupOfTab(prev, source);
            const to = groupOfTab(prev, target);
            if (!from || !to) return prev;
            // A drag within a column reorders that column; a drag onto the other
            // column's tab moves the tab there, which is what a drop means.
            return from.id === to.id ? moveTabWithinGroup(prev, from.id, source, target, after) : moveTab(prev, source, to.id);
          });
        }}
        buildTabMenu={buildTabMenu}
        tabMenuLabel={translate("tabMenu.title")}
      />
      {editorLayout.groups.length > 1 && (
        <button
          type="button"
          className="editor-group-close"
          onClick={() => handleCloseGroup(group.id)}
          title={translate("editorGroup.closeGroup")}
          aria-label={translate("editorGroup.closeGroup")}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      )}
    </div>
  );

  /**
   * One column's content: its own active tab, looked up for that column.
   *
   * A shell is mounted by the column that holds its tab, exactly like a document
   * is. That is what makes `Split Right` work on a terminal tab: the shell moves
   * into the column beside the file and both are on screen, each with its own
   * strip — the panel-level terminal layer hid every column, so splitting a shell
   * hid the document next to it and the split was a full-width shell again.
   *
   * One mount per shell, because a shell's pty is one process: `lib/editor-groups.ts`
   * keeps a tab in exactly one column, so the column that holds the tab is the only
   * place that mounts it, and a shell the column is not showing stays mounted in
   * that column, hidden, with its command running.
   */
  const renderPanelGroupBody = (group: EditorGroup) => {
    const tabId = group.activeTabId;
    const tab = tabId ? panelTabById.get(tabId) ?? null : null;
    const sideTab = tabId?.startsWith("agent:")
      ? visibleSideTabs.find((item) => `agent:${item.sessionId}` === tabId) ?? null
      : null;
    const artifactTab = tabId?.startsWith("artifact:")
      ? artifactTabs.find((item) => item.id === tabId) ?? null
      : null;
    /** The shells this column owns: every terminal tab in the column's tab list. */
    const shells = terminalTabs.filter((item) => group.tabIds.includes(item.id));
    /** The shell this column is showing, if its active tab is one. */
    const shellTab = tabId ? shells.find((item) => item.id === tabId) ?? null : null;
    let content: ReactNode = null;
    if (sideTab) {
      content = (
        <div className="session-chat-panel" key={sideTab.sessionId}>
          <SessionChatPanel
            sessionId={sideTab.sessionId}
            running={runningSessionIds.has(sideTab.sessionId)}
            modelsRefreshKey={modelsRefreshKey}
            onAgentEnd={() => setRefreshKey((key) => key + 1)}
            onOpenFile={handleOpenLinkedFile}
            onOpenSession={handleOpenSession}
            onSessionForked={handleSessionForked}
            onOpenSettings={openSettingsSection}
            onOpenBackgroundTasks={openBackgroundTasksPanel}
            quoteSelectionEnabled={quoteSelectionEnabled}
            initialPrompt={sideChatPrompts[sideTab.sessionId]}
            onInitialPromptConsumed={() => setSideChatPrompts((prompts) => {
              const next = { ...prompts };
              delete next[sideTab.sessionId];
              return next;
            })}
            soundEnabled={soundEnabled}
            playDoneSound={playDoneSound}
            unlockAudio={unlockAudio}
          />
        </div>
      );
    }
    if (!content && artifactTab) {
      content = (
        <ArtifactPanel
          key={artifactTab.id}
          sessionId={artifactTab.sessionId}
          identifier={artifactTab.identifier}
          title={artifactTab.title}
          versionRequest={artifactTab.versionRequest}
        />
      );
    }
    // The panel's tab list is wider than the panel's editors: a terminal tab carries
    // the shell's cwd as its `filePath`, and the Git view carries the project, so
    // `filePath` alone does not mean "a document". Only a file tab and an untitled
    // buffer are editors, and only an editor gets a viewer. Before the gate, a
    // restored terminal tab opened a text viewer for a *directory*, whose dirty
    // report named a tab the shell has no file tab for — a render of the shell per
    // report, forever (`handleFileDirtyChange` below). `shellTab` is the same gate
    // written as the shell it is: a shell is mounted by the host row this function
    // returns, never read as a directory.
    const editorTab = !shellTab && tab && (tab.kind === "untitled" || (!tab.kind && tab.filePath)) ? tab : null;
    if (!content && editorTab) {
      content = (
        <FileViewer
          key={`${editorTab.id}:${editorTab.viewerRevision ?? 0}`}
          filePath={editorTab.filePath}
          untitled={editorTab.kind === "untitled"}
          untitledName={editorTab.kind === "untitled" ? editorTab.label : undefined}
          // A buffer with no path, and a file the browser picked, say so in the space a
          // file's folders occupy: the name is all a browser reports, and a Save that
          // writes somewhere new is a fact the header should not hide until the panel opens.
          pathNote={(() => {
            const noteKey = persistencePathNoteKey(persistenceForTab(editorTab), editorTab.filePath ?? "");
            return noteKey ? translate(noteKey) : undefined;
          })()}
          // The viewer's Save asks the shell for a place only for a document that has
          // none of its own: a scratch buffer, and a file the browser picked in a
          // browser that cannot write it back. A document with a path, or with a live
          // handle this page holds, needs no saver and never sees a panel.
          onSaveAs={needsSaveTarget(persistenceForTab(editorTab), hasDocumentTarget(editorTab))
            ? () => handleSaveUntitledAs(editorTab.id)
            : undefined}
          // The writer for the document the server cannot reach: the browser's picked
          // file, written back through its handle. With it the picked file is an
          // ordinary document — it saves itself a second after the typing stops, and
          // `Cmd/S+S` writes the very file the reader chose. Without it there is
          // nothing to write to, and the gesture stays the shell's Save As.
          onWriteDocument={writesPickedDocumentTab(editorTab)
            ? (buffer: string) => writePickedDocument(editorTab.id, buffer)
            : undefined}
          // The word on the control is the rule, not the tab's shape: a document the
          // app can write where it lies is "Save"; one that needs a place is "Save As".
          saveLabelKey={writesThroughShell(persistenceForTab(editorTab), hasDocumentTarget(editorTab))
            ? "files.save"
            : "files.saveAs"}
          cwd={panelCwd ?? undefined}
          sourceSessionId={editorTab.sourceSessionId}
          diffSessionId={editorTab.diffSessionId}
          diffCommitSha={editorTab.diffCommitSha}
          diffCwd={editorTab.diffCwd}
          // "Compare with X" lives on the tab, and the viewer is the one that reads
          // the pair. Without this prop the tab opened as the file's own text: the
          // second press of the workflow drew a plain editor, which is the bug the
          // compare module's header names.
          compareWith={editorTab.compareWith}
          gitRefreshKey={explorerRefreshKey}
          initialDisplayMode={editorTab.initialDisplayMode}
          initialPage={editorTab.page}
          revealLine={editorTab.revealLine}
          revealToken={editorTab.revealToken}
          initialState={editorTab.viewerState}
          initialDraft={editorTab.draft ?? null}
          onDraftChange={(draft) => handleFileDraftChange(editorTab.id, draft)}
          onDirtyChange={(dirty) => handleFileDirtyChange(editorTab.id, dirty)}
          // The document's identity for the editor: its model, its scroll position and
          // its settings are keyed by the tab, because a buffer with no path has nothing
          // else to be known by, and two pathless tabs keyed by the empty string are one
          // document that rewrites the other.
          documentKey={editorTab.id}
          languageOverride={editorTab.languageOverride ?? null}
          onLanguageChange={(language) => handleFileLanguageChange(editorTab.id, language)}
          indentOverride={editorTab.indentOverride ?? null}
          onIndentChange={(indent) => handleFileIndentChange(editorTab.id, indent)}
          previewEnabled={rightPanelOpen}
          watchEnabled={rightPanelOpen}
          onStateChange={(viewerState) => handleFileViewerStateChange(
            editorTab.id,
            editorTab.viewerRevision ?? 0,
            viewerState,
          )}
          onAtMention={isChatWorkspaceActive ? undefined : handleAtMention}
          onOpenFile={(filePath, page) => handleOpenFile(
            filePath,
            getFileName(filePath),
            { sourceSessionId: editorTab.sourceSessionId, page },
          )}
        />
      );
    }
    if (!content && !shellTab) {
      content = (
        <div className="right-panel-empty">
          <span>{translate("files.noneOpen")}</span>
          {/* The file list starts hidden; offer it where the panel is empty. */}
          {panelFolder && !fileTreeShown && (
            <button type="button" className="right-panel-empty-action" onClick={handleFileTreeToggle}>
              {translate("contextPanel.showFileList")}
            </button>
          )}
        </div>
      );
    }
    return (
      <>
        {shells.map((shell) => (
          <div
            key={shell.id}
            className="panel-terminal-host"
            hidden={shell.id !== group.activeTabId}
          >
            <TerminalPanel
              tab={shell}
              // Visible means: the panel open, the Git view off screen, this shell the
              // tab its column shows. A hidden shell is not told it is active — its
              // xterm must not repaint, and it must not take the focus from a shell
              // that is on screen.
              active={rightPanelOpen && !gitPanelOpen && shell.id === group.activeTabId}
              onRestart={() => setTerminalTabs((tabs) => tabs.map((item) => item.id === shell.id ? { ...item, closing: "restart" } : item))}
              onClosed={() => handleTerminalClosed(shell)}
              onCloseError={() => setTerminalTabs((tabs) => tabs.map((item) => item.id === shell.id ? { ...item, closing: undefined } : item))}
            />
          </div>
        ))}
        {content}
      </>
    );
  };

  const handleGitPanelOpenFile = useCallback((filePath: string, fileName: string) => {
    setGitPanelOpen(false);
    handleOpenFile(filePath, fileName);
  }, [handleOpenFile]);
  // The same tab, in the Diff mode: a file the working tree changed is read as its
  // diff, which is what a tap on a row of the Commit panel asks for.
  // A file row of the Git panel opens its diff, not the file. A row of a commit
  // carries the commit, and the diff is that commit's change to the file; a row
  // of the working tree is answered by the working tree.
  const handleGitPanelOpenFileDiff = useCallback((filePath: string, fileName: string, commitSha?: string, repoCwd?: string) => {
    setGitPanelOpen(false);
    // The repository travels with the tab: the Git view's checkout is its **own**
    // folder, and a diff asked under the file list's folder is the request that
    // answered "outside the project the panel has open" for a file the Git view
    // had just listed. The panel's validated gitFolder is the fallback.
    handleOpenFile(filePath, fileName, {
      modeHint: "diff",
      diffCommitSha: commitSha ?? null,
      diffCwd: repoCwd ?? gitFolder ?? null,
    });
  }, [handleOpenFile, gitFolder]);
  /**
   * A git view refusal is said by the git view's own bottom status row — the
   * warning triangle, the words on one line, the whole answer in the tip
   * (`GitStatusWarningItem`) — never as a toast over whatever the reader is
   * doing (2026-12, by request). These handlers live in the shell, above the
   * panel's status context, so the sentence rides the bridge and the mounted
   * panel wears it.
   */
  const notifyGitViewWarning = useCallback((message: string) => {
    publishGitViewStatusNotice({
      text: gitOperationErrorSummary(message),
      fullText: message,
      title: translate("git.operationErrorTitle"),
    });
  }, [translate]);
  /**
   * `AI Merge` from a branch row (components/git/branch/BranchSidebar.tsx).
   * git has already run by the time this is called: a clean merge is news, a
   * refused merge is git's own words, and a checkout git left **mid-merge**
   * becomes a new session in the same project, whose prompt names the
   * conflicted paths, the level the row chose (L1 Routine / L2 Significant /
   * L3 High risk, the levels of `docs/merge-verification.md`) and the rules for
   * finishing the merge — resolve both sides, verify at that level, commit,
   * push. The plan is pure (`lib/ai-merge.ts`).
   *
   * Three things the first version promised and did not do:
   * - A clean merge stopped at the working tree. The repository's own workflow
   *   ends with the branch on the remote, so the plan names the push and this
   *   reports a refused push as a merge that succeeded locally — never "done".
   * - The conflicted case handed a prompt to the **composer** as a pending
   *   auto-prompt on a session that did not exist yet. A composer that never
   *   got the field, a model it had not resolved, a draft that took the box:
   *   any of those left no session, no error, and a merge in progress with
   *   nobody named to finish it. The session is created on the server, by id,
   *   and the prompt is sent to that id — every step answers, and a failure is
   *   a notice that says what the repository is sitting in.
   * - Nothing said "the merge session is running", and nothing said the merge
   *   is mid-flight when the session could not start. Both notices exist.
   */
  const handleAiMerge = useCallback(async (cwd: string, outcome: AgentMergeOutcome, displayRef: string, level: AiMergeRiskLevel) => {
    // A new operation clears the refusal standing in the foot row: the row wears
    // the news of the operation the reader just pressed, not the last one.
    publishGitViewStatusNotice(null);
    const plan = planAiMerge({ outcome, displayRef, cwd, level, t: translate });
    const notify = (notice: { kind: "success" | "info" | "warning"; key: string; params: Record<string, string | number> }) => {
      const message = translate(notice.key, notice.params);
      if (notice.kind === "success") appNotify.success({ message });
      else if (notice.kind === "warning") notifyGitViewWarning(message);
      else appNotify.info({ message });
    };
    notify(plan.notice);

    // A clean merge: git wrote the commit, so no one writes one. The last step
    // is the repository's, through the same Git endpoint the branch menu uses.
    if (plan.push) {
      const { branch, upstream } = plan.push;
      if (!upstream) {
        appNotify.info({ message: translate("git.aiMergeNoRemote", { branch }) });
      } else {
        const pushError = await pushMergedBranch(cwd, branch);
        notify(planAiMergePush({ plan, pushError }));
      }
    }

    if (!plan.session) return;
    const created = await createAiMergeSession(plan.session.cwd);
    if (!created.ok) {
      // The repository is mid-merge and the reader did not arrive. Say the
      // state, say the way out; do not leave "a session is finishing it" on
      // screen next to a session that does not exist.
      notifyGitViewWarning(translate("git.aiMergeSessionFailed", {
        branch: displayRef,
        current: outcome.currentBranch ?? "HEAD",
        message: created.message,
      }));
      return;
    }
    // The session is the operation's surface: open it, so the merge is watched
    // where the work is happening and not only announced in a notice.
    void handleOpenSession(created.sessionId);
    void sendAiMergePrompt(created.sessionId, plan.session.prompt, (message) => {
      notifyGitViewWarning(translate("git.aiMergeSessionFailed", {
        branch: displayRef,
        current: outcome.currentBranch ?? "HEAD",
        message,
      }));
    });
    appNotify.info({ message: translate("git.aiMergeStarted", { branch: displayRef }) });
  }, [handleOpenSession, notifyGitViewWarning, translate]);

  /**
   * `AI Rebase the current branch onto it` from a branch row
   * (components/git/branch/BranchSidebar.tsx). The shape is `handleAiMerge`'s, and
   * for the same reason: git has already run, the plan is pure
   * (`lib/ai-rebase.ts`), and a checkout git stopped **mid-rebase** becomes a new
   * session in the same project whose prompt names the conflicted paths, the level
   * it verifies at, and the rules for finishing the sequence — resolve both sides,
   * verify, `git rebase --continue`, repeat to the end of the rebase.
   *
   * One difference from the merge: the push happens **in the command**, not here. A
   * clean rebase has already been published to the branch's own upstream by the
   * time the plan runs — a plain push, never a force push (the Git safety policy
   * blocks the force and the app never overwrites history the remote holds), and
   * the plan's notice says pushed, local (no upstream), or refused. A conflicted
   * rebase is finished by the session, and its prompt tells that session to publish
   * the finished sequence the same way: plain `git push`, never forced, reporting
   * git's refusal if it comes. A session that cannot start is said with the
   * mid-rebase state it leaves behind, because the repository is left in a state
   * with no owner.
   */
  const handleAiRebase = useCallback(async (cwd: string, outcome: AgentRebaseOutcome, displayRef: string) => {
    // The checkout the rebase belongs to, which is the project the session opens in.
    // `AI Checkout and rebase onto the current branch` runs in the checkout that holds
    // the branch — a **linked worktree** when the branch lives there — so the session
    // is created in that folder and starts on that branch, where the mid-rebase state
    // is. A session opened in the folder the row was pressed in would be handed a
    // sequence its own checkout is not in.
    const handoffCwd = outcome.cwd && outcome.cwd.trim() ? outcome.cwd : cwd;
    const folder = handoffCwd.split(/[\\/]+/).filter(Boolean).pop() ?? handoffCwd;
    const plan = planAiRebase({ outcome, displayRef, cwd: handoffCwd, t: translate });
    // A new operation clears the refusal standing in the foot row, exactly as the
    // merge handler does.
    publishGitViewStatusNotice(null);
    // The rebase's own notice: a clean rebase is a notice, a refusal is git's own
    // words, and a stopped rebase is the notice that names the session coming next.
    const notify = (notice: { kind: "success" | "info" | "warning"; key: string; params: Record<string, string | number> }) => {
      const message = translate(notice.key, notice.params);
      if (notice.kind === "success") appNotify.success({ message });
      else if (notice.kind === "warning") notifyGitViewWarning(message);
      else appNotify.info({ message });
    };
    notify(plan.notice);

    if (!plan.session) return;
    const created = await createAgentHandoffSession(plan.session.cwd);
    if (!created.ok) {
      // The repository is mid-rebase and the reader did not arrive. Say the state and
      // the way out; never leave "a session is finishing it" on screen next to a
      // session that does not exist.
      notifyGitViewWarning(translate("git.aiRebaseSessionFailed", {
        branch: displayRef,
        current: outcome.currentBranch ?? "HEAD",
        message: created.message,
      }));
      return;
    }
    // The session is the operation's surface: open it, so the rebase is watched
    // where the work is happening and not only announced in a notice.
    void handleOpenSession(created.sessionId);
    void sendAgentHandoffPrompt(created.sessionId, plan.session.prompt, (message) => {
      notifyGitViewWarning(translate("git.aiRebaseSessionFailed", {
        branch: displayRef,
        current: outcome.currentBranch ?? "HEAD",
        message,
      }));
    });
    appNotify.info({
      // The folder is named when it is not the one the row was pressed in: "the
      // session is running" over a rebase in a worktree the reader is not looking at
      // is half the news.
      message: outcome.inLinkedWorktree
        ? translate("git.aiRebaseStartedWorktree", { branch: displayRef, folder })
        : translate("git.aiRebaseStarted", { branch: displayRef }),
    });
  }, [handleOpenSession, notifyGitViewWarning, translate]);

  // ── the tab bar's `+`: a terminal, a file, a folder, a temp file ─────────

  /**
   * A tab whose document has no path on this server: the temp buffer, and (a shape
   * the device picker used to open) a file the browser picked on this device — a
   * browser reports a name and bytes, never where they live.
   *
   * The tab **id** is the document's identity, and the editor keys its text buffer by
   * it. That is what keeps two temp files, and a picked document beside a scratch
   * buffer, from sharing one document — the path cannot be the key here, because there
   * is not one.
   */
  const openUntitledDocumentTab = useCallback((options: {
    id: string;
    label: string;
    text: string;
    browserPicked?: boolean;
    /** What a Save may promise for this document (see `lib/editor/document-persistence`). */
    persistence?: DocumentPersistence;
    /**
     * The syntax the document opens in. A pathless document has no extension for
     * `languageForPath` to read, so a caller that knows the kind names it here (the tab
     * carries it as `languageOverride`); a caller that names nothing leaves the reader's
     * own pick, or the editor's plaintext, in charge.
     */
    language?: string | null;
  }) => {
    const { id, label, text, browserPicked = false, language = null } = options;
    const persistence = options.persistence
      ?? (browserPicked ? "browser-file-readonly" as const : "scratch" as const);
    setFileTabs((prev) => {
      const existing = prev.find((tab) => tab.id === id);
      if (!existing) {
        return [...prev, {
          id,
          label,
          filePath: "",
          kind: "untitled" as const,
          draft: text,
          dirty: text !== "",
          browserPicked,
          persistence,
          languageOverride: language,
          initialDisplayMode: "edit" as const,
        }];
      }
      // The same tab asked for again (the same document picked twice): the tab is the
      // document, so its content is replaced and no second copy of the words opens.
      return prev.map((tab) => (tab.id === id
        ? {
            ...tab,
            label,
            draft: text,
            dirty: text !== "",
            browserPicked,
            persistence,
            initialDisplayMode: "edit" as const,
            // A re-open replaces the words, not the reader's settings: only a caller that
            // names a language re-declares the syntax of a document the reader may already
            // have switched in the header's menu.
            ...(language ? { languageOverride: language } : null),
          }
        : tab));
    });
    setActiveFileTabId(id);
    setGitPanelOpen(false);
    setRightPanelOpen(true);
    if (isMobile) setSidebarOpen(false);
    return id;
  }, [isMobile, setActiveFileTabId]);

  /** The id the next temp file takes: one past the highest open, never one in use. */
  const nextUntitledDocumentId = useCallback(
    () => untitledTabId(nextUntitledIndex(
      fileTabsRef.current.filter((tab) => tab.kind === "untitled").map((tab) => tab.id),
    )),
    [],
  );

  /**
   * A temp file (`Untitled-1`): a buffer with no path, opened in the editor,
   * that `Cmd/S+S` writes where the reader points — the app's own folder window,
   * then its own name field, then the server's write. Nothing is asked for on
   * the way in — naming a file before it has a single character is the part of
   * the old "New File…" flow that made it a save dialog, not a scratch pad.
   */
  const handleNewUntitledFile = useCallback(() => {
    // Counted by tab **id**, not by label: the label is translated (`未命名-1`), and a
    // counter that only reads English labels hands "Untitled-1" to a second buffer.
    const id = nextUntitledDocumentId();
    openUntitledDocumentTab({
      id,
      label: translate("files.untitledTab", { index: untitledIndexOfTabId(id) ?? 1 }),
      text: "",
      // A scratch buffer: nothing on disk, and Cmd/S+S is the act that gives it a
      // path. Named here, so the record and the header agree from the first keystroke.
      persistence: "scratch",
      // Markdown, the kind of thing a scratch buffer is opened to write. A buffer with
      // no path has no extension to be read, and plaintext left it uncoloured with a
      // Markdown menu that had nothing to work on. Word wrap follows the same rule (see
      // `resolveInitialWrapLines`).
      language: UNTITLED_DEFAULT_LANGUAGE,
    });
  }, [nextUntitledDocumentId, openUntitledDocumentTab, translate]);


  /**
   * The temp file's `Cmd/S+S`: the app's own folder window, the app's own name
   * field, then the server's write — on the desktop and in the browser alike.
   *
   * This used to be the operating system's gesture. The desktop shell opened the
   * native save panel (`selectSavePathNative` + `/api/desktop/save`) and Chromium
   * opened `showSaveFilePicker`, so saving a scratch buffer pushed Finder (or
   * Explorer) in front of the page: another app's window, with the keyboard, and an
   * answer the page only half learns — a browser never reports the folder it picked,
   * which is why a web-saved tab carried a name and no path the editor could open.
   *
   * The app already owns the window that answers this: `components/DirectoryPicker`
   * reads the **server's** folders, so its answer is a real path, and the folder is
   * granted to the file routes by the same `/api/cwd/validate` probe "Open Folder…"
   * uses (`chooseProjectDirectory`). A folder is not a file, so the window has a
   * second step — `components/SaveFileNameDialog` asks the name, prefilled with the
   * one the buffer's syntax implies — and the write is the ordinary editor write
   * (`PUT /api/files/<path>`). That is what makes the end of the gesture what the
   * reader asked for: the tab is converted in place into the **file's** tab, so the
   * editor on screen is the saved file, the header gains its path, and the next
   * `Cmd/S+S` writes the same file.
   *
   * A document this page already holds a handle for is the one case with no window:
   * the browser's picked file is written back where it lies, with no dialog.
   *
   * A cancel keeps the buffer: a document that empties itself when a dialog is
   * dismissed is a lost afternoon.
   */
function extensionLanguage(filePath: string, current: string | null | undefined): string | null | undefined {
  const language = languageForPath(filePath);
  return language !== "plaintext" ? language : current;
}

  /**
   * The temp tab becomes the tab of the file that now exists, with its document intact.
   *
   * The tab **keeps its id**. The flow that deleted the temp tab and opened a file tab
   * for the destination lost the reader's work: the buffer lived in the tab being
   * deleted, the new tab carried none of it, and its text had to come back from a read
   * of a path the app had not been granted — which is the empty editor the task names.
   * Keeping the id keeps the tab, the editor's document, the caret and the undo stack,
   * and carries the buffer onto the new path.
   *
   * One file, one tab: a tab that already had this path open is the duplicate, and the
   * tab the reader is looking at — the one that just saved — is the one that stays.
   */
  const convertUntitledTabToFile = useCallback((
    tabId: string,
    filePath: string,
    buffer: string,
    /** The app wrote these bytes itself (`PUT /api/files/<path>`), so the disk already holds them. */
    options: { written: boolean } = { written: false },
  ) => {
    const fileTabId = `file:${filePath}`;
    setFileTabs((prev) => {
      const withoutStale = prev.some((tab) => tab.id === fileTabId && tab.id !== tabId)
        ? prev.filter((tab) => tab.id !== fileTabId)
        : prev;
      return withoutStale.map((tab) => (tab.id === tabId
        ? {
          ...tab,
          filePath,
          label: getFileName(filePath) || filePath,
          // The saved name's extension decides the syntax now the buffer has a path:
          // a .json save reads as JSON, not the temp file's markdown default. An
          // extension that maps to nothing keeps what the buffer already reads in.
          languageOverride: extensionLanguage(filePath, tab.languageOverride),
          // The buffer is a file now: the path is the document's, the server can read
          // and write it, and every later Cmd/S+S is the ordinary file save. `kind`
          // goes with the buffer's old life; so does the note that said "not saved yet".
          kind: undefined,
          browserPicked: undefined,
          persistence: "workspace-file" as const,
          draft: buffer,
          // Whose write was this? The app's own write leaves the disk holding the
          // buffer, so the tab is clean and the tab bar stops claiming a save that
          // happened. A write this app could not verify (an operating system panel)
          // keeps the unsaved mark, which is what it has always done.
          dirty: !options.written,
          initialDisplayMode: "edit" as const,
        }
        : tab));
    });
    // The id did not change, so the layout already shows this tab; the ask keeps the
    // call sites' rule ("the file's tab is the point") for the column that holds it.
    setActiveFileTabId(tabId);
    setGitPanelOpen(false);
    setRightPanelOpen(true);
  }, [setActiveFileTabId]);

  const handleSaveUntitledAs = useCallback(async (tabId: string): Promise<boolean> => {
    const tab = fileTabs.find((item) => item.id === tabId);
    if (tab?.kind !== "untitled") return false;
    const buffer = tab.draft ?? "";
    const chosen = recallWebSaveHandle(tabId);
    if (chosen) {
      // "Save" of a file this panel already chose: straight to it, no dialog.
      try {
        await writeWithHandle(chosen, buffer);
        // The handle writes the file the browser named, and the tab is that file
        // for as long as this page holds the grant: the header says the name, and
        // the next Cmd/S+S writes the same bytes to the same place.
        setFileTabs((prev) => prev.map((item) => (item.id === tabId
          ? { ...item, label: chosen.name, persistence: "browser-file-handle" as const }
          : item)));
        markSaveHandleLive(tabId);
        appNotify.success({ message: translate("files.savedTo", { name: chosen.name }) });
        return true;
      } catch (error) {
        // The file moved, the tab lost the grant, the disk refused: ask for a folder.
        appNotify.warning({ message: translate("files.saveFailed", { message: errorMessage(error) }) });
      }
    }
    // The app's own folder window, on every surface. No Finder, no Explorer, no
    // `showSaveFilePicker` sheet, and an answer this app can act on: a path on the
    // server's computer, which is the only kind of path the editor can open back.
    setSaveTargetError(null);
    setSaveTargetPick({ tabId, buffer, suggestedName: suggestedSaveFileName(tab) });
    // The write is the window's own commit, so this answer is "not written yet": the
    // viewer keeps the buffer and its unsaved mark, which is the truth of the moment.
    return false;
  }, [fileTabs, markSaveHandleLive, translate]);

  /**
   * The write for a document the server cannot reach: a file the browser picked,
   * written back through the handle the browser handed for it.
   *
   * This is what makes a picked file an ordinary document. The viewer owns the buffer
   * and the auto-save machine, the shell owns the handle, so the machine asks for the
   * write and gets the answer in the shape it judges (`ok`, and the reason when it is
   * not). No panel and no copy: `Cmd/S+S` and the quiet second after the last
   * keystroke both land on the file the user chose.
   *
   * A handle that is gone — the page reloaded, the grant was revoked, the file moved
   * out from under the tab — is reported, not papered over. The machine stops its
   * loop and the row says why; the reader's next explicit Save goes through the panel
   * and names the file again. A write that quietly did nothing is the bug this refuses.
   */
  const writePickedDocument = useCallback(async (tabId: string, buffer: string): Promise<{ ok: boolean; message?: string }> => {
    const handle = recallWebSaveHandle(tabId);
    if (!handle) {
      forgetSaveHandle(tabId);
      return { ok: false, message: translate("files.saveHandleGone") };
    }
    try {
      await writeWithHandle(handle, buffer);
      return { ok: true };
    } catch (error) {
      return { ok: false, message: errorMessage(error) };
    }
  }, [forgetSaveHandle, translate]);

  /**
   * Where a document's text lives: a path on this server, or the handle this page
   * holds for the tab. The panel's Save decides from this, and so does the word on
   * the control — see `lib/editor/document-persistence.ts`.
   */
  const hasDocumentTarget = useCallback(
    (tab: Tab) => Boolean(tab.filePath) || liveSaveHandles.has(tab.id),
    [liveSaveHandles],
  );

  /**
   * A pathless tab this page can write **where it lies**: the browser's picked file
   * with a live handle. That document, and only that document, is allowed to save
   * itself. A scratch buffer's path is a decision the reader makes (naming a file is
   * not a side effect of typing), and a picked file in a browser that gave no handle
   * has no way home, so a Save that wrote one silently would be a copy nobody asked
   * for — and one that promised to have written the file would be a lie.
   */
  const writesPickedDocumentTab = useCallback(
    (tab: Tab) => tab.kind === "untitled"
      && !tab.filePath
      && persistenceForTab(tab) === "browser-file-handle"
      && liveSaveHandles.has(tab.id),
    [liveSaveHandles],
  );

  /**
   * "Open File…", on every device the app runs on.
   *
   * Desktop: the OS **open** panel. Its answer is a path on this computer, so it goes
   * through `/api/desktop/open-path`, which grants the file routes access to that
   * folder and reports what macOS refused in its own words. The tab is a normal file
   * tab: it reads and saves at that path.
   *
   * Browser: the app's own **file window** (`components/DirectoryPicker`,
   * `mode="file"` — the sibling of the folder window "Open Folder…" opens). It reads
   * the server's own disk, so its answer is a path after all, and the window that
   * answers is the app's own instead of the operating system's sheet: no Finder or
   * Explorer pops out from under the page. The file's folder is granted through
   * `/api/cwd/validate` before the tab names it (`handleWebFileSelect`), and the tab
   * is the same normal file tab the desktop's opens: it reads and auto-saves at the
   * path.
   */
  const handleOpenFileFromComputer = useCallback(async () => {
    if (!desktopMode) {
      setWebFilePickError(null);
      setWebFilePick(true);
      return;
    }
    try {
      const { authorizePickedPath, selectFileNative } = await import("@/lib/desktop-native");
      const picked = await selectFileNative({
        multiple: false,
        title: translate("tabBar.openFile"),
        defaultPath: projectPickerStartCwd ?? undefined,
      });
      if (!picked) return;
      const authorized = await authorizePickedPath(picked);
      handleOpenFile(authorized.path, getFileName(authorized.path) || authorized.path);
    } catch (error) {
      appNotify.error({ message: errorMessage(error) });
    }
  }, [desktopMode, handleOpenFile, projectPickerStartCwd, translate]);

  /**
   * The web file window's answer. The window reports the file and the folder it
   * lives in; the folder is the ask `/api/cwd/validate` already answers for the
   * folder window, and it is what grants the file routes read (and write) access
   * to the file. A refusal is reported **in the window** — the reader goes up a
   * level and picks again, which is what a refused folder means here — and only an
   * accepted file opens a tab.
   */
  const handleWebFileSelect = useCallback(async (filePath: string, directory: string) => {
    setWebFilePickBusy(true);
    setWebFilePickError(null);
    const picked = await chooseProjectDirectory(directory);
    setWebFilePickBusy(false);
    if (picked.status !== "picked") {
      setWebFilePickError(picked.reason);
      return;
    }
    setWebFilePick(false);
    handleOpenFile(filePath, getFileName(filePath) || filePath);
  }, [handleOpenFile]);

  /**
   * The save's folder window answered. The folder is taken the way every other
   * folder in the app is: `/api/cwd/validate` probes it (macOS TCC refuses Desktop,
   * Documents and Downloads) and grants it to the file routes, and a refusal is
   * reported **in the window** so the reader goes up a level and picks again. Only a
   * folder the server accepted opens the name window.
   */
  const handleSaveTargetSelect = useCallback(async (directory: string) => {
    const request = saveTargetPick;
    if (!request) return;
    setSaveTargetBusy(true);
    setSaveTargetError(null);
    const picked = await chooseProjectDirectory(directory);
    setSaveTargetBusy(false);
    if (picked.status !== "picked") {
      setSaveTargetError(picked.reason);
      return;
    }
    rememberValidatedFolder(picked.cwd);
    setSaveTargetPick(null);
    setSaveNameError(null);
    setSaveNameExists(false);
    setSaveNamePrompt({
      tabId: request.tabId,
      buffer: request.buffer,
      directory: picked.cwd,
      suggestedName: request.suggestedName,
    });
  }, [rememberValidatedFolder, saveTargetPick]);

  /**
   * The name window answered. The order is the reader's own: an unusable name is
   * refused in the field, a name the folder already holds is reported and turns the
   * commit into "Save over it" (nothing is replaced on a first press), and only then
   * does the write go out. The path is joined from the folder the **server** reported,
   * with the app's own separator rule.
   *
   * On a write that landed, the tab is converted in place: the editor that was showing
   * `Untitled-1` is now the file's editor, with its path in the header, its document
   * and caret intact, and auto save able to reach it — the point of saving at all.
   */
  const handleSaveNamed = useCallback(async (name: string, options: { overwrite: boolean }) => {
    const request = saveNamePrompt;
    if (!request) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setSaveNameExists(false);
      setSaveNameError(translate("files.saveFileNameEmpty"));
      return;
    }
    if (!isSaveableFileName(trimmed)) {
      setSaveNameExists(false);
      setSaveNameError(translate("files.saveFileNameInvalid"));
      return;
    }
    const targetPath = joinFilePath(request.directory, trimmed);
    // The bytes are the tab's buffer **now**, not the snapshot the Save gesture
    // captured: the modal window keeps the editor from typing, and a tab reopened in
    // another column can still have moved. The newest words are the ones that land.
    const buffer = fileTabs.find((item) => item.id === request.tabId)?.draft ?? request.buffer;
    setSaveNameBusy(true);
    setSaveNameError(null);
    try {
      if (!options.overwrite && await serverFileExists(targetPath)) {
        setSaveNameExists(true);
        setSaveNameError(translate("files.saveFileNameExists", { name: trimmed }));
        return;
      }
      const written = await writeBufferToServerFile(targetPath, buffer, { overwrite: options.overwrite === true });
      if (!written.ok) {
        setSaveNameExists(written.code === "CONFLICT");
        setSaveNameError(translate("files.saveFailed", { message: written.message }));
        return;
      }
      // The tab **keeps its id** and becomes the file's tab: the document on screen is
      // the saved file, so the reader never types a second time into an empty editor.
      convertUntitledTabToFile(request.tabId, targetPath, buffer, { written: true });
      appNotify.success({ message: translate("files.savedTo", { name: trimmed }) });
      setSaveNamePrompt(null);
    } finally {
      setSaveNameBusy(false);
    }
  }, [convertUntitledTabToFile, fileTabs, saveNamePrompt, translate]);

  /**
   * A folder becomes the folder the **panel** shows. The archived case is restored
   * first (the sidebar's rule), the folder is remembered in the opened list, and the
   * panel opens with the file list — the point of the gesture. The conversation is
   * not touched: this is the panel's own folder, and a folder picked in the file
   * list never switches the session, the project or the composer. `newTab` is the
   * web's shape of the same ask: a browser tab per project, opened at `?cwd=…&files=1`,
   * where that tab's own panel takes the folder.
   */
  const adoptProjectFolder = useCallback((cwd: string, options: { newTab?: boolean } = {}) => {
    const archivedRoot = archivedProjectRootFor(cwd, sessionCatalog);
    if (archivedRoot) restoreProjectRoot(archivedRoot);
    // Chosen by the user, so it stays in the list: the sidebar's projects come
    // from the sessions on disk, and this gesture creates none of its own.
    setAddedProjectRoots((list) => upsertAddedProject(list, cwd));
    if (options.newTab) {
      window.open(buildProjectTabUrl(cwd), "_blank", "noopener,noreferrer");
      return;
    }
    // The panel asked for this folder, so the panel takes it: the file list and a new
    // shell move to it, and the panel opens with the file list. The Git view does not:
    // it reads its own repository (`gitCwd`), and a click on the tree's project row is
    // not a request to switch a checkout the reader has open in the Git view. Nothing
    // announces it: the change is the click's own. The conversations are not touched —
    // no new session, no project swap, no session-list refresh, which used to repaint
    // the sidebar under a click that was only about the panel.
    setPanelCwd(cwd);
    setFileTreeOpen(true);
    setRightPanelOpen(true);
  }, [sessionCatalog]);

  /**
   * The Git view's repository switcher chose a checkout: a worktree of this
   * repository, or one of the app's projects. Only the Git view moves: its branch
   * list, its log and its work-tree state are that checkout's, so it remounts on the
   * new repository and an old repository's answers never sit under them. The file list
   * keeps the folder it was given — a branch pick is not a request to browse a
   * different tree — and the conversation is not touched either.
   */
  const handleGitPanelSwitchRepository = useCallback((cwd: string) => {
    const archivedRoot = archivedProjectRootFor(cwd, sessionCatalog);
    if (archivedRoot) restoreProjectRoot(archivedRoot);
    setAddedProjectRoots((list) => upsertAddedProject(list, cwd));
    gitCwdSeededRef.current = true;
    setGitCwd(cwd);
    setRightPanelOpen(true);
  }, [sessionCatalog]);
  // The Task Progress card's git glyph: the same way into the Git view as the strip's
  // button, plus a request that lands the view on the commits log. The view reads the
  // **conversation's** checkout: the session's project, its worktree and the branch that
  // worktree stands on — never the panel's last repository pick. Declared here, after
  // `handleGitPanelOpen` and `handleGitPanelSwitchRepository` (a `useCallback` dep list
  // that names a later const is a TDZ crash), and useCallback for one reason: this rides
  // into ChatWindow's Task Progress card, and a fresh arrow per shell render breaks the
  // card's memo — the card then re-renders with every news beat, and on a running
  // conversation that is the fold animating over 200ms React flushes (the jitter).
  const handleOpenGitCommits = useCallback(() => {
    handleGitPanelOpen();
    const sessionCwd = selectedSession?.cwd;
    if (sessionCwd && activeWorkspaceKind !== "chat") handleGitPanelSwitchRepository(sessionCwd);
    setGitLogRequest((request) => request + 1);
  }, [handleGitPanelOpen, selectedSession?.cwd, activeWorkspaceKind, handleGitPanelSwitchRepository]);

  /**
   * A row of the `Open Project/Folder` menu: the folder the menu named becomes
   * the folder the file list shows, and nothing else. Nothing is switched on the
   * menu's own authority — the same `/api/cwd/validate` probe the pickers use
   * answers first, so a folder that was moved, deleted, or that macOS TCC has since
   * refused is reported and pruned from the list instead of putting the panel in a
   * path that opens nothing.
   */
  const handleSelectKnownProject = useCallback(async (root: string) => {
    const picked = await chooseProjectDirectory(root);
    if (picked.status !== "picked") {
      setAddedProjectRoots((list) => removeAddedProject(list, root));
      appNotify.warning({
        message: translate("files.projectUnavailable", { path: root, reason: picked.reason }),
      });
      return;
    }
    // The pick's own probe is the panel's probe: writing it down is what lets the tree
    // move to the new folder in the click's own commit, with no blank panel between.
    rememberValidatedFolder(picked.cwd);
    adoptProjectFolder(picked.cwd);
  }, [adoptProjectFolder, rememberValidatedFolder, translate]);

  /**
   * "Open Folder…": desktop asks the OS panel (and `/api/cwd/validate` grants
   * and checks the folder); the web opens the app's own folder window, whose
   * answer is validated the same way before anything is adopted.
   */
  const handleOpenFolderFromComputer = useCallback(async (options: { newTab?: boolean } = {}) => {
    if (!desktopMode) {
      setWebFolderPickError(null);
      setWebFolder({ newTab: options.newTab === true });
      return;
    }
    try {
      const cwd = await selectProjectDirectoryNative(projectPickerStartCwd, "");
      if (!cwd) return;
      // The pick is the moment to remember it: the file list's menu keeps the
      // 30 most recent folders opened from this computer, and the menu decides
      // which of them are external when it reads (lib/recent-external-folders.ts).
      recordRecentExternalFolder(cwd);
      adoptProjectFolder(cwd, { newTab: options.newTab === true });
    } catch (error) {
      appNotify.error({ message: translate("files.openProjectFailed", { message: errorMessage(error) }) });
    }
  }, [adoptProjectFolder, desktopMode, projectPickerStartCwd, translate]);

  /** The web folder window's answer: validate, then adopt (in a tab, or here). */
  const handleWebFolderSelect = useCallback(async (cwd: string) => {
    setWebFolderPickBusy(true);
    setWebFolderPickError(null);
    const picked = await chooseProjectDirectory(cwd);
    setWebFolderPickBusy(false);
    if (picked.status !== "picked") {
      setWebFolderPickError(picked.reason);
      return;
    }
    const newTab = webFolder?.newTab === true;
    setWebFolder(null);
    rememberValidatedFolder(picked.cwd);
    recordRecentExternalFolder(picked.cwd);
    adoptProjectFolder(picked.cwd, { newTab });
  }, [adoptProjectFolder, rememberValidatedFolder, webFolder]);

  /**
   * The `+` menu's rows. The shell owns the actions; TabBar only draws them.
   *
   * These are the panel's rows, so they follow the panel's folder: a chat is a
   * conversation and the panel is not part of one, so the shell row and the folder
   * rows stay whatever the conversation is. The only row dropped is the shell, when
   * the panel has no folder to open one in. Nothing is dropped for the browser's
   * "Open File…": the desktop's click opens the OS panel and the answer is a path;
   * the browser's opens the app's own file window, which reads the server's disk and
   * answers with a path too — so the row works on both surfaces and its title says
   * which window is coming.
   */
  const tabOpenMenuItems = useMemo<readonly AppPopoverMenuItem[]>(() => {
    const cwd = panelCwd;
    const items: AppPopoverMenuItem[] = [];
    if (cwd) {
      items.push({
        id: "terminal",
        label: translate("tabBar.openTerminal"),
        icon: <OpenMenuTerminalIcon />,
        onSelect: () => handleOpenTerminal(cwd, { newTab: true }),
      });
    }
    items.push({
      id: "open-file",
      label: translate("tabBar.openFile"),
      // Desktop: the OS panel, whose answer is a path, so the tab reads and saves at
      // that path. Browser: the app's own file window, which reads the server's disk
      // and answers with a path as well — no OS sheet pops out from under the page —
      // so the tab is the same file tab on both surfaces.
      disabled: false,
      title: desktopMode
        ? translate("tabBar.openFileTitle")
        : translate("tabBar.openFileBrowserTitle"),
      icon: <OpenMenuFileIcon />,
      onSelect: () => void handleOpenFileFromComputer(),
    });
    items.push({
      id: "open-folder",
      label: translate("tabBar.openFolder"),
      icon: <OpenMenuFolderIcon />,
      onSelect: () => void handleOpenFolderFromComputer({ newTab: !desktopMode }),
    });
    items.push({ id: "temp-sep", label: "", separator: true });
    items.push({
      id: "new-temp",
      label: translate("files.newTempFile"),
      title: translate("files.newTempFileTitle"),
      icon: <OpenMenuTempFileIcon />,
      onSelect: handleNewUntitledFile,
    });
    return items;
  }, [
    desktopMode,
    handleNewUntitledFile,
    handleOpenFileFromComputer,
    handleOpenFolderFromComputer,
    handleOpenTerminal,
    translate,
    panelCwd,
  ]);

  /**
   * The file list's Projects submenu mirrors the left sidebar exactly. The
   * current file-list folder, remembered external folders, and worktrees are
   * separate navigation targets and must not become project rows unless the
   * sidebar itself includes them.
   */
  const filesProjectMenuRows = useMemo(
    () => availableProjectRoots.map((root) => ({
      path: root,
      name: getProjectDisplayName(root, availableProjectRoots) ?? getFileName(root) ?? root,
    })),
    [availableProjectRoots],
  );
  /**
   * A file menu that asks the Git panel for a file's history. It opens the panel and
   * names the file; the panel consumes the request and clears it, so switching tabs
   * away and back does not re-apply a filter the user has since cleared.
   *
   * The row lives in the file list, so the file belongs to the folder that tree shows
   * — and the Git view reads its **own** repository, which may be a different one. The
   * request is an explicit ask about this file, so the view goes to the tree's folder
   * with it: a history of a file the view's repository does not know is an empty panel
   * with no reason for it.
   *
   * Git blame is not one of these requests. The file list's "Git Blame" and the editor's
   * context-menu "Git Blame" both open the file's **GitHub** blame page in the browser
   * (`lib/git/github-url.ts`), and the panel's in-app blame dialog is opened from a
   * commit's menu — a page on GitHub is not a panel to focus.
   */
  const [gitFileRequest, setGitFileRequest] = useState<{ kind: "history"; path: string } | null>(null);
  const openGitFileHistory = useCallback((filePath: string) => {
    if (panelCwd) {
      gitCwdSeededRef.current = true;
      setGitCwd(panelCwd);
    }
    setRightPanelOpen(true);
    setGitPanelOpen(true);
    setGitFileRequest({ kind: "history", path: filePath });
  }, [panelCwd]);
  const handleShowFileHistory = useCallback(
    (filePath: string) => openGitFileHistory(filePath),
    [openGitFileHistory],
  );
  // The tab menu is built above this block, so it calls history through the ref.
  openGitFileHistoryRef.current = openGitFileHistory;
  const activeCwdName = visibleProjectCwd ? getFileName(visibleProjectCwd) || visibleProjectCwd : null;
  // Which project the header's folder belongs to. A linked worktree is not a new
  // project: the label names its repository (`tab-to-find`, not the worktree's folder)
  // and the checkout glyph says this folder is one of its checkouts. A selected session
  // carries both (SessionInfo.projectRoot / isWorktree, lib/session-reader.ts); a fresh
  // composer resolves them from its folder, the same read the branch chip does.
  const composerProjectCwd = isChatWorkspaceActive || pageOpen || selectedSession
    ? null
    : newSessionCwd ?? visibleProjectCwd;
  const composerProjectIdentity = useProjectIdentity(composerProjectCwd);
  // The New Session composer's project picker must mirror the left sidebar
  // exactly. Folders opened from the file list are remembered separately and
  // must not appear here unless the sidebar itself reports them as projects.
  // Keep the sidebar's order, while preserving the current project's slot.
  // The native popup and web menu both consume this same list.
  const composerProjectOptions = useMemo(
    () => orderProjectMenuRoots({
      identityRoot: composerProjectIdentity.projectRoot,
      sidebarRoots: availableProjectRoots,
      merged: availableProjectRoots,
    }),
    [composerProjectIdentity.projectRoot, availableProjectRoots],
  );
  // The composer's project picker lists PROJECT ROOTS while the fresh composer
  // stands on a checkout — the primary folder, or the worktree this browser
  // last worked in. Resolving every click to the remembered checkout is right
  // for the projects the composer is not on, and inert for the one it is: the
  // row that names the reader's current project (the chip wears its name, the
  // row wears the current mark) resolved back to the very worktree the
  // composer sits on, and the click closed the menu on the spot — the report
  // "I tried to click the project picker to switch project, nothing
  // happened". `resolveProjectRowTarget` keeps the remembered-checkout rule
  // everywhere and adds the one move that row can mean: from a worktree of the
  // clicked project, land on that project's primary checkout.
  const handleProjectChangeFromComposer = useCallback((projectRoot: string) => {
    if (selectedSession || isChatWorkspaceActive) return;
    const target = resolveProjectRowTarget({
      projectRoot,
      composerCwd: newSessionCwd ?? activeCwd ?? null,
      composerProjectRoot: composerProjectIdentity.projectRoot,
      attributeProject: attributeProjectFromCatalog,
    });
    if (!target) return;
    handleNewSession(`project-${Date.now()}`, target, "project");
  }, [activeCwd, attributeProjectFromCatalog, composerProjectIdentity.projectRoot, handleNewSession, isChatWorkspaceActive, newSessionCwd, selectedSession]);
  // The fresh composer's folder is the project's remembered checkout (see
  // handleNewSession), so whatever page the reader lands on, its project root
  // names what to remember. The worktree picker, a branch switch that moves the
  // composer to a new worktree, a worktree removal's fallback to the primary
  // checkout and an explicit root pick all converge on this one write, keyed by
  // the root the identity read names — and only git projects have a root to key.
  useEffect(() => {
    if (!composerProjectCwd) return;
    const root = composerProjectIdentity.projectRoot;
    // The identity read lags a cwd change by one render: right after the
    // composer moves from project A to project B, root still names A, and the
    // write would record B's folder under A — the report "pi-desk's + opens
    // sadoyo". Only the pair that describes THIS folder may write.
    if (!root || composerProjectIdentity.cwd !== composerProjectCwd) return;
    rememberNewSessionWorktree(root, composerProjectCwd);
  }, [composerProjectCwd, composerProjectIdentity.cwd, composerProjectIdentity.projectRoot]);
  const headerProjectRoot = isChatWorkspaceActive || pageOpen
    ? null
    : selectedSession?.projectRoot ?? composerProjectIdentity.projectRoot ?? visibleProjectCwd ?? null;
  const headerProjectIsWorktree = isChatWorkspaceActive || pageOpen
    ? false
    : Boolean(selectedSession?.isWorktree ?? composerProjectIdentity.isWorktree);
  const topBarTitle = tasksOpen
    ? translate("tasks.title")
    : scheduledOpen
    ? translate("scheduled.title")
    : artifactsOpen
      ? translate("artifacts.page.title")
    : resourcesOpen
      ? translate("resources.title")
    : selectedSession
      ? selectedSession.name || selectedSession.firstMessage || translate("appshell.untitledTask")
      : showChat
        ? translate(isChatWorkspaceActive ? "sidebar.newChatTitle" : "appshell.newTask")
        : "";
  // Clicking the conversation's name opens its "First User Prompt" panel — the same row the
  // header's More menu carries. The panel reads a transcript, so the title is that control only
  // for an opened conversation: the new session page (no session yet) and the app's own pages
  // (Tasks, Scheduled, Artifacts, Resources — no conversation) keep the plain title.
  const titleOpensFirstPrompt = showChat && !pageOpen && selectedSession !== null;
  // The page's own glyph, in front of its title. The four workspace pages name themselves with
  // one word ("Tasks", "Scheduled", "Artifacts", "Resources") and no project row under it, so the
  // header band is a bare noun; the glyph the reader clicked in the sidebar is what says which page
  // this is.
  // Asked from the same `?view=` the title is, and drawn by the same file the sidebar's rows draw
  // with (components/PageKindIcon.tsx), so the entry and the page are one mark.
  const topBarPageIcon: PageKind | null = tasksOpen
    ? "tasks"
    : scheduledOpen
      ? "scheduled"
      : artifactsOpen
        ? "artifacts"
        : resourcesOpen
          ? "resources"
          : null;
  const topBarSubtitle = pageOpen
    ? ""
    : isChatWorkspaceActive
      ? translate("workspace.chatTitle")
      // A worktree's row names its project; the worktree's own folder is the path in
      // the tip, and the branch chip beside it carries the branch.
      : (headerProjectIsWorktree && headerProjectRoot
          ? getProjectDisplayName(headerProjectRoot, availableProjectRoots)
          : null)
        ?? activeCwdName
        ?? (showChat ? translate("appshell.subtitle") : "");
  // The phone's project switcher. The sidebar holds the project list, and on a
  // phone it is a drawer away, so the header's project chip carries the list
  // itself: the same rows, in the sidebar's order, and picking one opens a
  // session in that project. The desktop keeps the path tip — its sidebar is open.
  const appProjectList = useMemo(
    () => availableProjectRoots.map((root) => ({
      name: getProjectDisplayName(root, availableProjectRoots) ?? root.split("/").filter(Boolean).pop() ?? root,
      path: root,
    })),
    [availableProjectRoots],
  );
  // What is narrow, and where the projects are switched. `headerCompact` is measured off
  // the bar itself (ResizeObserver), so a desktop header the panel and the sidebar squeezed
  // gets the phone's *spacing* and nothing else: the chip stays the chip, the branch stays
  // the branch, the clicks and the tips stay the same. The header carries no project list on
  // any device — the projects are switched in the sidebar the header's own first button
  // opens, and the app's project list (`appProjectList`, the sidebar's roots) is the Git
  // panel's switcher, not a popup under a label the row cut to one letter.
  const headerCompactMode = isMobile || headerCompact;
  // The git branch beside the project name. The chip says what the checkout is on **now**, so
  // it is asked of the folder the conversation works in — including for a selected session: the
  // branch its row carries (`SessionInfo.branch`, lib/session-reader.ts) was read off the
  // server's 60-second project cache, and the agent in this very conversation switches branches
  // and moves between worktrees by itself. A header that keeps naming the branch from before
  // the switch is lying, so the hook's 3s poll drives the chip and the row's name is only the
  // seed while the first read is in flight. Chats and page views have no repository, so no chip.
  const headerBranchCwd = isChatWorkspaceActive || pageOpen
    ? null
    : selectedSession
      ? (selectedSession.workspaceKind === "chat" ? null : selectedSession.cwd)
      : visibleProjectCwd;
  const activeProjectBranch = useProjectBranch(headerBranchCwd, selectedSession?.branch ?? null);
  const topBarBranch = isChatWorkspaceActive || pageOpen ? null : activeProjectBranch;
  // The active family's subagent runs, as the four numbers that fit in the header.
  const topBarSubagents = useMemo(
    () => countSubagents(activeSessionFamily, runningSessionIds),
    [activeSessionFamily, runningSessionIds],
  );
  // The same runs as ids, for the composer: a background run leaves the main session
  // idle, and its Stop lives in the disc, not only in the Agents panel. The live set
  // answers first; the file's own status covers a run the running stream has not
  // reported yet. Side chats are not runs, so they never join (lib/session-family.ts).
  const runningSubagentIds = useMemo(() => {
    const ids: string[] = [];
    for (const member of activeSessionFamily?.subagents ?? []) {
      const relation = member.relation;
      if (relation?.kind !== "subagent") continue;
      if (runningSessionIds.has(member.id) || relation.status === "running" || relation.status === "queued") {
        ids.push(member.id);
      }
    }
    return ids;
  }, [activeSessionFamily, runningSessionIds]);
  // The family's other kind: the side chats the user opened beside this conversation.
  // Counted apart (a delegated run and a side chat are different facts) and led by the
  // composer's side-chat glyph, in the same button.
  const topBarSideChats = useMemo(
    () => countSideChats(activeSessionFamily, runningSessionIds),
    [activeSessionFamily, runningSessionIds],
  );
  // The family's supervisor's judge: the evaluator conversations that read this one. The header's
  // mark after the branch name and the composer's disc are both driven by this one reading — the
  // live set says a judge is reading the conversation now, and a family with a judge the live set
  // does not name has a finished verdict. `open` is the evaluator the header's mark opens.
  const topBarEvaluators = useMemo(
    () => countEvaluatorRuns(activeSessionFamily, runningSessionIds),
    [activeSessionFamily, runningSessionIds],
  );
  const evaluatorRunning = topBarEvaluators.running > 0;
  const topBarProjectIcon = !pageOpen && !isChatWorkspaceActive && !!activeCwdName;
  const windowTitle = isChatWorkspaceActive
    ? `${topBarTitle} - ${PRODUCT_NAME}`
    : activeCwdName
      ? `${activeCwdName} - ${PRODUCT_NAME}`
      : PRODUCT_NAME;

  useEffect(() => keepDocumentTitle(document, windowTitle), [windowTitle]);

  // Settings + collapse controls at the sidebar's own top-right (Claude Desktop
  // style). When the sidebar is closed, the topbar shows a reopen button.
  // Stable identity for the sidebar's header row. The sidebar is memoized; a fresh
  // element per shell beat would re-render the whole session tree on every beat.
  const sidebarHeaderControls = useMemo(() => (
    <>
      <button
        type="button"
        className="sidebar-chrome-button"
        onClick={openSettingsAtLastSection}
        title={translate("common.settings")}
        aria-label={translate("common.settings")}
        aria-haspopup="dialog"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      </button>
      <WebAuthLogoutButton />
      <button
        className="sidebar-chrome-button"
        onClick={handleSidebarToggle}
        title={translate("sidebar.hide")}
        aria-label={translate("sidebar.hide")}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="9" y1="3" x2="9" y2="21" />
        </svg>
      </button>
    </>
  ), [openSettingsAtLastSection, handleSidebarToggle, translate]);

  const sidebarContent = (
    <>
      <BackgroundTasksRunningProvider running={bgTasksRunning.runningBySession}>
        <SessionSidebar
          selectedSessionId={selectedSession?.id ?? null}
          optimisticSession={selectedSession?.transient ? selectedSession : null}
          onSelectSession={handleSelectSession}
          onNewSession={handleNewSession}
          initialSessionId={initialSessionId}
          skipInitialProjectSelection={initialNavigation.requestedCwd !== null}
          onInitialRestoreDone={handleInitialRestoreDone}
          refreshKey={refreshKey}
          onSessionDeleted={handleSessionDeleted}
          selectedCwd={selectedSession?.cwd ?? newSessionCwd ?? null}
          onCwdChange={handleCwdChange}
          onProjectsChange={handleProjectsChange}
          headerControls={sidebarHeaderControls}
          onOpenTerminal={handleOpenTerminal}
          onRunningSessionIdsChange={handleRunningSessionIdsChange}
          optimisticRunningSessionId={sendNowRunningId}
          onInsertMention={handleInsertSessionMention}
          onSessionsChange={handleSessionsChange}
          onOpenTasks={handleOpenTasks}
          tasksOpen={tasksOpen}
          onOpenScheduled={handleOpenScheduled}
          onOpenScheduledTask={handleOpenScheduledTask}
          onOpenSendLaterRow={handleOpenSendLaterRowForSidebar}
          scheduledOpen={scheduledOpen}
          onOpenArtifacts={handleOpenArtifacts}
          artifactsOpen={artifactsOpen}
          onOpenResource={handleOpenResource}
          resourceOpen={resourcesOpen}
          onChatWorkspaceCwdChange={setChatWorkspaceCwd}
        />
      </BackgroundTasksRunningProvider>
    </>
  );

  const renderProjectTrustWarning = (mobileBanner: boolean) => {
    if (isChatWorkspaceActive || !showChat || !projectTrust?.requiresTrust || projectTrust.trusted) return null;
    return (
      <button
        type="button"
        onClick={openProjectTrustDialog}
        title={translate("trust.resourcesNotLoaded")}
        aria-label={translate("trust.resourcesNotLoaded")}
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: mobileBanner ? "flex-start" : "center",
          gap: 6,
          width: mobileBanner ? "100%" : undefined,
          minHeight: mobileBanner ? 32 : undefined,
          height: mobileBanner ? undefined : "100%",
          padding: mobileBanner ? "6px 12px" : "0 12px",
          background: mobileBanner ? "color-mix(in srgb, var(--warning) 8%, var(--bg-panel))" : "none",
          border: "none",
          borderRight: mobileBanner ? "none" : "1px solid var(--border)",
          borderBottom: mobileBanner ? "1px solid var(--border)" : "none",
          color: "var(--warning)",
          cursor: "pointer",
          flexShrink: 0,
          fontSize: "var(--fs-micro)",
          lineHeight: 1.35,
          textAlign: "left",
        }}
        data-mobile-trust-banner={mobileBanner ? "true" : undefined}
      >
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          style={{ flexShrink: 0 }}
        >
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
          <path d="M12 8v4" />
          <path d="M12 16h.01" />
        </svg>
        <span>{translate("trust.resourcesNotLoaded")}</span>
      </button>
    );
  };


  // The panel's way in is the topbar's control on every width **and every page**:
  // the Tasks, Scheduled and Artifacts pages cover the chat, but the panel is its
  // own workspace — its own folder, its own tabs — and the topbar's toggle is one
  // of its own controls. A condition that hid it while a page was open and the
  // panel closed is the report "the panel's expand button is gone on these pages".
  // A chat is a conversation and the panel is not part of one, so no workspace
  // kind removes it either.

  const renderMainFileToggle = () => {
    return (
      <button
        type="button"
        className="main-file-toggle"
        onClick={handleRightPanelToggle}
        aria-controls="file-panel"
        aria-expanded={rightPanelOpen}
        title={rightPanelOpen ? translate("workspace.hidePanelHint") : translate("workspace.showPanel")}
        aria-label={rightPanelOpen ? translate("workspace.hidePanel") : translate("workspace.showPanel")}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="15" y1="3" x2="15" y2="21" />
        </svg>
      </button>
    );
  };

  return (
    <>
    <style>{`
      @keyframes session-info-pop {
        from {
          opacity: 0;
          transform: translateY(-4px) scale(0.99);
        }
        to {
          opacity: 1;
          transform: translateY(0) scale(1);
        }
      }
      .session-info-popover {
        position: relative;
        overflow: hidden;
        transform-origin: top right;
        animation: session-info-pop 160ms var(--ease-native) both;
        will-change: transform, opacity;
      }
      .session-info-popover::after {
        display: none;
      }
      @media (prefers-reduced-motion: reduce) {
        .session-info-popover,
        .session-info-popover::after {
          animation: none;
        }
      }
      .mobile-session-stats {
        container-type: inline-size;
      }
      @container (max-width: 158px) {
        .mobile-session-stat-io {
          display: none !important;
        }
      }
      @container (max-width: 88px) {
        .mobile-session-stat-cost {
          display: none !important;
        }
      }
      @media (max-width: 640px) {
        .sidebar-overlay-backdrop.sidebar-mobile-pending {
          opacity: 0 !important;
          pointer-events: none !important;
        }
        .sidebar-container.sidebar-mobile-pending.sidebar-open {
          transform: translateX(calc(-100% - env(safe-area-inset-left)));
          box-shadow: none;
        }
      }
    `}</style>
    <div
      className="app-shell"
      style={{
        display: "flex",
        flexDirection: "column",
        width: "100%",
        height: "var(--app-viewport-height, 100dvh)",
        paddingLeft: "env(safe-area-inset-left)",
        paddingRight: "env(safe-area-inset-right)",
        overflow: "hidden",
        background: "var(--bg)",
      } as React.CSSProperties}
    >
      {connectionState === "offline" && (
        <div
          role="alert"
          className="app-connection-banner"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 10,
            flexShrink: 0,
            padding: "7px 12px",
            background: "color-mix(in srgb, var(--danger) 14%, var(--bg-panel))",
            borderBottom: "var(--hairline) solid color-mix(in srgb, var(--danger) 35%, var(--border))",
            color: "var(--text)",
            fontSize: "var(--fs-caption)",
            zIndex: 300,
          }}
        >
          <span>{translate("connection.offline")}</span>
          <button
            type="button"
            onClick={retryConnection}
            style={{
              height: 24,
              padding: "0 10px",
              border: "var(--hairline) solid var(--border)",
              borderRadius: "var(--radius-sm)",
              background: "var(--bg)",
              color: "var(--accent)",
              cursor: "pointer",
              fontSize: "var(--fs-micro)",
              fontWeight: "var(--fw-semibold)",
            }}
          >
            {translate("connection.retry")}
          </button>
        </div>
      )}
      <div style={{ display: "flex", flex: 1, minHeight: 0, overflow: "hidden" }}>
      {/* Mobile overlay backdrop */}
      <div
        className={`sidebar-overlay-backdrop${mobileSidebarReady ? "" : " sidebar-mobile-pending"}`}
        onClick={() => setSidebarOpen(false)}
        style={{
          position: "fixed",
          inset: 0,
          zIndex: 199,
          background: "rgba(0,0,0,0.4)",
          opacity: sidebarOpen ? 1 : 0,
          pointerEvents: sidebarOpen ? "auto" : "none",
          transition: "opacity var(--dur-fold) var(--ease-fold)",
        }}
      />

      {/* Left sidebar */}
      <div
        ref={sidebarResizer.panelRef}
        id="session-sidebar"
        className={`app-sidebar sidebar-container${sidebarOpen ? " sidebar-open" : " sidebar-closed"}${mobileSidebarReady ? "" : " sidebar-mobile-pending"}${sidebarResizer.isResizing ? " sidebar-resizing" : ""}`}
        // A closed sidebar is only slid off-canvas (phone) or squeezed to 0px
        // (desktop): without inert its rows stay in the Tab order and are read
        // out by screen readers. A phone also hides it while mobile-pending.
        inert={rightPanelFullWidth || !sidebarOpen || (isMobile && !mobileSidebarReady)}
        style={{
          "--sidebar-width": `${sidebarResizer.width}px`,
          background: "var(--bg-panel)",
          borderRight: "var(--hairline) solid var(--border)",
          display: "flex",
          flexDirection: "column",
          flexShrink: 0,
          paddingTop: "env(safe-area-inset-top)",
          paddingBottom: "env(safe-area-inset-bottom)",
          zIndex: 200,
        } as React.CSSProperties}
      >
        {sidebarContent}
      </div>
      {sidebarOpen && (
        <div
          {...sidebarResizer.separatorProps}
          inert={rightPanelFullWidth}
          aria-controls="session-sidebar"
          className={`panel-resize-handle sidebar-resize-handle${sidebarResizer.isResizing ? " is-resizing" : ""}`}
          data-resize-handle="sidebar"
          title={`${translate("layout.resizeSidebar")}: ${translate("layout.resizeHint")}`}
        />
      )}

      {/* Main column: everything right of the sidebar. The topbar starts at the
          center column so the sidebar runs the full window height. */}
      <div className="app-main-column" style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, overflow: "hidden" }}>
        {/* Top bar with sidebar toggle */}
        <div
          ref={topBarRef}
          className={`app-topbar${macLightsOverTopbar ? " app-topbar--mac-inset" : ""}${!rightPanelOpen ? " app-topbar--panel-closed" : ""}`}
          data-compact={headerCompactMode ? "true" : undefined}
          {...desktopChrome.dragRegionProps}
          {...windowDrag}
          style={{ display: "flex", alignItems: "center", flexShrink: 0, minHeight: "calc(36px + env(safe-area-inset-top))", paddingTop: "env(safe-area-inset-top)", background: "var(--bg-panel)" }}
        >
          {/* The Scheduled page's "All tasks" — its back control in the header's **leftmost
              corner**. It ties with the sidebar reopen at `order: -3` and keeps the corner by
              rendering first in the bar's flow (an `order` tie breaks on document order). The
              detail is reached from the list's cards, the Tasks calendar and the sidebar's rows,
              and the header is the one place every way back meets; the centred page-title row is a
              label the bar draws over (`pointer-events: none`), so this sits in the bar's own flow
              and takes the pointer back (.app-topbar-scheduled-back in app/native-theme.css). */}
          {scheduledOpen && scheduledMode.kind === "detail" && (
            <button
              type="button"
              className="scheduled-back app-topbar-scheduled-back"
              onClick={() => setScheduledMode({ kind: "list" })}
            >
              ← {translate("scheduled.back")}
            </button>
          )}
          {/* The Tasks page's mode switch rides the bar's corner lane at `order: -2`, **right of
              the sidebar reopen** (`-3`): the reopen owns the header's **leftmost corner** on the
              Tasks tab, on every device, and the switch sits beside it. The bar names the page
              centred — the page glyph and the word, exactly as every other page — and the switch is
              a direct child of the bar, in the bar's own flow, while the centred page-title row
              floats over it (`pointer-events: none`), so neither pushes the other (.app-topbar
              .app-topbar-tasks-mode in app/native-theme.css). */}
          {tasksOpen && (
            <TasksModeSwitch mode={tasksMode} onModeChange={handleTasksModeChange} />
          )}
          {/* Sidebar reopen — while the sidebar (and its own toggle) is hidden. It owns the
              header's **leftmost corner** on every page (`order: -3`): on the Tasks tab the mode
              switch sits beside it at `-2`, and on the Scheduled detail the "All tasks" back ties
              at `-3` and keeps the corner by rendering first in the bar's flow (an `order` tie
              breaks on document order).
              A wide-panel split keeps this reachable; the full-width panel covers
              the window, so there the sidebar stays closed until it is restored. */}
          {!sidebarOpen && !rightPanelFullWidth && (
            <button
              className="native-icon-button"
              onClick={handleSidebarToggle}
              title={translate("sidebar.show")}
              aria-label={translate("sidebar.show")}
              // Size, hover colour and background come from .native-icon-button, which
              // declares them with !important — inline overrides here would be dead.
              style={{ order: -3, flexShrink: 0 }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="9" y1="3" x2="9" y2="21" />
              </svg>
            </button>
          )}
          {/* The title's text belongs to the title alone. The row beneath it is a stack of
              controls (project, branch, runs, tasks, clock, context), each with its own tip, and
              a nameless conversation's title is its whole first prompt — a native tooltip put on
              the block leaked that multi-paragraph prompt over every chip it contains. `title` (and
              the ellipsis it explains) is a property of the title text, so it lives on the span. */}
          <div className="app-topbar-title">
            {/* The conversation's supervisor, in front of its name: one dot that says whether the
                app is watching this conversation for the reader — a finished run's notice on the
                phone, over ntfy, in Notification Center. It is the title's own state, so it lives
                on the title's own row: the dot shares the session name's line and rides the name's
                text, never the bar's vertical centre, where it read as a control of the band. The
                row exists so the dot has a line to share — the title's height, not the band's. */}
            <span className="app-topbar-title-line">
              {/* The page's glyph leads its title, as the sidebar's row leads with it — every page of
                  the row (Tasks, Scheduled, Artifacts, the Resource dashboard) draws through one
                  `PageKindGlyph`, so the entry and the page stay one mark. An `svg`,
                  never a wrapping span: `.app-topbar-title-line > span` is the title's text, and
                  the header's title readers (components/AppShell.topbar-branch.test.mjs,
                  e2e/title-feedback.mjs) read that selector. */}
              {topBarPageIcon && (
                <PageKindGlyph view={topBarPageIcon} size={14} className="app-topbar-page-icon" />
              )}
              {/* The dot is for a conversation: the open one, **and the new session the reader has not
                  sent a first prompt from** — supervision is on by default, so the dot shows that
                  default from the moment the page opens, and the composer's Send disc takes the same
                  ink. A new session has no id, so the dot is told the fresh composer's key: the choice
                  it reads belongs to a saved draft, and a page that opens with no saved prompt and no
                  attachment has none, so it is on. A page (Settings, Artifacts, Scheduled, Resources)
                  names no conversation, so nothing shows. */}
              {showChat && !pageOpen && (
                <TopbarSupervisorSwitch
                  sessionId={selectedSession?.id ?? null}
                  newSessionDraftKey={newSessionDraftKey}
                />
              )}
              {/* The conversation's name is a control: its click opens the "First User Prompt"
                  panel, so the header's title answers the way the More menu's row does. It stays
                  the title's own span — the header's title readers key on `.app-topbar-title-line
                  > span` — and the plate is the chips' hover ink, paid for by padding + the
                  matching negative margin so the text paints exactly where it did before. */}
              <span
                className={titleOpensFirstPrompt ? "app-topbar-title-open" : undefined}
                title={topBarTitle}
                role={titleOpensFirstPrompt ? "button" : undefined}
                tabIndex={titleOpensFirstPrompt ? 0 : undefined}
                aria-label={titleOpensFirstPrompt ? translate("user.firstPrompt") : undefined}
                aria-pressed={titleOpensFirstPrompt ? activeTopPanel === "firstPrompt" : undefined}
                onClick={titleOpensFirstPrompt ? () => toggleTopPanel("firstPrompt") : undefined}
                onKeyDown={titleOpensFirstPrompt
                  ? (event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        toggleTopPanel("firstPrompt");
                      }
                    }
                  : undefined}
                onMouseEnter={handleTitleHoverEnter}
                onMouseLeave={handleTitleHoverLeave}
              >{topBarTitle}</span>
            </span>
            {topBarSubtitle && (
              <span className="app-topbar-subtitle-row">
                {topBarProjectIcon ? (
                  /* A control, like the branch chip: the label is a short name, the path
                     it stands for is longer than a phone, and nothing else in the header
                     says where the session works. Tap it for `Path` over the full path. */
                  <TopbarProjectChip
                    name={topBarSubtitle}
                    path={visibleProjectCwd ?? ""}
                    isWorktree={headerProjectIsWorktree}
                  />
                ) : (
                  <small className="app-topbar-project">
                    <span>{topBarSubtitle}</span>
                  </small>
                )}
                {topBarBranch && (
                  // A control, not a label with a native tooltip: the branch is the only
                  // thing in this row that gets cut, and on a phone a native tooltip never
                  // opens. Hover, focus or tap and the tip gives the whole name and the
                  // folder it lives in.
                  <TopbarBranchChip
                    branch={topBarBranch}
                    projectRoot={activeCwd ?? ""}
                    isWorktree={Boolean(selectedSession?.isWorktree)}
                  />
                )}
                {/* The supervisor's judge, right after the branch name it judges: the shield the
                    sidebar's evaluator row leads with. It breathes while the judge is reading this
                    conversation, stands still once it has answered, and opens the evaluator's own
                    conversation — the only place the verdict is written. Nothing shows for a
                    conversation the supervisor never escalated. */}
                {showChat && !pageOpen && topBarEvaluators.open && (
                  <TopbarEvaluatorChip
                    running={topBarEvaluators.running}
                    total={topBarEvaluators.total}
                    onOpenEvaluator={() => handleSelectSession(topBarEvaluators.open!)}
                  />
                )}
                {/* The family's runs, right behind the branch: the subagent runs and
                    the side chats, each led by its kind's glyph and each with its
                    completed / aborted / running buckets, in one button that opens the
                    Agents panel. It comes before the clock because it is the state of
                    the work, and the clock is the tail of it: `[robot] ✓2 ⚠1 ↻3
                    [side] ✓1 ↻1  [clock] 11m5s  [context]`. On a phone, or behind a long
                    project name, the row wraps and the counts are what move to the
                    second line. */}
                {showChat && !pageOpen && (
                  <TopbarSubagents
                    subagents={topBarSubagents}
                    sideChats={topBarSideChats}
                    onOpenAgents={() => toggleTopPanel("agents")}
                    translate={translate}
                    anchorRef={topbarSubagentsRef}
                  />
                )}
                {/* The conversation's background tasks, right behind the subagent counts: one
                    chip that wears the running count and the unacknowledged failures the
                    extension reports for THIS conversation, and opens the task card under the
                    row. It is a chip of this row — and the same size as the subagents glyph —
                    because the card hangs under it, exactly as the Agents card hangs under the
                    counts. A conversation with no running task and no unread failure wears
                    nothing (the chip stays only while its own card is open). */}
                {showChat && !pageOpen && (bgTasksHasNews || activeTopPanel === "tasks") && (
                  <TopbarBackgroundTasksButton
                    ref={topbarTasksRef}
                    running={bgTasksChipRunning}
                    unseenFailed={bgTasksChipUnseenFailed}
                    title={translate("backgroundTasks.title")}
                    tasksOpen={activeTopPanel === "tasks"}
                    onToggle={() => toggleTopPanel("tasks")}
                  />
                )}
                {/* The live clock after the counts: how long the running task has
                    taken since its prompt. Only a running session has one — a count
                    that keeps ticking after its task ended is not a clock, it is a
                    reading of the wall. It ticks in its own component, so a second
                    passing re-renders this label and not the shell. */}
                {showChat && !pageOpen && selectedSession !== null
                  && (runningSessionIds.has(selectedSession.id) || sendNowRunningId === selectedSession.id)
                  && <TopbarElapsed since={lastPromptAt} />}
                {/* The context ring, last in the row. It left the composer's control
                    strip: how full the window is belongs with the conversation's other
                    state, and its numbers are longer than a phone, so they go in the
                    app's tip (hover, focus or a tap), never in a native tooltip. */}
                {showChat && !pageOpen && (
                  <TopbarContextChip
                    contextUsage={headerContextUsage}
                    sessionStats={sessionStats}
                  />
                )}
              </span>
            )}
            {/* The runtime connection, app-wide. The sessions, the running tool calls and the MCP
                children live in the Pi SDK runtime process, so a page must be able to say what a
                failed request means: "reconnecting - your agent is still running" is not
                "the agent failed", and "the runtime is not running" names the command that fixes
                it. Silent while the connection is good. */}
            <TopbarRuntimeStatus />
          </div>
          {showChat && !pageOpen && projectTrust?.requiresTrust && !projectTrust.trusted && (
            <button
              type="button"
              onClick={() => {
                setProjectTrustError(null);
                setProjectTrustDialogOpen(true);
              }}
              title={translate("trust.resourcesNotLoaded")}
              aria-label={translate("trust.resourcesNotLoaded")}
              style={{
                position: "relative",
                display: "flex",
                alignItems: "stretch",
                flex: 1,
                minWidth: 0,
                height: "100%",
              }}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
                <path d="M12 8v4" />
                <path d="M12 16h.01" />
              </svg>
              {!headerCompactMode && <span>{translate("trust.resourcesNotLoaded")}</span>}
            </button>
          )}
          {showChat && !pageOpen && (
            <div className="app-topbar-actions" style={{ display: "flex", alignItems: "stretch", height: "100%" }}>
              {/* Branches opens from the More menu; this instance only hosts its dropdown. */}
              {!isChatWorkspaceActive && sessionHasBranches && (
                <BranchNavigator
                  tree={branchTree}
                  activeLeafId={branchActiveLeafId}
                  onLeafChange={handleBranchLeafChange}
                  locked={branchSwitchLocked}
                  inline
                  compact
                  containerRef={topBarRef}
                  open={activeTopPanel === "branches"}
                  onToggle={() => toggleTopPanel("branches")}
                  hasSession
                  hideInlineButton
                />
              )}
              {(() => {
                const hasMessages = Boolean(selectedSession && ((sessionStats?.userMessages ?? 0) > 0 || selectedSession.messageCount > 0));
                const nameDisabled = !selectedSession || selectedSession.transient || !hasMessages || autoNameStatus.kind === "naming";
                const isSuccess = autoNameStatus.kind === "success";
                const isError = autoNameStatus.kind === "error";
                const nameLabel = autoNameStatus.kind === "naming" ? translate("title.generating") : isSuccess ? translate("title.updated") : isError ? translate("title.failed") : translate("title.generate");
                const nameDescription = !hasMessages ? translate("appshell.afterFirstMessage") : isError ? autoNameStatus.message : translate("title.generateSession");
                const historyDisabled = !selectedSession || selectedSession.transient;
                const showBranches = !isChatWorkspaceActive;
                const openNativeMore = (anchor: Element) => {
                  return showNativeMenu([
                    ...(showBranches ? [{
                      label: translate("i18n.branches"),
                      disabled: !sessionHasBranches,
                      checked: activeTopPanel === "branches" ? true : undefined,
                      onSelect: () => toggleTopPanel("branches"),
                    }] : []),
                    { label: translate("history.full"), disabled: historyDisabled, onSelect: handleViewFullHistory },
                    { kind: "separator" as const },
                    { label: nameLabel, disabled: nameDisabled, onSelect: () => void handleAutoName() },
                    {
                      label: `${translate("system.prompt")}${systemPrompt === null ? "" : systemPrompt ? "" : ` (${translate("appshell.toolsDisabled")})`}`,
                      checked: activeTopPanel === "system" ? true : undefined,
                      onSelect: () => handleSystemInfoToggle("system"),
                    },
                    {
                      label: translate("user.firstPrompt"),
                      disabled: !selectedSession,
                      checked: activeTopPanel === "firstPrompt" ? true : undefined,
                      onSelect: () => toggleTopPanel("firstPrompt"),
                    },
                    {
                      label: translate("tools.label"),
                      checked: activeTopPanel === "tools" ? true : undefined,
                      onSelect: () => handleSystemInfoToggle("tools"),
                    },
                    { kind: "separator" },
                    {
                      label: `${translate("appshell.sessionStats")} — ${statsSummary}`,
                      disabled: !sessionPanelHasContent,
                      checked: activeTopPanel === "session" ? true : undefined,
                      onSelect: () => toggleTopPanel("session"),
                    },
                  ], menuPointBelow(anchor, "right"));
                };
                return (
                  <TopbarMoreMenu label={translate("appshell.moreActions")} nativeMenuEnabled={canUseNativeMenu()} onNativeMenu={openNativeMore} onBeforeOpen={() => setActiveTopPanel(null)} closeRef={topMoreCloseRef} openRef={topMoreOpenRef}>
                                            {showBranches && (
                                              <button
                                                className="app-topbar-more-item"
                                                type="button"
                                                role="menuitem"
                                                disabled={!sessionHasBranches}
                                                onClick={() => toggleTopPanel("branches")}
                                              >
                                                <span
                                                  className="app-topbar-more-icon"
                                                  style={{ color: activeTopPanel === "branches" ? "var(--accent)" : "var(--text-muted)" }}
                                                >
                                                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                                    <line x1="6" y1="3" x2="6" y2="15" />
                                                    <circle cx="18" cy="6" r="3" />
                                                    <circle cx="6" cy="18" r="3" />
                                                    <path d="M18 9a9 9 0 0 1-9 9" />
                                                  </svg>
                                                </span>
                                                <span className="app-topbar-more-copy">
                                                  <span>{translate("i18n.branches")}</span>
                                                  <small>{sessionHasBranches ? translate("appshell.branchesHint") : translate("i18n.noBranches")}</small>
                                                </span>
                                              </button>
                                            )}
                                            <button
                                              className="app-topbar-more-item"
                                              type="button"
                                              role="menuitem"
                                              disabled={historyDisabled}
                                              onClick={() => {
                                                topMoreCloseRef.current?.();
                                                handleViewFullHistory();
                                              }}
                                            >
                                              <span className="app-topbar-more-icon" style={{ color: historyDisabled ? "var(--text-dim)" : "var(--text-muted)" }}>
                                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                                  <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                                                  <path d="M3 3v5h5" />
                                                  <path d="M12 7v5l3 2" />
                                                </svg>
                                              </span>
                                              <span className="app-topbar-more-copy">
                                                <span>{translate("history.full")}</span>
                                                <small>{historyDisabled ? translate("history.unsaved") : translate("appshell.historyHint")}</small>
                                              </span>
                                            </button>
                                            <div className="app-topbar-more-separator" role="separator" />
                                            <button
                                              className="app-topbar-more-item app-topbar-more-title"
                                              type="button"
                                              role="menuitem"
                                              disabled={nameDisabled}
                                              onClick={() => {
                                                topMoreCloseRef.current?.();
                                                void handleAutoName();
                                              }}
                                            >
                                              <span
                                                className="app-topbar-more-icon"
                                                style={{
                                                  color: isError
                                                    ? "var(--danger)"
                                                    : isSuccess
                                                      ? "var(--accent)"
                                                      : nameDisabled
                                                        ? "var(--text-dim)"
                                                        : "var(--text-muted)",
                                                }}
                                              >
                                                {autoNameStatus.kind === "naming" ? (
                                                  <svg className="animate-spin" width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                                                    <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2" opacity="0.25" />
                                                    <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                                                  </svg>
                                                ) : isSuccess ? (
                                                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                                    <polyline points="20 6 9 17 4 12" />
                                                  </svg>
                                                ) : (
                                                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                                    <path d="m15 4 5 5L7 22l-5-5Z" />
                                                    <path d="m14 5 5 5" />
                                                    <path d="M6 4V2M5 3H3M19 19v3M17.5 20.5h3" />
                                                  </svg>
                                                )}
                                              </span>
                                              <span className="app-topbar-more-copy">
                                                <span>{nameLabel}</span>
                                                <small>{nameDescription}</small>
                                              </span>
                                            </button>
                                            <button
                                              className="app-topbar-more-item"
                                              type="button"
                                              role="menuitem"
                                              onClick={() => handleSystemInfoToggle("system")}
                                            >
                                              <span
                                                className="app-topbar-more-icon"
                                                style={{ color: systemPrompt !== null ? "var(--accent)" : "var(--text-muted)" }}
                                              >
                                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                                                  <polyline points="14 2 14 8 20 8" />
                                                  <line x1="8" y1="13" x2="16" y2="13" />
                                                  <line x1="8" y1="17" x2="13" y2="17" />
                                                </svg>
                                              </span>
                                              <span className="app-topbar-more-copy">
                                                <span>{translate("system.prompt")}</span>
                                                <small>{systemPrompt === null ? translate("appshell.systemLoads") : systemPrompt ? translate("appshell.viewInstructions") : translate("appshell.toolsDisabled")}</small>
                                              </span>
                                            </button>
                                            <button
                                              className="app-topbar-more-item"
                                              type="button"
                                              role="menuitem"
                                              onClick={() => toggleTopPanel("firstPrompt")}
                                            >
                                              <span
                                                className="app-topbar-more-icon"
                                                style={{ color: activeTopPanel === "firstPrompt" ? "var(--accent)" : "var(--text-muted)" }}
                                              >
                                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                                  <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                                                </svg>
                                              </span>
                                              <span className="app-topbar-more-copy">
                                                <span>{translate("user.firstPrompt")}</span>
                                                <small>{translate("user.firstPrompt.view")}</small>
                                              </span>
                                            </button>
                                            {/* No Agents row here, in this menu or in the native one: the
                                                header's project row carries the family's counts (`[head] ✓2 ⚠1 ↻3`)
                                                as the control that opens the Agents card, and it carries the live
                                                state. A menu row for the same panel was a second, state-blind
                                                target — a row that says "Sub-agent" next to a count that says
                                                "1 running". */}
                                            <button
                                              className="app-topbar-more-item"
                                              type="button"
                                              role="menuitem"
                                              onClick={() => handleSystemInfoToggle("tools")}
                                            >
                                              <span
                                                className="app-topbar-more-icon"
                                                style={{ color: activeTopPanel === "tools" ? "var(--accent)" : "var(--text-muted)" }}
                                              >
                                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                                  <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9z" />
                                                </svg>
                                              </span>
                                              <span className="app-topbar-more-copy">
                                                <span>{translate("tools.label")}</span>
                                                <small>{translate("tools.title")}</small>
                                              </span>
                                            </button>
                                            {(() => {
                                              const summary = statsSummary;
                                              return (
                                                <button
                                                  className="app-topbar-more-item"
                                                  type="button"
                                                  role="menuitem"
                                                  disabled={!sessionPanelHasContent}
                                                  onClick={() => toggleTopPanel("session")}
                                                >
                                                  <span
                                                    className="app-topbar-more-icon"
                                                    style={{ color: activeTopPanel === "session" ? "var(--accent)" : "var(--text-muted)" }}
                                                  >
                                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                                      <line x1="18" y1="20" x2="18" y2="10" />
                                                      <line x1="12" y1="20" x2="12" y2="4" />
                                                      <line x1="6" y1="20" x2="6" y2="14" />
                                                    </svg>
                                                  </span>
                                                  <span className="app-topbar-more-copy">
                                                    <span>{translate("appshell.sessionStats")}</span>
                                                    <small>{summary}</small>
                                                  </span>
                                                </button>
                                              );
                                            })()}
                  </TopbarMoreMenu>
                );
              })()}
            </div>
          )}
          {!isMobile && renderProjectTrustWarning(false)}
          {/*
           * The workspace toggle is one in-flow topbar control on every width, phone
           * included. The phone used to get a `position: fixed` toggle of its own,
           * parked in this band's square: `.app-topbar` is z-index 200 (its cards hang
           * over the conversation's floating controls) with an opaque background, while
           * that control sat at `--z-dropdown` (120) inside the topbar's 48px band, so
           * the reserved 52px lane was empty and the control was unclickable — measured:
           * `elementFromPoint` at its centre returned the topbar, on a phone, in the
           * corner the user is told to press.
           * In flow, the control is laid out by the band that shows it, so no stacking
           * context can hide it, and a CSS breakpoint can never disagree with a JS one
           * about which control exists.
           */}
          {renderMainFileToggle()}
          {/* Top panel dropdown — shared, only one active at a time */}
          {topPanelPop.mounted && shownTopPanel && topPanelPos && (
            <div
              className={`top-panel-card${topPanelPop.className}`}
              onMouseEnter={cancelFirstPromptHoverClose}
              onMouseLeave={handleTopPanelHoverLeave}
              style={{
              position: "fixed",
              top: topPanelPos.top,
              left: topPanelPos.left,
              width: topPanelPos.width,
              // A card keeps its own gutter at the bottom; a sheet fills the column.
              maxHeight: `calc(100dvh - ${topPanelPos.top}px${topPanelPos.floating ? ` - ${AGENT_PANEL_EDGE_GUTTER}px` : ""})`,
              // The same box, handed to the card as a number it can size itself by. The tasks
              // card is the one card that scrolls to that limit (its list, its detail page and
              // its log each scroll in their own layer), and a card of its own smaller cap made
              // a task monitor of three rows read like a tooltip.
              "--top-panel-max-height": `calc(100dvh - ${topPanelPos.top}px${topPanelPos.floating ? ` - ${AGENT_PANEL_EDGE_GUTTER}px` : ""})`,
              // The sheet scrolls in its own layer. A card does not: its list scrolls
              // inside the panel (AgentSessionPanel), and a scroll container here would
              // clip the shadow on the left, the right and the bottom.
              overflowY: topPanelPos.floating ? "visible" : "auto",
              zIndex: 500,
            } as React.CSSProperties}>
              {shownTopPanel === "agents" && activeSessionFamily && selectedSession && (
                <AgentSessionPanel
                  rootSession={activeSessionFamily.root}
                  subagents={activeSessionFamily.subagents}
                  selectedSessionId={selectedSession.id}
                  runningSessionIds={runningSessionIds}
                  onSelectSession={handleSelectSession}
                  openSideTabIds={new Set(rightPanelOpen ? visibleSideTabs.map((tab) => tab.sessionId) : [])}
                  onToggleSideTab={handleToggleSideTab}
                  onNewSideChat={isChatWorkspaceActive ? undefined : handleNewSideChat}
                  onDeleteSideChat={handleDeleteSideChat}
                />
              )}
              {shownTopPanel === "tasks" && (
                <BackgroundTasksPanel
                  sessionId={selectedSession?.id ?? null}
                  open={activeTopPanel === "tasks"}
                  onClose={() => setActiveTopPanel(null)}
                  translate={translate}
                />
              )}
              {shownTopPanel === "system" && (
                <SystemPromptPanel
                  loading={systemInfoLoading}
                  prompt={systemPrompt}
                  translate={translate}
                />
              )}
              {shownTopPanel === "firstPrompt" && (
                <UserFirstPromptPanel
                  prompt={firstPromptFull ?? selectedSession?.firstMessage ?? null}
                  translate={translate}
                />
              )}
              {shownTopPanel === "tools" && (
                <ToolDefinitionsPanel
                  loading={systemInfoLoading}
                  tools={systemTools}
                  translate={translate}
                />
              )}
              {shownTopPanel === "session" && (
                <div
                  className="session-info-popover app-menu"
                  role="dialog"
                  aria-label={translate("appshell.sessionStats")}
                >
                  {/* The card's head says what it is and carries the live summary the
                      More menu's row shows, so the panel opens on a sentence, not a wall
                      of numbers. */}
                  <div className="session-stats-head">
                    <strong className="session-stats-title">{translate("appshell.sessionStats")}</strong>
                    <span className="session-stats-summary">{statsSummary}</span>
                  </div>
                  {/* What the session's extensions report (`ctx.ui.setStatus`): the line
                      the composer's strip used to carry, as a section of this card. */}
                  {extensionStatusLines.length > 0 && (
                    <div className="session-stats-extensions">
                      <div className="session-stats-section-title">{translate("session.extensions")}</div>
                      <ExtensionStatusList statuses={extensionStatuses} />
                    </div>
                  )}
                  {sessionStats ? (() => {
                    const formatDuration = (ms: number) => {
                      if (ms <= 0) return "0s";
                      const totalSec = Math.floor(ms / 1000);
                      const h = Math.floor(totalSec / 3600);
                      const m = Math.floor((totalSec % 3600) / 60);
                      const s = totalSec % 60;
                      if (h > 0) return `${h}h ${m}m`;
                      if (m > 0) return `${m}m ${s}s`;
                      return `${s}s`;
                    };
                    const totalActiveMs = sessionStats.totalActiveMs ?? 0;
                    const ws = isChatWorkspaceActive ? null : selectedSession;
                    // A fork links back to its origin while that session still exists.
                    const forkOriginId = ws?.relation?.kind === "fork" ? ws.relation.originSessionId : undefined;
                    const forkParent = forkOriginId ? sessionCatalog.find((s) => s.id === forkOriginId) : undefined;
                    const sessionRows: { label: string; value: string; copyField: SessionCopyField | null; onOpen?: () => void }[] = [
                       ...(forkParent ? [{ label: translate("session.forkedFrom"), value: sessionTitle(forkParent), copyField: null, onOpen: () => handleSelectSession(forkParent) }] : []),
                       ...(sessionStats.sessionName ? [{ label: translate("session.name"), value: sessionStats.sessionName, copyField: null }] : []),
                       { label: translate("session.file"), value: sessionStats.sessionFile ?? translate("session.inMemory"), copyField: "file" as const },
                       { label: translate("session.id"), value: sessionStats.sessionId, copyField: "id" as const },
                       ...(totalActiveMs > 0 ? [{ label: translate("session.totalActive"), value: formatDuration(totalActiveMs), copyField: null }] : []),
                    ];
                    const projectRows = [
                      ...(ws ? [{ label: translate("session.projectDir"), value: ws.projectRoot ?? ws.cwd, copyField: "projectDir" as const }] : []),
                      ...(ws?.branch ? [{ label: translate("session.gitBranch"), value: ws.branch, copyField: "gitBranch" as const }] : []),
                      ...(ws?.isWorktree ? [{ label: translate("session.gitWorktree"), value: ws.cwd, copyField: "gitWorktree" as const }] : []),
                    ];
                    const messageRows = [
                       [translate("session.user"), sessionStats.userMessages.toLocaleString(locale)],
                       [translate("session.assistant"), sessionStats.assistantMessages.toLocaleString(locale)],
                       [translate("session.toolCalls"), sessionStats.toolCalls.toLocaleString(locale)],
                       [translate("session.toolResults"), sessionStats.toolResults.toLocaleString(locale)],
                       [translate("session.total"), sessionStats.totalMessages.toLocaleString(locale)],
                    ];
                    const tokenRows = [
                       [translate("session.input"), sessionStats.tokens.input.toLocaleString(locale)],
                       [translate("session.output"), sessionStats.tokens.output.toLocaleString(locale)],
                       ...(sessionStats.tokens.cacheRead > 0 ? [[translate("session.cacheRead"), sessionStats.tokens.cacheRead.toLocaleString(locale)]] : []),
                       ...(sessionStats.tokens.cacheWrite > 0 ? [[translate("session.cacheWrite"), sessionStats.tokens.cacheWrite.toLocaleString(locale)]] : []),
                       [translate("session.total"), sessionStats.tokens.total.toLocaleString(locale)],
                    ];
                    const ctx = contextUsage ?? sessionStats.contextUsage;
                    const formatCompact = (n: number) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(0)}k` : String(n);
                    const extraTokenRows = [
                       ...(sessionStats.cost > 0 ? [[translate("session.cost"), `$${sessionStats.cost.toFixed(4)}`]] : []),
                       ...(ctx?.contextWindow ? [[translate("session.context"), `${ctx.percent !== null ? `${ctx.percent.toFixed(1)}%` : "?"} / ${formatCompact(ctx.contextWindow)}`]] : []),
                       // Cache hit rate = cache reads / (input + cache writes + cache reads) — the denominator covers all input-class tokens.
                       ...(sessionStats.tokens.cacheRead + sessionStats.tokens.cacheWrite > 0 && sessionStats.tokens.cacheRead + sessionStats.tokens.cacheWrite + sessionStats.tokens.input > 0
                         ? [[translate("session.cacheHitRate"), `${(sessionStats.tokens.cacheRead / (sessionStats.tokens.cacheRead + sessionStats.tokens.cacheWrite + sessionStats.tokens.input) * 100).toFixed(1)}%`]]
                         : []),
                    ];
                    const section = (
                      title: string,
                      sectionRows: string[][],
                      valueAlign: "left" | "right" = "left",
                      compact = false,
                    ) => (
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: "var(--fs-micro)", fontWeight: "var(--fw-bold)", color: "var(--text)", marginBottom: 6 }}>{title}</div>
                        <div style={{
                          display: "grid",
                          // A phone stacks a row: the label on its own line, the value
                          // (a path, a model id) under it, with room to wrap. Side by side,
                          // the label's column ate the width a long value needed.
                          gridTemplateColumns: compact
                            ? "max-content max-content"
                            : isMobile ? "minmax(0, 1fr)" : "auto minmax(0, 1fr)",
                          columnGap: compact ? 14 : 12,
                          rowGap: compact ? 4 : isMobile ? 2 : 4,
                          justifyContent: compact ? "start" : undefined,
                        }}>
                            {sectionRows.map(([label, value]) => (
                              <div key={`${title}:${label}`} style={{ display: "contents" }}>
                                <div style={{
                                  color: "var(--text-dim)",
                                  // A cost row's label is a whole model id
                                  // (`splash/ukisai/Swift-1.5-Qwen3.8-Flash-Next-GSQ-RCO-GGUF:IQ3_S(Splash)`).
                                  // Held on one line it is the widest thing in the card, and a grid
                                  // track cannot go below what it holds: on a phone the card scrolled
                                  // sideways and the tail of the id was off the screen. The compact
                                  // numeric columns label tokens and messages in a few words, so they
                                  // stay tight.
                                  whiteSpace: compact ? "nowrap" : "normal",
                                  minWidth: 0,
                                  overflowWrap: compact ? "normal" : "anywhere",
                                  wordBreak: compact ? "normal" : "break-word",
                                }}>{label}</div>
                                <div style={{
                                  color: "var(--text-muted)",
                                  minWidth: 0,
                                  overflowWrap: compact ? "normal" : "anywhere",
                                  textAlign: valueAlign,
                                  whiteSpace: valueAlign === "right" ? "nowrap" : "normal",
                                }}>{value}</div>
                              </div>
                            ))}
                          </div>
                        </div>
                      );
                    const copyTitleKey: Record<SessionCopyField, string> = {
                      file: "session.copyFile",
                      id: "session.copyId",
                      projectDir: "session.copyProjectDir",
                      gitBranch: "session.copyGitBranch",
                      gitWorktree: "session.copyGitWorktree",
                    };
                    const copyButton = (field: SessionCopyField, value: string) => {
                      const copied = copiedSessionField === field;
                      return (
                        <button
                          type="button"
                          title={copied ? translate("session.copied") : translate(copyTitleKey[field])}
                          onClick={() => handleCopySessionField(field, value)}
                          style={{
                            alignSelf: "start",
                            display: "inline-flex",
                            alignItems: "center",
                            justifyContent: "center",
                            width: 22,
                            height: 22,
                            marginTop: -2,
                            color: copied ? "var(--accent)" : "var(--text-dim)",
                            flex: "0 0 auto",
                          }}
                          className="session-field-copy"
                        >
                          {copied ? (
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <polyline points="20 6 9 17 4 12" />
                            </svg>
                          ) : (
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                            </svg>
                          )}
                        </button>
                      );
                    };
                    const costBreakdownRows = shouldShowUsageBreakdown(sessionStats.costBreakdown, sessionStats.selectedModelKey)
                      ? (sessionStats.costBreakdown ?? []).map((entry) => [
                          entry.key === UNATTRIBUTED_USAGE_KEY ? translate("session.unattributedUsage") : entry.key,
                          `$${entry.cost.toFixed(4)} · ${formatCompact(entry.tokens)}`,
                        ])
                      : [];
                    const cacheWarmingInfo = panelCacheWarming ?? sessionStats.cacheWarming;
                    const cacheWarmingSectionRows = cacheWarmingInfo ? cacheWarmingRows(cacheWarmingInfo, translate) : [];
                    // A field row is label + value + the copy button that belongs to that
                    // value, in one cell: the card fills the conversation column, and a
                    // stretched value track would push the button to the far edge, far from
                    // the path it copies.
                    const fieldSection = (title: string, rows: { label: string; value: string; copyField: SessionCopyField | null; onOpen?: () => void }[]) => (
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: "var(--fs-micro)", fontWeight: "var(--fw-bold)", color: "var(--text)", marginBottom: 6 }}>{title}</div>
                        <div style={{
                          display: "grid",
                          // A phone reads one thing per line: `Session File` on its own
                          // line, the whole path under it. In two columns the label's track
                          // took the width the path needed and the tail fell off the screen.
                          gridTemplateColumns: isMobile ? "minmax(0, 1fr)" : "auto minmax(0, 1fr)",
                          columnGap: 12,
                          rowGap: isMobile ? 2 : 8,
                          alignItems: "start",
                        }}>
                          {rows.map((row) => (
                            <div key={`${title}:${row.label}`} style={{ display: "contents" }}>
                              <div style={{
                                color: "var(--text-dim)",
                                whiteSpace: "nowrap",
                                marginBottom: isMobile ? 1 : 0,
                              }}>{row.label}</div>
                              <div style={{ display: "flex", gap: 8, alignItems: "flex-start", minWidth: 0 }}>
                                {row.onOpen ? (
                                  <button type="button" className="session-info-link" onClick={row.onOpen}>
                                    {row.value}
                                  </button>
                                ) : (
                                  <span style={{
                                    color: "var(--text-muted)",
                                    minWidth: 0,
                                    overflowWrap: "anywhere",
                                    wordBreak: "break-word",
                                    whiteSpace: "normal",
                                  }}>{row.value}</span>
                                )}
                                {row.copyField ? copyButton(row.copyField, row.value) : null}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    );
                    const sessionInfoSection = fieldSection(translate("session.infoSection"), sessionRows);
                    const projectInfoSection = projectRows.length > 0
                      ? fieldSection(translate("session.projectSection"), projectRows)
                      : null;

                    return (
                      <div className="session-stats-body app-menu-list" style={{
                        display: "grid",
                        padding: "10px 12px 14px",
                        // The card fills the conversation column. The numbers columns
                        // size to their content and hug the card's right edge, so every
                        // label keeps its value in sight; the slack of a wide conversation
                        // goes to the first column, which carries the long paths. Their
                        // floors are what still reads — below SESSION_STATS_STACK_WIDTH
                        // the whole card stacks into one column.
                        gridTemplateColumns: isMobile || topPanelPos.width < SESSION_STATS_STACK_WIDTH
                          // A stacked card is one column, and `1fr` alone is
                          // `minmax(auto, 1fr)`: the floor is the content's min-content,
                          // so one long model id pushes the track past the phone and the
                          // card grows a horizontal scrollbar. The floor is 0 by design.
                          ? "minmax(0, 1fr)"
                          : "minmax(280px, 1fr) minmax(150px, max-content) minmax(190px, max-content)",
                        gap: isMobile ? 16 : 24,
                        fontSize: "var(--fs-caption)",
                        lineHeight: 1.5,
                        fontFamily: "var(--font-mono)",
                      }}>
                        <div style={{ display: "flex", flexDirection: "column", gap: isMobile ? 16 : 20, minWidth: 0 }}>
                          {sessionInfoSection}
                          {projectInfoSection}
                          {costBreakdownRows.length > 0 && section(translate("session.costByModel"), costBreakdownRows)}
                          {cacheWarmingSectionRows.length > 0 && section(translate("session.cacheWarming"), cacheWarmingSectionRows)}
                        </div>
                         {section(translate("session.messages"), messageRows)}
                         {section(translate("session.tokens"), [...tokenRows, ...extraTokenRows], "right", true)}
                      </div>
                    );
                  })() : (
                    <div className="session-stats-body app-menu-list" style={{ padding: "10px 12px 14px", fontSize: "var(--fs-caption)", color: "var(--text-muted)", fontStyle: "italic" }}>
                       {translate("session.load")}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Windows/Linux controls stay in the chat topbar while the floating
              panel is a separate card; the topbar still owns the visible edge. */}
          {(!rightPanelOpen || isMobile) && <WindowControls />}
        </div>
        <div style={{ display: "flex", flex: 1, minHeight: 0, overflow: "hidden" }}>
      {/* Center: chat */}
      <div inert={rightPanelFullWidth} style={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden", minWidth: 0, position: "relative" }}>
        {isMobile && renderProjectTrustWarning(true)}

        {/* Chat content */}
        <div inert={pageOpen} aria-hidden={pageOpen || undefined} style={{ flex: 1, overflow: "hidden", position: "relative" }}>
          {showChat ? (
            <ChatWindow
              key={sessionKey}
              session={selectedSession}
              workspaceKind={activeWorkspaceKind}
              searchTarget={searchTarget?.sessionId === selectedSession?.id ? searchTarget : null}
              onSearchTargetHandled={handleSearchTargetHandled}
              initialScrollPosition={selectedSession ? sessionScrollPositionsRef.current.get(selectedSession.id) ?? null : null}
              onScrollPositionChange={handleSessionScrollPositionChange}
              sessionRunning={Boolean(selectedSession
                && (runningSessionIds.has(selectedSession.id) || sendNowRunningId === selectedSession.id))}
              runningSubagentIds={runningSubagentIds}
              evaluatorRunning={evaluatorRunning}
              backgroundTasksRunning={bgTasksRunning.runningIn(selectedSessionId)}
              newSessionCwd={effectiveNewSessionCwd}
              newSessionDraftKey={newSessionDraftKey}
              onAgentEnd={handleAgentEnd}
              onSendNowRunningChange={setSendNowRunningId}
              onOpenGitCommits={handleOpenGitCommits}
              onAttentionNeeded={handleAttentionNeeded}
              onSessionCreated={handleSessionCreated}
              onSessionForked={handleSessionForked}
              modelsRefreshKey={modelsRefreshKey}
              workspaceUnavailable={unavailableWorkspace}
              onRecheckWorkspace={recheckWorkspace}
              chatInputRef={chatInputRef}
              conversationNavigatorEnabled={!rightPanelOpen}
              onBranchDataChange={isChatWorkspaceActive ? undefined : handleBranchDataChange}
              onSystemPromptChange={handleSystemPromptChange}
              onSystemToolsChange={handleSystemToolsChange}
              onSystemInfoLoaderChange={handleSystemInfoLoaderChange}
              onSessionStatsChange={handleSessionStatsChange}
              onSessionStatsPanelOpen={openSessionStatsPanel}
              onOpenBackgroundTasks={openBackgroundTasksPanel}
              onOpenSettings={openSettingsSection}
              onContextUsageChange={handleContextUsageChange}
              onExtensionStatusesChange={handleExtensionStatusesChange}
              onLastPromptChange={handleLastPromptChange}
              onSelectProject={desktopMode && !isChatWorkspaceActive
                ? handleComposerProjectSelect
                : undefined}
              projectOptions={selectedSession || isChatWorkspaceActive ? NO_PROJECT_OPTIONS : composerProjectOptions}
              onProjectChange={selectedSession || isChatWorkspaceActive ? undefined : handleProjectChangeFromComposer}
              onBranchChipCwd={!isChatWorkspaceActive && !selectedSession && !pageOpen ? newSessionCwd ?? activeCwd : null}
              composerProjectRoot={composerProjectIdentity.projectRoot}
              composerProjectIsWorktree={composerProjectIdentity.isWorktree}
              onBranchSwitched={handleComposerBranchSwitched}
              onComposerWorktreeCreated={handleComposerWorktreeCreated}
              onComposerWorktreeSelected={handleComposerWorktreeSelected}
              onComposerWorktreeRemoved={handleComposerWorktreeRemoved}
              onOpenModelsConfig={openModelsSettings}
              onOpenFile={handleOpenLinkedFile}
              onOpenFileDiff={handleOpenSessionFileDiff}
              onOpenSession={handleOpenSession}
              onSideSession={isChatWorkspaceActive ? undefined : handleSideSession}
              quoteSelectionEnabled={quoteSelectionEnabled}
              initialPrompt={pendingQuotePrompt?.sessionId === selectedSession?.id
                ? pendingQuotePrompt?.text
                : selectedSession === null && pendingAutoPrompt?.cwd === effectiveNewSessionCwd
                  ? pendingAutoPrompt?.text
                  : undefined}
              onInitialPromptConsumed={consumeInitialPrompt}
              soundEnabled={soundEnabled}
              playDoneSound={playDoneSound}
              unlockAudio={unlockAudio}
            />
          ) : initialCwdStatus === "validating" ? (
            <div
              role="status"
              style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, padding: 24, color: "var(--text-muted)", textAlign: "center" }}
            >
              <div style={{ fontSize: 14, color: "var(--text)" }}>{translate("workspace.opening")}</div>
            </div>
          ) : initialCwdStatus === "error" ? (
            <div
              role="alert"
              style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, padding: 24, color: "var(--text-muted)", textAlign: "center" }}
            >
              <div style={{ fontSize: 14, color: "var(--danger)" }}>{translate("workspace.unable")}</div>
              {showInitialRequestedCwd && (
                <div style={{ maxWidth: "min(720px, 100%)", overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: "var(--fs-caption)" }}>
                  {initialNavigation.requestedCwd}
                </div>
              )}
              <div style={{ maxWidth: 720, fontSize: "var(--fs-caption)" }}>{initialCwdError}</div>
            </div>
          ) : showPlaceholder ? (
            visibleProjectCwd ? (
              <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-muted)", fontSize: "var(--fs-title)" }}>
                 {translate("workspace.selectSession")}
              </div>
            ) : (
              <div style={{ position: "absolute", top: 12, left: 12, display: "flex", alignItems: "flex-start", gap: 8, userSelect: "none", pointerEvents: "none" }}>
                <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.7, flexShrink: 0 }}>
                  <line x1="20" y1="12" x2="4" y2="12" /><polyline points="10 6 4 12 10 18" />
                </svg>
                <div>
                   <div style={{ fontSize: 18, fontWeight: "var(--fw-semibold)", color: "var(--text)", marginBottom: 8 }}>{translate("workspace.getStarted")}</div>
                  <div style={{ fontSize: "var(--fs-caption)", color: "var(--text-muted)", lineHeight: 1.8 }}>
                    <span style={{ color: "var(--text-dim)", marginRight: 6 }}>1.</span>{translate("workspace.selectProject")}<br />
                    <span style={{ color: "var(--text-dim)", marginRight: 6 }}>2.</span>{translate("workspace.addModels")}
                  </div>
                </div>
              </div>
            )
          ) : null}
        </div>

        {tasksOpen && (
          <TasksView
            sessions={sessionCatalog}
            runningSessionIds={runningSessionIds}
            onOpenSession={(sessionId, entryId) => void handleOpenSession(sessionId, entryId)}
            onOpenScheduledTask={handleOpenScheduledTask}
            mode={tasksMode}
          />
        )}
        {scheduledOpen && (
          <ScheduledView
            mode={scheduledMode}
            onModeChange={setScheduledMode}
            projectRoots={availableProjectRoots}
            defaultCwd={isChatWorkspaceActive ? null : selectedSession?.cwd ?? newSessionCwd ?? activeCwd}
            onBrowseFolder={desktopMode ? handleBrowseScheduledFolder : undefined}
            onOpenSession={async (sessionId) => {
              // handleOpenSession only logs a failure; this page has to tell the user.
              const known = sessionCatalog.some((s) => s.id === sessionId && !s.transient);
              if (!known) {
                const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { cache: "no-store" }).catch(() => null);
                if (!response?.ok) return false;
              }
              await handleOpenSession(sessionId);
              return true;
            }}
          />
        )}
        {artifactsOpen && (
          <ArtifactsView
            runningCount={runningSessionIds.size}
            onOpenInConversation={async (sessionId, entryId) => {
              const known = sessionCatalog.some((s) => s.id === sessionId && !s.transient);
              if (!known) {
                const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { cache: "no-store" }).catch(() => null);
                if (!response?.ok) return false;
              }
              await handleOpenSession(sessionId, entryId);
              return true;
            }}
            onContinueInNewChat={handleContinueArtifact}
          />
        )}
        {resourcesOpen && <ResourceDashboard />}
      </div>
        </div>
      </div>

      {/*
        The panel's way in is the topbar's own control (see `renderMainFileToggle`),
        on a phone as on a desktop, on every page. The strip's `×`
        (`right-panel-close-button`) stays the way out whenever the panel covers the
        topbar: full width on a desktop, and on a phone the panel overlay always
        covers it.
      */}

      <div
        aria-hidden="true"
        className={`right-panel-overlay-backdrop${rightPanelOpen ? " is-open" : ""}`}
        onClick={handleRightPanelClose}
      />
      {shortcutHelpOpen && createPortal(
        <div
          className="shortcut-help-backdrop"
          onClick={toggleShortcutHelp}
        >
          <div
            className="shortcut-help-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={translate("shortcutHelp.title")}
            tabIndex={-1}
            ref={shortcutHelpDialogRef}
            onClick={(event) => event.stopPropagation()}
          >
            <header className="shortcut-help-header">
              <strong>{translate("shortcutHelp.title")}</strong>
              <button
                type="button"
                className="file-workbench-icon-button"
                onClick={toggleShortcutHelp}
                aria-label={translate("i18n.close")}
                title={translate("i18n.close")}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </header>
            <dl className="shortcut-help-list">
              <div><dt><kbd>Esc</kbd></dt><dd>{translate("shortcutHelp.stop")}</dd></div>
              <div><dt><kbd>⌘/Ctrl+N</kbd></dt><dd>{translate("shortcutHelp.newSession")}</dd></div>
              <div><dt><kbd>⌘/Ctrl+,</kbd></dt><dd>{translate("shortcutHelp.settings")}</dd></div>
              <div><dt><kbd>⌘/Ctrl+/</kbd></dt><dd>{translate("shortcutHelp.help")}</dd></div>
              <div><dt><kbd>⌘/Ctrl+\</kbd></dt><dd>{translate("shortcutHelp.hideWorkspace")}</dd></div>
              <div><dt><kbd>⌘/Ctrl+B</kbd></dt><dd>{translate("shortcutHelp.toggleSidebar")}</dd></div>
              <div><dt><kbd>⌘/Ctrl+L</kbd></dt><dd>{translate("shortcutHelp.focusComposer")}</dd></div>
              <div><dt><kbd>⌥/Alt+⇧+F</kbd></dt><dd>{translate("shortcutHelp.workspaceSearch")}</dd></div>
              <div><dt><kbd>⌘/Ctrl+Enter</kbd></dt><dd>{translate("shortcutHelp.send")}</dd></div>
              <div><dt><kbd>↑</kbd></dt><dd>{translate("shortcutHelp.inputHistory")}</dd></div>
              <div><dt><kbd>Tab / →</kbd></dt><dd>{translate("shortcutHelp.acceptCompletion")}</dd></div>
            </dl>
          </div>
        </div>,
        document.body,
      )}
      {rightPanelOpen && (
        <div
          {...rightPanelResizer.separatorProps}
          inert={rightPanelFullWidth}
          aria-controls="file-panel"
          className={`panel-resize-handle right-panel-resize-handle${rightPanelResizer.isResizing ? " is-resizing" : ""}`}
          data-resize-handle="right-panel"
          title={`${translate("layout.resizeFilePanel")}: ${translate("layout.resizeHint")} · ${translate("files.closePanelHint")}`}
        />
      )}

      {/* Right panel: local files, browser, or diff — width animated via CSS */}
      <div
        ref={rightPanelResizer.panelRef}
        id="file-panel"
        className={`right-panel-container${rightPanelOpen ? " right-panel-open" : " right-panel-closed"}${rightPanelFullWidth || rightPanelViewportFull ? " right-panel-full-width" : ""}${rightPanelResizer.isResizing ? " right-panel-resizing" : ""}`}
        // Closed, the panel is 0px wide or slid off-screen; keep it out of the
        // Tab order and the accessibility tree like the sidebar.
        inert={!rightPanelOpen}
        style={{
          "--right-panel-width": `${rightPanelResizer.width}px`,
          display: "flex",
          flexDirection: "column",
          borderLeft: "var(--hairline) solid var(--separator)",
          background: "var(--bg)",
        } as React.CSSProperties}
      >
        {/* The panel is intentionally focused on local files. */}
        {/*
          <button
            type="button"
            role="tab"
            aria-selected={contextPanelTab === "files"}
            className={`context-panel-mode-tab${contextPanelTab === "files" ? " is-active" : ""}`}
            onClick={() => setContextPanelTab("files")}
            title={translate("contextPanel.tabFiles")}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
            </svg>
            <span>{translate("contextPanel.tabFiles")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={contextPanelTab === "browser"}
            className={`context-panel-mode-tab${contextPanelTab === "browser" ? " is-active" : ""}`}
            onClick={() => setContextPanelTab("browser")}
            title={translate("contextPanel.tabBrowser")}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="9" />
              <path d="M3 12h18M12 3c2.2 2.4 3.3 5.4 3.3 9s-1.1 6.6-3.3 9c-2.2-2.4-3.3-5.4-3.3-9S9.8 5.4 12 3Z" />
            </svg>
            <span>{translate("contextPanel.tabBrowser")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={contextPanelTab === "diff"}
            className={`context-panel-mode-tab${contextPanelTab === "diff" ? " is-active" : ""}`}
            onClick={() => setContextPanelTab("diff")}
            title={translate("contextPanel.tabDiff")}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="6" r="2.5" />
              <circle cx="12" cy="18" r="2.5" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
            <span>{translate("contextPanel.tabDiff")}</span>
          </button>
        */}
        <div
          className={`right-panel-tab-strip${macLightsOverPanel ? " right-panel-tab-strip--mac-inset" : ""}`}
          // The card reaches the window top, so its header row moves the window.
          {...desktopChrome.dragRegionProps}
          {...windowDrag}
        >
          <div className="file-tab-bar-slot">
            {panelIsSplit ? (
              // Split: each column wears its own strip in its own column, so the
              // header row carries the panel's controls and the way back to one editor.
              <div className="right-panel-split-label">{translate("editorGroup.splitTitle")}</div>
            ) : (
              <TabBar
                tabs={panelTabs}
                activeTabId={stripActiveTabId(activeFileTabId)}
                onSelectTab={handleSelectPanelTab}
                onCloseTab={handleClosePanelTab}
                openMenuItems={tabOpenMenuItems}
                onReorderTab={(source, target, after) => setPanelTabOrder(movePanelTab(panelTabs.map((tab) => tab.id), source, target, after, pinnedPanelTabIds))}
                buildTabMenu={buildTabMenu}
                tabMenuLabel={translate("tabMenu.title")}
              />
            )}
          </div>
          {panelIsSplit && (
            <button
              type="button"
              className="file-workbench-icon-button"
              onClick={handleCloseSplit}
              title={translate("editorGroup.closeSplit")}
              aria-label={translate("editorGroup.closeSplit")}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          )}
          {!isChatWorkspaceActive && (
            <button
              type="button"
              className={`file-workbench-icon-button${panelIsSplit ? " is-active" : ""}`}
              onClick={() => (panelIsSplit ? handleCloseSplit() : handleSplitEditor())}
              title={translate(panelIsSplit ? "editorGroup.closeSplit" : "editorGroup.splitRight")}
              aria-label={translate(panelIsSplit ? "editorGroup.closeSplit" : "editorGroup.splitRight")}
              aria-pressed={panelIsSplit}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="3.25" y="4.5" width="17.5" height="15" rx="2" />
                <path d="M12 4.5v15" />
              </svg>
            </button>
          )}
          {/* No search icon in this row. The strip is where the panel's views open, and
              the file list's header already carries the search that belongs to the tree,
              so this was a third way in to the same box — and the row was the narrowest
              place in the panel for one more chip. */}
          {panelFolder && (
            <button
              type="button"
              className={`file-workbench-icon-button file-tree-toggle${fileTreeShown ? " is-active" : ""}`}
              onClick={handleFileTreeToggle}
              title={translate(fileTreeShown ? "contextPanel.hideFileList" : "contextPanel.showFileList")}
              aria-label={translate(fileTreeShown ? "contextPanel.hideFileList" : "contextPanel.showFileList")}
              aria-pressed={fileTreeShown}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="4.25" cy="5.25" r="1.35" fill="currentColor" stroke="none" /><path d="M7.75 5.25H21" />
                <circle cx="4.25" cy="12" r="1.35" fill="currentColor" stroke="none" /><path d="M7.75 12H21" />
                <circle cx="4.25" cy="18.75" r="1.35" fill="currentColor" stroke="none" /><path d="M7.75 18.75H21" />
              </svg>
            </button>
          )}
          {panelFolder && (
            // The Git view's way in: the strip's button, in the row of the panel's
            // views and straight after the file list's toggle. It wears no number — the
            // working tree's count lives in the tooltip and in the view itself, and a
            // mark over the glyph read as news the reader had to clear. Pressing it is
            // the view's own on/off.
            <button
              type="button"
              className={`file-workbench-icon-button git-panel-toggle${gitPanelOpen ? " is-active" : ""}`}
              onClick={handleGitPanelToggle}
              title={gitPanelTitle}
              aria-label={gitPanelTitle}
              aria-pressed={gitPanelOpen}
              aria-controls="git-panel"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="6" cy="5" r="2.25" />
                <circle cx="6" cy="19" r="2.25" />
                <circle cx="18" cy="9" r="2.25" />
                <path d="M6 7.25v9.5" />
                <path d="M18 11.25c0 3.5-3 4.75-6 5.25" />
              </svg>
            </button>
          )}
          {/* The right bar's one expand control: this row. The Git view's header has
              no copy of it, so the panel has one width switch and not two. */}
          <button
            type="button"
            className="file-panel-expand-button"
            onClick={handleRightPanelExpandToggle}
            aria-controls="file-panel"
            aria-pressed={rightPanelExpandedVisual}
            title={translate(isMobile
              ? (rightPanelExpandedVisual ? "files.shrinkPanel" : "files.expandViewport")
              : (rightPanelExpandedVisual ? "files.restorePanelWidth" : "files.expandPanel"))}
            aria-label={translate(isMobile
              ? (rightPanelExpandedVisual ? "files.shrinkPanel" : "files.expandViewport")
              : (rightPanelExpandedVisual ? "files.restorePanelWidth" : "files.expandPanel"))}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d={rightPanelExpandedVisual
                ? "M4 9V4h5M20 15v5h-5M4 15v5h5M20 9V4h-5"
                : "M15 4h5v5M9 20H4v-5M20 15v5h-5M4 9V4h5"} />
            </svg>
          </button>
          {/* The panel's own way out. The topbar toggle is covered whenever the
              panel spans the chat column (full width, and always on mobile). */}
          <button
            type="button"
            className="file-workbench-icon-button right-panel-close-button"
            onClick={handleRightPanelClose}
            aria-controls="file-panel"
            aria-expanded={rightPanelOpen}
            aria-keyshortcuts="Meta+\\ Control+\\"
          title={translate("workspace.hidePanelHint")}
          aria-label={translate("workspace.hidePanel")}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
          {rightPanelOpen && !isMobile && <WindowControls />}
        </div>

        {/* Only the active viewer is mounted. Lightweight per-tab state is restored on activation. */}
        <div ref={panelBodyRef} className="right-panel-body" style={{ flex: 1, minHeight: 0, display: "flex", overflow: "hidden", paddingBottom: "env(safe-area-inset-bottom)" }}>
        <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}>
          {/* The Git view is kept mounted: opening it is a look at the repository it
              already read, not a fresh read from disk. It hides when the whole right
              sidebar closes as well as when its own tab is off, and while hidden it
              reads nothing — its queries, its repository list and its watcher stream are
              quiet (the `active` prop, `GitPanelActiveContext`). The one thing that
              restarts it is the repository, and `gitFolder` is the **Git view's own**
              folder: a session, a project, and the file list's `Open Project/Folder`
              never hand it a new one — only the view's own switcher does, and the key
              remounts it there. The panel's refresh buttons and the git event stream are
              what move its data while the repository stays. */}
          {gitFolder ? (
            <div className="git-panel-keepalive" hidden={!rightPanelOpen || !gitPanelOpen}>
              <GitPanel
                key={gitFolder}
                cwd={gitFolder}
                initialTab={gitPanelTab}
                onTabChange={setGitPanelTab}
                active={rightPanelOpen && gitPanelOpen}
                workerRunning={gitPanelWorkerRunning}
                projects={appProjectList.length ? appProjectList : undefined}
                onSwitchRepository={handleGitPanelSwitchRepository}
                fileListCwd={panelFolder}
                onOpenFile={handleGitPanelOpenFile}
                onOpenFileGitDiff={handleGitPanelOpenFileDiff}
                fileHistoryPath={gitFileRequest?.kind === "history" ? gitFileRequest.path : null}
                onGitFileRequestDone={() => setGitFileRequest(null)}
                gitLogRequest={gitLogRequest}
                onChangesCountChange={setGitViewChangesCount}
                onRepositoryChanged={handleGitRepositoryChanged}
                onAiMerge={handleAiMerge}
                onAiRebase={handleAiRebase}
              />
            </div>
          ) : null}
          {/*
            The panel edits in one column, or in two side by side
            (`lib/editor-groups.ts`). Each column is a tab strip and a body, each
            with its own active tab, and the split is the whole point: two documents
            read at once. The Git view is not in a column — it is the panel talking
            about a repository rather than about a file. A shell **is** in a column:
            its tab is in one column and one only, so the column mounts it, and a
            split puts a shell beside a document the same way it puts two documents
            side by side.
          */}
          <div
            ref={editorGroupsRef}
            className="editor-groups"
            data-split={panelIsSplit ? "true" : "false"}
            hidden={gitPanelOpen}
          >
            {editorLayout.groups.map((group, index) => (
              <Fragment key={group.id}>
                {index > 0 && (
                  <div
                    className="editor-group-resizer"
                    role="separator"
                    aria-orientation="vertical"
                    aria-label={translate("editorGroup.resize")}
                    title={translate("editorGroup.resize")}
                    onPointerDown={(event: ReactPointerEvent<HTMLDivElement>) => {
                      groupDragRef.current = true;
                      event.currentTarget.setPointerCapture(event.pointerId);
                    }}
                    onPointerMove={handleGroupResizeMove}
                    onPointerUp={(event: ReactPointerEvent<HTMLDivElement>) => {
                      groupDragRef.current = false;
                      event.currentTarget.releasePointerCapture(event.pointerId);
                    }}
                    onPointerCancel={() => { groupDragRef.current = false; }}
                  />
                )}
                <div
                  className="editor-group-column"
                  // The two widths are the layout s ratio, as flex growth: the divider
                  // takes its own pixels and the columns share what is left.
                  style={editorLayout.groups.length > 1
                    ? { flexGrow: index === 0 ? editorLayout.ratio : 1 - editorLayout.ratio, flexShrink: 1, flexBasis: 0 }
                    : undefined}
                  onPointerDownCapture={() => handleFocusGroup(group.id)}
                >
                  {panelIsSplit ? renderGroupStrip(group) : null}
                  <div className="editor-group-body">{renderPanelGroupBody(group)}</div>
                </div>
              </Fragment>
            ))}
          </div>
        </div>
      
        {/* Explorer column — always-on project file tree */}
          {/* The file list is kept mounted by the same rule as the Git view: opening it
              again shows the tree that is already there (its folders, its expanded rows,
              its changed-files list) instead of listing the folder from disk. Hidden, it
              reads nothing; a `cwd` of another folder — the panel's own
              `Open Project/Folder`, never a session or a project picked on the left
              sidebar — is what reloads it, and so is its own refresh button. The column
              is gated on the folder only, and its toggle hides it with `hidden`, so the
              tree is not remounted between toggles. It stays mounted while the right
              sidebar is closed too, so the Git tab's changed-file badge it feeds also
              keeps its number. The hide is a slide, not a flip of `display`: `hidden`
              is applied only once the width transition has landed
              (lib/panel-fold-motion.ts), so between the two states the element is
              visible with `data-fold`, clipping the full-width tree as its plate
              shrinks, and it reads nothing all the same. */}
          {panelFolder && (
            <>
              <div
                {...fileTreeResizer.separatorProps}
                aria-controls="file-tree-panel"
                className={`panel-resize-handle file-tree-resize-handle${fileTreeResizer.isResizing ? " is-resizing" : ""}`}
                data-resize-handle="file-tree"
                hidden={fileTreeFoldPhase === "closed"}
                title={`${translate("layout.resizeFileTree")}: ${translate("layout.resizeHint")}`}
              />
              <div
                ref={(element) => {
                  fileTreePanelRef.current = element;
                  fileTreeResizer.panelRef.current = element;
                }}
                id="file-tree-panel"
                className="file-tree-panel"
                data-fold={fileTreeFoldPhase === "entering" ? "opening" : fileTreeFoldPhase === "leaving" ? "closing" : undefined}
                hidden={fileTreeFoldPhase === "closed"}
                style={{ "--file-tree-width": `${fileTreeResizer.width}px` } as React.CSSProperties}
              >
              <div className="context-panel-files-toolbar">
                {/* The list names itself, as the Git view and the terminals do. The
                    row used to open with a field that filtered nothing, so the panel
                    had a control and no name; the name is the useful half. */}
                <span className="context-panel-files-toolbar-title" role="heading" aria-level={2}>
                  {translate("files.filesHeaderLabel")}
                </span>
                {/* The field this row used to carry filtered nothing: its value went
                    into a piece of state no listing read, and the list grew no shorter
                    as it was typed in. The filter that works is the tree's own — names
                    as you type, and the workspace's content search — and this is the
                    row that opens it. One icon, and no box that promises a thing it
                    does not do. */}
                <button
                  type="button"
                  onClick={() => setExplorerSearchOpen(!explorerSearchOpen)}
                  disabled={!panelFolder}
                  title={translate("sidebar.searchFilesPlaceholder")}
                  aria-label={translate("sidebar.searchFiles")}
                  aria-pressed={explorerSearchOpen}
                  className={`context-panel-files-action${explorerSearchOpen ? " is-active" : ""}`}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="11" cy="11" r="7" />
                    <path d="m20 20-4-4" />
                  </svg>
                </button>
                {/* The project's own way in: a folder from this computer, or one
                    of the projects the app knows, becomes the folder this list
                    shows. */}
                <button
                  type="button"
                  onClick={(event) => filesProjectMenu.toggle(event.currentTarget)}
                  title={translate("files.openProjectFolder")}
                  aria-label={translate("files.openProjectFolder")}
                  aria-haspopup="menu"
                  aria-expanded={filesProjectMenu.open}
                  className={`context-panel-files-action${filesProjectMenu.open ? " is-active" : ""}`}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
                  </svg>
                </button>
                {filesProjectMenu.mounted && filesProjectMenu.pos && (
                  <FileListProjectMenu
                    menuRef={filesProjectMenu.menuRef}
                    pos={filesProjectMenu.pos}
                    width={filesProjectMenu.width}
                    maxHeight={filesProjectMenu.maxHeight}
                    closing={filesProjectMenu.closing}
                    open={filesProjectMenu.open}
                    onClose={filesProjectMenu.close}
                    onOpenFolder={() => void handleOpenFolderFromComputer({ newTab: !desktopMode })}
                    projectRows={filesProjectMenuRows}
                    panelCwd={panelCwd}
                    onPickFolder={(root) => void handleSelectKnownProject(root)}
                    gitCwd={gitFolder}
                  />
                )}
                <button
                  type="button"
                  onClick={() => fileExplorerRef.current?.refresh()}
                  title={translate("files.refreshList")}
                  aria-label={translate("files.refreshList")}
                  className="context-panel-files-action"
                >
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M13 8a5 5 0 1 1-1.6-3.7M13 2.6V5.4H10.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
                <button
                  type="button"
                  onClick={() => fileExplorerRef.current?.openUploadPicker()}
                  disabled={explorerUploadBusy}
                  title={translate("sidebar.uploadFilesTitle")}
                  aria-label={translate("sidebar.uploadFilesTitle")}
                  className="context-panel-files-action"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <path d="m17 8-5-5-5 5" />
                    <path d="M12 3v12" />
                  </svg>
                </button>
              </div>
              <div
                ref={fileTreeScrollRef}
                onScroll={handleFileTreeScroll}
                className="file-tree-scroll"
              >
                <FileExplorer
                  ref={fileExplorerRef}
                  cwd={panelFolder}
                  active={rightPanelOpen && fileTreeShown}
                  onOpenFile={handleOpenFile}
                  onAtMention={isChatWorkspaceActive ? undefined : handleAtMention}
                  onAtMentions={isChatWorkspaceActive ? undefined : handleAtMentions}
                  onUploadBusyChange={setExplorerUploadBusy}
                  // The list's own changed-files section: the header's control for it is
                  // gone (the Git view is where changes are read and acted on), so the
                  // tree keeps the flat listing with its per-file marks.
                  changesCollapsed
                  onChangesCountChange={setTreeChangesCount}
                  gitPanelOpen={gitPanelOpen}
                  onGitPanelOpenChange={(open) => {
                    // The tree's "Show Git Changes" opens the Git view through the one
                    // handler that opens it, so the phone leaves the drawer the same way.
                    if (open) handleGitPanelOpen();
                    else setGitPanelOpen(false);
                  }}
                  fileSearchOpen={explorerSearchOpen}
                  onFileSearchOpenChange={setExplorerSearchOpen}
                  searchRequest={panelSearchRequest}
                  contentSearchPanel={(scope) => (
                    <WorkspaceSearchPanel
                      cwd={panelFolder}
                      scope={scope}
                      getDirtyPaths={getDirtyPaths}
                      isDirtyPath={isDirtyPath}
                      onOpenResult={handleOpenSearchResult}
                      onClose={() => setExplorerSearchOpen(false)}
                    />
                  )}
                  onCompareSelect={handleCompareSelect}
                  onCompareWith={handleCompareWith}
                  compareSource={compareSource}
                  onCompareSourceChange={setCompareSource}
                  onShowFileHistory={handleShowFileHistory}
                />
              </div>
              </div>
            </>
          )}
      </div>
      </div>
    </div>
    {settingsSection && (
      <SettingsPanel
        cwd={projectTrustCwd}
        sessionId={selectedSession?.id ?? null}
        initialSection={settingsSection}
        openAtHome={settingsOpenAtHome}
        quoteSelectionEnabled={quoteSelectionEnabled}
        onQuoteSelectionChange={handleQuoteSelectionChange}
        soundEnabled={soundEnabled}
        onSoundToggle={onSoundToggle}
        onClose={closeSettings}
        closing={settingsClosing}
        onSessionReloaded={() => setSessionKey((key) => key + 1)}
        projectTrust={projectTrust}
        onOpenTrustDialog={openProjectTrustDialog}
        onProjectTrustChanged={handleProjectTrustChanged}
      />
    )}
    {/* After Settings, so it opens above it (z-index 1100 over 1000) when Settings › MCP asks for it. */}
    {projectTrustDialogOpen && projectTrustCwd && (
      <ProjectTrustDialog
        cwd={projectTrustCwd}
        busy={projectTrustBusy}
        error={projectTrustError}
        onCancel={() => {
          if (!projectTrustBusy) setProjectTrustDialogOpen(false);
        }}
        onConfirm={() => void handleTrustProject()}
        onStatus={setProjectTrust}
      />
    )}
    {/* The web's folder window (the tab bar's "Open Folder…" and the file list's
        `Open Project/Folder`): the app's own overlay, folders only, and its answer
        goes through `/api/cwd/validate` before anything is adopted. Mounted last of
        the overlays, and never between the panel and the rows that close it — the
        layout tail is pinned by `AppShell.right-panel-row.test.mjs`. */}
    {webFolder && (
      <DirectoryPicker
        title={translate("sidebar.chooseFolderTitle")}
        initialPath={projectPickerStartCwd ?? undefined}
        busy={webFolderPickBusy}
        error={webFolderPickError}
        onSelect={(cwd) => void handleWebFolderSelect(cwd)}
        onCancel={() => {
          setWebFolder(null);
          setWebFolderPickError(null);
        }}
      />
    )}
    {/* The web's file window (the tab bar's "Open File…"): the same window in its
        file mode, reading the server's disk so its answer is a path — the file's
        folder goes through `/api/cwd/validate` before the tab names the file. */}
    {webFilePick && (
      <DirectoryPicker
        mode="file"
        title={translate("directoryPicker.selectFileTitle")}
        initialPath={projectPickerStartCwd ?? undefined}
        busy={webFilePickBusy}
        error={webFilePickError}
        onSelectFile={(filePath, directory) => void handleWebFileSelect(filePath, directory)}
        onCancel={() => {
          setWebFilePick(false);
          setWebFilePickError(null);
        }}
      />
    )}
    {/* The temp file's save: the app's own folder window (never Finder, never
        Explorer, never `showSaveFilePicker`), then the app's own name field. Its
        answer is a path on this server, granted by `/api/cwd/validate`, written by
        the editor's own write route, and the tab becomes the file's tab — which is
        how the editor ends up showing the file it just saved. Mounted with the other
        overlays, in the layout's tail. */}
    {saveTargetPick && (
      <DirectoryPicker
        title={translate("files.saveChooseFolderTitle")}
        initialPath={panelCwd ?? projectPickerStartCwd ?? undefined}
        busy={saveTargetBusy}
        error={saveTargetError}
        onSelect={(directory) => void handleSaveTargetSelect(directory)}
        onCancel={() => {
          setSaveTargetPick(null);
          setSaveTargetError(null);
        }}
      />
    )}
    {saveNamePrompt && (
      <SaveFileNameDialog
        directory={saveNamePrompt.directory}
        suggestedName={saveNamePrompt.suggestedName}
        busy={saveNameBusy}
        error={saveNameError}
        exists={saveNameExists}
        onCancel={() => {
          if (saveNameBusy) return;
          setSaveNamePrompt(null);
          setSaveNameError(null);
          setSaveNameExists(false);
        }}
        onConfirm={(name, options) => void handleSaveNamed(name, options)}
      />
    )}
    {tabRename && (
      <RenameFileDialog
        key={tabRename.path}
        title={translate("files.renameFileTitle")}
        subject={tabRename.name}
        body={translate("files.renameFileBody")}
        initialName={tabRename.name}
        confirmLabel={translate("files.rename")}
        cancelLabel={translate("files.cancel")}
        busy={tabRenameBusy}
        error={tabRenameError}
        onCancel={() => {
          setTabRename(null);
          setTabRenameError(null);
        }}
        onConfirm={(name) => commitTabRename(tabRename.path, name)}
      />
    )}
    {tabDelete && (
      <ChatConfirmDialog
        title={translate("files.deleteFileTitle")}
        subject={tabDelete.name}
        body={translate("files.deleteFileBody")}
        confirmLabel={translate("files.delete")}
        cancelLabel={translate("files.cancel")}
        danger
        busy={tabDeleteBusy}
        error={tabDeleteError}
        onCancel={() => {
          setTabDelete(null);
          setTabDeleteError(null);
        }}
        onConfirm={() => void performTabDelete()}
      />
    )}
    <UpdateReminder onOpenSettings={() => openSettings("general")} />
    <DomContextMenuHost />
    <AppNoticeShelf />
    </div>
    </>
  );
}
