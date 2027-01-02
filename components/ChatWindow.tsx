"use client";
import { registerAbortHandler } from "@/hooks/useKeyboardShortcuts";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { UnavailableWorkspaceNotice } from "@/lib/workspace-availability";
import type { AgentMessage, AssistantContentBlock, AssistantMessage, BashExecutionMessage, BlockingExtensionUiRequest, ExtensionStatusItem, ExtensionUiRequest, LeafChangeOptions, SessionInfo, SessionTreeNode, SessionWorkspaceKind, ToolResultMessage } from "@/lib/types";
import { normalizeCustomPanelLines } from "@/lib/ansi";
import { fillContentGaps } from "@/lib/assistant-content";
import { playPromptEntrance, getPromptEntranceRow, subscribePromptEntranceRow, type PromptEntranceOutcome } from "@/lib/prompt-entrance";
import { prefersReducedMotion } from "@/lib/composer-textarea-height";
import { userMessageFingerprint, userMessageKey } from "@/lib/prompt-recovery";
import { asBracketedPaste, toTerminalKeyData } from "@/lib/terminal-input";
import { isHiddenRelation, SIDE_BOUNDARY_MESSAGE_TYPE } from "@/lib/session-family";
import { EXTENSION_DIALOG_BASE_WIDTH, fitExtensionDialogWidth } from "@/lib/extension-dialog-fit";
import { countToolCallBlocks, findAnswerChainStart, getAssistantErrorMessage, getDisplayableAssistantBlocks, hasAssistantAnswer, isAssistantTruncated, isMessageGroupAnchor, splitFinalAssistantBlocks } from "@/lib/message-display";
import { getTurnDurationMs } from "@/lib/turn-duration";
import { ProcessDetailsContext } from "./process-details-context";
import { buildComposerHistory } from "@/lib/composer-history";
import { ConversationFind } from "./ConversationFind";
import { extractTurnWrittenFiles, SESSION_WRITTEN_FILES_PANEL_ENABLED, type WrittenFile } from "@/lib/turn-written-files";
import { TurnWrittenFiles } from "./TurnWrittenFiles";
import { buildQuotedSelection } from "@/lib/quoted-selection";
import { MessageView } from "./MessageView";
import { SendLaterCreatingCard, SendLaterDock, SendLaterPendingCard } from "./ComposerSendLater";
import { refreshScheduledTasks, useScheduledTasks } from "@/hooks/useScheduledTasks";
import { pendingSendLaterTasks, readSendLaterDockIds, sendLaterDeliveredTaskIds, sendLaterMomentMs } from "@/lib/send-later";
import type { ScheduledTaskView } from "@/lib/scheduled-tasks/types";
import { MessageBranchAction } from "./message-branch-action";
import { useReportDesktopReady } from "./desktop";
import { MarkdownBody } from "./MarkdownBody";
import { ChatInput, type AttachedImage, type ChatInputHandle } from "./ChatInput";
import { APP_PREF_KEYS, getPrefBool, setPrefBool } from "@/lib/app-prefs";
import { NewSessionWelcome } from "./NewSessionWelcome";
import { ConversationNavigator, type ConversationTurnLocation } from "./ConversationNavigator";
import { ExtensionWidgets } from "./ExtensionWidgets";
import { TaskProgressPanel } from "./TaskProgressPanel";
import { ComposerPrepareRow } from "./ComposerPrepareRow";
import { TASK_TRACKER_WIDGET_KEY, freshestTaskPlan, parseTaskPlanLines, subagentProgressFromMessages, taskPlanFromMessages } from "@/lib/task-tracker/plan";
import { AnsiText } from "./AnsiText";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { WorkingPhaseLabel } from "./WorkingPhaseLabel";
import { useAgentSession, type AgentEndInfo, type NoticeItem } from "@/hooks/useAgentSession";
import { useDragDrop } from "@/hooks/useDragDrop";
import { useOverlayScrollbars } from "@/hooks/useOverlayScrollbar";
import { StreamingReply } from "./StreamingReply";
import { selectHasStreamingContent, selectIsStreaming, useStreamingSelector } from "@/hooks/useStreamingSelector";
import type { StreamingState } from "@/lib/streaming-message";
import type { SessionStatsInfo } from "@/lib/pi-types";
import { importDroppedProjectFiles, partitionChatDroppedFiles } from "@/lib/chat-file-drop";
import { formatAttachmentSize } from "@/lib/chat-attachments";
import type { ToolEntry } from "@/lib/tool-presets";
import { rememberModelSettingsFocus, type SettingsSection } from "@/lib/settings-navigation";
import { findChatScrollAnchor, type ChatScrollPosition } from "@/lib/chat-scroll-position";
import {
  CHAT_COMPOSER_FOLLOW_TOLERANCE,
  CHAT_COMPOSER_SHRINK_RELEASE_MS,
  CHAT_COMPOSER_SPACER_CLEARANCE_PX,
  createComposerSpacerFollow,
  planComposerSpacer,
  prefersComposerSpacerMotion,
  type ComposerScrollWindow,
} from "@/lib/chat-composer-follow";
import {
  CHAT_SCROLL_ANCHOR_WINDOW_MS,
  captureScrollDistance,
  pickScrollAnchor,
  scrollTopForAnchor,
  getPromptAnchorSpacerHeight,
  getVisibleRenderWindow,
  getNextVisibleCount,
  isScrollAtTail,
  landedRowsToRender,
  newestRetainedEntryId,
  restoreScrollTop,
  MAX_NAVIGATED_LOADED_MESSAGES,
  VISIBLE_PAGE_SIZE,
} from "@/lib/chat-lazy-load";
import {
  canRenderOlderSentinel,
  createHistoryPageLock,
  olderPageOutcome,
  planOlderAsk,
  planNewerAsk,
  historyPageRetryDelay,
  type HistoryPageLock,
} from "@/lib/history-page-control";
import { sessionVisibleCounts } from "@/lib/scroll-memory";
import { emitHistoryPaginationDiagnostic } from "@/lib/history-pagination-diagnostics";
import { isImeComposing } from "@/lib/ime";
import { useChatAccess } from "@/hooks/useChatAccess";
import { useSelectionToolbar } from "@/hooks/useSelectionToolbar";
import { ChatShellPrompt } from "./ChatShellPrompt";
import { lastTurnHitChatShellBlock, lastTurnNamesUnavailableTool } from "@/lib/chat-shell-block";
import { SideChatIcon } from "./SideChatIcon";
import { assignMessageKeys, createMessageKeyTracker } from "@/lib/message-keys";
import { errorMessage } from "@/lib/errors";

/** Stable empty `lines` for the Task Progress card. A fresh `[]` per render breaks the
 *  card's memo on every streamed token, and the card then re-renders with the whole page;
 *  measured on a running conversation, that made the fold animate over 200ms React flushes. */
const EMPTY_TASK_TRACKER_LINES: string[] = [];

interface Props {
  session: SessionInfo | null;
  workspaceKind?: SessionWorkspaceKind;
  searchTarget?: { sessionId: string; entryId: string; blockIndex?: number } | null;
  onSearchTargetHandled?: (target: { sessionId: string; entryId: string }) => void;
  initialScrollPosition?: ChatScrollPosition | null;
  onScrollPositionChange?: (sessionId: string, position: ChatScrollPosition) => void;
  sessionRunning?: boolean;
  /** The conversation's live subagent runs, from the shell's running set
   *  (`/api/agent/running/events`). A background run leaves the main session idle, and
   *  the composer's disc covers it: Stop, not the send arrow. */
  runningSubagentIds?: string[];
  /** True while one of this conversation's supervisor evaluator sessions is running
   *  (`relation.kind === "evaluator"` in the shell's running set). The header's mark after the
   *  branch name breathes on the same reading, and the composer's disc wears the judge's shield
   *  in place of the plain square: the verdict is the work the conversation is waiting on. */
  evaluatorRunning?: boolean;
  /** How many of this conversation's background shell tasks the extension says are running. The
   *  composer's disc is Stop while one runs, and Escape stops them when nothing else is running. */
  backgroundTasksRunning?: number;
  newSessionCwd: string | null;
  newSessionDraftKey: string | null;
  /** A run ended; `aborted` when it was stopped rather than finished. */
  onAgentEnd?: (end: AgentEndInfo) => void;
  /** **Send now** put a conversation at work: its id while the scheduler's run is in flight,
   *  null when the send is taken back. The sidebar's refreshing icon rides this until the
   *  server's running feed covers it. */
  onSendNowRunningChange?: (sessionId: string | null) => void;
  onAttentionNeeded?: (request: BlockingExtensionUiRequest) => void;
  onSessionCreated?: (session: SessionInfo, sourceDraftKey: string) => void;
  onSessionForked?: (newSessionId: string) => void;
  modelsRefreshKey?: number;
  /** The cwd is known to be gone or unusable; the composer explains it and blocks new runs. */
  workspaceUnavailable?: UnavailableWorkspaceNotice | null;
  onRecheckWorkspace?: () => void;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null, options?: LeafChangeOptions) => void, locked: boolean) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSystemToolsChange?: (tools: ToolEntry[] | null) => void;
  onSystemInfoLoaderChange?: (
    loader: ((kind: "system" | "tools" | "mcp") => Promise<void>) | null,
  ) => void;
  onSessionStatsChange?: (stats: SessionStatsInfo | null) => void;
  /** Opens the header’s session-stats panel: the chat’s own usage command asks for it. */
  onSessionStatsPanelOpen?: () => void;
  /** The header's background-tasks card, opened by the extension's `/bg-tasks`. */
  onOpenBackgroundTasks?: () => void;
  onOpenGitCommits?: () => void;
  /** Opens Settings on a section: a bare `/mcp` that pi's built-in MCP extension owns opens Settings › MCP. */
  onOpenSettings?: (section: SettingsSection) => void;
  onContextUsageChange?: (usage: { percent: number | null; contextWindow: number; tokens: number | null } | null) => void;
  /**
   * The session's `ctx.ui.setStatus` lines, pushed up so the header's Session
   * stats card can show them (components/AppShell.tsx). Cleared on unmount, so a
   * session switch never keeps the statuses of the session that was left.
   */
  onExtensionStatusesChange?: (statuses: ExtensionStatusItem[]) => void;
  /**
   * When the conversation's last prompt was sent, for the header's live clock
   * (TopbarElapsed). The user's own message starts the count — a background
   * subagent's report and the side-chat boundary are custom messages, and a
   * compaction summary is no prompt. `null` when the chat has none, and on
   * unmount, so the header never keeps a clock from another session.
   */
  onLastPromptChange?: (timestamp: number | null) => void;
  onSelectProject?: () => void;
  projectOptions?: string[];
  onProjectChange?: (projectRoot: string) => void;
  /** Fork: a new-session composer shows the branch of its folder and can switch
   *  branch or open a worktree from it (components/ComposerBranchMenu.tsx). */
  onBranchChipCwd?: string | null;
  /** The repository a new-session composer works in, resolved from its folder: a
   *  linked worktree belongs to its project, and the composer names that project. */
  composerProjectRoot?: string | null;
  /** True when the new-session composer's folder is a linked worktree. */
  composerProjectIsWorktree?: boolean;
  onBranchSwitched?: (branch: string) => void;
  onComposerWorktreeCreated?: (path: string, branch: string) => void;
  onComposerWorktreeSelected?: (path: string) => void;
  onComposerWorktreeRemoved?: (path: string, fallbackRoot: string | null) => void;
  onOpenFile?: (filePath: string, page?: number) => void;
  /** Opens a written file's diff, with the session that wrote it. */
  onOpenFileDiff?: (filePath: string, sessionId?: string) => void;
  /** Fired after non-image drops are copied into the session cwd (so the explorer can refresh). */
  onProjectFilesImported?: () => void;
  /** Open the provider/auth configuration modal (offered by the scope-warning banner). */
  onOpenModelsConfig?: () => void;
  onOpenSession?: (sessionId: string) => void;
  /** A right-panel tab (a side chat, C1): the page's global Esc stays with the main chat. */
  panel?: boolean;
  /** C1: a side chat was forked from this chat; the page opens its tab and sends `prompt` there. */
  onSideSession?: (session: SessionInfo, prompt: string | null) => void;
  quoteSelectionEnabled?: boolean;
  conversationNavigatorEnabled?: boolean;
  initialPrompt?: string;
  onInitialPromptConsumed?: () => void;
  /** Completion sound state + controls, owned by AppShell so tasks finishing in
   *  a non-active workspace can still ring. */
  soundEnabled?: boolean;
  playDoneSound?: () => void;
  unlockAudio?: () => void;
}
// The chat-minimap gutter was removed with the fork's ChatMinimap deletion;
// the overlay keeps the name with zero width so the toast column spans full width.
const CHAT_MINIMAP_WIDTH = 0;
/* The transcript column's side inset IS the inset of the cards docked above the composer, and
 * it names the CSS token that owns that inset (`--composer-band-inline-padding` in
 * app/native-theme.css). The running turn's "Edited files" card, the Task Progress card, the
 * chat's "needs the computer" row and the composer's shell take that token as their band inset;
 * a finished turn's "Edited N files" card takes this padding on the column, because it lives in
 * the transcript, not in a band. Two numbers for one column is the drift that leaves the
 * finished card a band's width wider than the Task Progress card directly under it — the
 * "Edited files" panel reading as shoved out of the column while the session runs it sits
 * perfectly aligned. One number, in one place, on every viewport. */
const CHAT_COLUMN_PADDING = "var(--composer-band-inline-padding, 16px)";

/** The band's height off a ResizeObserver entry. `borderBoxSize` is what `getBoundingClientRect()
 *  .height` reports, and it comes with the entry for free: reading a rect after the composer's own
 *  height transition is a forced synchronous layout of the whole transcript, once per animation
 *  frame, and the dropped frames it costs are the jitter this file exists to remove. The older
 *  draft of the spec handed over a bare `[width, height]`, and an engine with no `borderBoxSize`
 *  falls back to `contentRect` — the overlay has no vertical padding, so the two agree. */
function resizeEntryHeight(entry: ResizeObserverEntry | undefined): number | null {
  const size = entry?.borderBoxSize?.[0] as unknown;
  if (typeof size === "number") return size;
  if (size && typeof size === "object" && "blockSize" in size) {
    const block = (size as { blockSize?: unknown }).blockSize;
    if (typeof block === "number") return block;
  }
  const content = entry?.contentRect?.height;
  return typeof content === "number" ? content : null;
}

function hasFinalAssistantAnswer(message: AgentMessage): boolean {
  if (message.role !== "assistant") return false;
  return getFinalSplit(message as AssistantMessage).answerBlocks.some((block) => (
    block.type === "image" || (block.type === "text" && block.text.trim().length > 0)
  ));
}

/**
 * How many of a running turn's trailing blocks stay unfolded above the composer.
 * Everything older folds into the collapsed Process details card; when the turn
 * stops, they all fold. A compaction card counts as one of these blocks.
 */
const LIVE_PROCESS_TAIL_BLOCKS = 8;

// A stable empty list: the composer's live card keeps its identity between
// renders while nothing is written.
const EMPTY_WRITTEN_FILES: WrittenFile[] = [];

function findFinalAssistantIndex(messages: AgentMessage[], userIdx: number, endIdx: number): number {
  for (let candidateIdx = endIdx - 1; candidateIdx > userIdx; candidateIdx--) {
    if (hasFinalAssistantAnswer(messages[candidateIdx])) return candidateIdx;
  }
  for (let candidateIdx = endIdx - 1; candidateIdx > userIdx; candidateIdx--) {
    if (messages[candidateIdx]?.role === "assistant") return candidateIdx;
  }
  return -1;
}

function getUserInputText(message: AgentMessage): string | null {
  if (message.role !== "user") return null;
  if (typeof message.content === "string") {
    const text = message.content.trim();
    return text.length > 0 ? text : null;
  }
  const text = message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
  return text.length > 0 ? text : null;
}

function getAssistantPreviewText(message: AgentMessage): string | null {
  if (message.role !== "assistant") return null;
  const text = getFinalSplit(message as AssistantMessage).answerBlocks
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .replace(/\s+/g, " ")
    .trim();
  return text || null;
}

function withAssistantBlocks(
  message: AssistantMessage,
  content: AssistantContentBlock[],
  options: { omitUsage?: boolean } = {},
): AssistantMessage {
  const next = { ...message, content };
  if (options.omitUsage) next.usage = undefined;
  return next;
}

interface FinalSplitEntry {
  processBlocks: AssistantContentBlock[];
  answerBlocks: AssistantContentBlock[];
  /** The final assistant entry's process prefix, as rendered inside ProcessDetailsGroup. */
  processMessage: AssistantMessage;
  /** The final answer bubble; also kept for error/truncation notices without answer text. */
  answerMessage: AssistantMessage | null;
}

// Message objects are immutable (any change produces a new object), so the
// split/derived messages can be cached per object. Without this, every render
// hands MessageView freshly-created message objects, defeating its memo and
// re-running markdown + highlighting for already-finished answers on each
// streaming delta.
const finalSplitCache = new WeakMap<AssistantMessage, FinalSplitEntry>();

export function getFinalSplit(message: AssistantMessage): FinalSplitEntry {
  let cached = finalSplitCache.get(message);
  if (!cached) {
    const { processBlocks, answerBlocks } = splitFinalAssistantBlocks(message);
    const answerMessage = answerBlocks.length > 0 || getAssistantErrorMessage(message) || isAssistantTruncated(message)
      ? withAssistantBlocks(message, answerBlocks)
      : null;
    const processEnd = message.content.indexOf(answerBlocks[0]);
    cached = {
      processBlocks,
      answerBlocks,
      // Keep the original prefix so deferred thinking retains its stored block indices.
      processMessage: withAssistantBlocks(message, message.content.slice(0, processEnd < 0 ? undefined : processEnd), { omitUsage: Boolean(answerMessage) }),
      answerMessage,
    };
    finalSplitCache.set(message, cached);
  }
  return cached;
}

interface TurnWrittenFilesEntry {
  turnMessages: AgentMessage[];
  toolResults: Map<string, ToolResultMessage>;
  cwd: string | undefined;
  files: WrittenFile[];
}

// Keyed by the turn's final assistant message; reused while the turn's
// messages, tool results and cwd are unchanged, and while the derived list is
// equal, so MessageView's writtenFiles identity check holds across renders.
const turnWrittenFilesCache = new WeakMap<AssistantMessage, TurnWrittenFilesEntry>();

export function getTurnWrittenFiles(finalAssistant: AssistantMessage, turnMessages: AgentMessage[], toolResults: Map<string, ToolResultMessage>, cwd: string | undefined): WrittenFile[] {
  const cached = turnWrittenFilesCache.get(finalAssistant);
  if (cached && cached.toolResults === toolResults && cached.cwd === cwd
    && cached.turnMessages.length === turnMessages.length
    && cached.turnMessages.every((message, i) => message === turnMessages[i])) {
    return cached.files;
  }
  const turnContent: AssistantContentBlock[] = [];
  for (const message of turnMessages) {
    if (message.role === "assistant") turnContent.push(...fillContentGaps((message as AssistantMessage).content));
  }
  let files = extractTurnWrittenFiles(turnContent, toolResults, cwd);
  if (cached && JSON.stringify(cached.files) === JSON.stringify(files)) files = cached.files;
  turnWrittenFilesCache.set(finalAssistant, { turnMessages, toolResults, cwd, files });
  return files;
}

function ProcessDetailsGroup({ messageCount, toolCallCount, defaultExpanded = false, reveal = false, children, t }: { messageCount: number; toolCallCount: number; defaultExpanded?: boolean; reveal?: boolean; children: ReactNode; t: (key: string, params?: Record<string, string | number>) => string }) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  useLayoutEffect(() => {
    if (reveal) setExpanded(true);
  }, [reveal]);
  const parts = [t("chat.processDetails"), `${messageCount} ${t(messageCount === 1 ? "chat.message" : "chat.messages")}`];
  if (toolCallCount > 0) parts.push(`${toolCallCount} ${t(toolCallCount === 1 ? "chat.toolCall" : "chat.toolCalls")}`);

  return (
    <div className="process-details" style={{ marginBottom: 14 }}>
      <button
        className="process-details-trigger"
        type="button"
        aria-expanded={expanded || reveal}
        onClick={() => setExpanded((v) => !v)}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          width: "auto",
          minHeight: 24,
          padding: "2px 0",
          color: "var(--text-muted)",
          cursor: "pointer",
          fontSize: "var(--fs-caption)",
          textAlign: "left",
        }}
        title={expanded ? t("chat.collapseProcess") : t("chat.expandProcess")}
      >
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, transform: expanded ? "rotate(90deg)" : "none", transition: "transform var(--dur-base) var(--ease-native)" }}>
          <polyline points="4 2.5 7.5 6 4 9.5" />
        </svg>
        <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {parts.join(" · ")}
        </span>
      </button>
      {(expanded || reveal) && (
        <div style={{ marginTop: 8 }}>
          <ProcessDetailsContext.Provider value={true}>
            {children}
          </ProcessDetailsContext.Provider>
        </div>
      )}
    </div>
  );
}

/**
 * The streamed reply's tool calls as one number: ids, names and the length of the streamed
 * arguments. A text or thinking delta leaves it untouched, so the live-files scan below runs
 * when a write can have landed - not on every token of prose.
 */
function selectStreamingToolCallFingerprint(state: StreamingState): number {
  const content = state.streamingMessage?.content;
  if (!content) return 0;
  let sum = 0;
  for (const block of content) {
    if (block.type === "toolCall") {
      sum += block.toolCallId.length + block.toolName.length
        + (typeof block.rawInput === "string" ? block.rawInput.length : 0)
        + (block.input ? Object.keys(block.input).length : 0);
    }
  }
  return sum;
}

function ChatWindowBase({ session, workspaceKind, searchTarget, onSearchTargetHandled,
  initialScrollPosition, onScrollPositionChange, sessionRunning, runningSubagentIds, evaluatorRunning = false, backgroundTasksRunning = 0, newSessionCwd, newSessionDraftKey, onAgentEnd, onSendNowRunningChange, onAttentionNeeded, onSessionCreated, onSessionForked, modelsRefreshKey, workspaceUnavailable, onRecheckWorkspace, chatInputRef, onBranchDataChange, onSystemPromptChange, onSystemToolsChange, onSystemInfoLoaderChange, onSessionStatsChange, onSessionStatsPanelOpen, onOpenBackgroundTasks, onOpenSettings, onOpenModelsConfig, onContextUsageChange, onExtensionStatusesChange, onLastPromptChange, onOpenFile, onOpenFileDiff, onOpenSession, panel = false, onSideSession, onSelectProject, projectOptions, onProjectChange, onBranchChipCwd, composerProjectRoot, composerProjectIsWorktree, onBranchSwitched, onComposerWorktreeCreated, onComposerWorktreeSelected, onComposerWorktreeRemoved, onProjectFilesImported, quoteSelectionEnabled = true, conversationNavigatorEnabled = true, initialPrompt, onInitialPromptConsumed, soundEnabled = true, playDoneSound = () => {}, unlockAudio, onOpenGitCommits }: Props) {
  const { t, locale } = useI18n();
  const isMobile = useIsMobile();
  const chatOnly = workspaceKind === "chat" || session?.workspaceKind === "chat";

  // Send Later: the prompts this conversation is still waiting for. The card is read off the
  // Scheduled store, because the `Once` task is where a waiting prompt really lives. The card
  // itself is derived at `pendingSendLater` below, where the conversation's own messages can join
  // the test; the store rides the browser's one shared app-events stream (lib/app-events/bus.ts),
  // so the open chat pays no connection for it.
  const { tasks: scheduledTasks, runDeliveries } = useScheduledTasks();

  const messageRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const completionNotificationsEnabled = !isHiddenRelation(session?.relation);

  // Wrap onAgentEnd to play the completion sound. This is more reliable than
  // wrapping handleAgentEventRef because useAgentSession overwrites that ref
  // on every render (it syncs the latest callback), which would blow away an
  // externally-installed wrapper after the first re-render.
  const playDoneSoundRef = useRef(playDoneSound);
  playDoneSoundRef.current = playDoneSound;
  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;
  const backgroundTasksRunningRef = useRef(backgroundTasksRunning);
  backgroundTasksRunningRef.current = backgroundTasksRunning;
  const extensionDialogShownRef = useRef(false);
  const wrappedOnAgentEnd = useCallback((end: AgentEndInfo) => {
    // A stopped run did not finish anything: no completion sound (pi's `agent_settled.aborted`).
    // A run that ends while this conversation's background tasks are still running announces
    // nothing on its own — the server keeps the notice until the conversation goes quiet
    // (lib/task-completion-server.ts, `holdRunEnd`) — and the tone belongs to a delivered
    // notification (web push, ntfy, the server's own notice), so it stays silent too.
    if (!end.aborted && completionNotificationsEnabled && soundEnabledRef.current && backgroundTasksRunningRef.current === 0) {
      playDoneSoundRef.current();
    }
    // The chat's own end-of-run work (refresh, session hydrate). Nothing here raises a
    // notification: the app that runs Pi announces a finished run
    // (lib/task-completion-server.ts), and it skips the two endings that are not news — a run
    // that ended in an error, and a run whose only purpose was answering a subagent's report
    // (lib/subagent-report-runs.ts).
    onAgentEnd?.(end);
  }, [completionNotificationsEnabled, onAgentEnd]);

  const initialScrollPositionRef = useRef(searchTarget ? null : initialScrollPosition ?? null);
  // The composer a prompt's own row opens with "Edit from here". Declared here because the send
  // path needs it: a rewrite rejected by the server returns to *this* box, not to the dock's,
  // and hooks/useAgentSession.ts routes that by the row's draft key.
  const editComposerRef = useRef<ChatInputHandle | null>(null);
  const [pendingScrollRestore, setPendingScrollRestore] = useState<Extract<ChatScrollPosition, { atBottom: false }> | null>(() => {
    const position = initialScrollPositionRef.current;
    return position && !position.atBottom ? position : null;
  });
  const [restoreAnchorReady, setRestoreAnchorReady] = useState(false);

  /**
   * The loaded-window policy is the hook's (Phase 6), and the window is this
   * page's: the ref carries the rendered row count, and the keep list names the
   * rows a navigation is standing on — the anchor a prepend is re-attaching to,
   * and the row a search jump is scrolling to. Both are read lazily, from a
   * stable object, so the hook's effect does not re-run on every render.
   */
  const loadedWindowVisibleCountRef = useRef(VISIBLE_PAGE_SIZE);
  const loadedWindowKeepRef = useRef<string[]>([]);
  const loadedWindow = useMemo(() => ({
    visibleCount: () => loadedWindowVisibleCountRef.current,
    keepEntryIds: () => loadedWindowKeepRef.current,
  }), []);

  // The pixels the conversation's tail is about to gain or lose while the composer's band moves.
  // The spacer effect (below) writes it beside the spacer's own paint and hands it to the hook's
  // `scrollToBottom`: a tail-follow that fires during a composer gesture lands on the tail as the
  // band settles, not on the height the band had a frame ago.
  const composerBandPendingDeltaRef = useRef(0);

  const {
    loading, error, messages, activeToolResults, entryIds, historyCursor, hasEarlierMessages, historyAfterCursor, hasLaterMessages, loadNewerMessages, streamingStore,
    syncScrollToTail,
    tailFollowAttachedRef,
    agentRunning, stopping, bashRunning, pendingBash, modelNames, modelList, modelError, modelScopeWarnings, modelThinkingLevels, modelThinkingLevelMaps, toolPreset, thinkingLevel,
    retryInfo, contextUsage, forkingEntryId, summarizationRetry, automation, handleSetAutomation,
    isCompacting, compactError, compactNotice, compactResult, displayModel: displayModelValue, modelSwitching, sessionStats,
    slashCommands, slashCommandsLoading, queuedMessages,
    notices, extensionDialog, waitingExtensionDialogCount, extensionCustomUi, waitingExtensionCustomUiCount, extensionStatuses, extensionWidgets, respondToExtensionUi, sendExtensionCustomInput, setNoticePaused,
    taskPlanSeed,
    isAutoModelSelection,
    isAutoThinkingSelection,
    defaultModel,
    savedDefaultThinkingLevel,
    agentPhase,
    runningToolCallIds,
    runStall,
    addNotice,
    isNew,
    editEntryId,
    editDraftKey,
    showScrollToBottom,
    historySessionId,
    sessionIdRef, scrollContainerRef,
    lastUserMsgRef, promptAnchorActive, promptAnchorActiveRef,
    branchSummaryPending, handleAbortBranchSummary, routedModel,
    handleSend, handleSendLater, handleAbort, handleAbortRetry, startSideChat, handleBranchInNewChat, handleEditContent, cancelEdit, handleModelChange,
    promptEntranceTarget, completePromptEntrance, failPromptEntrance, sendLaterOptimistic,
    handleSendNowTask, sendNowInFlight,
    handleCompact, handleSteer, handleFollowUp, handlePromptWithStreamingBehavior, handleAbortCompaction, handleQueuedMessageAction,
    retryLoad,
    dismissModelScopeWarnings,
    handleRecallQueue,
    handleBuiltinSlashCommand,
    handleToolPresetChange, handleChatAccessRebuilt, handleThinkingLevelChange, handleSetDefaultModel, handleSetDefaultThinkingLevel, loadSlashCommands, scrollUserMsgToTop,
    loadContext, activeLeafId, scrollToBottom, scrollToMessage,
  } = useAgentSession({
    session, sessionRunning, newSessionCwd, newSessionDraftKey, onAgentEnd: wrappedOnAgentEnd, onSendNowRunningChange, onAttentionNeeded, onSessionCreated, onSessionForked, onSideSession,
    chatWorkspace: chatOnly,
    modelsRefreshKey, chatInputRef, editChatInputRef: editComposerRef, onBranchDataChange, onSystemPromptChange, onSystemToolsChange, onSystemInfoLoaderChange, onSessionStatsPanelOpen,
    onOpenBackgroundTasks,
    onOpenSettings,
    composerBandPendingDelta: () => composerBandPendingDeltaRef.current,
    deferInitialScroll: Boolean(pendingScrollRestore),
    onScrollPositionChange,
    loadedWindow,
  });
  // The streamed reply lives in the streaming store, not in this page's state. The page asks the
  // store for the two booleans its layout reads — they flip at the run's edges, not per token —
  // and only StreamingReply subscribes to the message itself.
  const isStreaming = useStreamingSelector(streamingStore, selectIsStreaming);
  const hasStreamingContent = useStreamingSelector(streamingStore, selectHasStreamingContent);
  // The writes that land in the streamed reply, as a cheap fingerprint: a text delta must not
  // re-run the whole-turn file scan, only the moments a tool call appears or its arguments grow.
  const streamingToolCalls = useStreamingSelector(streamingStore, selectStreamingToolCallFingerprint);
  const sessionBusy = agentRunning || bashRunning;
  /**
   * The Send Later prompts this conversation is still waiting for, as its waiting cards.
   *
   * The card is derived from the Scheduled task, so everything that ends the wait ends the row by
   * that one route — the composer's ×, the Scheduled page's Delete, and the run that finally
   * delivers the prompt — and a reload of the conversation still shows the wait. `runDeliveries`
   * retires the card in the frame its prompt's bubble arrives, not when the list refetch lands.
   *
   * `messages` is the third arrival and the only one that cannot be late: the conversation's own
   * rows. A prompt the reader can already see here, with its pictures, must not be shown a second
   * time by the dashed card under it — that pair is the report "when the Send Later message was
   * triggered, the images and prompt were duplicated once". It is asked last, and only for the few
   * tasks that survived the store's two tests, so the scan costs an ordinary render nothing.
   */
  const folderDockIds = useMemo(
    () => new Set(isNew ? readSendLaterDockIds(newSessionCwd) : []),
    // The record is per-folder. A shell page move for the folder (handleNewSession clears
    // the record, the sidebar's send-later row marks it) remounts the page, so those
    // writes re-read on their own. The page's OWN claim does not: scheduling a prompt from
    // this New Session page writes the task id into the record (useAgentSession's
    // markSendLaterDockPage) in the same beat that drops the optimistic row, so the read
    // follows the task store - the real waiting card replaces the optimistic row at once.
    // Read once at mount, the Set stayed blank and the page fell back to the empty welcome
    // with no card (the report: a Send Later press on a New Session page "returns to the
    // default new session page without any prompt").
    [isNew, newSessionCwd, scheduledTasks],
  );
  const pendingSendLater = useMemo(
    () => pendingSendLaterTasks(
      scheduledTasks,
      session?.id ?? null,
      sendLaterDeliveredTaskIds(runDeliveries, session?.id),
      messages,
      isNew ? newSessionCwd : null,
      sendNowInFlight,
      folderDockIds,
    ),
    [scheduledTasks, session?.id, runDeliveries, messages, isNew, newSessionCwd, sendNowInFlight, folderDockIds],
  );

  // The create's answer replaces the optimistic Creating row with the real card in the same slot.
  // The Creating row already shows the pill AND the three round plates (disabled), so the swap
  // beat must not replay the row's entrance: the second flight, about a second after the click,
  // is the report "the send now, edit and x show up 1 second later using a different
  // animation". A task id that first joins on the beat the optimistic row leaves is quiet for
  // the life of this dock; rows that arrive on their own (a second prompt queued, a task
  // landing from another device) keep the entrance. Refs are written during render, idempotently:
  // the quiet mark is a fact about the commit, and the class must never be applied in a LATER
  // render — applying `animation` later starts it (the outbox rows' rule, components/ChatInput.tsx
  // `useComposerBandSettled`).
  const sendLaterSeenIdsRef = useRef<Set<string>>(new Set());
  const sendLaterQuietIdsRef = useRef<Set<string>>(new Set());
  const sendLaterPrevOptimisticRef = useRef(sendLaterOptimistic);
  const sendLaterSwapBeat = sendLaterOptimistic === null && sendLaterPrevOptimisticRef.current !== null;
  sendLaterPrevOptimisticRef.current = sendLaterOptimistic;
  for (const task of pendingSendLater) {
    if (!sendLaterSeenIdsRef.current.has(task.id)) {
      sendLaterSeenIdsRef.current.add(task.id);
      if (sendLaterSwapBeat) sendLaterQuietIdsRef.current.add(task.id);
    }
  }

  /**
   * The waiting row's pencil: the prompt's words, pictures and attached files come back to this
   * conversation's composer (the composer's own restore path) with the moment armed above the card,
   * so the same Send schedules the edited prompt. The answer is whether the box took them — the row
   * deletes the task only on a true, so a prompt is never left with no composer and no schedule.
   *
   * The dock's card is the target, never the "Edit from here" row's card: that box is a rewrite of
   * one prompt, and a scheduled prompt is not that prompt.
   */
  const editScheduledPrompt = useCallback((task: ScheduledTaskView): boolean => {
    const composer = chatInputRef?.current;
    if (!composer) return false;
    composer.restoreScheduledPrompt(task.prompt, task.images, sendLaterMomentMs(task));
    return true;
  }, [chatInputRef]);

  // "Send now" on a row scheduled by folder on this page's New Session: the task has no
  // conversation yet, so the page takes the ordinary send's road - the same session reservation a
  // normal send makes, then the task is retargeted at that conversation and run. The page travels
  // with the prompt (the welcome yields, the header names the conversation), the prompt arrives as
  // an ordinary user row, and the sidebar carries a normal conversation row. Running the task
  // unseen - the old behaviour - prompted a conversation the reader could not reach: the page
  // stayed empty and the new row hid under the Scheduled relation.

  // The prompt a scheduled run delivers starts a run **in this conversation**. The scheduled
  // store's own event frames are the fast path for retiring that prompt's waiting card, and this
  // is the guarantee under it: the conversation began working, so a prompt scheduled into it may
  // have just landed, and the list is re-read. A shared per-browser stream can go quiet (its leader
  // tab is throttled, a reconnect is mid-flight), and a card that keeps waiting after its prompt
  // arrived shows the reader their words twice — one of them a dashed box with a × on it.
  // One `GET` per run start, on the store's own debounce, so a send from this composer is no cost.
  const conversationRunningRef = useRef(agentRunning);
  useEffect(() => {
    const wasRunning = conversationRunningRef.current;
    conversationRunningRef.current = agentRunning;
    if (!wasRunning && agentRunning) void refreshScheduledTasks();
  }, [agentRunning]);
  // A background subagent keeps working after the main turn ends. The header counts it;
  // the composer must act on it: an idle card with a send arrow asked for a prompt while
  // a run was going, and the only Stop in the app was in the Agents panel.
  const subagentsRunning = (runningSubagentIds?.length ?? 0) > 0;
  const runningSubagentIdsRef = useRef<string[]>([]);
  runningSubagentIdsRef.current = runningSubagentIds ?? [];
  const handleAbortSubagents = useCallback(() => {
    // The Agents panel's Stop, per run (app/api/subagents/[id]: abortSubagent).
    const ids = runningSubagentIdsRef.current;
    for (const id of ids) {
      void fetch(`/api/subagents/${encodeURIComponent(id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "abort" }),
      }).then((res) => {
        if (res.ok) return;
        addNotice({ type: "error", message: t("chat.stopSubagentsFailed") });
      }).catch(() => {
        addNotice({ type: "error", message: t("chat.stopSubagentsFailed") });
      });
    }
  }, [addNotice, t]);
  const handleAbortBackgroundTasks = useCallback(() => {
    // The composer's Stop when only background tasks are running (components/ChatInput.tsx). No
    // ids are sent: the server reads this conversation's registry once, freezes what is running
    // at that instant and stops that set, in the extension. The card then shows the rows settle.
    const sessionId = session?.id;
    if (!sessionId) return;
    void fetch("/api/background-tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: sessionId, action: "stop-all", allRunning: true }),
    }).then((res) => {
      if (res.ok) return;
      addNotice({ type: "error", message: t("backgroundTasks.stopFailed") });
    }).catch(() => {
      addNotice({ type: "error", message: t("backgroundTasks.stopFailed") });
    });
  }, [addNotice, session?.id, t]);
  // A refused thinking level's error opens Settings › Models on that model.
  const openModelSettings = useCallback((provider: string, modelId: string) => {
    rememberModelSettingsFocus(provider, modelId);
    onOpenSettings?.("models");
  }, [onOpenSettings]);
  // A chat's folder and whether it may use the computer; the server owns both.
  const chatAccess = useChatAccess(session?.id, chatOnly && Boolean(session) && !isNew, handleChatAccessRebuilt);
  const handleToggleChatUnlocked = useCallback((nextUnlocked: boolean) => {
    if (sessionBusy) {
      addNotice({ type: "error", message: t("chat.chatUnlockBusy") });
      return;
    }
    void chatAccess?.setUnlocked(nextUnlocked);
  }, [addNotice, chatAccess, sessionBusy, t]);
  // The model asked for a shell this chat does not have: offer the permission right here.
  const chatNeedsShell = Boolean(
    chatAccess?.state.available && !chatAccess.state.unlocked && !sessionBusy && lastTurnHitChatShellBlock(messages),
  );
  // The other way a chat withholds the computer: an extension the project has installed — the task
  // manager's `bg_run`, say — is not declared to a locked chat's model, so the model cannot call
  // it and answers in a developer's words about tool schemas, which leaves the user reading about
  // function lists instead of being asked. The reply that names a withheld tool is the need, and
  // the answer is the switch the chat already has: let it use this computer, and ask again. The
  // coding tools are not measured this way — a chat refuses one by name when the model calls it,
  // and that refusal is the `chatNeedsShell` case above.
  const chatUnavailableToolName = chatAccess
    && chatAccess.state.available
    && !chatAccess.state.unlocked
    && !sessionBusy
    && !chatNeedsShell
    ? lastTurnNamesUnavailableTool(messages, chatAccess.state.unavailableTools)
    : null;
  const chatNeedsComputer = chatNeedsShell || chatUnavailableToolName !== null;
  // The desktop window stays hidden until the conversation it opens on is
  // loaded (or its load failed and the error is what the user will see).
  useReportDesktopReady(!loading, "chat");
  const [newSessionSubmissionPending, setNewSessionSubmissionPending] = useState(false);
  const handleSubmissionPendingChange = useCallback((pending: boolean) => {
    setNewSessionSubmissionPending(pending && isNew);
  }, [isNew]);
  const [quoteInputOpen, setQuoteInputOpen] = useState(false);
  const [quoteSubmitting, setQuoteSubmitting] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const quotePopoverRef = useRef<HTMLDivElement | null>(null);
  const messageContentRef = useRef<HTMLDivElement | null>(null);
  // Every close, from any cause, resets the strip's own panels. The hook owns the
  // captured selection and the page's selection; the small composer and the error
  // line are ChatWindow's.
  const resetQuotePanels = useCallback(() => {
    setQuoteInputOpen(false);
    setQuoteError(null);
  }, []);
  // The strip's capture and every dismissal live in one place, with the phone's
  // gestures pinned beside them: a strip that outlived a tap, a strip that
  // reopened on the tap's own `pointerup`, and a strip that wiped the reader's
  // drag-select are all three the same control seen from three sides.
  const {
    selection: quotedSelection,
    captureFromPointerUp: captureQuotedSelection,
    close: closeQuotedSelection,
    setInputOpen: setQuoteToolbarInputOpen,
    setSubmitting: setQuoteToolbarSubmitting,
  } = useSelectionToolbar({
    enabled: quoteSelectionEnabled,
    rootRef: messageContentRef,
    toolbarRef: quotePopoverRef,
    onClose: resetQuotePanels,
  });
  const setQuoteSubmittingRun = useCallback((submitting: boolean) => {
    setQuoteSubmitting(submitting);
    setQuoteToolbarSubmitting(submitting);
  }, [setQuoteToolbarSubmitting]);
  // The composer's corner. A long prompt is written in a tall editor, not in a
  // two-hundred-pixel box that scrolls, and on a phone the corner is the only way to
  // reach it. Remembered per device: it is a way of writing, not a per-session fact.
  // Read the saved preference once. ChatInput owns subsequent expansion state so the
  // expand/collapse interaction never re-renders this transcript-heavy component.
  const [initialComposerExpanded] = useState(() => getPrefBool(APP_PREF_KEYS.composerExpanded, false));
  const handleComposerExpanded = useCallback((next: boolean) => {
    setPrefBool(APP_PREF_KEYS.composerExpanded, next);
  }, []);

  const quoteChatInputRef = useRef<ChatInputHandle | null>(null);

  useEffect(() => {
    if (!quoteSelectionEnabled) closeQuotedSelection();
  }, [quoteSelectionEnabled, closeQuotedSelection]);

  // "Ask in side chat" opens the strip's small composer with the quote in it.
  // The toolbar's own ref is written first, in the same gesture, because the
  // click clears the page selection and the `selectionchange` that follows must
  // not read as the strip's reason for existing having gone away. The quote text
  // itself lands in the composer from the effect below, once it is mounted.
  const openQuoteInput = useCallback(() => {
    setQuoteToolbarInputOpen(true);
    setQuoteInputOpen(true);
    setQuoteError(null);
    window.getSelection()?.removeAllRanges();
  }, [setQuoteToolbarInputOpen]);

  useEffect(() => {
    if (!quoteInputOpen || !quotedSelection) return;
    quoteChatInputRef.current?.insertIfEmpty(buildQuotedSelection(quotedSelection.text));
  }, [quoteInputOpen, quotedSelection]);

  useLayoutEffect(() => {
    const popover = quotePopoverRef.current;
    if (!popover || !quotedSelection) return;
    const viewport = window.visualViewport;
    const position = () => {
      const rect = popover.getBoundingClientRect();
      const top = viewport?.offsetTop ?? 0;
      const left = viewport?.offsetLeft ?? 0;
      popover.style.top = `${Math.max(top + 8, Math.min(quotedSelection.top, top + (viewport?.height ?? window.innerHeight) - rect.height - 8))}px`;
      popover.style.left = `${Math.max(left + 8, Math.min(quotedSelection.left - rect.width / 2, left + (viewport?.width ?? window.innerWidth) - rect.width - 8))}px`;
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(popover);
    window.addEventListener("resize", position);
    viewport?.addEventListener("resize", position);
    viewport?.addEventListener("scroll", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      viewport?.removeEventListener("resize", position);
      viewport?.removeEventListener("scroll", position);
    };
  }, [quotedSelection, quoteInputOpen, quoteError]);


  // C3 (upstream): the selection goes into the composer as a Markdown quote at
  // the caret, in a paragraph of its own, with a blank line to type after.
  const quoteSelectionHere = useCallback(() => {
    if (!quotedSelection) return;
    chatInputRef?.current?.insertQuote(buildQuotedSelection(quotedSelection.text));
    // No `removeAllRanges()` here: inserting focuses the composer, and that
    // focus already collapses the page's selection. Calling it afterwards also
    // clears the composer's own selection and drops its caret to offset 0
    // (upstream #1319), so the quote would be typed in front of instead of after.
    closeQuotedSelection();
  }, [chatInputRef, quotedSelection, closeQuotedSelection]);

  // C1: "Ask in side chat" forks this session, named after the selection, and
  // sends the quote and question there; the main chat stays where it is.
  const askSelectionInSideChat = useCallback(async (prompt: string) => {
    if (quoteSubmitting || !prompt.trim() || !quotedSelection) return;
    setQuoteSubmittingRun(true);
    setQuoteError(null);
    unlockAudio?.();
    try {
      const refusal = await startSideChat(prompt, quotedSelection.text);
      if (refusal === null) {
        closeQuotedSelection();
        return;
      }
      quoteChatInputRef.current?.restoreSubmission(prompt);
      setQuoteError(refusal);
    } catch (error) {
      quoteChatInputRef.current?.restoreSubmission(prompt);
      setQuoteError(errorMessage(error));
    } finally {
      setQuoteSubmittingRun(false);
    }
  }, [quotedSelection, quoteSubmitting, closeQuotedSelection, setQuoteSubmittingRun, startSideChat, unlockAudio]);

  // C1: the composer's Side chat button while a run streams sends the draft there.
  const askInSideChat = useCallback(async (message: string) => {
    let refusal: string | null;
    try {
      refusal = await startSideChat(message);
    } catch (error) {
      refusal = errorMessage(error);
    }
    if (refusal === null) return;
    chatInputRef?.current?.restoreSubmission(message);
    addNotice({ type: "error", message: refusal });
  }, [addNotice, chatInputRef, startSideChat]);

  const initialPromptSentRef = useRef(false);
  useEffect(() => {
    if (loading || error || !initialPrompt || initialPromptSentRef.current) return;
    initialPromptSentRef.current = true;
    onInitialPromptConsumed?.();
    void handleSend(initialPrompt);
  }, [initialPrompt, loading, error, handleSend, onInitialPromptConsumed]);

  const conversationTurns = useMemo<ConversationTurnLocation[]>(() => {
    const turns: ConversationTurnLocation[] = [];
    for (let userIdx = 0; userIdx < messages.length; userIdx++) {
      const question = getUserInputText(messages[userIdx]);
      if (!question) continue;
      let answer: string | null = null;
      for (let idx = userIdx + 1; idx < messages.length && messages[idx].role !== "user"; idx++) {
        answer = getAssistantPreviewText(messages[idx]) ?? answer;
      }
      turns.push({ index: turns.length, question, answer });
    }
    return turns;
  }, [messages]);

  // The conversation's newest reply owns its newest thinking block, and that one
  // opens by default even with the "expand thinking blocks by default" switch off:
  // it is the reasoning behind the answer the user is looking at. While a reply is
  // streaming it is the live reply that owns that block, so the loaded list yields.
  const lastAssistantIndex = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index].role === "assistant") return index;
    }
    return -1;
  }, [messages]);

  // How long each turn took, keyed by the reply that closes it — the same message that
  // carries the footer timestamp. MessageView shows it beside Copy as `0h31m10s`, the
  // shape the completion notification uses. A turn whose last response predates pi's
  // `durationMs` has no known end, so it stays blank rather than guessed.
  const turnDurationByIndex = useMemo(() => {
    const durations = new Map<number, number>();
    let anchorIdx = -1;
    for (let idx = 0; idx < messages.length; idx++) {
      if (getUserInputText(messages[idx])) anchorIdx = idx;
      if (messages[idx].role !== "assistant" || anchorIdx < 0) continue;
      let closesTurn = true;
      for (let j = idx + 1; j < messages.length; j++) {
        const role = messages[j].role;
        if (role === "user") break;
        if (role === "assistant") {
          closesTurn = false;
          break;
        }
      }
      if (!closesTurn) continue;
      const ms = getTurnDurationMs(messages, anchorIdx, idx + 1);
      if (ms !== undefined) durations.set(idx, ms);
    }
    return durations;
  }, [messages]);

  // Fork/navigate stay referentially stable across busy transitions; gating
  // happens at call time (ref). Toggling these props between undefined and a
  // function would defeat every MessageView memo twice per agent turn.
  const sessionBusyRef = useRef(sessionBusy);
  sessionBusyRef.current = sessionBusy;


  // One sound when a dialog appears with none on screen. A dialog queued behind
  // another one surfaces the moment the user answers that one, so it stays quiet.
  useEffect(() => {
    const surfaced = Boolean(extensionDialog) && !extensionDialogShownRef.current;
    extensionDialogShownRef.current = Boolean(extensionDialog);
    if (!completionNotificationsEnabled || !surfaced) return;
    playDoneSoundRef.current();
  }, [completionNotificationsEnabled, extensionDialog]);

  // Register the abort handler for the global Esc shortcut
  // A side chat's tab leaves it to the main chat (C1).
  useEffect(() => {
    if (!panel) registerAbortHandler(sessionBusy ? handleAbort : subagentsRunning ? handleAbortSubagents : backgroundTasksRunning > 0 ? handleAbortBackgroundTasks : null);
  }, [panel, sessionBusy, subagentsRunning, backgroundTasksRunning, handleAbort, handleAbortSubagents, handleAbortBackgroundTasks]);

  // --- Lazy-load historical messages ---
  // Only render the last N messages initially. When the user scrolls to the
  // top, load another page while keeping the scroll position stable.
  const lazyLoadSessionKey = session?.id ?? newSessionCwd ?? null;
  const [visibleCount, setVisibleCount] = useState(
    () => (lazyLoadSessionKey != null ? sessionVisibleCounts.get(lazyLoadSessionKey) : undefined) ?? VISIBLE_PAGE_SIZE,
  );
  const [appliedLazyLoadSessionKey, setAppliedLazyLoadSessionKey] = useState(lazyLoadSessionKey);
  // The sentinel is the reader's only affordance for older history, so it is state and
  // not only a ref: the observer has to be pointed at the element that is on screen, and
  // a sentinel that opens over already-loaded rows moves no cursor, so an effect keyed on
  // the cursor never re-ran and the row sat unobserved in front of the reader.
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const [sentinelEl, setSentinelEl] = useState<HTMLDivElement | null>(null);
  const setSentinelElement = useCallback((node: HTMLDivElement | null) => {
    sentinelRef.current = node;
    setSentinelEl(node);
  }, []);
  // Rows the page holds above the rendered window. The sentinel offers them, so asking
  // must reveal them — not ask the server for a page already in hand.
  const hiddenRowsAboveRef = useRef(0);
  const prevScrollDistanceRef = useRef<number | null>(null);
  // The row the viewport was standing on when an older page started loading.
  // Kept for a short window so content that grows after the prepend (deferred
  // code highlighting, images, a Mermaid render) cannot move the view.
  const scrollAnchorRef = useRef<{ entryId: string; top: number; until: number } | null>(null);
  // True while the conversation's first band measurement finds the viewport at the tail: the mount
  // lands the spacer and leaves the view at the tail, and this is the one read that decides it.
  // Nothing else moves the scrollport for a band change — the band grows over the transcript and the
  // space opens below the reader's row (`lib/chat-composer-follow.ts`). The reader's own wheel, touch
  // or key (`cancelScrollAnchor`) clears it, so a conversation opened mid-scroll never gets its
  // mount write.
  const composerRidingTailRef = useRef(false);
  // One ask, one token: a cursor for a fetch, the window for a reveal. Declared with the rest of
  // the paging state because the session-switch block below clears it during render.
  const olderAskRef = useRef<{ token: string; at: number } | null>(null);
  // The paging right, with an owner and an age.
  //
  // This used to be a boolean cleared in a `finally` that runs only when the request settles,
  // plus a check evaluated *before* the reader's click is allowed through. A page queued behind
  // the conversation's long-lived SSE streams never settles, so the row froze on "loading…" and
  // every ask — the observer, the re-check and the click — returned from the busy check for the
  // rest of the open conversation; the only release lived in the session-switch block. The lock
  // is owned, so a settlement can never free a right it does not own, and a click can take the
  // row back once the hold is older than the request's own retry budget.
  const historyPageLockRef = useRef<HistoryPageLock | null>(null);
  if (!historyPageLockRef.current) historyPageLockRef.current = createHistoryPageLock();
  const appliedHistoryLeafRef = useRef(activeLeafId);
  // Settles that left the reader exactly where they were. The row stops asking on its own past a
  // small budget, because a conversation whose server answer is empty is not a loop to hammer.
  const noProgressRef = useRef(0);
  // The cursor the last fetch asked from, kept for the settle: the window has to move past it for
  // the page to have gained the reader anything. Declared with the paging state because the
  // session-switch reset clears it during render.
  const lastAskCursorRef = useRef<string | null>(null);
  // Bumped by every settle. The observer fires on a *crossing* and the re-check is keyed to the
  // row's own inputs, so a settle that prepends nothing re-arms nothing: the reader is parked at
  // the top, the row never leaves the viewport, no crossing happens, and "scroll up many times"
  // is answered by silence. The settle is an arm.
  const [olderSettleSeq, setOlderSettleSeq] = useState(0);
  // The row's own "loading…" news, so a click on the sentinel is answered on screen.
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadingNewer, setLoadingNewer] = useState(false);
  const newerRetryUntilRef = useRef(0);
  const newerNoProgressRef = useRef(0);
  const [newerSentinelEl, setNewerSentinelEl] = useState<HTMLDivElement | null>(null);
  const restoreStartedRef = useRef(false);
  const pendingScrollRestoreRef = useRef(pendingScrollRestore);
  pendingScrollRestoreRef.current = pendingScrollRestore;
  const [pendingSearchScroll, setPendingSearchScroll] = useState<Props["searchTarget"]>(null);

  // Phase 6: the window the page renders is the input to the hook's retention
  // policy, and the policy's ceiling is the navigation bound: a page can render
  // as many rows as the reader navigated to, never more.
  loadedWindowVisibleCountRef.current = visibleCount;
  loadedWindowKeepRef.current = [
    scrollAnchorRef.current?.entryId,
    pendingSearchScroll?.entryId,
    pendingScrollRestore?.anchorEntryId,
  ].filter((id): id is string => Boolean(id));
  /** Grow the rendered window, bounded by the navigation cap. */
  const growVisibleCount = useCallback(
    (next: number | ((current: number) => number)) => setVisibleCount((current) => (
      Math.min(Math.max(current, typeof next === "function" ? next(current) : next), MAX_NAVIGATED_LOADED_MESSAGES)
    )),
    [],
  );

  // ChatWindow intentionally stays mounted across session switches. Reset all
  // per-viewport state during render so the next commit cannot paint the old
  // session's window or consume its pending restoration state.
  if (lazyLoadSessionKey !== appliedLazyLoadSessionKey) {
    if (appliedLazyLoadSessionKey != null) {
      sessionVisibleCounts.set(appliedLazyLoadSessionKey, visibleCount);
    }
    setAppliedLazyLoadSessionKey(lazyLoadSessionKey);
    setVisibleCount(
      (lazyLoadSessionKey != null ? sessionVisibleCounts.get(lazyLoadSessionKey) : undefined)
        ?? VISIBLE_PAGE_SIZE,
    );
    const nextPosition = searchTarget ? null : initialScrollPosition ?? null;
    setPendingScrollRestore(nextPosition && !nextPosition.atBottom ? nextPosition : null);
    setRestoreAnchorReady(false);
    restoreStartedRef.current = false;
    // End the outgoing conversation's page: abort the request, drop the right it owned, forget
    // its ask latch and its no-progress budget. This is the reset that made a session switch
    // "fix" a dead row, and it must not be the only one.
    historyPageLockRef.current?.invalidate();
    olderAskRef.current = null;
    noProgressRef.current = 0;
    lastAskCursorRef.current = null;
    setLoadingOlder(false);
    setLoadingNewer(false);
    newerRetryUntilRef.current = 0;
    newerNoProgressRef.current = 0;
    prevScrollDistanceRef.current = null;
    scrollAnchorRef.current = null;
    setPendingSearchScroll(null);
  }
  useEffect(() => {
    if (appliedHistoryLeafRef.current === activeLeafId) return;
    appliedHistoryLeafRef.current = activeLeafId;
    // A leaf switch makes both page cursors stale. Abort the shared request and invalidate its
    // lock before the new branch's scroll sentinels can issue another page.
    historyPageLockRef.current?.invalidate();
    olderAskRef.current = null;
    noProgressRef.current = 0;
    lastAskCursorRef.current = null;
    newerRetryUntilRef.current = 0;
    newerNoProgressRef.current = 0;
    setLoadingOlder(false);
    setLoadingNewer(false);
    // A live append advances the active leaf without changing the row the reader is anchored to.
    // Keep that anchor when its entry is still retained; a real branch switch whose anchor is no
    // longer present still clears it so the new branch cannot inherit an obsolete viewport.
    const anchorEntryId = scrollAnchorRef.current?.entryId;
    const anchorStillRetained = Boolean(anchorEntryId && entryIds.includes(anchorEntryId));
    if (!anchorStillRetained) {
      prevScrollDistanceRef.current = null;
      scrollAnchorRef.current = null;
    }
  }, [activeLeafId, entryIds]);

  const searchMessage = messages[entryIds.indexOf(pendingSearchScroll?.entryId ?? "")];
  const searchBlock = searchMessage?.role === "assistant"
    ? (pendingSearchScroll?.blockIndex === undefined
      ? searchMessage.content.find((block) => block.type === "text")
      : searchMessage.content[pendingSearchScroll.blockIndex])
    : undefined;
  const searchHistoryRef = useRef({ entryIds, historyCursor, hasEarlierMessages });
  searchHistoryRef.current = { entryIds, historyCursor, hasEarlierMessages };
  const scrollMemorySessionIdRef = useRef(session?.id ?? null);
  scrollMemorySessionIdRef.current = session?.id ?? null;
  const onScrollPositionChangeRef = useRef(onScrollPositionChange);
  onScrollPositionChangeRef.current = onScrollPositionChange;

  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    const content = messageContentRef.current;
    if (!container || !content) return;
    return () => {
      const sessionId = scrollMemorySessionIdRef.current;
      const savePosition = onScrollPositionChangeRef.current;
      if (!sessionId || !savePosition) return;
      if (pendingScrollRestoreRef.current) return;
      if (isScrollAtTail(container.scrollTop, container.clientHeight, container.scrollHeight)) {
        savePosition(sessionId, { atBottom: true });
        return;
      }
      const viewportTop = container.getBoundingClientRect().top;
      const candidates = Array.from(content.children).flatMap((element) => {
        if (!(element instanceof HTMLElement) || !element.dataset.entryId) return [];
        const rect = element.getBoundingClientRect();
        return [{ entryId: element.dataset.entryId, top: rect.top, bottom: rect.bottom }];
      });
      const anchor = findChatScrollAnchor(candidates, viewportTop);
      if (!anchor) return;
      savePosition(sessionId, {
        atBottom: false,
        ...anchor,
        oldestEntryId: searchHistoryRef.current.historyCursor,
      });
    };
  }, [scrollContainerRef]);

  useEffect(() => {
    if (searchTarget) setPendingScrollRestore(null);
  }, [searchTarget]);

  useEffect(() => {
    const position = pendingScrollRestore;
    const sessionId = session?.id;
    if (!position || !sessionId || loading || searchTarget || restoreStartedRef.current) return;
    restoreStartedRef.current = true;
    let restoreLease: ReturnType<HistoryPageLock["begin"]> = null;

    const locate = async () => {
      const initialHistory = searchHistoryRef.current;
      if (initialHistory.entryIds.includes(position.anchorEntryId)) {
        growVisibleCount(initialHistory.entryIds.length * 2);
        setRestoreAnchorReady(true);
        return;
      }

      const lock = historyPageLockRef.current;
      // An app-driven navigation takes the row. Unlike an ordinary force ask, it supersedes
      // the in-flight page: abort the old owner before claiming, so this restore never runs
      // outside the shared lock and a straggler cannot release the restore's paging right.
      lock?.invalidate();
      setLoadingOlder(false);
      setLoadingNewer(false);
      restoreLease = lock?.begin(sessionId, { force: true, now: Date.now() }) ?? null;
      if (!restoreLease) {
        setRestoreAnchorReady(true);
        return;
      }
      const { owner: token, controller } = restoreLease;
      let before = initialHistory.historyCursor;
      let hasMore = initialHistory.hasEarlierMessages;
      // The transcript is `visibility: hidden` while this runs, so **every** way out of here has to
      // reveal it. The reveal used to live only on the happy path: `loadContext` answers a 404, a
      // runtime outage, a dead socket or its own deadline by THROWING, the exception escaped this
      // body (the `finally` only gave the paging right back), and the conversation stayed an empty
      // box with its header, its task card and its composer painted normally — the report "when I
      // switch to a session, the conversation area is empty", with no spinner and no Retry, until
      // the reader switched away and back. A restore that cannot finish is a scroll that did not
      // happen; the rows stay where the read put them and the tail is the safe place to stand.
      let reveal = true;
      try {
        while (hasMore && before && !controller.signal.aborted) {
          const context = await loadContext(sessionId, activeLeafId, before, { signal: controller.signal });
          if (controller.signal.aborted) {
            // The cleanup of this effect is the one that reveals a cancelled restore.
            reveal = false;
            return;
          }
          if (!context) {
            reveal = false;
            scrollToBottom("instant");
            setPendingScrollRestore(null);
            return;
          }
          growVisibleCount(current => current + Math.max(VISIBLE_PAGE_SIZE, context.messages.length * 2));
          if (context.entryIds.includes(position.anchorEntryId)) {
            // The anchor's own row owns the reveal: the layout effect scrolls to it.
            reveal = false;
            setRestoreAnchorReady(true);
            return;
          }
          if (context.oldestEntryId === position.oldestEntryId) break;
          before = context.oldestEntryId;
          hasMore = context.hasMore;
        }
      } catch {
        // A failed page read is not a lost conversation: the `finally` reveals the rows we have.
      } finally {
        if (lock?.owner() === token) {
          lock.finish(token);
          setLoadingOlder(false);
          setOlderSettleSeq((seq) => seq + 1);
        }
        if (reveal && !controller.signal.aborted) {
          scrollToBottom("instant");
          setPendingScrollRestore(null);
        }
      }
    };

    void locate();
    return () => {
      if (restoreLease && historyPageLockRef.current?.owner() === restoreLease.owner) {
        historyPageLockRef.current.invalidate();
      }
      // A leaf advance can happen while a live message arrives. Keep the requested anchor and
      // let the effect restart against the new leaf; if that branch no longer contains the anchor,
      // the bounded walk reaches its end and reveals the tail. Clearing it here lost valid
      // restoration targets whenever a run appended a message during the walk.
      restoreStartedRef.current = false;
    };
  }, [activeLeafId, loadContext, loading, pendingScrollRestore, scrollToBottom, searchTarget, session?.id, growVisibleCount]);

  useLayoutEffect(() => {
    const position = pendingScrollRestore;
    const content = messageContentRef.current;
    if (!position || !content || searchTarget) return;
    const element = Array.from(content.children).find((candidate) => (
      candidate instanceof HTMLElement && candidate.dataset.entryId === position.anchorEntryId
    ));
    if (element instanceof HTMLElement) {
      // An app-driven jump owns the viewport: the prepend's anchor is done.
      scrollAnchorRef.current = null;
      scrollToMessage(element, position.anchorOffset);
      setPendingScrollRestore(null);
      return;
    }
    if (restoreAnchorReady) {
      scrollAnchorRef.current = null;
      scrollToBottom("instant");
      setPendingScrollRestore(null);
    }
  }, [entryIds, pendingScrollRestore, restoreAnchorReady, scrollToBottom, scrollToMessage, searchTarget, visibleCount, growVisibleCount]);

  useEffect(() => {
    if (!searchTarget || loading) return;
    let searchLease: ReturnType<HistoryPageLock["begin"]> = null;
    const locate = async () => {
      const history = searchHistoryRef.current;
      let found = history.entryIds.includes(searchTarget.entryId);
      if (!found && !sessionBusy && history.hasEarlierMessages && history.historyCursor) {
        const lock = historyPageLockRef.current;
        searchLease = lock?.begin(searchTarget.sessionId, { force: true, now: Date.now() }) ?? null;
        if (searchLease) {
          setLoadingOlder(false);
          setLoadingNewer(false);
        }
        // Claimed and released in a `finally`, and the read is bounded: this await used to be a
        // bare fetch with no deadline, so a page queued behind the conversation's SSE streams
        // never returned and never gave the paging right back — every later scroll-up on the
        // sentinel then met a busy check for the rest of the open conversation.
        try {
          if (searchLease) {
            const container = scrollContainerRef.current;
            if (container) prevScrollDistanceRef.current = captureScrollDistance(container.scrollHeight, container.scrollTop);
            // ponytail: one extra page of 200 entries; deeper or other-branch hits just open the session.
            const context = await loadContext(searchTarget.sessionId, activeLeafId, history.historyCursor, { tail: 200, signal: searchLease.signal });
            found = Boolean(context && context.entryIds.includes(searchTarget.entryId));
          }
        } finally {
          if (searchLease && lock?.owner() === searchLease.owner) lock.finish(searchLease.owner);
          setOlderSettleSeq((seq) => seq + 1);
        }
      }
      if (searchLease?.signal.aborted) return;
      if (found) {
        prevScrollDistanceRef.current = null;
        growVisibleCount((searchHistoryRef.current.entryIds.length + 200) * 2);
        setPendingSearchScroll(searchTarget);
      } else {
        onSearchTargetHandled?.(searchTarget);
      }
    };
    void locate();
    return () => {
      if (searchLease && historyPageLockRef.current?.owner() === searchLease.owner) {
        historyPageLockRef.current.invalidate();
      }
    };
  }, [searchTarget, loading, activeLeafId, sessionBusy, loadContext, onSearchTargetHandled, scrollContainerRef, growVisibleCount]);

  useLayoutEffect(() => {
    if (!pendingSearchScroll || pendingSearchScroll !== searchTarget) return;
    const selector = `[data-entry-id="${CSS.escape(pendingSearchScroll.entryId)}"]`;
    const element = scrollContainerRef.current?.querySelector<HTMLElement>(searchMessage?.role === "user" ? selector : `${selector} [data-search-target]`);
    if (element) {
      scrollAnchorRef.current = null;
      scrollToMessage(element);
      element.animate([
        { backgroundColor: "var(--bg-selected)" },
        { backgroundColor: "transparent" },
      ], { duration: 2500 });
    }
    setPendingSearchScroll(null);
    onSearchTargetHandled?.(pendingSearchScroll);
  }, [pendingSearchScroll, searchTarget, searchMessage, scrollContainerRef, scrollToMessage, onSearchTargetHandled]);

  /** Record the row the viewport is standing on, just before a prepend. */
  const captureScrollAnchor = useCallback((container: HTMLElement) => {
    const box = container.getBoundingClientRect();
    const rows: { entryId: string; top: number; bottom: number }[] = [];
    for (const el of container.querySelectorAll<HTMLElement>("[data-entry-id]")) {
      const entryId = el.getAttribute("data-entry-id");
      if (!entryId) continue;
      const rect = el.getBoundingClientRect();
      rows.push({ entryId, top: rect.top - box.top, bottom: rect.bottom - box.top });
    }
    const picked = pickScrollAnchor(rows, container.clientHeight);
    scrollAnchorRef.current = picked
      ? { ...picked, until: Date.now() + CHAT_SCROLL_ANCHOR_WINDOW_MS }
      : null;
    return scrollAnchorRef.current;
  }, []);

  /** Put the anchored row back at the distance it had, while the anchor is open. */
  const applyScrollAnchor = useCallback((container: HTMLElement) => {
    const anchor = scrollAnchorRef.current;
    if (!anchor) return false;
    if (Date.now() > anchor.until) {
      scrollAnchorRef.current = null;
      return false;
    }
    const row = container.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(anchor.entryId)}"]`);
    if (!row) return false;
    const now = row.getBoundingClientRect().top - container.getBoundingClientRect().top;
    const next = scrollTopForAnchor(
      container.scrollTop,
      now,
      anchor.top,
      container.scrollHeight,
      container.clientHeight,
    );
    if (Math.abs(next - container.scrollTop) > 0.5) container.scrollTop = next;
    return true;
  }, []);

  /** The user took the wheel: stop moving the viewport under them. */
  const cancelScrollAnchor = useCallback(() => {
    scrollAnchorRef.current = null;
    // The same rule for a composer band that is mid-move: a reader who starts a scroll in the
    // middle of a band change owns the view from that moment. The frame loop keeps painting the
    // spacer (it belongs to the layout, not to the view) and no scrollport write follows it.
    composerRidingTailRef.current = false;
  }, []);

  /** A row's "Expand" / "Collapse" grows the page under the finger. The reader was
   *  left in two bad places: the text that appeared pushed the row out of the viewport
   *  (a bubble that opens mid-conversation jumps), and a reader who was at the tail
   *  handed the viewport back to the stream's tail-follow, which snapped the
   *  conversation to its bottom — the page "goes to the bottom" by itself.
   *
   *  So the tapped row is anchored with the mechanism the older-pages prepend already
   *  uses: its top keeps its distance in the scrollport while the text appears. The
   *  window is short and expires on its own, and a reader who scrolls in the meantime
   *  is answered by the scroll listener, not by this anchor. */
  const handleContentToggle = useCallback((control: HTMLElement | null, entryIdHint?: string) => {
    const container = scrollContainerRef.current;
    if (!container || !control) return;
    const row = (entryIdHint
      ? container.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(entryIdHint)}"]`)
      : null) ?? control.closest<HTMLElement>("[data-entry-id]") ?? null;
    const entryId = row?.dataset.entryId ?? entryIdHint;
    if (!row || !entryId) return;
    const box = container.getBoundingClientRect();
    const controlTop = control.getBoundingClientRect().top - box.top;
    // Nothing to protect when the control is not on screen: the finger cannot have just
    // pressed it, and moving the page from here is the app moving it on its own.
    if (controlTop < 0 || controlTop > container.clientHeight) return;
    scrollAnchorRef.current = {
      entryId,
      top: row.getBoundingClientRect().top - box.top,
      until: Date.now() + CHAT_SCROLL_ANCHOR_WINDOW_MS,
    };
    // React commits the toggle before the next paint; a bubble whose cap is lifted keeps
    // settling over the frames after it, so the row is put back as the height arrives.
    requestAnimationFrame(() => requestAnimationFrame(() => applyScrollAnchor(container)));
    window.setTimeout(() => applyScrollAnchor(container), 200);
    window.setTimeout(() => applyScrollAnchor(container), 450);
  }, [applyScrollAnchor, scrollContainerRef]);

  // The older history the reader scrolls into. The sentinel row at the top of the
  // list is asked of one function, and that function is called from three places:
  // the IntersectionObserver (a *crossing* into view), the panel's own re-check
  // after a page lands or the window grows (a sentinel that stays visible across a
  // prepend is not a crossing, so no callback ever comes), and the reader's click.
  //
  // Asking hands over the oldest thing the sentinel can reach:
  //  - the rows this page already holds above the rendered window: reveal them,
  //    anchored, with no request at all — and when the server has nothing older,
  //    that is the *only* answer, which is why the row used to sit dead over rows
  //    the tab was already holding;
  //  - otherwise the server's next page, from the history cursor.
  //
  // One token is asked once, and the token names what the ask did: a cursor for a
  // fetch, the window for a reveal. The latch exists so a page that came back with
  // no rows is not hammered for the answer it already gave — it must not outlive a
  // page that made no progress. A fetch that threw, a fetch a concurrent reload made
  // stale, and a fetch whose cursor did not move all leave the cursor where it was;
  // a latch that kept it latched left "Load earlier messages" in front of the reader
  // for the rest of the session, and every scroll-up was answered by an instant
  // return. So the latch is dropped when a page lands on the same cursor, and a
  // cursor is askable again once the cooldown passes.
  // The latch is cleared when a page lands on the same cursor and a cursor is askable again once
  // the cooldown passes; the token rules themselves are `planOlderAsk`'s, pinned in
  // `lib/history-page-control.test.mjs`.
  useEffect(() => {
    olderAskRef.current = null;
  }, [session?.id, activeLeafId]);
  const loadOlderPage = useCallback((options?: { force?: boolean }) => {
    const container = scrollContainerRef.current;
    const sentinel = sentinelRef.current;
    if (!container || !sentinel) return;
    const force = options?.force === true;
    const lock = historyPageLockRef.current;
    if (!lock) return;
    const row = sentinel.getBoundingClientRect();
    const box = container.getBoundingClientRect();
    // The re-check asks only for a sentinel the reader can see, measured off the
    // container; a click is a reader who is already asking, so it is not measured.
    if (!force && (row.bottom <= box.top || row.top >= box.bottom)) return;

    // One decision, four callers. `lib/history-page-control.ts` owns the rule: reveal what this
    // tab holds *while revealing can do something* (at the window cap growing the window changes
    // nothing, and the older page the server would answer must then be asked for, not revealed
    // for ever); ask the server from the cursor; or say there is nothing this ask can reach.
    const sid = session?.id ?? sessionIdRef.current;
    const now = Date.now();
    const decision = planOlderAsk({
      hiddenRows: hiddenRowsAboveRef.current,
      visibleCount,
      loadedCount: messages.length,
      windowCap: MAX_NAVIGATED_LOADED_MESSAGES,
      hasEarlierMessages,
      cursor: historyCursor,
      loading: lock.isBusy({ force, now, sessionId: sid ?? undefined }),
      force,
      now,
      latch: olderAskRef.current,
      noProgress: noProgressRef.current,
    });

    if (decision.action === "reveal") {
      olderAskRef.current = { token: decision.token, at: now };
      // The reveal inserts rows above the viewport with the browser's own anchoring
      // off, so it is anchored exactly like a prepend: the row being read keeps its
      // distance, and the older rows arrive above it.
      captureScrollAnchor(container);
      prevScrollDistanceRef.current = captureScrollDistance(container.scrollHeight, container.scrollTop);
      growVisibleCount(getNextVisibleCount(visibleCount));
      return;
    }
    if (decision.action !== "fetch") return;

    const oldestId = decision.cursor;
    if (!sid) return;
    // The right is claimed for this request. A straggler settlement cannot release a right it
    // does not own, and a reader's click may take the row back from a hold older than the
    // request's own retry budget.
    const lease = lock.begin(sid, { force, now });
    if (!lease) return;
    const { owner: token, controller } = lease;
    olderAskRef.current = { token: oldestId, at: now };
    emitHistoryPaginationDiagnostic({
      phase: "request-start",
        direction: "older", sessionId: sid, leafId: activeLeafId,
      requestId: token.requestId, cursor: oldestId, loadedCount: messages.length, visibleCount,
    });
    // Remembered for the settle: the cursor this ask started from is what the window has to
    // move past for the page to have gained the reader anything.
    lastAskCursorRef.current = oldestId;
    setLoadingOlder(true);
    captureScrollAnchor(container);
    prevScrollDistanceRef.current = captureScrollDistance(container.scrollHeight, container.scrollTop);
    setLoadingNewer(false);
    void loadContext(sid, activeLeafId, oldestId, {
      signal: controller.signal,
      // The rows the reader scrolled up for are rendered in the same commit that prepends them.
      // The retention policy evicts from the head, and after a prepend the head *is* the page
      // that just arrived: growing the window in a later commit left the trim, which runs on the
      // prepend alone, free to drop the whole page (pages here are 300-411 rows against a 600-row
      // cap). The reader saw the list jitter and stayed where they were.
      onLanded: (rows, pageBytes) => {
        const take = landedRowsToRender(rows, pageBytes);
        if (take > 0) growVisibleCount((current) => current + take);
      },
    })
      .then((context) => {
        // A stale request may settle after its lock was reclaimed or invalidated by a
        // session/branch switch. It must not change the new reader's retry state.
        if (lock.owner() !== token) return;
        const settled = olderPageOutcome(context, oldestId, { aborted: controller.signal.aborted });
        emitHistoryPaginationDiagnostic({
          phase: "request-settled",
        direction: "older", sessionId: sid, leafId: activeLeafId,
          requestId: token.requestId, cursor: oldestId, outcome: settled.outcome,
          progress: settled.progress,
          returnedCount: context && typeof context === "object" ? context.messages?.length ?? 0 : 0,
          nextCursor: context && typeof context === "object" ? context.oldestEntryId ?? null : null,
          elapsedMs: Date.now() - token.at,
        });
        // A page that made no progress stays retryable. Keep its cursor latched with a timestamp:
        // planOlderAsk applies bounded exponential backoff, then the visible sentinel can retry
        // automatically. Dropping the latch here made every re-check immediately retry, while
        // the old no-progress budget eventually disabled automatic pagination altogether.
        if (!settled.progress) olderAskRef.current = { token: oldestId, at: Date.now() };
        // The cursor-settle effect below owns no-progress accounting. Counting here as well
        // double-incremented every unchanged-cursor result and made the retry backoff grow
        // twice as fast as the number of failed page attempts.
        if (settled.progress) noProgressRef.current = 0;
      })
      .finally(() => {
        // A request whose right was reclaimed is a straggler. In particular, it must not clear
        // the loading state or re-arm the sentinel for the newer request that owns the row now.
        if (lock.owner() !== token) return;
        lock.finish(token);
        setLoadingOlder(false);
        // The settle is an arm. The observer fires on a *crossing* and the re-check is keyed to
        // the row's own inputs, so a settle that prepended nothing re-armed nothing: the reader
        // parked at the top never produces a crossing, and every scroll-up met silence.
        setOlderSettleSeq((seq) => seq + 1);
      });
  }, [
    activeLeafId, captureScrollAnchor, growVisibleCount, hasEarlierMessages, historyCursor,
    loadContext, messages, scrollContainerRef, sessionIdRef, session?.id, visibleCount,
  ]);

  // A page whose rows the retention policy dropped leaves the published cursor where the ask
  // started. Count that as no progress so the next automatic ask uses a longer bounded cooldown;
  // never turn it into a permanent stop, because the reader must still be able to reach the
  // beginning of a long transcript by scrolling.
  useEffect(() => {
    const asked = lastAskCursorRef.current;
    if (!asked) return;
    lastAskCursorRef.current = null;
    if (historyCursor === asked) noProgressRef.current += 1;
  }, [historyCursor, olderSettleSeq]);

  const loadNewerPage = useCallback(async () => {
    const sid = session?.id ?? sessionIdRef.current;
    const askedCursor = historyAfterCursor ?? newestRetainedEntryId(entryIds);
    const now = Date.now();
    const lock = historyPageLockRef.current;
    const decision = planNewerAsk({
      hasLaterMessages,
      cursor: askedCursor,
      loading: loadingNewer || sessionBusy || Boolean(lock?.isBusy({ now, sessionId: sid ?? undefined })),
      now,
      retryUntil: newerRetryUntilRef.current,
    });
    if (!sid || decision.action !== "fetch") return;
    // Older and newer requests share one paging right: their state merges into the same
    // bounded window, so concurrent opposite-edge updates could otherwise race retention.
    const lease = lock?.begin(sid, { now });
    if (!lease) return;
    const { owner, controller } = lease;
    setLoadingOlder(false);
    const startedAt = Date.now();
    emitHistoryPaginationDiagnostic({
      phase: "request-start",
        direction: "newer",
      sessionId: sid,
      leafId: activeLeafId,
      requestId: owner.requestId,
      cursor: askedCursor,
      loadedCount: messages.length,
      visibleCount,
    });
    setLoadingNewer(true);
    let result: Awaited<ReturnType<typeof loadNewerMessages>> = false;
    try {
      result = await loadNewerMessages({ tail: 200, signal: controller.signal });
    } finally {
      if (lock?.owner() !== owner) return;
      const returnedRows = Boolean(result && typeof result === "object" && "messages" in result && Array.isArray(result.messages) && result.messages.length > 0);
      const advancedCursor = Boolean(result && typeof result === "object" && "newestEntryId" in result
        && typeof result.newestEntryId === "string" && result.newestEntryId !== askedCursor);
      const progressed = returnedRows || advancedCursor;
      if (progressed) newerNoProgressRef.current = 0;
      else newerNoProgressRef.current += 1;
      newerRetryUntilRef.current = progressed ? 0 : Date.now() + historyPageRetryDelay(newerNoProgressRef.current);
      emitHistoryPaginationDiagnostic({
        phase: "request-settled",
        direction: "newer",
        sessionId: sid,
        leafId: activeLeafId,
        requestId: owner.requestId,
        // Report the cursor this request actually claimed, not the mutable cursor that
        // may have advanced while the page was in flight. This keeps start/settle diagnostics
        // pairable when live rows or another reconciliation updates the forward edge.
        cursor: askedCursor,
        loadedCount: messages.length,
        visibleCount,
        outcome: returnedRows ? "loaded" : progressed ? "empty-advanced" : result === false ? "stale" : result ? "empty" : "failed",
        progress: progressed,
        returnedCount: returnedRows && typeof result === "object" && "messages" in result && Array.isArray(result.messages) ? result.messages.length : 0,
        nextCursor: result && typeof result === "object" && "newestEntryId" in result ? result.newestEntryId ?? null : null,
        elapsedMs: Date.now() - startedAt,
      });
      lock?.finish(owner);
      setLoadingNewer(false);
      setOlderSettleSeq((seq) => seq + 1);
    }
  }, [activeLeafId, entryIds, hasLaterMessages, historyAfterCursor, loadingNewer, loadNewerMessages, messages, session, sessionBusy, sessionIdRef, visibleCount]);

  useEffect(() => {
    if (!newerSentinelEl || !hasLaterMessages || !scrollContainerRef.current) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void loadNewerPage();
    }, { root: scrollContainerRef.current, rootMargin: "180px 0px" });
    observer.observe(newerSentinelEl);
    return () => observer.disconnect();
  }, [hasLaterMessages, loadNewerPage, newerSentinelEl, scrollContainerRef]);

  // IntersectionObserver on the sentinel div at the top of the message list. The
  // sentinel is state, so the observer is pointed at the element that is on screen,
  // and it is renewed when the window grows: observing again reports the sentinel's
  // current state, which is what stops a sentinel that stays in view (visible
  // before, visible after — no crossing, no callback) from waiting for the reader
  // to scroll away and back.
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!sentinelEl || !container) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries[0]?.isIntersecting) return;
        loadOlderPage();
      },
      { root: container, threshold: 0 }
    );
    observer.observe(sentinelEl);
    return () => observer.disconnect();
  }, [loadOlderPage, scrollContainerRef, sentinelEl, visibleCount, olderSettleSeq]);
  // IntersectionObserver is the primary trigger, but it is not the only trigger: WebKit can
  // miss an intersection transition while a virtualized/anchored list is being resized.
  // A passive scroll check is the fallback. loadOlderPage verifies that the sentinel is
  // actually inside the scrollport and applies the same lock/cooldown, so this cannot issue
  // duplicate page requests.
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        loadOlderPage();
        // WebKit can miss the bottom sentinel transition too. Use the same scrollport
        // geometry as the older fallback, with the observer's 180px prefetch margin.
        if (newerSentinelEl) {
          const row = newerSentinelEl.getBoundingClientRect();
          const box = container.getBoundingClientRect();
          if (row.top <= box.bottom + 180 && row.bottom >= box.top - 180) {
            void loadNewerPage();
          }
        }
      });
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", onScroll);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [loadOlderPage, loadNewerPage, newerSentinelEl, scrollContainerRef]);
  // The page that just landed, or the window that just grew, may have left the
  // sentinel in view: re-ask it (a tick later, so the prepended rows, their heights
  // and the scroll anchor are settled). `olderSettleSeq` is the settle of a page that
  // changed nothing: asking is the only way that row ever gets asked about again.
  useEffect(() => {
    const id = window.setTimeout(() => loadOlderPage(), 80);
    return () => window.clearTimeout(id);
  }, [loadOlderPage, messages.length, sentinelEl, visibleCount, olderSettleSeq]);

  // A page leaves with its request: abort it and drop the paging right it owned. Nothing else in
  // the file cleans the paging state up on unmount, and the read is a socket the browser keeps
  // until it answers.
  useEffect(() => () => {
    historyPageLockRef.current?.invalidate();
  }, []);

  // Keep the rendered window at least as large as what's loaded, so prepended
  // (older) pages stay visible instead of being sliced off the top. Bounded by
  // the navigation cap: the loaded window is trimmed to this window plus slack
  // (Phase 6), so an unbounded "render everything loaded" here and an
  // unbounded page size in the search jump are the two ways a 600-row page
  // turns back into a page of the whole transcript.
  useEffect(() => {
    setVisibleCount((current) => Math.min(MAX_NAVIGATED_LOADED_MESSAGES, Math.max(current, messages.length)));
  }, [messages.length]);

  // After visibleCount increases (more messages prepended), put the viewport
  // back where it was. The anchor row is the authority; the saved distance is
  // the fallback for a window whose rows are all off-screen. This is a layout
  // effect so the corrected position is the first one the browser paints.
  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    if (scrollAnchorRef.current) {
      applyScrollAnchor(container);
      return;
    }
    if (prevScrollDistanceRef.current == null) return;
    container.scrollTop = restoreScrollTop(container.scrollHeight, prevScrollDistanceRef.current);
    prevScrollDistanceRef.current = null;
  }, [visibleCount, messages.length, scrollContainerRef, applyScrollAnchor]);

  // Content above the anchor keeps growing after the prepend lands (the
  // highlight queue hands a long reply to Prism, an image reports its size, a
  // Mermaid block renders). Each of those would move the view, so the anchor is
  // re-applied for a short window, and dropped the moment the user scrolls.
  useEffect(() => {
    const container = scrollContainerRef.current;
    const content = messageContentRef.current;
    if (!container || !content || !scrollAnchorRef.current) return;
    const observer = new ResizeObserver(() => applyScrollAnchor(container));
    observer.observe(content);
    const timer = window.setTimeout(() => {
      scrollAnchorRef.current = null;
      observer.disconnect();
    }, CHAT_SCROLL_ANCHOR_WINDOW_MS);
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
  }, [visibleCount, scrollContainerRef, applyScrollAnchor]);
  // Push session stats up to AppShell for the stats panel and ring hover summary.
  // Compare scalar fields to avoid loops from new object identity each render.
  const statsKey = sessionStats
    ? [
      sessionStats.sessionId,
      sessionStats.sessionFile ?? "",
      sessionStats.sessionName ?? "",
      sessionStats.userMessages,
      sessionStats.assistantMessages,
      sessionStats.toolCalls,
      sessionStats.toolResults,
      sessionStats.totalMessages,
      sessionStats.tokens.input,
      sessionStats.tokens.output,
      sessionStats.tokens.cacheRead,
      sessionStats.tokens.cacheWrite,
      sessionStats.tokens.total,
      sessionStats.cost ?? 0,
      sessionStats.totalActiveMs ?? 0,
    ].join("|")
    : null;
  const sessionStatsRef = useRef(sessionStats);
  sessionStatsRef.current = sessionStats;
  useEffect(() => {
    onSessionStatsChange?.(sessionStatsRef.current);
  }, [statsKey, onSessionStatsChange]);
  useEffect(() => () => { onSessionStatsChange?.(null); }, [onSessionStatsChange]);

  // Push context usage up to AppShell as well.
  const ctxKey = contextUsage
    ? `${contextUsage.percent ?? "null"}|${contextUsage.contextWindow}|${contextUsage.tokens ?? "null"}`
    : null;
  const contextUsageRef = useRef(contextUsage);
  contextUsageRef.current = contextUsage;
  useEffect(() => {
    onContextUsageChange?.(contextUsageRef.current);
  }, [ctxKey, onContextUsageChange]);
  useEffect(() => () => { onContextUsageChange?.(null); }, [onContextUsageChange]);

  // `ctx.ui.setStatus` lines go up to the header too: the Session stats card is
  // where they are read now (the composer's shelf keeps only the widgets).
  useEffect(() => {
    onExtensionStatusesChange?.(extensionStatuses);
  }, [extensionStatuses, onExtensionStatusesChange]);
  useEffect(() => () => { onExtensionStatusesChange?.([]); }, [onExtensionStatusesChange]);

  // The header's clock runs from the user's own prompt: the newest message the
  // user (or a `/skill` command they sent) put in the conversation. A user entry
  // carries no time of its own, so the clock starts at the first time the
  // transcript records for that prompt — its own timestamp if the writer set one,
  // else the moment its reply (or a tool) began. A context that opens after a
  // compaction holds no prompt at all, and then the clock counts from the oldest
  // time the visible transcript records. Same rule as the turn's length.
  const lastPromptAt = useMemo(() => {
    let promptIdx = -1;
    for (let idx = messages.length - 1; idx >= 0; idx--) {
      if (getUserInputText(messages[idx]) !== null) {
        promptIdx = idx;
        break;
      }
    }
    for (let idx = Math.max(0, promptIdx); idx < messages.length; idx++) {
      const time = (messages[idx] as { timestamp?: number }).timestamp;
      if (typeof time === "number") return time;
    }
    return null;
  }, [messages]);
  const lastPromptRef = useRef(lastPromptAt);
  lastPromptRef.current = lastPromptAt;
  useEffect(() => {
    onLastPromptChange?.(lastPromptRef.current);
  }, [lastPromptAt, onLastPromptChange]);
  useEffect(() => () => { onLastPromptChange?.(null); }, [onLastPromptChange]);

  const cwd = chatOnly ? undefined : session?.cwd ?? newSessionCwd;
  // A chat with its own folder opens what it made in the right panel; a legacy
  // chat (shared hidden cwd) has no folder to show. The browser takes the folder
  // from the server-classified session, never from a path it builds itself.
  const chatFolderCwd = chatOnly && session?.chatFolder ? session.cwd : undefined;
  const openFile = chatOnly ? (chatFolderCwd ? onOpenFile : undefined) : onOpenFile;
  const projectImportBusyRef = useRef(false);

  // Documents/other files are copied into the project root and @mentioned so
  // the agent can read them with its normal tools — not inlined into the prompt.
  // `target` is the composer the gesture belongs to: a drop lands in the dock's card, a
  // picker opened in a prompt's row attaches to that row's card. The mention text is inserted
  // where the reader is writing, so a rewrite never gets its file mentioned in the dock.
  const importProjectFiles = useCallback((
    projectFiles: File[],
    target: React.RefObject<ChatInputHandle | null> | undefined = chatInputRef,
  ) => {
    if (projectFiles.length === 0) return;
    if (chatOnly) {
      // A chat has no project to copy into: text files ride inside the message.
      void (async () => {
        const rejected = await target?.current?.addTextFiles(projectFiles) ?? [];
        if (rejected.length === 0) return;
        const detail = rejected.slice(0, 3).map((item) => {
          const limit = item.reason === "too-many"
            ? String(item.limit)
            : "limit" in item ? formatAttachmentSize(item.limit) : "";
          return `${item.name}: ${t(`chat.attachReason.${item.reason}`, { limit })}`;
        }).join("; ");
        addNotice({ type: "error", message: t("chat.attachRejected", { detail }) });
      })();
      return;
    }
    if (!cwd) {
      addNotice({ type: "error", message: t("chat.dropNeedsProject") });
      return;
    }
    if (projectImportBusyRef.current) return;
    projectImportBusyRef.current = true;

    void (async () => {
      try {
        const result = await importDroppedProjectFiles(cwd, projectFiles);
        if (result.mentionText) {
          target?.current?.insertText(result.mentionText);
          target?.current?.focus();
        }
        if (result.uploaded.length > 0) onProjectFilesImported?.();

        const failureParts = [
          ...result.errors.map((item) => `${item.name}: ${item.error}`),
          ...result.rejected.map((item) => `${item.name}: ${item.reason}`),
        ];
        if (failureParts.length > 0) {
          addNotice({
            type: result.mentionText ? "warning" : "error",
            message: t("chat.dropProjectPartialFailure", { detail: failureParts.slice(0, 3).join("; ") }),
          });
        } else if (result.uploaded.length > 0 || result.skipped.length > 0) {
          addNotice({
            type: "success",
            message: t("chat.dropProjectSuccess", {
              count: result.uploaded.length + result.skipped.length,
            }),
          });
        }
      } catch (error) {
        addNotice({
          type: "error",
          message: errorMessage(error),
        });
      } finally {
        projectImportBusyRef.current = false;
      }
    })();
  }, [addNotice, chatInputRef, chatOnly, cwd, onProjectFilesImported, t]);

  const onDrop = useCallback((files: File[]) => {
    const { images, projectFiles } = partitionChatDroppedFiles(files);

    // Images stay on the multimodal attachment path (blocked while the agent is busy).
    if (images.length > 0 && !sessionBusy) {
      chatInputRef?.current?.addImages(images);
    }
    importProjectFiles(projectFiles);
  }, [chatInputRef, importProjectFiles, sessionBusy]);

  // The composer's "+" picker. The desktop WebView's file panel ignores the
  // input's `accept`, so any file can come back here: split it like a drop
  // instead of letting non-images vanish on the image-only path. Images may be
  // attached while a run is going, as before (they are sent with the next prompt).
  // `source` is the placement of the composer that opened the picker: the conversation has two
  // cards (the dock's and the one a prompt's row opens with "Edit from here"), and an attachment
  // belongs to the box the reader picked in. Hard-wiring the dock attached a rewrite's image to
  // the draft below the row instead of to the prompt being rewritten.
  const onAttachFiles = useCallback((files: File[], source: "dock" | "inline" = "dock") => {
    const { images, projectFiles } = partitionChatDroppedFiles(files);
    const target = source === "inline" ? editComposerRef : chatInputRef;
    if (images.length > 0) target?.current?.addImages(images);
    importProjectFiles(projectFiles, target);
  }, [chatInputRef, editComposerRef, importProjectFiles]);

  const { isDragOver, handleDragEnter, handleDragOver, handleDragLeave, handleDrop } = useDragDrop(onDrop);

  // Stable Map identity: `messages` doesn't change during streaming updates
  // (the streamed reply lives in the streaming store), so memoized MessageViews
  // skip re-rendering on every message_update event. An inline `new Map()`
  // here used to defeat MessageView's memo() on each streamed chunk.
  const toolResultsMap = useMemo(() => {
    const map = new Map(activeToolResults);
    for (const msg of messages) {
      if (msg.role === "toolResult") {
        map.set((msg as ToolResultMessage).toolCallId, msg as ToolResultMessage);
      }
    }
    return map;
  }, [activeToolResults, messages]);
  const inputHistory = useMemo(() => buildComposerHistory(messages), [messages]);

  // Keep the welcome layout latched while a new-session prompt is being prepared and
  // dispatched. Session creation can mark the runtime busy or loading before the optimistic
  // user row lands; neither state should replace the composer with an empty transcript page.
  // The row — not the session's birth — ends the welcome page: hooks/useAgentSession.ts
  // inserts it at the composer fold's end, while the session is still being reserved. The
  // armed entrance keeps the transcript mounted across the frame where the row lands.
  // A prompt scheduled from this page outranks the greeting: the waiting card is the
  // page's content - the prompt is visibly on its way, and after the create the task is
  // what the reader left the composer to look at. The welcome returns only when this
  // page holds no schedule.
  const isEmptyNew = (newSessionSubmissionPending || promptEntranceTarget !== null
    || (isNew && !sessionBusy && !loading && !error))
    && messages.length === 0 && !isStreaming
    && sendLaterOptimistic === null && pendingSendLater.length === 0;

  // The prompt's entrance: the sent prompt travels from the composer into the conversation
  // as ONE element — the real user row the send inserted — not a clone and not an extra
  // overlay. The row announces itself by registering its committed DOM node (the ref callback
  // in components/MessageView.tsx feeds the registry in lib/prompt-entrance.ts), so the gate
  // plays on the row that EXISTS, the moment its commit lands — a transition commit delayed
  // past this effect is met by the registration, never bypassed. Only a movement that ENDED
  // answers the gate (finished, or the explicit reduced-motion completion); a cancelled
  // movement is replayed once, then fails the gate into the send's catch. The phase-4.5-era
  // shape — "no row found" answering the gate as success — is what this replaces: a missing
  // row is a not-yet-mounted row, never a finished animation.
    useEffect(() => {
    const target = promptEntranceTarget;
    if (!target) return;
    if (prefersReducedMotion()) {
      // Reduced motion is an explicit immediate completion (the accessibility contract),
      // not an interrupted animation: it answers the gate on purpose.
      completePromptEntrance(target.generation);
      return;
    }
    const isDockRow = target.key.startsWith("send-later-");
    const composerPrompt = chatInputRef?.current?.getComposerPromptElement() ?? null;
    const rect = (r: DOMRect) => ({ top: r.top, left: r.left, width: r.width, height: r.height });
    const startedAt = performance.now();
    let cancelled = false;
    let handle: { done: Promise<PromptEntranceOutcome>; cancel: () => void } | null = null;
    let played = false;
    let replayed = false;
    let raf = 0;
    // The row is the one the send inserted, found by its committed registration (the ref
    // callback in components/MessageView.tsx), never by scanning rendered output: a row the
    // transition has not committed yet is NOT played on and NOT completed past — the gate
    // stays pending until the registration lands, whenever React commits it.
    const measure = (): HTMLElement | null => isDockRow
      ? document.querySelector<HTMLElement>(`[data-send-later-optimistic="${target.key}"]`)
      : getPromptEntranceRow(target.key);
    const play = (row: HTMLElement) => {
      if (cancelled || played) return;
      played = true;
      const rowRect = row.getBoundingClientRect();
      const composerRect = composerPrompt?.getBoundingClientRect() ?? rowRect;
      handle = playPromptEntrance(row, rect(rowRect), rect(composerRect));
      void handle.done.then((outcome) => {
        if (cancelled) return;
        // Only a movement that ENDED answers the gate: "completed" (the WAAPI run finished)
        // and "skipped" (the explicit reduced-motion / degenerate-box completion). A cancelled
        // movement is not a completion — the live row gets its moment replayed exactly once;
        // a second interruption, a row that left the page, or a movement that never started
        // fails the gate, and the send's catch takes the prompt back to the composer.
        if (outcome === "completed" || outcome === "skipped") {
          completePromptEntrance(target.generation);
          return;
        }
        if (outcome === "cancelled" && !replayed) {
          replayed = true;
          played = false;
          handle = null;
          if (document.contains(row)) {
            play(row);
            return;
          }
        }
        failPromptEntrance(target.generation, new Error("The prompt entrance was interrupted"));
      });
    };
    // The send-later dock row is mounted by the tray's opening curve: it is absent on the
    // effect's frame and zero-area on its first painted frames, so it is probed — each step
    // measured fresh, the whole thing bounded, and a row that never arrives answers the gate
    // (the create is never stranded by the animation; a row that arrives too small plays
    // from its real box, never a stale one). An ordinary transcript row never takes this
    // path: it announces itself through the registry, at its own commit, with no timer.
    const step = () => {
      if (cancelled) return;
      const row = measure();
      const rowRect = row?.getBoundingClientRect() ?? null;
      if (!row || !rowRect || rowRect.width < 2 || rowRect.height < 40) {
        if (performance.now() - startedAt > 600) {
          completePromptEntrance(target.generation);
          return;
        }
        raf = requestAnimationFrame(step);
        return;
      }
      play(row);
    };
    if (isDockRow) {
      step();
    } else {
      const row = measure();
      if (row) play(row);
    }
    const offRow = isDockRow ? () => {} : subscribePromptEntranceRow((key, element) => {
      if (cancelled || key !== target.key) return;
      if (element && !played) {
        play(element);
        return;
      }
      if (!element && played && handle && !replayed) {
        // The row left the committed document mid-movement (a session switch, an evicted
        // window). Deferred one microtask: React's development-mode ref detach/attach cycle
        // repopulates the registry in the same commit, so a StrictMode pair is not a removal.
        queueMicrotask(() => {
          if (cancelled || !handle) return;
          if (getPromptEntranceRow(target.key)) return;
          handle.cancel();
        });
      }
    });
    return () => {
      cancelled = true;
      offRow();
      if (raf) cancelAnimationFrame(raf);
      handle?.cancel();
      // A target torn down with the page must never strand the awaiting dispatch: the gate
      // answers with failure. A conversation switch mid-entrance is an interruption of THIS
      // row's movement, not of the send: the awaiting send answers the rejection, its
      // on-screen check sees the page moved, and the prompt dispatches to the conversation
      // it was composed for - the switch never restores it into the composer of the
      // conversation now on screen. The durable pending record retires under every key the
      // send held it at (the send's key, the minted id, the parked page key).
      failPromptEntrance(target.generation, new Error("The prompt entrance ended with its conversation"));
    };
  // The conversation identity is a dependency: switching conversations mid-entrance is
  // an interruption of THIS row's movement - the cleanup cancels it and fails the gate, so
  // the send answers the gate and routes its run to the conversation the prompt belongs to,
  // never into the conversation the page has moved to.
  }, [promptEntranceTarget, completePromptEntrance, failPromptEntrance, chatInputRef, scrollContainerRef, session?.id, newSessionDraftKey, isNew]);
  // Reload recovery of a pending submission. The composer keeps a durable record of a
  // clicked Send (fingerprint, stable submission id, target, dispatch marker —
  // lib/draft-store.ts). A reload restores the prompt's words; this effect finishes the
  // interrupted send. First reconcile against the transcript the server owns: an accepted
  // prompt retires the record and is NEVER dispatched again. A record the transcript does
  // not carry resumes the normal visual sequence — fold, optimistic row, entrance animation
  // — and dispatches behind the same gate as a live send, carrying the same submission id,
  // which is the RPC's idempotency key, so an acknowledgement lost in the reload cannot
  // turn into a duplicate run (lib/rpc-manager.ts admits a clientRunId once).
  const resumedSubmissionKeysRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const input = chatInputRef?.current;
    if (!input?.getRecoveredPendingSubmission) return;
    if (loading || error || sessionBusy || isStreaming) return;
    const record = input.getRecoveredPendingSubmission();
    if (!record) return;
    if (resumedSubmissionKeysRef.current.has(record.draftKey)) return;
    if ((session?.id ?? newSessionDraftKey ?? undefined) !== record.draftKey) return;
    // The record belongs to the conversation it named, and this page must be that
    // conversation: a loaded record in a composer that moved on is left as an ordinary draft.
    if (record.targetSessionId !== null) {
      if (session?.id !== record.targetSessionId) return;
    } else if (!isNew || !newSessionCwd) {
      return;
    }
    // Authoritative reconciliation: the exact prompt is in the conversation's own history,
    // so the server took it — retire the record; the row on screen is the delivered one.
    if (messages.some((m) => m.role === "user" && userMessageFingerprint(m) === record.fingerprint)) {
      resumedSubmissionKeysRef.current.add(record.draftKey);
      input.clearRecoveredPendingSubmission();
      return;
    }
    resumedSubmissionKeysRef.current.add(record.draftKey);
    void input.resumeRecoveredSubmission();
  }, [chatInputRef, loading, error, sessionBusy, isStreaming, messages, session?.id, newSessionDraftKey, isNew, newSessionCwd]);
  // The conversation's scrollport is an overlay scrollbar like the file list's: no bar at
  // rest, the thumb only while the box moves, and it fades on the same beat — one hook
  // (`hooks/useOverlayScrollbar.ts`) and one paint rule for the file tree, the sidebar's
  // tree, the Artifacts list, the Git view and here. `userScrollOnly` keeps the rule that
  // only the reader's wheel, touch, drag or arrow key reveals the thumb: landing a session
  // at its bottom, restoring a saved position and following a streamed reply all scroll this
  // box by themselves, and a thumb that flashes on every token is not news.
  useOverlayScrollbars(scrollContainerRef, { userScrollOnly: true });

  // The message scrollport always shows its (usually invisible) scrollbar track,
  // so its width never changes with content. `scrollbar-gutter` would say the
  // same thing, but WebKit — the macOS desktop shell — does not reliably honour
  // it, so a short session growing past one screen shifted the column sideways.
  // The track still takes space on the right, which leaves the centred column
  // half a scrollbar left of the composer's. A hidden twin of the scrollport
  // reports how wide the track is (0 for overlay scrollbars) and the scrollport
  // pads its left edge by the same amount, so the message column, the composer
  // and the window all share one centre axis.
  const scrollbarGutterProbeRef = useRef<HTMLDivElement | null>(null);
  const [scrollbarGutter, setScrollbarGutter] = useState(0);
  useLayoutEffect(() => {
    const probe = scrollbarGutterProbeRef.current;
    if (!probe) return;
    const measure = () => {
      const next = Math.max(0, probe.offsetWidth - probe.clientWidth);
      setScrollbarGutter((previous) => (previous === next ? previous : next));
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(probe);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  // The bottom composer floats over the scrollport, so the text beside and
  // under its rounded box stays visible instead of being cut at a row edge.
  // The list ends with a spacer of the composer's live height so the last
  // lines can still scroll clear of it, and extension overlays stop above it
  // through --chat-composer-inset. Both are written straight to the DOM from
  // the ResizeObserver: upstream dropped an earlier state-driven spacer
  // because the extra render made streaming scroll-follow jitter. The inset is
  // painted on `chatComposerInsetLayerRef` (its consumers' own parent), never on
  // the transcript's ancestor — see the ref above.
  //
  // The band's height is the number the conversation reacts to, so it is moved on a curve
  // (`lib/chat-composer-follow.ts`) and the scrollport is **not** moved at all. The band is anchored
  // to the scrollport's bottom edge, so it grows upward, over the transcript, and the spacer it
  // needs is space the reader was never looking at: a Task Progress card opening, an image landing,
  // a queue row arriving, the card turning into its tall editor, or any of them closing leaves every
  // pixel of the reader's text where it was, at the tail and in history alike. Adding the band's
  // delta to `scrollTop` — the shape this effect shipped with — is at the tail the same write as
  // `scrollTop = scrollHeight`, so it slid the sentences up on the gesture and back down on its
  // reversal, which is the report ("don't make the conversation content move up/down").
  //
  // The spacer is the band's live height **plus** `CHAT_COMPOSER_SPACER_CLEARANCE_PX`, so the
  // bottom-most position of the scrollport shows the end of the conversation above the band and its
  // fade: a reader at the tail can scroll down a little bit and read the last line, which is the
  // other half of the same report ("the bottom of the conversation content is blocked by the chat
  // composer and task progress").
  const composerOverlayRef = useRef<HTMLDivElement | null>(null);
  const composerOverlaySpacerRef = useRef<HTMLDivElement | null>(null);
  // The box the `--chat-composer-inset` number is painted on, and the parent of its only two
  // consumers (the extension dialog and custom panel, below). It is deliberately NOT the chat
  // content region: a custom property is inherited, so a per-frame write on an ancestor of the
  // transcript invalidates the style of **every message on screen, every frame of every band
  // animation** — the Task Progress fold's 220ms grid animation runs while the composer band's
  // ResizeObserver retargets the spacer curve each frame, and that per-frame whole-transcript
  // style recalc is the measured jitter (frame gaps of 150ms over a 220ms fold; suppressed, every
  // frame is 17ms). On this layer the recalc is two overlay nodes.
  const chatComposerInsetLayerRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const composer = composerOverlayRef.current;
    const spacer = composerOverlaySpacerRef.current;
    const insetLayer = chatComposerInsetLayerRef.current;
    const container = scrollContainerRef.current;
    if (isEmptyNew || !composer || !spacer || !insetLayer || !container) return;
    const follow = createComposerSpacerFollow({ reducedMotion: !prefersComposerSpacerMotion() });
    let frame: number | null = null;
    let measuredOnce = false;
    // A band height below the one now painted. Detached readers hold a shrink until the shorter
    // document can take it without clamping their reading position; a reader attached to the tail
    // lets it land and the transcript ResizeObserver follows the new maximum before paint.
    let deferredShrink = -1;
    const nowMs = () => (typeof performance === "undefined" ? Date.now() : performance.now());
    // Where the viewport stands, read once per band change and never inside the frame loop: a
    // `scrollTop` / `scrollHeight` read after a style write is the forced layout that drops the
    // frames. The tolerance is the wide one on purpose — a long session can lag a frame by several
    // pixels, and losing the ride mid-animation is the jitter, not a fix.
    const ridingTail = () => isScrollAtTail(
      container.scrollTop,
      container.clientHeight,
      container.scrollHeight,
      CHAT_COMPOSER_FOLLOW_TOLERANCE,
    );
    // The scrollport's three numbers, read **once per band change**. A ResizeObserver callback runs
    // after the frame's layout and before its paint, so a read taken there is the layout the browser
    // already did; the same read taken after a style write is a forced reflow of the whole
    // transcript, once per animation frame of every band change — the shape that dropped frames in
    // the longest conversations and landed the view in two moves. Read first, write second, and read
    // nothing in the frame loop.
    const scrollWindow = (): ComposerScrollWindow => ({
      scrollTop: container.scrollTop,
      scrollHeight: container.scrollHeight,
      clientHeight: container.clientHeight,
    });
    // When a held shrink stops waiting for the reader's scroll. Every release path clears it, so a
    // shrink that lands normally never leaves a timer behind, and one nobody releases still lands.
    let releaseTimer: ReturnType<typeof setTimeout> | null = null;
    const clearReleaseTimer = () => {
      if (releaseTimer !== null) {
        clearTimeout(releaseTimer);
        releaseTimer = null;
      }
    };

    // One curve, one paint — and the paint happens in the frame that measured the band. The
    // observer's callback runs after that frame's layout and before its paint, so a style written
    // there is painted by the same frame. Deferring the write to a frame of its own painted the band
    // at t and the document's tail at t-1 for the length of every animation: the band's edge and the
    // text under it out of phase on every frame, which is the jitter, and worst on a quick reverse,
    // where the band and the tail move opposite ways at once. The rAF below only carries on a curve
    // whose band has stopped reporting new heights; this body writes two styles and reads nothing.
    const paint = () => {
      if (frame !== null) {
        cancelAnimationFrame(frame);
        frame = null;
      }
      const step = follow.step(nowMs());
      spacer.style.height = `${step.height}px`;
      insetLayer.style.setProperty("--chat-composer-inset", `${step.height}px`);
      composerBandPendingDeltaRef.current = follow.target - follow.height;
      // `step.delta` is reported and never written: the band grows over the transcript and the
      // space opens below the reader's row, so the transcript keeps its pixels. The clearance keeps
      // the tail readable at the bottom-most position.
      if (!step.done) run();
    };
    const run = () => {
      if (frame === null) frame = requestAnimationFrame(paint);
    };
    const apply = (next: number) => {
      const height = Math.max(0, Math.round(next)) + CHAT_COMPOSER_SPACER_CLEARANCE_PX;
      if (!measuredOnce) {
        // The conversation's first measurement is not an animation: land the spacer, and keep the
        // view at the tail if that is where it opened. This is the only scrollport write here.
        measuredOnce = true;
        composerRidingTailRef.current = ridingTail();
        follow.adopt(height);
        spacer.style.height = `${height}px`;
        insetLayer.style.setProperty("--chat-composer-inset", `${height}px`);
        if (composerRidingTailRef.current) container.scrollTop = container.scrollHeight;
        return;
      }
      const plan = planComposerSpacer({
        height,
        painted: follow.height,
        deferred: deferredShrink,
        window: scrollWindow(),
        allowTailShrink: tailFollowAttachedRef.current && !promptAnchorActiveRef.current && (!scrollAnchorRef.current || Date.now() > scrollAnchorRef.current.until),
      });
      if (plan.kind === "defer") {
        // A detached reader can still sit inside the browser's clamp window. Hold the shrink so
        // their reading position stays fixed; their own scroll re-plans it, and the timer is only
        // the bounded backstop. Tail-attached readers bypass this hold and follow the new maximum.
        deferredShrink = plan.pending;
        clearReleaseTimer();
        releaseTimer = setTimeout(releaseDeferredShrink, CHAT_COMPOSER_SHRINK_RELEASE_MS);
        return;
      }
      // Growth opens space below the viewport, and a shrink reaches here only as `free`: the
      // viewport sits far enough above the bottom that the shorter document leaves the reader's
      // text exactly where it is. Painted NOW, in the observer's own frame.
      deferredShrink = -1;
      clearReleaseTimer();
      // The composer card already owns a real height transition. Running the spacer through a
      // second damped animation makes the transcript lag behind that card and schedules another
      // frame loop for the same motion. While the card is folding, mirror its measured band height
      // directly; keep the damped curve for other composer-band changes that arrive as a jump.
      if (composer.querySelector(".chat-composer[data-folding]")) {
        if (frame !== null) {
          cancelAnimationFrame(frame);
          frame = null;
        }
        follow.adopt(plan.target);
        spacer.style.height = `${plan.target}px`;
        insetLayer.style.setProperty("--chat-composer-inset", `${plan.target}px`);
        composerBandPendingDeltaRef.current = 0;
        return;
      }
      if (follow.measure(plan.target)) paint();
    };
    // Hand a held shrink to the curve, and re-hold it while the viewport is in the partial window.
    const releaseDeferredShrink = () => {
      clearReleaseTimer();
      if (deferredShrink < 0) return;
      const plan = planComposerSpacer({
        height: deferredShrink,
        painted: follow.height,
        deferred: -1,
        window: scrollWindow(),
        allowTailShrink: tailFollowAttachedRef.current && !promptAnchorActiveRef.current && (!scrollAnchorRef.current || Date.now() > scrollAnchorRef.current.until),
      });
      if (plan.kind === "defer") {
        deferredShrink = plan.pending;
        releaseTimer = setTimeout(releaseDeferredShrink, CHAT_COMPOSER_SHRINK_RELEASE_MS);
        return;
      }
      deferredShrink = -1;
      if (follow.measure(plan.target)) paint();
    };
    apply(composer.getBoundingClientRect().height);
    const observer = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver((entries) => {
          const fromEntry = resizeEntryHeight(entries[entries.length - 1]);
          apply(fromEntry ?? composer.getBoundingClientRect().height);
        });
    observer?.observe(composer);
    // The reader's scroll is the moment a held room becomes safe, and it is the good one: the view
    // moves by their hand. The timer is the bounded backstop, never the primary release.
    container.addEventListener("scroll", releaseDeferredShrink, { passive: true });
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      clearReleaseTimer();
      observer?.disconnect();
      container.removeEventListener("scroll", releaseDeferredShrink);
      insetLayer.style.removeProperty("--chat-composer-inset");
      composerBandPendingDeltaRef.current = 0;
    };
  }, [isEmptyNew, scrollContainerRef]);

  // Streaming output can resize the transcript independently of React's session state, while
  // the composer spacer is updated by its own ResizeObserver. Observe the complete transcript
  // column (including the trailing composer spacer) and reconcile the real scroll geometry after
  // layout. The hook rechecks the authoritative follow/anchor state before writing scrollTop.
  useLayoutEffect(() => {
    const content = messageContentRef.current;
    const container = scrollContainerRef.current;
    if (isEmptyNew || loading || pendingScrollRestore || !content || !container) return;
    // ResizeObserver runs after layout and before paint. A local message anchor (content
    // expansion or a history prepend) owns the viewport until it expires; otherwise reconcile
    // the actual tail geometry. The hook rechecks live-follow and prompt-anchor state.
    const observer = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(() => {
          const anchor = scrollAnchorRef.current;
          if (anchor && Date.now() <= anchor.until) {
            applyScrollAnchor(container);
            return;
          }
          // Content-toggle anchors are intentionally short-lived. Clear an expired ref even
          // when no later content resize arrived to run applyScrollAnchor's expiry check.
          if (anchor) scrollAnchorRef.current = null;
          syncScrollToTail();
        });
    observer?.observe(content);
    return () => observer?.disconnect();
  }, [isEmptyNew, loading, pendingScrollRestore, session?.id, applyScrollAnchor, syncScrollToTail]);

  // Two composers, and each owns its own draft. The conversation's card stays in the dock at
  // the bottom of the panel and keeps composing new messages; "Edit from here" opens a second
  // card inside the prompt's own row (components/MessageView.tsx publishes that row's box through
  // `onEditSlot`), prefilled with the prompt it is rewriting. The bottom box is never part of an
  // edit — that is the point: a draft in it is no reason to refuse an edit, and a rewrite in the
  // row can never land in a message the reader was composing there. The two cards share every
  // prop (`composerProps` below) and differ in three things: the draft key
  // (`historyEditDraftKey`, lib/draft-store.ts), the send source ("edit" branches at the prompt,
  // a send from the dock is an ordinary new message), and the placement — the row owns the width
  // and the alignment, so the inline card drops the band's centring.
  const [editComposerSlot, setEditComposerSlot] = useState<HTMLDivElement | null>(null);
  const handleEditComposerSlot = useCallback((el: HTMLDivElement | null) => {
    setEditComposerSlot(el);
  }, []);

  // The prompt the row is rewriting, for the card that opens in it.
  const editingMessage = useMemo(() => {
    if (!editEntryId) return null;
    const index = entryIds.indexOf(editEntryId);
    if (index < 0) return null;
    const message = messages[index];
    return message && message.role === "user" ? message : null;
  }, [editEntryId, entryIds, messages]);

  useLayoutEffect(() => {
    if (!editComposerSlot) return;
    // The row the card opened in is where the work is: centre it, so the card's menus — which
    // grow up and cap themselves to the visible box (lib/composer-panel-placement.ts) — get the
    // room above them, and the prompt being rewritten is not at the viewport edge.
    editComposerSlot.scrollIntoView({ block: "center" });
  }, [editComposerSlot]);

  // The row's card opens with the prompt it rewrites. Its own draft wins when it has one — a
  // reload mid-rewrite restores the words the reader typed, not the prompt as sent — which is
  // what replaceMessage() reports by refusing on a box that already holds something.
  useEffect(() => {
    if (!editingMessage || !editComposerSlot) return;
    editComposerRef.current?.replaceMessage(editingMessage);
  }, [editingMessage, editComposerSlot]);

  // "Edit from here" is offered on every prompt, at every moment — while the run is waiting for
  // the model, while it streams, inside a shell command, on the newest prompt and on the oldest
  // one. The click is a pure editing gesture that stops nothing: it opens that row's own composer,
  // prefilled, and the run keeps going; Stop and Esc stay the reader's own gesture. Nothing is
  // taken hostage by the timing — a rewrite sent before the run is idle is refused back into that
  // box (pi's `navigate_tree` needs an idle session, hooks/useAgentSession.ts handleSend's running
  // guard), and the row's tip names when the words can land.
  const messageCwd = chatOnly ? chatFolderCwd : session?.cwd ?? newSessionCwd ?? undefined;
  // Keys that do not change when a sent or streamed message gets its entry id
  // on the post-run reload; keying by the id remounted the sent bubble.
  const messageKeyTrackerRef = useRef<{ sessionId: string | null; tracker: ReturnType<typeof createMessageKeyTracker> } | null>(null);
  const messageKeySessionId = session?.id ?? sessionIdRef.current ?? null;
  const messageKeys = useMemo(() => {
    let current = messageKeyTrackerRef.current;
    // A new session's id appears only after its first send; keep the tracker
    // across that null -> id step so the first bubble survives it too.
    if (!current || (current.sessionId !== null && current.sessionId !== messageKeySessionId)) {
      current = { sessionId: messageKeySessionId, tracker: createMessageKeyTracker() };
      messageKeyTrackerRef.current = current;
    }
    current.sessionId = messageKeySessionId;
    return assignMessageKeys(current.tracker, messages, entryIds);
  }, [messageKeySessionId, messages, entryIds]);
  const promptAnchorSpacerRef = useRef<HTMLDivElement | null>(null);
  const promptAnchorSpacerHeightRef = useRef(0);
  const promptAnchorMeasureFrameRef = useRef<number | null>(null);
  const promptAnchorAdjustmentDoneRef = useRef(false);
  const promptAnchorUpdateRef = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const spacer = promptAnchorSpacerRef.current;
    if (!agentRunning || !promptAnchorActive) {
      promptAnchorUpdateRef.current = null;
      promptAnchorSpacerHeightRef.current = 0;
      promptAnchorAdjustmentDoneRef.current = false;
      if (spacer) spacer.style.height = "";
      return;
    }

    const container = scrollContainerRef.current;
    const messageContent = messageContentRef.current;
    const userMessage = lastUserMsgRef.current;
    if (!container || !messageContent || !userMessage || !spacer) return;

    let disposed = false;
    const updatePromptAnchorSpacer = () => {
      if (
        disposed
        || scrollContainerRef.current !== container
        || messageContentRef.current !== messageContent
        || lastUserMsgRef.current !== userMessage
        || promptAnchorSpacerRef.current !== spacer
      ) return;

      const containerTop = container.getBoundingClientRect().top;
      const userMessageTop = userMessage.getBoundingClientRect().top
        - containerTop
        + container.scrollTop;
      const targetTop = Math.max(0, userMessageTop - 16);
      const contentEnd = spacer.getBoundingClientRect().top
        - containerTop
        + container.scrollTop;
      const nextPromptAnchorSpacerHeight = getPromptAnchorSpacerHeight(
        targetTop,
        contentEnd,
        container.clientHeight,
        composerOverlaySpacerRef.current?.getBoundingClientRect().height ?? 0,
      );

      const isInitialMeasurement = !promptAnchorAdjustmentDoneRef.current;
      const needsInitialAdjustment = isInitialMeasurement
        && nextPromptAnchorSpacerHeight > 0;
      if (isInitialMeasurement) promptAnchorAdjustmentDoneRef.current = true;
      if (nextPromptAnchorSpacerHeight === promptAnchorSpacerHeightRef.current) return;

      promptAnchorSpacerHeightRef.current = nextPromptAnchorSpacerHeight;
      spacer.style.height = nextPromptAnchorSpacerHeight > 0
        ? `${nextPromptAnchorSpacerHeight}px`
        : "";
      if (needsInitialAdjustment) scrollUserMsgToTop();
    };

    promptAnchorUpdateRef.current = updatePromptAnchorSpacer;
    const schedulePromptAnchorMeasure = () => {
      if (disposed || promptAnchorMeasureFrameRef.current !== null) return;
      promptAnchorMeasureFrameRef.current = requestAnimationFrame(() => {
        promptAnchorMeasureFrameRef.current = null;
        updatePromptAnchorSpacer();
      });
    };

    updatePromptAnchorSpacer();
    const observer = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(schedulePromptAnchorMeasure);
    observer?.observe(container);
    observer?.observe(messageContent);
    observer?.observe(userMessage);
    return () => {
      disposed = true;
      if (promptAnchorUpdateRef.current === updatePromptAnchorSpacer) {
        promptAnchorUpdateRef.current = null;
      }
      observer?.disconnect();
      if (promptAnchorMeasureFrameRef.current !== null) {
        cancelAnimationFrame(promptAnchorMeasureFrameRef.current);
        promptAnchorMeasureFrameRef.current = null;
      }
    };
  }, [
    agentRunning,
    lastUserMsgRef,
    messages.length,
    promptAnchorActive,
    scrollContainerRef,
    scrollUserMsgToTop,
  ]);

  // The streamed reply's artifact publishing and prompt-anchor measurement follow its tokens,
  // so they live in StreamingReply, the one subscriber of the streamed message. While an
  // earlier message is being edited, sending would replace that branch, so the request waits
  // in the composer instead.
  const artifactSend = useCallback((text: string) => {
    if (editEntryId) chatInputRef?.current?.insertText(text);
    else void handleSend(text);
  }, [editEntryId, handleSend, chatInputRef]);
  const artifactInsert = useCallback(
    (text: string) => chatInputRef?.current?.insertText(text),
    [chatInputRef],
  );


  const availableThinkingLevels = displayModelValue
    ? (modelThinkingLevels[`${displayModelValue.provider}:${displayModelValue.modelId}`] ?? null)
    : null;

  const currentThinkingLevelMap = displayModelValue
    ? (modelThinkingLevelMaps[`${displayModelValue.provider}:${displayModelValue.modelId}`] ?? null)
    : null;

  // Jump to a conversation turn from the navigator rail. Turns can sit
  // outside the rendered window, so expand the window to the full branch
  // first, then scroll once the anchor is mounted. The window counts rendered
  // items, not messages: a turn's "Process details" group is one more item, so
  // messages.length alone left the first turn outside the window.
  const selectConversationTurn = useCallback((turnIndex: number) => {
    setVisibleCount((current) => Math.max(current, messages.length * 2));
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const container = scrollContainerRef.current;
      const anchor = container?.querySelector<HTMLElement>(`[data-conversation-turn="${turnIndex}"]`);
      if (!container || !anchor) return;
      const top = anchor.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - 16;
      container.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
    }));
  }, [messages.length, scrollContainerRef]);

  // The files the running turn has written so far, for the card above the
  // composer: the count and the list follow the agent's own writes as they land.
  // It shows only while the turn runs — a finished turn carries its list under
  // its reply, so a turn never shows two cards.
  const liveFilesRef = useRef<WrittenFile[]>([]);
  const liveWrittenFiles = useMemo(() => {
    if (!sessionBusy && !isStreaming) return EMPTY_WRITTEN_FILES;
    let anchorIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (isMessageGroupAnchor(messages[i])) { anchorIdx = i; break; }
    }
    const content: AssistantContentBlock[] = [];
    for (let i = anchorIdx + 1; i < messages.length; i++) {
      const message = messages[i];
      if (message.role === "assistant") content.push(...fillContentGaps((message as AssistantMessage).content));
    }
    // Read the live reply at the moment this memo runs: the tool-call fingerprint above is what
    // schedules the run, and it changes exactly when a write can have appeared.
    const streaming = streamingStore.getState().streamingMessage as AssistantMessage | undefined;
    if (streaming) content.push(...fillContentGaps(streaming.content));
    if (content.length === 0) return EMPTY_WRITTEN_FILES;
    const files = extractTurnWrittenFiles(content, toolResultsMap, messageCwd);
    if (files.length === 0) return EMPTY_WRITTEN_FILES;
    // Keep the array identity while the list is equal, so the card does not
    // re-render on every streamed token.
    if (JSON.stringify(files) === JSON.stringify(liveFilesRef.current)) return liveFilesRef.current;
    liveFilesRef.current = files;
    return files;
    // `streamingToolCalls` is the fingerprint that schedules this run (a text delta must not
    // re-scan the turn), and the body reads the live reply through `streamingStore.getState()`
    // at exactly that moment - a deliberate non-reactive read the lint rule cannot see.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, isStreaming, streamingToolCalls, streamingStore, sessionBusy, toolResultsMap, messageCwd]);

  // One row of the Task Progress card's "Edited files" panel opens that file's diff as the
  // conversation recorded it. The card is memoized and the page re-renders per token, so the
  // callback is memoized with it — an inline arrow would hand the card a new prop every delta.
  const handleOpenWrittenFile = useCallback((filePath: string, writtenIn?: string) => {
    if (!onOpenFileDiff) return;
    onOpenFileDiff(filePath, writtenIn ?? session?.id ?? sessionIdRef.current ?? undefined);
  }, [onOpenFileDiff, session?.id, sessionIdRef]);

  // The plan and subagent scans walk the whole loaded window, and the page re-renders on every
  // streamed token. They run on the inputs that prove a plan — the window's messages, the durable
  // seed, the widget's lines — never on a text delta, and the card's `lines`/`subagents` prop
  // references stay stable between plan moves (the pair of `TaskProgressPanel`'s memo). These sit
  // above the render body's early returns, where the hook rules keep them.
  const recoveredTaskPlan = useMemo(
    () => freshestTaskPlan(taskPlanFromMessages(messages), taskPlanSeed),
    [messages, taskPlanSeed],
  );
  const taskTrackerWidget = extensionWidgets.find((widget) => widget.key === TASK_TRACKER_WIDGET_KEY);
  const liveTaskPlan = useMemo(
    () => parseTaskPlanLines(taskTrackerWidget?.lines),
    [taskTrackerWidget?.lines],
  );
  // The live widget and the persisted `update_plan`/`advance_task` tool result are two views of the
  // same plan, and presence is not freshness: the widget published at `before_agent_start` is the
  // oldest view there is, so preferring it because it exists is the card that sat on step 1 while
  // the session ran steps 3, 4 and 5. The newer `updatedAt` is the truth of the pair.
  const currentTaskPlan = useMemo(
    () => freshestTaskPlan(liveTaskPlan, recoveredTaskPlan),
    [liveTaskPlan, recoveredTaskPlan],
  );
  const taskTrackerLines = useMemo(
    () => (currentTaskPlan ? [JSON.stringify(currentTaskPlan)] : undefined),
    [currentTaskPlan],
  );
  const subagentTasks = useMemo(
    () => subagentProgressFromMessages(messages, activeToolResults),
    [messages, activeToolResults],
  );

  // Every prop the two composer cards share: the conversation's card in the dock at the bottom
  // of the panel, and the card a prompt's row opens with "Edit from here". The per-card
  // differences (the ref, the draft key, the placement, the send source, the tall-editor
  // corner) are written at each instance below, so one source keeps both cards complete.
  // Stable identity for the dock composer's Send Later: the composer is memoized, and a fresh
  // arrow per page render defeats it. (The row's edit composer passes its own "edit" send on
  // purpose — that card re-renders with the row it lives in.)
  const onDockSendLater = useCallback(
    (text: string, images: AttachedImage[] | undefined, at: string) => handleSendLater(text, images, at, "dock"),
    [handleSendLater],
  );
  const composerProps = {
    onAttachFiles: onAttachFiles,
    // Send Later: every composer of this conversation offers it — a running, completed,
    // existing or brand-new session, and the card a prompt's row opens (below, where the
    // send source is "edit") — because the moment is what gets scheduled, not the state.
    // The row's card is the one exception: its send is a rewrite, so scheduling it moves the
    // conversation's branch there and needs an idle conversation for that one step
    // (hooks/useAgentSession.ts `handleSendLater`); the moment is refused, never ignored.
    onSendLater: onDockSendLater,
    sendLaterLocale: locale,
    onAbort: handleAbort,
    subagentsRunning: subagentsRunning,
    onAbortSubagents: handleAbortSubagents,
    // The supervisor's judge: the disc's square becomes the breathing shield while a judge reads
    // this conversation. It is the header's mark's own reading, passed down, and it stops nothing —
    // an evaluator is a conversation of its own, and Stop is this conversation's.
    evaluatorRunning: evaluatorRunning,
    backgroundTasksRunning: backgroundTasksRunning,
    onAbortBackgroundTasks: handleAbortBackgroundTasks,
    onSideChat: onSideSession && !isHiddenRelation(session?.relation) ? askInSideChat : undefined,
    onSteer: agentRunning ? handleSteer : undefined,
    onFollowUp: agentRunning ? handleFollowUp : undefined,
    onPromptWithStreamingBehavior: agentRunning ? handlePromptWithStreamingBehavior : undefined,
    isStreaming: sessionBusy,
    // Stop was pressed and the run is unwinding: the disc says Stopping, and a
    // repeat press is ignored. See hooks/useAgentSession.ts handleAbort.
    isStopping: stopping,
    model: displayModelValue,
    isAutoModelSelection: isAutoModelSelection,
    modelNames: modelNames,
    modelList: modelList,
    modelError: modelError,
    workspaceUnavailable: workspaceUnavailable,
    onRecheckWorkspace: onRecheckWorkspace,
    modelScopeWarnings: modelScopeWarnings,
    onDismissModelScopeWarnings: dismissModelScopeWarnings,
    onOpenModelsConfig: onOpenModelsConfig,
    onModelChange: handleModelChange,
    modelSwitching: modelSwitching,
    defaultModel: defaultModel,
    onSetDefaultModel: handleSetDefaultModel,
    onCompact: session || isNew ? handleCompact : undefined,
    onAbortCompaction: handleAbortCompaction,
    isCompacting: isCompacting,
    compactError: compactError,
    compactNotice: compactNotice,
    compactResult: compactResult,
    summarizationRetry: summarizationRetry,
    toolPreset: toolPreset,
    onToolPresetChange: !chatOnly && (session || isNew) ? handleToolPresetChange : undefined,
    thinkingLevel: thinkingLevel,
    isAutoThinkingSelection: isAutoThinkingSelection,
    onThinkingLevelChange: session || isNew ? handleThinkingLevelChange : undefined,
    availableThinkingLevels: availableThinkingLevels,
    thinkingLevelMap: currentThinkingLevelMap,
    savedDefaultThinkingLevel: savedDefaultThinkingLevel,
    onSetDefaultThinkingLevel: session || isNew ? handleSetDefaultThinkingLevel : undefined,
    retryInfo: retryInfo,
    onAbortRetry: handleAbortRetry,
    branchSummaryPending: branchSummaryPending,
    routedModel: routedModel,
    onAbortBranchSummary: handleAbortBranchSummary,
    automation: automation,
    onSetAutomation: handleSetAutomation,
    queuedMessages: queuedMessages,
    onQueuedMessageAction: handleQueuedMessageAction,
    inputHistory: inputHistory,
    onRecallQueue: handleRecallQueue,
    slashCommands: slashCommands,
    slashCommandsLoading: slashCommandsLoading,
    onLoadSlashCommands: loadSlashCommands,
    onBuiltinCommand: handleBuiltinSlashCommand,
    onAudioUnlock: unlockAudio,
    cwd: chatOnly ? undefined : session?.cwd ?? newSessionCwd,
    projectPath: chatOnly ? undefined : session?.projectRoot ?? composerProjectRoot ?? newSessionCwd,
    projectIsWorktree: chatOnly ? false : Boolean(session?.isWorktree ?? composerProjectIsWorktree),
    onSelectProject: chatOnly ? undefined : onSelectProject,
    projectOptions: chatOnly ? [] : projectOptions,
    // Only a new session picks its project from the composer row; a session that
    // has run is pinned to its project, and the header above names it.
    showProjectChip: !chatOnly && isNew,
    onProjectChange: chatOnly ? undefined : onProjectChange,
    // Only a new session can still choose where it works, so only it gets the
    // branch chip; a session that has run is pinned to its own worktree.
    branchChipCwd: onBranchChipCwd,
    onBranchSwitched: onBranchSwitched,
    onComposerWorktreeCreated: onComposerWorktreeCreated,
    onComposerWorktreeSelected: onComposerWorktreeSelected,
    onComposerWorktreeRemoved: onComposerWorktreeRemoved,
    chatOnly: chatOnly,
    chatAccess: chatAccess,
    onToggleChatUnlocked: handleToggleChatUnlocked,
  };

  // The conversation's composer, in the dock. It is never part of a prompt's edit: the reader
  // keeps composing there, with their own draft, while a past prompt is rewritten above it.
  const chatInputElement = (
    <ChatInput
      ref={chatInputRef}
      {...composerProps}
      placement="dock"
      // The corner is for the conversation's composer. A docked side chat has no room to
      // grow into — its column is a panel beside the chat — so the button is not drawn.
      initialExpanded={panel ? false : initialComposerExpanded}
      canExpand={!panel}
      onExpandedChange={panel ? undefined : handleComposerExpanded}
      onSend={handleSend}
      onSubmissionPendingChange={handleSubmissionPendingChange}
      autoFocus={isNew}
      draftKey={session?.id ?? newSessionDraftKey ?? undefined}
    />
  );

  // The card the prompt's own row opens. It carries the whole composer — the `+` hub with the
  // model, the reasoning level and the tool preset, the attachments, `/` commands, `@` mentions
  // and `#` session references, the tall-editor corner — and sends as a rewrite: "edit" is the
  // source that moves the branch to this prompt and prompts from it (hooks/useAgentSession.ts),
  // while a send from the dock stays an ordinary new message. Send Later from this card is the
  // same rewrite with the send held: the branch moves now, so the prompt's row shows the dashed
  // waiting bubble in place of the old prompt's reply, and the task carries the branch
  // (`targetLeafId`) so the run lands on that branch and not at the conversation's end.
  const editComposerElement = (
    <ChatInput
      ref={editComposerRef}
      {...composerProps}
      placement="inline"
      autoFocus
      draftKey={editDraftKey}
      onSend={(text, images) => handleSend(text, images, "edit")}
      onSendLater={(text, images, at) => handleSendLater(text, images, at, "edit")}
      initialExpanded={false}
      canExpand
      // One box per news: the outbox tray, a running turn's steer and follow-up, the side chat,
      // the project and branch chips, the running-task discs and the session's banners stay with
      // the dock's card. The row's card rewrites one prompt, and a queued item restored into the
      // box the reader is not composing in is the regression this pairing pins.
      queuedMessages={null}
      onQueuedMessageAction={undefined}
      onRecallQueue={undefined}
      onSteer={undefined}
      onFollowUp={undefined}
      onPromptWithStreamingBehavior={undefined}
      onSideChat={undefined}
      showProjectChip={false}
      branchChipCwd={null}
      modelError={null}
      workspaceUnavailable={null}
      modelScopeWarnings={[]}
      compactNotice={null}
      compactResult={null}
      retryInfo={null}
      summarizationRetry={null}
      branchSummaryPending={false}
      chatAccess={null}
      subagentsRunning={false}
      evaluatorRunning={false}
      backgroundTasksRunning={0}
    />
  );

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-red-400">
        <div>{error}</div>
        <button
          type="button"
          className="file-viewer-icon-button"
          onClick={retryLoad}
          style={{ width: "auto", height: 32, gap: 5, padding: "0 12px", border: "none", fontSize: "var(--fs-caption)", fontWeight: "var(--fw-medium)" }}
        >
          {t("common.retry")}
        </button>
      </div>
    );
  }

  // Three views of one plan, merged by freshness above (with the scans memoized there): the live
  // widget, the loaded window's tool results, and the durable seed the session read recovered.
  // A stall is a notice the card paints in its own header, not a reason to open and close the
  // band: a stall appearing and clearing mid-run used to close the row (content kept for the
  // 260 ms settle) and reopen it on the next frame — the band animation restarting under the
  // reader. Once the conversation has started, the band is open anyway; the stall rides inside it.
  const hasTaskTrackerContent = Boolean(taskTrackerLines || subagentTasks.length);
  // Once a conversation has started, the card is a fixture of it: it opens on the first prompt
  // and stays when the run ends. Plan creation and every plan update are exclusively model-owned:
  // the extension exposes update_plan/advance_task and persists their explicit calls, but never
  // creates a starter in before_agent_start. The card may therefore show its empty state until the
  // model calls update_plan. The empty state is also a defensive fallback for sessions without the
  // extension or for an unstarted composer. The exception is a conversation whose session registers
  // no update_plan tool (a locked chat or side chat): it keeps the content-gated card and no write
  // affordance because it cannot persist a plan.
  const planToolAvailable = session?.relation?.kind !== "side" && (!chatOnly || chatAccess?.state.unlocked === true);
  const showTaskProgress = hasTaskTrackerContent || (planToolAvailable && !isEmptyNew);
  const aboveEditorWidgets = extensionWidgets.filter((widget) => widget.placement !== "belowEditor" && widget.key !== TASK_TRACKER_WIDGET_KEY);
  const belowEditorWidgets = extensionWidgets.filter((widget) => widget.placement === "belowEditor");

  return (
    <div
      className="chat-window chat-content relative flex h-full min-w-0 flex-col overflow-hidden"
      style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Search owns only rendered transcript text. Reveal the local window on
          open, but keep server history paging explicit and reuse loadContext's
          session/request guards. A leaf switch is a new search scope too. */}
      <ConversationFind
        contentRef={messageContentRef}
        scopeKey={`${lazyLoadSessionKey}:${activeLeafId}`}
        onReveal={() => setVisibleCount((count) => Math.max(count, messages.length))}
        hasEarlier={hasEarlierMessages}
        busy={sessionBusy || loading}
        onLoadEarlier={async () => {
          // Rows this page already holds above the rendered window come first: the
          // search panel's "load earlier" reveals what is in hand before paging the
          // server, and shares the sentinel's locks so the two never prepend at once.
          if (hiddenRowsAboveRef.current > 0) {
            loadOlderPage({ force: true });
            return;
          }
          if (!session?.id || !historyCursor || historyPageLockRef.current?.isBusy({ sessionId: session.id }) || sessionBusy) return;
          // Share the sentinel's paging lock so search and scroll cannot prepend
          // the same page concurrently. Do not fetch older pages during a run. The release is
          // in a `finally` and the read is bounded, so the find panel's own button — disabled
          // while this promise is pending — can be wedged by a request that never answers.
          const lock = historyPageLockRef.current;
          const lease = lock?.begin(session.id, { force: true, now: Date.now() }) ?? null;
          if (!lease) return;
          // The shared lease owns both the paging right and its abort signal. Reclaiming an
          // expired lock cancels the straggler before the new request can land.
          const { owner: token, controller } = lease;
          setLoadingNewer(false);
          setLoadingOlder(true);
          try {
            await loadContext(session.id, activeLeafId, historyCursor, {
              tail: 200,
              signal: controller.signal,
              // Rendered with the prepend, for the sentinel's reason: a page the trim drops is
              // a page the find panel will ask for again.
              onLanded: (rows, pageBytes) => {
                const take = landedRowsToRender(rows, pageBytes);
                if (take > 0) growVisibleCount((current) => current + take);
              },
            });
          } finally {
            // A stale find request must not clear the spinner or re-arm pagination for a
            // newer session/branch request that now owns the shared paging right.
            if (lock?.owner() === token) {
              lock.finish(token);
              setLoadingOlder(false);
              setOlderSettleSeq((seq) => seq + 1);
            }
          }
        }}
      />
      {/* Zero-content twin of the message scrollport: same scrollbar styling and
          a forced track, so it reports the exact width the real scrollbar takes
          before any content renders one. `chat-gutter-probe` is what makes "same
          scrollbar styling" true — it is the class that puts this box in the
          overlay-scrollbar family in app/native-theme.css, beside
          `chat-scroll-container`. Without it the probe answers the engine's
          default bar (15px in a WebKit that takes the family's 7px, 17px in a
          Chromium that takes none with `thin`) and the transcript gets padded by
          the difference: the chat content lands a few pixels right of the "Edited
          files" card, the Task Progress card and the composer, running or completed,
          on the desktop shell and on a phone. */}
      <div
        ref={scrollbarGutterProbeRef}
        aria-hidden="true"
        className="chat-gutter-probe pointer-events-none absolute left-0 top-0 h-px w-24 overflow-y-scroll opacity-0"
      />

      {isDragOver && (
        <div className="pointer-events-none absolute inset-0 z-50 flex animate-[drop-zone-in_0.15s_ease_both] items-center justify-center bg-[var(--accent-soft)] backdrop-blur-[1px]">
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            {[0, 0.8, 1.6].map((delay) => (
              <div
                key={delay}
                className="absolute h-[720px] w-[720px] rounded-full border-[1.5px] border-solid border-[var(--accent-border)] animate-[drop-ripple_2.4s_ease-out_infinite_backwards]"
                style={{ transformOrigin: "center", animationDelay: `${delay}s` }}
              />
            ))}
          </div>
          {/* Neutral gray constants: SVG presentation attributes can't resolve
              CSS vars, and this gray reads fine on both light and dark. */}
          <div className="relative z-[1] flex flex-col items-center gap-3 px-6 text-center">
            <svg
              width="280" height="280" viewBox="0 0 140 140" fill="none" xmlns="http://www.w3.org/2000/svg"
              className="drop-shadow-[0_6px_18px_var(--focus-ring)]"
            >
              <rect x="28" y="44" width="84" height="60" rx="8" fill="rgba(120,120,128,0.10)" stroke="rgba(120,120,128,0.55)" strokeWidth="1.8"/>
              <path d="M36 100 L54 72 L68 88 L80 74 L104 100Z" fill="rgba(120,120,128,0.18)" stroke="rgba(120,120,128,0.45)" strokeWidth="1.4" strokeLinejoin="round"/>
              <circle cx="96" cy="58" r="8" fill="rgba(120,120,128,0.24)" stroke="rgba(120,120,128,0.60)" strokeWidth="1.6"/>
              <g stroke="rgba(120,120,128,0.50)" strokeWidth="1.4" strokeLinecap="round">
                <line x1="96" y1="46" x2="96" y2="43"/>
                <line x1="96" y1="70" x2="96" y2="73"/>
                <line x1="84" y1="58" x2="81" y2="58"/>
                <line x1="108" y1="58" x2="111" y2="58"/>
                <line x1="87.5" y1="49.5" x2="85.4" y2="47.4"/>
                <line x1="104.5" y1="66.5" x2="106.6" y2="68.6"/>
                <line x1="104.5" y1="49.5" x2="106.6" y2="47.4"/>
                <line x1="87.5" y1="66.5" x2="85.4" y2="68.6"/>
              </g>
            </svg>
            <div style={{ maxWidth: 320, color: "var(--text)", fontSize: "var(--fs-body)", fontWeight: "var(--fw-medium)", lineHeight: 1.35 }}>
              {t(chatOnly ? "chat.dropImagesHint" : "chat.dropFilesHint")}
            </div>
            <div style={{ maxWidth: 360, color: "var(--text-muted)", fontSize: "var(--fs-caption)", lineHeight: 1.4 }}>
              {t(chatOnly ? "chat.dropImagesDetail" : "chat.dropFilesDetail")}
            </div>
          </div>
        </div>
      )}

      <div
        style={{
          position: "absolute",
          top: 12,
          left: 0,
          right: isMobile ? 0 : CHAT_MINIMAP_WIDTH,
          zIndex: 40,
          display: "flex",
          // Toasts live in the top-right corner
          justifyContent: "flex-end",
          padding: `0 ${CHAT_COLUMN_PADDING}`,
          pointerEvents: "none",
        }}
      >
        <NoticeShelf notices={notices} floating onPauseChange={setNoticePaused} />
      </div>

      {/* Composer overlays the scrollport; trailing spacer clears the last lines. */}
      <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {/* The inset layer is the parent of the only two elements that read
            --chat-composer-inset (the extension dialog and custom panel), so the
            per-frame paint of that number recalcs these two nodes, not the
            transcript. It carries the higher of the two children's z-index (the
            custom panel's 95), so the dialog (var(--z-chrome)) stays above the
            composer overlay exactly as it did when both were direct children. */}
        <div ref={chatComposerInsetLayerRef} className="chat-composer-inset-layer">
          {extensionDialog && (
            <ExtensionDialog key={extensionDialog.id} request={extensionDialog} waitingCount={waitingExtensionDialogCount} onRespond={respondToExtensionUi} />
          )}
          {extensionCustomUi && (
            <ExtensionCustomPanel key={extensionCustomUi.id} request={extensionCustomUi} waitingCount={waitingExtensionCustomUiCount} onInput={sendExtensionCustomInput} />
          )}
        </div>
        {!isEmptyNew && <>
        <div
          ref={scrollContainerRef}
          // The message list is the one place long output has to be dragged through,
          // so it shows its scrollbar instead of hiding it behind the minimap (#788).
          // The track is always there (its thumb only shows while the reader scrolls, the
          // file list's overlay rule), so the centred column cannot shift when a short
          // session grows past one screen; the left padding mirrors it to centre the column
          // on the composer's axis.
          className="chat-scroll-container min-w-0 flex-1 overflow-x-hidden overflow-y-scroll pt-4"
          // The app owns the scroll position after a prepend (above), so a scroll
          // the user starts cancels the re-attach instead of fighting it.
          onWheel={cancelScrollAnchor}
          onTouchStart={cancelScrollAnchor}
          onKeyDown={cancelScrollAnchor}
          style={{
            paddingLeft: scrollbarGutter > 0 ? scrollbarGutter : undefined,
            visibility: pendingScrollRestore && !loading ? "hidden" : undefined,
          }}
        >
          <div style={{ minWidth: 0, padding: `0 ${CHAT_COLUMN_PADDING}` }}>
            <div ref={messageContentRef} onPointerUp={captureQuotedSelection} style={{ width: "100%", minWidth: 0, maxWidth: "var(--chat-content-max-width, 820px)", margin: "0 auto" }}>
            {loading ? (
              <div className="chat-loading-hint">{t("chat.loadingSession")}</div>
            ) : messages.length === 0 ? (
              // A conversation that loaded, answered no error, and has no rows: the read returned an
              // empty window (a session file carrying only its header, a 404 for an id the sidebar
              // still lists, a page that answered nothing). It used to be silent — an empty box with
              // no spinner, no "Load earlier", no Retry — which is what reads as a broken page.
              <div className="chat-loading-hint">{t("chat.sessionEmpty")}</div>
            ) : (() => {
              let lastUserIdx = -1;
              for (let i = messages.length - 1; i >= 0; i--) {
                if (messages[i].role === "user") { lastUserIdx = i; break; }
              }
              // Anchor for live-tail detection. A compaction summary or subagent
              // completion can sit after the last user message and own the
              // still-streaming segment. lastUserIdx stays the scroll target.
              let lastAnchorIdx = -1;
              for (let i = messages.length - 1; i >= 0; i--) {
                if (isMessageGroupAnchor(messages[i])) { lastAnchorIdx = i; break; }
              }

              const visibleRefIndexByMessage = new Map<number, number>();
              let refIdx = 0;
              messages.forEach((msg, idx) => {
                if (isMessageGroupAnchor(msg) || msg.role === "assistant") {
                  visibleRefIndexByMessage.set(idx, refIdx++);
                }
              });

              // Turn numbers for the navigator rail: they must count user messages
              // exactly like `conversationTurns`, whose indexes the rail selects.
              const turnIndexByMessageIndex = new Map<number, number>();
              let nextTurnIndex = 0;
              messages.forEach((msg, idx) => {
                if (getUserInputText(msg)) turnIndexByMessageIndex.set(idx, nextTurnIndex++);
              });

              const attachVisibleRef = (idx: number, refIndex: number) => (el: HTMLDivElement | null) => {
                messageRefs.current[refIndex] = el;
                if (idx === lastUserIdx) { (lastUserMsgRef as { current: HTMLDivElement | null }).current = el; }
              };

              const renderMessage = (idx: number, options: { attachRef?: boolean; keyPrefix?: string; branchRow?: boolean; messageOverride?: AgentMessage; showTimestamp?: boolean; writtenFiles?: WrittenFile[]; recoverTruncation?: boolean } = {}): ReactNode => {
                const msg = options.messageOverride ?? messages[idx];
                // C1: a side chat's hidden boundary message is drawn as the line where it starts.
                if (msg.role === "custom" && msg.customType === SIDE_BOUNDARY_MESSAGE_TYPE) return <SideChatDivider key="side-chat-divider" />;
                const isVisible = isMessageGroupAnchor(msg) || msg.role === "assistant";
                const currentRefIdx = visibleRefIndexByMessage.get(idx);
                const keyPrefix = options.keyPrefix ?? "message";
                const messageKey = messageKeys[idx] ?? idx;
                let showTimestamp = false;
                if (msg.role === "assistant") {
                  showTimestamp = true;
                  for (let j = idx + 1; j < messages.length; j++) {
                    const r = messages[j].role;
                    if (r === "user") break;
                    if (r === "assistant") { showTimestamp = false; break; }
                  }
                  // Hide on the currently-streaming tail (the streaming bubble owns the live timestamp)
                  if (showTimestamp && isStreaming && idx === messages.length - 1) {
                    showTimestamp = false;
                  }
                }
                if (options.showTimestamp !== undefined) showTimestamp = options.showTimestamp;
                const view = (
                  <MessageView
                    key={`${keyPrefix}-view-${messageKey}`}
                    message={msg}
                    toolResults={toolResultsMap}
                    cwd={messageCwd}
                    onOpenFile={openFile}
                    onOpenFileDiff={onOpenFileDiff}
                    onOpenSession={onOpenSession}
                    entryId={entryIds[idx]}
                    dataKey={msg.role === "user" ? userMessageKey(msg) : undefined}
                    submissionKey={msg.role === "user" ? (msg as { submissionId?: string }).submissionId : undefined}
                    // A tool call with no result is not a finished one: this is what says so.
                    // The row used to conclude "cancelled" from `!isStreaming && !result`, so a
                    // command the runtime is still running painted a finished card over a live
                    // process, and a reload of that session had no events to correct it.
                    runningToolCallIds={runningToolCallIds}
                    // A tool call with no result is cancelled only once the run has ended, and
                    // only for a call the transcript has moved past. These two say where the run
                    // is and where the row sits, so a call whose start, hooks, result frame, or
                    // liveness read has not reached this page is left without a verdict.
                    runActive={sessionBusy}
                    isLastRow={idx === messages.length - 1}
                    // A row that grows the page (a long prompt's "Expand", a report's
                    // header) keeps its place: the handler is stable, and the row's own
                    // entry id travels with the control.
                    onContentToggle={handleContentToggle}
                    searchBlock={entryIds[idx] === pendingSearchScroll?.entryId ? searchBlock : undefined}
                    forking={forkingEntryId === entryIds[idx]}
                    // Only the conversation's newest reply carries the chip. Every
                    // finished turn and every unfolded step used to draw one, which made
                    // a running task a column of identical buttons that all fork the same
                    // conversation. A shell command holds the session file and a
                    // not-yet-saved chat has no file to copy, so neither gets the chip.
                    // The chip belongs to the row that ENDS the turn: the report. A step
                    // inside the turn (folded in the card, or a running turn's unfolded
                    // block) is never handed it — that was a column of identical buttons
                    // that all fork the same conversation.
                    onBranchInNewChat={options.branchRow && !bashRunning && !isNew ? handleBranchInNewChat : undefined}
                    onEditContent={handleEditContent}
                    // The editing row's box is the composer's second home.
                    onEditSlot={handleEditComposerSlot}
                    // The row's rewrite is offered on every prompt, running session included; the
                    // flag only words the tip for the live run (components/MessageView.tsx).
                    editDuringRun={sessionBusy}
                    onCancelEdit={cancelEdit}
                    isEditing={editEntryId === entryIds[idx]}
                    showTimestamp={showTimestamp}
                    turnDurationMs={turnDurationByIndex.get(idx)}
                    expandLatestThinking={!isStreaming && idx === lastAssistantIndex}
                    prevTimestamp={idx > 0 ? (messages[idx - 1] as AgentMessage & { timestamp?: number }).timestamp : undefined}
                    // The session that OWNS this row's entry, not the one the shell is
                    // pointed at. A deferred thinking block is read by (session, entry) and
                    // the pair only resolves in the file its window was read from; during a
                    // session switch the prop id is the next session while the rows on screen
                    // are still the previous ones, and the newest reply's thinking card opens
                    // by rule — that mixed pair was a card that called complete reasoning
                    // unavailable for an entry the next session's file never carried.
                    sessionId={historySessionId ?? undefined}
                    writtenFiles={options.writtenFiles}
                    onCompact={options.recoverTruncation ? handleCompact : undefined}
                    isCompacting={options.recoverTruncation ? isCompacting : undefined}
                    compactError={options.recoverTruncation ? compactError : undefined}
                    onOpenModelSettings={onOpenSettings ? openModelSettings : undefined}
                  />
                );
                if (!isVisible || currentRefIdx === undefined) return view;
                return (
                  <div
                    key={`${keyPrefix}-${messageKey}`}
                    data-entry-id={entryIds[idx]}
                    data-conversation-turn={turnIndexByMessageIndex.get(idx)}
                    ref={options.attachRef === false ? undefined : attachVisibleRef(idx, currentRefIdx)}>
                    {view}
                  </div>
                );
              };

              const rendered: ReactNode[] = [];
              for (let idx = 0; idx < messages.length;) {
                const msg = messages[idx];
                const hasAnchor = isMessageGroupAnchor(msg);
                if (!hasAnchor && idx !== 0) {
                  rendered.push(renderMessage(idx));
                  idx += 1;
                  continue;
                }

                // The first history page starts at a fixed entry count, so a turn
                // longer than that page begins without its anchor. Group the
                // leading segment anyway instead of flattening the whole turn.
                const userIdx = hasAnchor ? idx : -1;
                const groupStartIdx = hasAnchor ? idx : 0;
                let endIdx = idx + 1;
                while (endIdx < messages.length && !isMessageGroupAnchor(messages[endIdx])) endIdx += 1;

                const finalAssistantIdx = findFinalAssistantIndex(messages, userIdx, endIdx);

                if (finalAssistantIdx === -1) {
                  for (let renderIdx = groupStartIdx; renderIdx < endIdx; renderIdx++) {
                    rendered.push(renderMessage(renderIdx));
                  }
                  idx = endIdx;
                  continue;
                }

                // A running turn keeps its most recent blocks as themselves, so the
                // work in front of the user stays readable; everything older folds into
                // the Process details card, exactly as a finished turn folds.
                const liveTail = (sessionBusy || isStreaming) && endIdx === messages.length && userIdx === lastAnchorIdx;

                if (hasAnchor) rendered.push(renderMessage(userIdx));

                const finalAssistant = messages[finalAssistantIdx] as AssistantMessage;
                const { answerMessage: finalAnswerMessage, processMessage: finalProcessMessage } = getFinalSplit(finalAssistant);

                // The answer a turn shows can be a chain: a written report, the Task Progress
                // plan round-trip (chrome that renders nothing in the transcript), and a
                // one-line closer are ONE answer. The report must not fold behind the closer.
                // Only a turn that shows an answer has a chain: a cut-short turn keeps every
                // row in the card, where the interrupted reply and its chip row stay visible.
                const chainStartIdx = finalAnswerMessage
                  ? findAnswerChainStart(messages, userIdx, finalAssistantIdx)
                  : finalAssistantIdx;

                const processIndexes: number[] = [];
                const processToolCounts: number[] = [];
                let processRefIdx: number | undefined;
                let revealProcess = false;

                for (let processIdx = userIdx + 1; processIdx <= finalAssistantIdx; processIdx++) {
                  // The chain only takes rows **before** the final reply. When it is empty
                  // (chainStart == finalAssistantIdx), the final reply stays in the process
                  // list as its `finalProcessMessage` — mid-stream a report whose trailing
                  // plan call has no answer slice left is exactly that, and dropping it
                  // from the card would drop it from the screen.
                  if (chainStartIdx < finalAssistantIdx && processIdx >= chainStartIdx) break;
                  const processMessage = messages[processIdx];
                  if (processMessage.role === "custom") {
                    revealProcess ||= Boolean(pendingSearchScroll && pendingSearchScroll.entryId === entryIds[processIdx]);
                    processIndexes.push(processIdx);
                    processToolCounts.push(0);
                    continue;
                  }
                  if (processMessage.role !== "assistant") continue;
                  const message = processIdx === finalAssistantIdx ? finalProcessMessage : processMessage;
                  const blocks = getDisplayableAssistantBlocks(message);
                  if (blocks.length === 0) continue;
                  processRefIdx ??= visibleRefIndexByMessage.get(processIdx);
                  revealProcess ||= Boolean(pendingSearchScroll && entryIds[processIdx] === pendingSearchScroll.entryId && (!searchBlock || blocks.includes(searchBlock)));
                  processIndexes.push(processIdx);
                  processToolCounts.push(countToolCallBlocks(blocks));
                }

                // How many of the running turn's blocks stay unfolded; the compaction
                // card counts as one of them. A finished turn unfolds none.
                const foldCount = liveTail
                  ? Math.max(0, processIndexes.length - LIVE_PROCESS_TAIL_BLOCKS)
                  : processIndexes.length;

                const renderProcessView = (processIdx: number, index: number) => {
                  const processMessage = messages[processIdx];
                  // An unfolded block carries its own ref, so the turn rail and the
                  // search jump still find it.
                  const attachRef = index >= foldCount;
                  if (processMessage.role === "custom") {
                    return renderMessage(processIdx, { attachRef, keyPrefix: "process" });
                  }
                  return renderMessage(processIdx, {
                    attachRef,
                    keyPrefix: "process",
                    messageOverride: processIdx === finalAssistantIdx ? finalProcessMessage : processMessage,
                    showTimestamp: false,
                  });
                };

                if (foldCount > 0) {
                  rendered.push(
                    <div
                      key={`process-group-${messageKeys[groupStartIdx] ?? groupStartIdx}`}
                      ref={processRefIdx === undefined ? undefined : (el) => { messageRefs.current[processRefIdx] = el; }}
                    >
                      {/* Process details open collapsed, always: a stopped task, a stopped
                          session and a running turn's older work alike. Nothing expands them
                          by itself — a click on the trigger does, and a search jump (`reveal`)
                          counts as one. */}
                      <ProcessDetailsGroup
                        messageCount={foldCount}
                        toolCallCount={processToolCounts.slice(0, foldCount).reduce((sum, count) => sum + count, 0)}
                        defaultExpanded={false}
                        reveal={revealProcess}
                        t={t}
                      >
                        {processIndexes.slice(0, foldCount).map((processIdx, index) => renderProcessView(processIdx, index))}
                      </ProcessDetailsGroup>
                    </div>,
                  );
                }
                for (let index = foldCount; index < processIndexes.length; index++) {
                  rendered.push(renderProcessView(processIndexes[index], index));
                }
                // The answer chain's rows (the report and the invisible plan chrome) render
                // as themselves, right above the final reply.
                for (let chainIdx = chainStartIdx; chainIdx < finalAssistantIdx; chainIdx++) {
                  rendered.push(renderMessage(chainIdx));
                }

                // Each tool call is stored as its own assistant entry, so the
                // final answer alone carries no record of what the turn wrote.
                // Gather the turn's assistant blocks and derive the file list
                // from the write/edit calls among them. While the turn is still
                // running the composer's live card is that list, so the reply
                // shows none and the finished turn shows exactly one.
                // A STOPPED session counts as a finished turn: the live card goes away the
                // moment the turn stops, so the list has to live on the turn itself — including
                // a turn cut short with no report row, which carries the card in its own row
                // below (see the tail row under the turn's blocks).
                const turnWrittenFiles = liveTail
                  ? EMPTY_WRITTEN_FILES
                  : getTurnWrittenFiles(finalAssistant, messages.slice(userIdx + 1, finalAssistantIdx + 1), toolResultsMap, messageCwd);
                if (finalAnswerMessage) {
                  rendered.push(renderMessage(finalAssistantIdx, {
                    messageOverride: finalAnswerMessage,
                    // The chip belongs to the row that ENDS the turn: the report.
                    branchRow: true,
                    writtenFiles: turnWrittenFiles,
                    recoverTruncation: endIdx === messages.length && !isStreaming && !hasAssistantAnswer(finalAnswerMessage),
                  }));
                }
                for (let renderIdx = finalAssistantIdx + 1; renderIdx < endIdx; renderIdx++) {
                  rendered.push(renderMessage(renderIdx));
                }
                // One chip per turn, below that turn's last block. A turn that ends on an
                // answer puts it in the report's footer (above); a turn cut short — an
                // aborted tool call, an interrupted reply, an `Error:` line — has no
                // report, so all of its rows are folded inside the Process details card
                // and nothing below carries a footer. The chip gets a row of its own,
                // under the card, so a turn that stopped mid-work is continuable exactly
                // where it stopped: the copy runs through the newest entry of that turn.
                // A shell command holds the session file and a not-yet-saved chat has no
                // file to copy: no chip in either case.
                //
                // The same cut-short turn has no report, and a report's footer is the only
                // place a finished turn's Edited files card lives, so the list of what the
                // agent wrote vanished with the composer's live card the moment the reader
                // stopped the session. The card gets a row of its own, in the same place a
                // report's card sits: under the turn's blocks, above its chip.
                if (!finalAnswerMessage && turnWrittenFiles.length > 0) {
                  rendered.push(
                    <div className="chat-turn-files-tail" key={`turn-files-${messageKeys[finalAssistantIdx] ?? finalAssistantIdx}`}>
                      <TurnWrittenFiles
                        files={turnWrittenFiles}
                        // The conversation that wrote these files is the one whose rows are on
                        // screen, not the id the shell has moved to (the live card's rule).
                        sessionId={historySessionId ?? undefined}
                        onOpenFile={onOpenFileDiff
                          ? (filePath: string, writtenIn?: string) => { onOpenFileDiff(filePath, writtenIn ?? session?.id ?? sessionIdRef.current ?? undefined); }
                          : undefined}
                      />
                    </div>,
                  );
                }
                const turnBranchEntryId = finalAnswerMessage || isNew || bashRunning
                  ? null
                  : (entryIds[finalAssistantIdx] ?? null);
                if (turnBranchEntryId) {
                  rendered.push(
                    <div className="chat-branch-tail" key={`branch-tail-${messageKeys[finalAssistantIdx] ?? finalAssistantIdx}`}>
                      <MessageBranchAction
                        forking={forkingEntryId === turnBranchEntryId}
                        onBranch={() => { handleBranchInNewChat(turnBranchEntryId); }}
                      />
                    </div>,
                  );
                }
                idx = endIdx;
              }
              const { startIndex } = getVisibleRenderWindow(rendered.length, visibleCount);
              // Rows held above the rendered window: the sentinel's first answer, and the
              // only one when the server has nothing older. Recorded for the ask.
              hiddenRowsAboveRef.current = startIndex;
              // The row is drawn only when some ask can reach something: rows this tab already
              // holds above the rendered window, or the server's next page — and that second
              // promise needs the fetch watermark to ask with. A row over a `null` cursor is an
              // affordance that answers nothing at all: no request, no spinner, no state change,
              // for the rest of the open conversation. The sliding window writes that pair, and
              // the view cache carries it from one visit to the next.
              const hasMore = canRenderOlderSentinel({
                startIndex, hasEarlierMessages, cursor: historyCursor,
              });
              return (
                <>
                  {hasMore && (
                    <div
                      ref={setSentinelElement}
                      className="chat-load-earlier py-3 text-center text-xs text-text-muted"
                      role="button"
                      tabIndex={0}
                      aria-busy={loadingOlder ? "true" : undefined}
                      onClick={() => loadOlderPage({ force: true })}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter" && event.key !== " ") return;
                        event.preventDefault();
                        loadOlderPage({ force: true });
                      }}
                    >
                      {loadingOlder ? t("chat.loadingEarlier") : t("chat.loadEarlier")}
                    </div>
                  )}
                  {rendered.slice(startIndex)}
                </>
              );
            })()}
            <StreamingReply
              streamingStore={streamingStore}
              toolResults={toolResultsMap}
              runningToolCallIds={runningToolCallIds}
              cwd={messageCwd}
              onOpenFile={openFile}
              onOpenSession={onOpenSession}
              artifactSessionId={session?.id ?? sessionIdRef.current}
              artifactMessages={messages}
              onArtifactSend={artifactSend}
              onArtifactInsert={artifactInsert}
              streamLayoutRef={promptAnchorUpdateRef}
            />

            {hasLaterMessages && (
              <div
                ref={setNewerSentinelEl}
                className="chat-load-earlier py-3 text-center text-xs text-text-muted"
                role="button"
                tabIndex={0}
                aria-busy={loadingNewer ? "true" : undefined}
                onClick={() => void loadNewerPage()}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  void loadNewerPage();
                }}
              >
                {loadingNewer ? t("chat.loadingEarlier") : "Load newer messages"}
              </div>
            )}

            {agentRunning && !hasStreamingContent && (agentPhase || isCompacting) && (
              <div className={`break-words py-2 text-[13px] text-text-muted${runStall ? " chat-phase-stalled" : ""}`}>
                <span className="animate-[pulse_1.5s_infinite]">
                  <WorkingPhaseLabel phase={agentPhase} isCompacting={isCompacting} stall={runStall} t={t} />
                </span>
              </div>
            )}

            {bashRunning && !pendingBash && (
              <div className="py-2 text-[13px] text-text-muted">
                 <span className="animate-[pulse_1.5s_infinite]">{t("chat.runningCommand")}</span>
              </div>
            )}

            {pendingBash && (
              <MessageView
                message={{
                  role: "bashExecution",
                  command: pendingBash.command,
                  output: pendingBash.output,
                  excludeFromContext: pendingBash.excludeFromContext,
                } as BashExecutionMessage}
                sessionId={historySessionId ?? undefined}
                onOpenSession={onOpenSession}
              />
            )}

            <div ref={promptAnchorSpacerRef} aria-hidden="true" />
            <div ref={composerOverlaySpacerRef} aria-hidden="true" />
            </div>
          </div>
        </div>
          <ConversationNavigator
            turns={conversationTurns}
            scrollContainerRef={scrollContainerRef}
            contentRef={messageContentRef}
            enabled={conversationNavigatorEnabled}
            onSelect={selectConversationTurn}
          />
        </>
        }
      </div>

      {quoteSelectionEnabled && quotedSelection && createPortal(
        <div
          ref={quotePopoverRef}
          role={quoteInputOpen ? "dialog" : "toolbar"}
          aria-label={t(quoteInputOpen ? "chat.newQuoteChat" : "chat.askSelection")}
          className="chat-selection-toolbar"
          data-input-open={quoteInputOpen}
          style={{
            position: "fixed",
            top: quotedSelection.top,
            left: quotedSelection.left,
          }}
        >
          {quoteInputOpen ? (
            <fieldset
              disabled={quoteSubmitting}
              aria-busy={quoteSubmitting}
              style={{ width: "100%", minWidth: 0, margin: 0, padding: 0, border: "none", display: "flex", flexDirection: "column", gap: 10 }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ flex: 1, minWidth: 0, fontSize: "var(--fs-caption)", fontWeight: "var(--fw-semibold)" }}>{t("chat.askInSideChat")}</span>
                <button type="button" className="file-viewer-icon-button" title={t("i18n.close")} aria-label={t("i18n.close")} disabled={quoteSubmitting} onClick={closeQuotedSelection} style={{ border: "none" }}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
                </button>
              </div>
              <ChatInput
                ref={quoteChatInputRef}
                compact
                onSend={askSelectionInSideChat}
                onAbort={closeQuotedSelection}
                isStreaming={false}
              />
              {quoteError && <div role="alert" style={{ color: "var(--danger)", fontSize: "var(--fs-caption)", overflowWrap: "anywhere" }}>{quoteError}</div>}
            </fieldset>
          ) : <>
          <button
            type="button"
            className="file-viewer-icon-button"
            title={t("chat.quoteSelection")}
            aria-label={t("chat.quoteSelection")}
            onPointerDown={(event) => event.preventDefault()}
            onClick={quoteSelectionHere}
            style={{ width: "auto", height: 35, flex: "0 0 auto", gap: 5, padding: "0 10px", border: "none", fontSize: "var(--fs-caption)", fontWeight: "var(--fw-medium)" }}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z" />
              <path d="M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z" />
            </svg>
            <span>{t("chat.quoteSelection")}</span>
          </button>
          {/* A tab offers only Quote: a side chat does not nest. */}
          {onSideSession && !isHiddenRelation(session?.relation) && (
            <button
              type="button"
              className="file-viewer-icon-button"
              title={t("chat.askInSideChat")}
              aria-label={t("chat.askInSideChat")}
              onPointerDown={(event) => event.preventDefault()}
              onClick={openQuoteInput}
              style={{ width: "auto", height: 35, flex: "0 0 auto", gap: 5, padding: "0 10px", border: "none", fontSize: "var(--fs-caption)", fontWeight: "var(--fw-medium)" }}
            >
              <SideChatIcon size={14} strokeWidth={1.75} />
              <span>{t("chat.askInSideChat")}</span>
            </button>
          )}
          </>}
        </div>,
        document.body,
      )}

      {/* Inset by the scrollbar track on both sides: the message column is
          inset by it on the left (padding) and right (the track itself), so
          the composer keeps the same width once the window is narrower than
          the max column width. */}
      <div
        ref={composerOverlayRef}
        className={isEmptyNew ? "relative shrink-0" : "chat-composer-overlay absolute inset-x-0 z-20"}
        style={{
          ...(isEmptyNew ? {} : { bottom: "env(safe-area-inset-bottom)" }),
          ...(scrollbarGutter > 0 ? { paddingInline: scrollbarGutter } : {}),
        }}
      >
        {!isEmptyNew && (
          <div
            style={{
              position: "absolute",
              bottom: "100%",
              left: 0,
              right: isMobile ? 0 : CHAT_MINIMAP_WIDTH,
              display: "flex",
              justifyContent: "center",
              paddingBottom: 10,
              pointerEvents: "none",
              zIndex: 20,
            }}
          >
            <button
              type="button"
              className={`chat-scroll-to-bottom${showScrollToBottom && !pendingScrollRestore ? " is-visible" : ""}`}
              title={t("chat.scrollToLatest")}
              aria-label={t("chat.scrollToLatest")}
              onClick={() => scrollToBottom("smooth")}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 5v14M5 12l7 7 7-7" />
              </svg>
            </button>
          </div>
        )}
        {/* The Task Progress band opens and closes with the composer's own rows (components/
            ComposerPrepareRow.tsx). The card's sections fold inside it, but the band itself used to
            arrive in ONE frame the moment a run started — and the band is the number the
            conversation's tail spacer is built from, so the whole card's height was the transcript's
            jump. The row folds the band's track; the card keeps folding its sections. */}
        <ComposerPrepareRow open={showTaskProgress || aboveEditorWidgets.length > 0} className="w-full">
          <div className="chat-task-tracker-band mb-2 w-full">
            {showTaskProgress && (
              <TaskProgressPanel
                // The card is a fixture of ONE conversation. ChatWindow stays mounted across a
                // session switch, so its local state (an open plan editor) survives the switch and
                // session B opened already in edit mode: the key is the conversation, so switching
                // hands the next conversation a card in its own starting state.
                key={session?.id ?? "new-session"}
                lines={taskTrackerLines ?? EMPTY_TASK_TRACKER_LINES}
                subagents={subagentTasks}
                stall={runStall}
                // The card opens for a run the reader watches, never for the plan a session load
                // replays: `sessionBusy` is that conversation's own run, so switching to an idle
                // conversation leaves its card folded.
                runActive={sessionBusy}
                onOpenGit={onOpenGitCommits}
                // The band's second panel: the running turn's edited files ride the card's strip.
                // The live list is memoized at the source, and the open callback is memoized above —
                // the card is memoized, and per-token identities would defeat the pair. The panel is
                // the card's own surface, so it takes the live list directly: the retired standalone
                // cards stay behind their flag, this one lists the turn's real writes.
                files={liveWrittenFiles}
                filesSessionId={historySessionId ?? undefined}
                onOpenFile={handleOpenWrittenFile}
              />
            )}
            {aboveEditorWidgets.length > 0 && (
              <div style={{ maxWidth: "var(--chat-content-max-width, 820px)", margin: "0 auto" }}>
                <ExtensionWidgets widgets={aboveEditorWidgets} />
              </div>
            )}
          </div>
        </ComposerPrepareRow>
        {chatNeedsComputer && chatAccess && (
          <ChatShellPrompt
            toolName={chatUnavailableToolName}
            busy={chatAccess.busy}
            error={chatAccess.error}
            onAllow={() => {
              void chatAccess.setUnlocked(true).then((ok) => {
                if (ok) void handleSend(t("chat.chatShellPromptContinue"));
              });
            }}
          />
        )}
        {isEmptyNew && (
          <NewSessionWelcome
            cwd={newSessionCwd}
            isChat={chatOnly}
          />
        )}
        {/* The live "Edited files" card is the band row the fold left out: the first file a turn
            wrote made the card — with its header and its rows — appear in ONE frame, and removing the
            last file gave the whole height back in one frame. The band is what the tail spacer
            measures, so opening the card, closing it, and the count growing inside it moved the
            transcript by the card. The row folds the band's track in both directions and keeps the
            card mounted while it closes.

            The Task Progress card's strip hosts the running turn's files now (its "Edited files"
            panel, one card of one width with the plan), so this standalone card is the fallback for
            the conversations that card never shows — a side chat, a locked chat — and renders only
            while `showTaskProgress` is false. One running turn, one file list, in every state. */}
        <ComposerPrepareRow open={SESSION_WRITTEN_FILES_PANEL_ENABLED && liveWrittenFiles.length > 0 && !showTaskProgress}>
          <div className="chat-live-files">
            <div className="chat-live-files-inner">
              <TurnWrittenFiles
                files={liveWrittenFiles}
                defaultExpanded={false}
                // The conversation that wrote these files is the one whose rows are on
                // screen, not the id the shell has moved to: the live card is built from the
                // same window, so it reads and opens its diffs from that window's owner.
                sessionId={historySessionId ?? undefined}
                onOpenFile={onOpenFileDiff
                  ? (filePath: string, writtenIn?: string) => { onOpenFileDiff(filePath, writtenIn ?? session?.id ?? sessionIdRef.current ?? undefined); }
                  : undefined}
              />
            </div>
          </div>
        </ComposerPrepareRow>
        {/* A Send Later prompt this conversation is waiting for is a sticky band row above
            the composer, not a transcript row. A waiting prompt sat at the end of the
            conversation and the live turn's streaming rows - the timestamp row, the thinking
            block - appended below it, so the prompt the reader is waiting on slid up the screen
            and away from the composer it waits above. The band is what the tail spacer
            measures, so a row joining or leaving it moves no transcript pixel, and the card
            stays put until the task is processed: delivered into this conversation, cancelled
            here, or cancelled on the Scheduled page. The fold is the composer tray's own curve
            (components/ComposerPrepareRow.tsx), the same one the outbox row opens on. A row that
            leaves while others stay keeps its closing ghost in its own slot
            (components/ComposerSendLater.tsx `SendLaterDock`): the pencil and the × fold THAT
            row, and the rows it shares the band with slide on the curve instead of jumping. */}
        <ComposerPrepareRow open={pendingSendLater.length > 0 || sendLaterOptimistic !== null} className="chat-send-later-prepare">
          <div className="chat-send-later-dock" data-e2e-opt={sendLaterOptimistic ? sendLaterOptimistic.key.slice(-4) : "null"} data-e2e-pend={String(pendingSendLater.length)}>
            {sendLaterOptimistic && (
              // The same clip the task rows ride: one spacing rule for every row of the dock,
              // and the meeting with the card that follows folds away with it.
              <div key={sendLaterOptimistic.key} className="chat-send-later-dock-row-clip">
                <div
                  className="chat-send-later-dock-row"
                  data-send-later-optimistic={sendLaterOptimistic.key}
                >
                  <SendLaterCreatingCard
                    prompt={sendLaterOptimistic.prompt}
                    images={sendLaterOptimistic.images}
                    atMs={sendLaterOptimistic.atMs}
                    locale={locale}
                  />
                </div>
              </div>
            )}
            <SendLaterDock
              tasks={pendingSendLater}
              renderTask={(task) => (
                <SendLaterPendingCard
                  task={task}
                  locale={locale}
                  suppressEntrance={sendLaterQuietIdsRef.current.has(task.id)}
                  onEdit={editScheduledPrompt}
                  // The page sends rows it can send into: a folder-targeted row (no conversation
                  // yet) and a row naming THIS conversation take the page's own send — the card
                  // folds closed and the prompt enters the transcript with the ordinary send's
                  // animations. A row naming ANOTHER conversation keeps the scheduler's plain
                  // route: its prompt arrives there, not here.
                  onSendNow={task.targetSessionId && task.targetSessionId !== session?.id ? undefined : handleSendNowTask}
                />
              )}
            />
          </div>
        </ComposerPrepareRow>
        {/* The composer's dock: the conversation's own card, at the bottom of the panel. It is
            never moved, never refilled, never the box an edit is typed into. A prompt the reader
            is rewriting opens its own card in its row, portaled below. */}
        <div className="chat-composer-dock">{chatInputElement}</div>
        {editComposerSlot && editingMessage ? createPortal(editComposerElement, editComposerSlot) : null}
        {belowEditorWidgets.length > 0 && (
          <div className="extension-status-shelf has-widgets">
            <ExtensionWidgets widgets={belowEditorWidgets} />
          </div>
        )}
      </div>
      {isEmptyNew && <div className="min-h-0 flex-1" />}
    </div>
  );
}

// Toast 整体高度上限；文本区高度上限 = 整体上限 - 上下 padding(14*2) - 上下边框(1*2)
const NOTICE_MAX_HEIGHT_PX = 500;
const NOTICE_TEXT_MAX_HEIGHT_PX = NOTICE_MAX_HEIGHT_PX - 30;

function NoticeShelf({ notices, floating = false, onPauseChange }: { notices: NoticeItem[]; floating?: boolean; onPauseChange?: (id: string | null) => void }) {
  if (notices.length === 0) return null;
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        // Right-anchored: every toast's right edge aligns here, widths extend leftward
        alignItems: "flex-end",
        marginBottom: floating ? 0 : 10,
      }}
    >
      {notices.map((notice, index) => (
        <NoticePlate
          key={notice.id}
          notice={notice}
          floating={floating}
          last={index === notices.length - 1}
          onPauseChange={onPauseChange}
        />
      ))}
    </div>
  );
}

/** One notice plate. The dot and the sentence are vertically centred in the plate — the
 * plate has a 60px floor and a one-line toast used to sit top-aligned inside it, so
 * "Scheduled to send at …" read as glued to the top edge. A toast that wraps to several
 * lines is the exception and keeps the old shape: the dot beside the first line, the text
 * scrolling in its own box. Which shape applies is decided by measuring the text box
 * (`is-multiline`), never by counting characters, so a wide window's long sentence and a
 * narrow window's short one get the same rule. Alignment lives in
 * `app/native-theme.css` (`.notice-shelf-item`, `.notice-shelf-item.is-multiline`). */
function NoticePlate({ notice, floating, last, onPauseChange }: {
  notice: NoticeItem;
  floating: boolean;
  last: boolean;
  onPauseChange?: (id: string | null) => void;
}) {
  const color = notice.type === "error"
    ? "var(--danger)"
    : notice.type === "warning"
      ? "var(--warning)"
      : notice.type === "success"
        ? "var(--success)"
        : "var(--accent)";
  const textRef = useRef<HTMLSpanElement | null>(null);
  const [multiline, setMultiline] = useState(false);
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el) return;
    const measure = () => {
      const style = window.getComputedStyle(el);
      const declaredLine = parseFloat(style.lineHeight);
      const lineBox = Number.isFinite(declaredLine) && declaredLine > 0
        ? declaredLine
        : (parseFloat(style.fontSize) || 14) * 1.5;
      const oneLineHeight = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) + lineBox;
      // A second line is ~1.4x the single-line box, so the threshold sits between them.
      setMultiline(el.scrollHeight > oneLineHeight * 1.25);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [notice.message]);
  return (
    <div
      className={`notice-shelf-item is-${notice.type}${floating ? " is-floating" : ""}${multiline ? " is-multiline" : ""}`}
      onMouseEnter={() => onPauseChange?.(notice.id)}
      onMouseLeave={(event) => {
        if (!event.currentTarget.contains(document.activeElement)) onPauseChange?.(null);
      }}
      onFocus={() => onPauseChange?.(notice.id)}
      onBlur={(event) => {
        if (!event.currentTarget.matches(":hover")) onPauseChange?.(null);
      }}
      style={{
        display: "flex",
        // Vertical alignment is CSS: centred by default, top-aligned with `.is-multiline`
        gap: 10,
        minHeight: 60,
        height: "auto",
        // 整体高度上限：超出后由文本区内部滚动承担（见下方 span 的 overflowY），
        // 容器自身保持 hidden，小圆点固定在顶部不随文本滚动
        maxHeight: NOTICE_MAX_HEIGHT_PX,
        // The floating wrapper is pointerEvents:"none" (click-through by design),
        // so the toast itself must opt back into interactivity or hover events never reach it
        pointerEvents: "auto",
        marginBottom: last ? 0 : 6,
        overflow: "hidden",
        borderRadius: "var(--radius-lg)",
        border: "var(--hairline) solid color-mix(in srgb, var(--border) 70%, transparent)",
        background: "var(--bg)",
        color: "var(--text-muted)",
        width: "fit-content",
        maxWidth: "min(100%, 620px)",
        // The plate's shadow belongs to CSS: `--shadow-notice` in
        // app/native-theme.css is the one elevation every notification banner
        // wears (the app's shelf, this shelf docked and floating, the update
        // reminder). This used to pick a shadow per placement — the composer's
        // for a docked toast, a light-only `rgba(15,23,42,…)` for a floating one
        // — so four banners wore four elevations and a floating toast painted a
        // blue-slate shadow on a dark page.
        fontSize: 14,
        lineHeight: 1.5,
        transformOrigin: "top right",
        // Use backwards fill for the entrance animation so height styles return to
        // inline styles once it finishes; otherwise the keyframe's fixed 60px would
        // stick around in fill mode and permanently clamp the expanded toast
        animation: notice.exiting
          ? "notice-shelf-out 0.18s ease-in forwards"
          : "notice-shelf-in 0.18s ease-out backwards",
        padding: "0 12px",
      }}
    >
      <span
        className="notice-shelf-indicator"
        style={{
          width: 7,
          height: 7,
          borderRadius: "50%",
          background: color,
          flexShrink: 0,
        }}
      />
      <span
        ref={textRef}
        tabIndex={0}
        style={{ padding: "14px 0", minWidth: 0, maxWidth: "100%", maxHeight: NOTICE_TEXT_MAX_HEIGHT_PX, overflowY: "auto", scrollbarWidth: "thin", whiteSpace: "pre-line", wordBreak: "break-word" }}
      >
        {notice.message}
      </span>
    </div>
  );
}

type ExtensionDialogRequest = Extract<ExtensionUiRequest, { method: "select" | "confirm" | "input" | "editor" }>;

function getExtensionDialogSummary(request: ExtensionDialogRequest): string | undefined {
  if (request.method === "select" && request.options.length > 0) return request.options[0];
  if (request.method === "confirm") {
    const firstLine = request.message.split("\n").find((line) => line.trim());
    return firstLine?.trim();
  }
  return undefined;
}

function extractMcpAuthorizationUrl(request: ExtensionDialogRequest): string | null {
  if (request.method !== "input") return null;
  const text = `${request.title}\n${request.placeholder ?? ""}`;
  const match = text.match(/https:\/\/[^\s<>"']+/i);
  return match?.[0] ?? null;
}

/** "+N more": requests of the same kind queued behind the one on screen, each shown once that one closes. */
function ExtensionWaitingCount({ count }: { count: number }) {
  const { t } = useI18n();
  if (count <= 0) return null;
  return (
    <span style={{ fontSize: "var(--fs-micro)", fontWeight: "var(--fw-semibold)", color: "var(--accent)", whiteSpace: "nowrap", flexShrink: 0 }}>
      {t("chat.extensionMoreWaiting", { count })}
    </span>
  );
}

/** Corner brackets pointing outward; when expanded they point inward (restore). */
function ExtensionSizeIcon({ expanded }: { expanded: boolean }) {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {expanded
        ? <path d="M3.5 1v2.5H1M6.5 1v2.5H9M6.5 9v-2.5H9M3.5 9v-2.5H1" />
        : <path d="M1 3.5V1h2.5M6.5 1H9v2.5M9 6.5V9H6.5M3.5 9H1V6.5" />}
    </svg>
  );
}

function ExtensionDialog({
  request,
  waitingCount,
  onRespond,
}: {
  request: ExtensionDialogRequest;
  /** Further dialogs queued behind this one; each opens after this one is answered. */
  waitingCount: number;
  onRespond: (request: ExtensionDialogRequest, response: { value: string } | { confirmed: boolean } | { cancelled: true }) => void;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState(request.method === "editor" ? request.prefill ?? "" : "");
  const [collapsed, setCollapsed] = useState(false);
  // #947: dialogs open at the historical width and grow only when their own content
  // cannot fit (a code block or table that would scroll sideways), so no extension has
  // to ask for room and the extension API stays pi's. Maximize is the user's own override.
  const dialogRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [fitWidth, setFitWidth] = useState<number | null>(null);
  const [full, setFull] = useState(false);
  const toggleFull = useCallback(() => setFull((prev) => !prev), []);
  useLayoutEffect(() => {
    if (collapsed) return;
    const dialog = dialogRef.current;
    const body = bodyRef.current;
    if (!dialog || !body) return;
    let disposed = false;
    const fit = () => {
      if (disposed) return;
      const blocks = body.querySelectorAll<HTMLElement>("pre, .markdown-table-wrap");
      if (blocks.length === 0) return;
      const needed = fitExtensionDialogWidth(
        dialog.offsetWidth,
        Array.from(blocks, (block) => block.scrollWidth - block.clientWidth),
      );
      // Only ever grow: shrinking again would make the dialog jump while it is read.
      if (needed !== null) setFitWidth((prev) => (prev !== null && prev >= needed ? prev : needed));
    };
    fit();
    // Highlighted code replaces its plain fallback after the first paint, and a web
    // font can change glyph widths once it arrives.
    const mutations = new MutationObserver(fit);
    mutations.observe(body, { childList: true, subtree: true, characterData: true });
    void document.fonts?.ready.then(fit);
    return () => {
      disposed = true;
      mutations.disconnect();
    };
  }, [collapsed]);
  const [now, setNow] = useState(() => Date.now());
  const focusFirstOption = useCallback((element: HTMLDivElement | null) => element?.focus(), []);
  const summary = getExtensionDialogSummary(request);
  const authorizationUrl = extractMcpAuthorizationUrl(request);
  const remainingSeconds = request.expiresAt === undefined
    ? null
    : Math.max(0, Math.ceil((request.expiresAt - now) / 1000));

  useEffect(() => {
    if (request.expiresAt === undefined) return;
    // The server closes expired requests via extension_ui_closed.
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [request.expiresAt]);

  const countdown = remainingSeconds !== null && (
    <span style={{ fontSize: "var(--fs-micro)", color: "var(--text-dim)", whiteSpace: "nowrap", flexShrink: 0 }}>
      {t("chat.extensionExpiresIn", { seconds: remainingSeconds })}
    </span>
  );

  const submitValue = () => {
    if (request.method === "confirm") {
      onRespond(request, { confirmed: true });
    } else {
      onRespond(request, { value });
    }
  };

  return (
    <div
      onKeyDown={(event) => {
        if (event.key !== "Escape" || isImeComposing(event)) return;
        event.preventDefault();
        event.stopPropagation();
        onRespond(request, { cancelled: true });
      }}
      style={{
        position: "absolute",
        inset: 0,
        bottom: "var(--chat-composer-inset, 0px)",
        zIndex: "var(--z-chrome)",
        display: "flex",
        alignItems: collapsed ? "flex-start" : "center",
        justifyContent: "center",
        padding: 20,
        pointerEvents: "none",
      }}
    >
      {collapsed ? (
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          aria-expanded={false}
          style={{
            pointerEvents: "auto",
            display: "flex",
            alignItems: "center",
            gap: 10,
            maxWidth: "min(560px, 100%)",
            width: "100%",
            padding: "10px 12px",
            border: "var(--hairline) solid var(--border)",
            borderRadius: "var(--radius-md)",
            background: "var(--bg)",
            boxShadow: "var(--shadow-popover)",
            color: "var(--text)",
            cursor: "pointer",
            textAlign: "left",
          }}
        >
          <span style={{ fontSize: "var(--fs-micro)", fontWeight: "var(--fw-semibold)", color: "var(--accent)", flexShrink: 0 }}>
            {t("chat.extensionPending")}
          </span>
          <span style={{ fontSize: "var(--fs-body)", fontWeight: "var(--fw-semibold)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1, minWidth: 0 }}>
            {request.title}
          </span>
          {summary && (
            <span style={{ fontSize: "var(--fs-caption)", color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "34%", flexShrink: 1 }}>
              {summary}
            </span>
          )}
          <ExtensionWaitingCount count={waitingCount} />
          {countdown}
          <span style={{ fontSize: "var(--fs-caption)", color: "var(--text-muted)", flexShrink: 0 }}>
            {t("chat.extensionExpand")}
          </span>
        </button>
      ) : (
      <div
        ref={dialogRef}
        role="dialog"
        aria-label={request.title}
        style={{
          pointerEvents: "auto",
          // "Full" fills the content region above the composer, keeping the overlay's padding.
          width: full ? "100%" : `min(${fitWidth ?? EXTENSION_DIALOG_BASE_WIDTH}px, 100%)`,
          maxHeight: full ? "100%" : "min(760px, 100%)",
          display: "flex",
          flexDirection: "column",
          border: "var(--hairline) solid var(--border)",
          borderRadius: "var(--radius-md)",
          background: "var(--bg)",
          boxShadow: "var(--shadow-dialog)",
          overflow: "hidden",
        }}
      >
        <div style={{ flexShrink: 1, minHeight: 0, display: "flex", alignItems: "flex-start", gap: 8, padding: "12px 14px", borderBottom: "var(--hairline) solid var(--border)", maxHeight: "50vh", overflowY: "auto" }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            {/* Pi's TUI shows the title verbatim, newlines included; select/input have no
                separate message field, so extensions put multi-line text here. */}
            <div style={{ color: "var(--text)", fontSize: 14, fontWeight: "var(--fw-semibold)", lineHeight: 1.45, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{request.title}</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 3, color: "var(--text-dim)", fontSize: "var(--fs-micro)", fontFamily: "var(--font-mono)" }}>
              <span>{t("chat.extensionRequest")}</span>
              <ExtensionWaitingCount count={waitingCount} />
              {countdown}
            </div>
          </div>
          <button
            type="button"
            onClick={toggleFull}
            title={full ? t("chat.extensionRestoreSize") : t("chat.extensionMaximize")}
            aria-label={full ? t("chat.extensionRestoreSize") : t("chat.extensionMaximize")}
            aria-pressed={full}
            style={{
              display: "grid",
              placeItems: "center",
              width: 28,
              height: 28,
              borderRadius: "var(--radius-sm)",
              border: "var(--hairline) solid var(--border)",
              background: "var(--bg-panel)",
              color: "var(--text-muted)",
              cursor: "pointer",
              flexShrink: 0,
            }}
          >
            <ExtensionSizeIcon expanded={full} />
          </button>
          <button
            type="button"
            onClick={() => setCollapsed(true)}
            aria-expanded={true}
            title={t("chat.extensionCollapse")}
            aria-label={t("chat.extensionCollapse")}
            style={{
              display: "grid",
              placeItems: "center",
              width: 28,
              height: 28,
              borderRadius: "var(--radius-sm)",
              border: "var(--hairline) solid var(--border)",
              background: "var(--bg-panel)",
              color: "var(--text-muted)",
              cursor: "pointer",
              flexShrink: 0,
            }}
          >
            <svg width="12" height="12" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="2 3.5 5 6.5 8 3.5" />
            </svg>
          </button>
        </div>

        <div
          ref={bodyRef}
          style={{
            padding: 14,
            flex: "1 1 auto", minHeight: 0, overflowY: "auto",
          }}
        >
          {request.method === "confirm" && (
            <MarkdownBody>{request.message}</MarkdownBody>
          )}
          {request.method === "select" && (
            <div
              onKeyDown={(event) => {
                if (!["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft", "Home", "End"].includes(event.key)) return;
                const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[data-extension-option]"));
                const index = buttons.indexOf(event.target as HTMLElement);
                if (index < 0) return;
                event.preventDefault();
                const next = event.key === "Home" ? 0
                  : event.key === "End" ? buttons.length - 1
                  : (index + (event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
                buttons[next].focus({ preventScroll: true });
                buttons[next].scrollIntoView({ block: "nearest" });
              }}
              style={{ display: "grid", gap: 8 }}
            >
              {request.options.map((option, index) => (
                <div
                  key={option}
                  role="button"
                  tabIndex={0}
                  data-extension-option
                  aria-label={option}
                  ref={index === 0 ? focusFirstOption : undefined}
                  onClick={() => onRespond(request, { value: option })}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    onRespond(request, { value: option });
                  }}
                  style={{
                    width: "100%",
                    padding: "9px 10px",
                    borderRadius: "var(--radius-md)",
                    border: "var(--hairline) solid var(--border)",
                    background: "var(--bg-panel)",
                    color: "var(--text)",
                    cursor: "pointer",
                    textAlign: "left",
                    fontSize: "var(--fs-body)",
                    overflowWrap: "anywhere",
                    // Match the scroller's padding so keyboard navigation never parks the
                    // option flush against the edge, where whole-pixel scroll snapping and
                    // overflow clipping cut off its focus ring.
                    scrollMargin: 14,
                  }}
                >
                  <div inert>
                    <MarkdownBody>{option}</MarkdownBody>
                  </div>
                </div>
              ))}
            </div>
          )}
          {request.method === "input" && (
            authorizationUrl && (
              <div style={{ marginBottom: 10 }}>
                <a
                  href={authorizationUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                  style={{
                    display: "inline-flex",
                    maxWidth: "100%",
                    alignItems: "center",
                    gap: 7,
                    padding: "7px 10px",
                    border: "var(--hairline) solid color-mix(in srgb, var(--accent) 42%, transparent)",
                    borderRadius: "var(--radius-md)",
                    background: "color-mix(in srgb, var(--accent) 10%, transparent)",
                    color: "var(--accent)",
                    fontSize: "var(--fs-caption)",
                    fontWeight: "var(--fw-semibold)",
                    textDecoration: "none",
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M15 3h6v6" />
                    <path d="M10 14 21 3" />
                    <path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5" />
                  </svg>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {t("mcp.openAuthorization")}
                  </span>
                </a>
              </div>
            )
          )}
          {request.method === "input" && (
            <input
              autoFocus
              value={value}
              placeholder={request.placeholder}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposing(e)) submitValue();
              }}
              style={{
                width: "100%",
                padding: "9px 10px",
                borderRadius: "var(--radius-md)",
                border: "var(--hairline) solid var(--border)",
                background: "var(--bg-panel)",
                color: "var(--text)",
                outline: "none",
                fontSize: "var(--fs-body)",
              }}
            />
          )}
          {request.method === "editor" && (
            <textarea
              autoFocus
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !isImeComposing(e)) submitValue();
              }}
              style={{
                width: "100%",
                minHeight: 220,
                padding: 10,
                borderRadius: "var(--radius-md)",
                border: "var(--hairline) solid var(--border)",
                background: "var(--bg-panel)",
                color: "var(--text)",
                outline: "none",
                resize: "vertical",
                fontSize: "var(--fs-body)",
                lineHeight: 1.55,
                fontFamily: "var(--font-mono)",
              }}
            />
          )}
        </div>

        <div style={{ flexShrink: 0, display: "flex", justifyContent: "flex-end", gap: 8, padding: "10px 14px", borderTop: "var(--hairline) solid var(--border)", background: "var(--bg-panel)" }}>
          <button
            autoFocus={request.method === "confirm" || (request.method === "select" && request.options.length === 0)}
            onClick={() => onRespond(request, { cancelled: true })}
            style={{
              padding: "6px 10px",
              borderRadius: "var(--radius-sm)",
              border: "var(--hairline) solid var(--border)",
              background: "var(--bg)",
              color: "var(--text-muted)",
              cursor: "pointer",
            }}
          >
             {t("chat.cancel")}
          </button>
          {request.method === "confirm" ? (
            <button
              onClick={submitValue}
              style={{
                padding: "6px 10px",
                borderRadius: "var(--radius-sm)",
                border: "var(--hairline) solid var(--accent)",
                background: "var(--accent)",
                color: "var(--accent-contrast)",
                cursor: "pointer",
              }}
            >
               {t("chat.confirm")}
            </button>
          ) : request.method !== "select" ? (
            <button
              onClick={submitValue}
              style={{
                padding: "6px 10px",
                borderRadius: "var(--radius-sm)",
                border: "var(--hairline) solid var(--accent)",
                background: "var(--accent)",
                color: "var(--accent-contrast)",
                cursor: "pointer",
              }}
            >
               {t("chat.submit")}
            </button>
          ) : null}
        </div>
      </div>
      )}
    </div>
  );
}

type ExtensionCustomRequest = Extract<ExtensionUiRequest, { method: "custom" }>;

/** Close an extension's custom panel the way its TUI closes in the CLI: Escape first, Ctrl-C
 *  second (2026-02, by request: "after the panel popped out I couldn't ever close it, clicking
 *  Close or reloading the page"). The button used to send only Ctrl-C, and the reference custom
 *  components — the background-tasks manager, the selectors — close on Escape / `q` / `x` and
 *  ignore Ctrl-C, so the press was answered with an identical re-render: the request stays
 *  pending, the wrapper is kept loaded (`pending_extension_request`), and every reload replays
 *  the panel from `pendingUiRequests`. Escape is the key the CLI user presses, so this is the
 *  TUI's own gesture; Ctrl-C stays as the fallback for components that bind the app-level cancel
 *  chord. The second frame is a clean no-op: `handleExtensionUiInput` in `lib/rpc-manager.ts`
 *  returns once the closing component has removed the request. */
function dismissExtensionCustomUi(
  request: ExtensionCustomRequest,
  onInput: (request: ExtensionCustomRequest, data: string) => void,
): void {
  onInput(request, "\x1b"); // Escape: the key pi's custom TUI components bind as cancel
  onInput(request, "\x03"); // Ctrl-C: the fallback for components bound to the app-level cancel
}

function ExtensionCustomPanel({
  request,
  waitingCount,
  onInput,
}: {
  request: ExtensionCustomRequest;
  /** Further custom panels queued behind this one; each opens after this one closes. */
  waitingCount: number;
  onInput: (request: ExtensionCustomRequest, data: string) => void;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const [collapsed, setCollapsed] = useState(false);
  const displayLines = normalizeCustomPanelLines(request.lines);
  const summary = displayLines.find((line) => line.trim())?.trim();

  useEffect(() => {
    if (!collapsed) inputRef.current?.focus();
  }, [collapsed]);

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        bottom: "var(--chat-composer-inset, 0px)",
        zIndex: 95,
        display: "flex",
        alignItems: collapsed ? "flex-start" : "center",
        justifyContent: "center",
        padding: 20,
        pointerEvents: "none",
      }}
    >
      {collapsed ? (
        <div
          style={{
            pointerEvents: "auto",
            display: "flex",
            alignItems: "center",
            gap: 10,
            maxWidth: "min(920px, 100%)",
            width: "100%",
            padding: "10px 12px",
            border: "var(--hairline) solid var(--border)",
            borderRadius: "var(--radius-md)",
            background: "var(--bg)",
            boxShadow: "var(--shadow-popover)",
            color: "var(--text)",
            textAlign: "left",
          }}
        >
          {/* The chip is a row of two buttons: the body expands, and a Close answers the request
              itself, so a collapsed panel is dismissible on a phone and stays gone over a reload
              (2026-02, by request). A button may not nest in a button, hence the row. */}
          <button
            type="button"
            onClick={() => setCollapsed(false)}
            aria-expanded={false}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              flex: 1,
              minWidth: 0,
              padding: 0,
              border: 0,
              background: "none",
              color: "inherit",
              cursor: "pointer",
              textAlign: "left",
            }}
          >
          <span style={{ fontSize: "var(--fs-micro)", fontWeight: "var(--fw-semibold)", color: "var(--accent)", flexShrink: 0 }}>
            {t("chat.extensionPending")}
          </span>
          <span style={{ fontSize: "var(--fs-body)", fontWeight: "var(--fw-semibold)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1, minWidth: 0 }}>
            {t("chat.extensionPanel")}
          </span>
          {summary && (
            <span style={{ fontSize: "var(--fs-caption)", color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "34%", flexShrink: 1 }}>
              {summary}
            </span>
          )}
          <ExtensionWaitingCount count={waitingCount} />
          <span style={{ fontSize: "var(--fs-caption)", color: "var(--text-muted)", flexShrink: 0 }}>
            {t("chat.extensionExpand")}
          </span>
          </button>
          <button
            type="button"
            onClick={() => dismissExtensionCustomUi(request, onInput)}
            style={{
              padding: "5px 9px",
              borderRadius: "var(--radius-sm)",
              border: "var(--hairline) solid var(--border)",
              background: "var(--bg-panel)",
              color: "var(--text-muted)",
              cursor: "pointer",
              fontSize: "var(--fs-caption)",
              flexShrink: 0,
            }}
          >
            {t("chat.close")}
          </button>
        </div>
      ) : (
      <div
        role="dialog"
        onClick={(event) => {
          if (!(event.target as HTMLElement).closest("button")) inputRef.current?.focus();
        }}
        style={{
          pointerEvents: "auto",
          position: "relative",
          // #947: the extension already wrapped its lines to the width it asked for;
          // show them whole when that is wider than the usual 920px instead of scrolling.
          width: "max-content",
          minWidth: "min(920px, 100%)",
          maxWidth: "100%",
          maxHeight: "min(760px, 100%)",
          display: "flex",
          flexDirection: "column",
          border: "var(--hairline) solid var(--border)",
          borderRadius: "var(--radius-md)",
          background: "var(--bg)",
          boxShadow: "var(--shadow-dialog)",
          overflow: "hidden",
          outline: "none",
        }}
      >
        <textarea
          ref={inputRef}
           aria-label={t("chat.extensionInput")}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          onKeyDown={(event) => {
            if (composingRef.current || isImeComposing(event)) return;
            const data = toTerminalKeyData(event);
            if (!data) return;
            event.preventDefault();
            event.stopPropagation();
            onInput(request, data);
          }}
          onInput={(event) => {
            if (composingRef.current || isImeComposing(event)) return;
            const text = event.currentTarget.value;
            event.currentTarget.value = "";
            if (text) onInput(request, text);
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            const input = event.currentTarget;
            queueMicrotask(() => {
              const text = input.value;
              input.value = "";
              if (text) onInput(request, text);
            });
          }}
          onPaste={(event) => {
            event.preventDefault();
            const text = event.clipboardData.getData("text");
            if (text) onInput(request, asBracketedPaste(text));
          }}
          style={{
            position: "absolute",
            width: 1,
            height: 1,
            padding: 0,
            border: 0,
            opacity: 0,
            pointerEvents: "none",
          }}
        />
        <div style={{ flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "10px 12px", borderBottom: "var(--hairline) solid var(--border)" }}>
           <div style={{ color: "var(--text)", fontSize: "var(--fs-body)", fontWeight: "var(--fw-semibold)" }}>{t("chat.extensionPanel")}</div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <ExtensionWaitingCount count={waitingCount} />
            <button
              type="button"
              onClick={() => setCollapsed(true)}
              aria-expanded={true}
              title={t("chat.extensionCollapse")}
              aria-label={t("chat.extensionCollapse")}
              style={{
                display: "grid",
                placeItems: "center",
                width: 28,
                height: 28,
                borderRadius: "var(--radius-sm)",
                border: "var(--hairline) solid var(--border)",
                background: "var(--bg-panel)",
                color: "var(--text-muted)",
                cursor: "pointer",
                flexShrink: 0,
              }}
            >
              <svg width="12" height="12" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polyline points="2 3.5 5 6.5 8 3.5" />
              </svg>
            </button>
            <button
              type="button"
              onClick={() => dismissExtensionCustomUi(request, onInput)}
              style={{
                padding: "5px 9px",
                borderRadius: "var(--radius-sm)",
                border: "var(--hairline) solid var(--border)",
                background: "var(--bg-panel)",
                color: "var(--text-muted)",
                cursor: "pointer",
                fontSize: "var(--fs-caption)",
              }}
            >
               {t("chat.close")}
            </button>
          </div>
        </div>
        <pre
          style={{
            margin: 0,
            padding: 14,
            minHeight: 0,
            overflow: "auto",
            background: "var(--bg-panel)",
            color: "var(--text)",
            fontFamily: "var(--font-mono)",
            fontSize: "var(--fs-body)",
            lineHeight: 1.45,
            whiteSpace: "pre",
          }}
        >
          <AnsiText text={displayLines.join("\n")} />
        </pre>
      </div>
      )}
    </div>
  );
}

/**
 * The shell commits its own news — the running feed, the background-task counts,
 * the scheduled changes — a few times a second, and it is the parent of the
 * chat page. Without a memo, every shell beat re-renders the whole transcript,
 * composer and band; on a phone (dev build, 3x-slower CPU measured) one such
 * commit runs 400–700 ms, and a 220 ms card fold that lands inside one paints
 * two frames and stops — the reported jitter of the Task Progress expand/collapse.
 * The shell's own beats then cost the shell's chrome only, and the chat renders
 * when a prop it consumes (a session, a running flag, a prompt to run) changes.
 * Every handler prop is a `useCallback` in AppShell and the value props are
 * primitives, memoized lists, or state objects — the shallow compare is honest.
 */
export const ChatWindow = memo(ChatWindowBase);

function SideChatDivider() {
  const { t } = useI18n();
  return (
    <div role="separator" className="side-chat-divider">
      <span aria-hidden="true" />
      <span>{t("sideChat.divider")}</span>
      <span aria-hidden="true" />
    </div>
  );
}
