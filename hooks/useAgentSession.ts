"use client";

import { useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo, useReducer, startTransition } from "react";
import type {
  AgentMessage,
  BlockingExtensionUiRequest,
  CustomMessage,
  ExtensionUiRequest,
  ExtensionWidgetItem,
  SessionInfo,
  SessionTreeNode,
  ToolResultMessage,
  UserMessage,
} from "@/lib/types";
import { isBlockingExtensionUiRequest } from "@/lib/browser-notifications";
import { normalizeToolCalls } from "@/lib/normalize";
import { attachmentAwareTitle, splitAttachedFiles } from "@/lib/chat-attachments";
import { isPromptRejectedError, sendAgentCommand } from "@/lib/agent-client";
import { clampThinkingLevel } from "@/lib/thinking-levels";
import { mergeComposerQueueSnapshot, type ComposerQueueActionResult, type PendingComposerMessage } from "@/lib/composer-queue-types";
import { sampleClientMemory } from "@/lib/client-memory";
import { fetchWithRetry, fetchWithDeadline, readJsonWithDeadline, isRequestTimeout, isTransportFailure, PANEL_READ_TIMEOUT_MS, STOP_REQUEST_TIMEOUT_MS } from "@/lib/fetch-timeout";
import type { ModelScopeWarning } from "@/lib/model-scope-warnings";
import { rememberScrollPosition, sessionScrollTops } from "@/lib/scroll-memory";
import {
  deleteSessionViewSnapshot,
  getSessionViewSnapshot,
  setSessionViewSnapshot,
} from "@/lib/session-view-cache";
import { createLoadSequence } from "@/lib/session-load-order";
import { deduplicateHistoryPageRows, historyRowsReducer, insertNewerHistoryPageRows, type HistoryRowsUpdate } from "@/lib/history-rows";
import { planLoadedWindowMerge } from "@/lib/history-page-control";
import { isLaggingLiveBranchRead, liveTailAheadOfRead } from "@/lib/history-page-control";
import type { TaskPlan } from "@/lib/task-tracker/plan";
import { clearDraft, clearSentDraft, getDraft, historyEditDraftKey, markPendingSubmissionDispatched, parkedNewSessionDraftKey, rekeyDraft, restoreDraftSubmission } from "@/lib/draft-store";
import { clearDeviceCopy } from "@/lib/composer-copies";
import { getPreferredToolPreset, setPreferredToolPreset } from "@/lib/tool-preset-preference";
import { readNewSessionSupervisor } from "@/lib/new-session-supervisor";
import { CONFIGURED_TOOL_PRESET, getPresetFromToolNames, getPresetFromTools, getToolNamesForPreset, type ConcreteToolPreset, type ToolEntry, type ToolPreset } from "@/lib/tool-presets";
import type { ContextUsage, SessionStatsInfo } from "@/lib/pi-types";
import { mergeSessionStats, type SessionFileStats } from "@/lib/session-stats";
import { userMessageFingerprint, userMessageKey } from "@/lib/prompt-recovery";
import { isSupervisorNotice } from "@/lib/supervisor-notice";
import { AgentEventConnection, SESSION_LEASE_TIMEOUT_MS } from "@/lib/agent-event-connection";
import { AGENT_EVENT_HEARTBEAT_MS, isNestedToolExecutionEvent, isSystemMessageEvent } from "@/lib/agent-event-wire";
import { applyToolUpdateDelta, rememberToolUpdateState, type ToolUpdateState } from "@/lib/tool-update-delta";
import type { PayloadTruncation } from "@/lib/event-payload-limit";
import type { AgentRunLiveness } from "@/lib/agent-run-liveness";
import { isAgentProgressEvent } from "@/lib/agent-run-states";
import {
  isSameRunStall,
  runStallFromLiveness,
  runStallFromNotice,
  type AgentRunStall,
} from "@/lib/chat-run-stall";
import { formatTurnDurationCompact } from "@/lib/turn-duration";
import { getToolExecutionProgress } from "@/lib/tool-execution-progress";
import { CODEMODE_TOOL_NAME, getCodemodeProgress } from "@/lib/codemode-view";
import { mergeSnapshotWidgets, updateExtensionWidgets } from "@/lib/extension-widgets";
import { bareMcpOpensSettings } from "@/lib/mcp-command";
import { bgTasksCommandOpensPanel } from "@/lib/background-tasks/command";
import type { SettingsSection } from "@/lib/settings-navigation";
import type { CacheWarmingInfo, ExtensionStatusItem, LeafChangeOptions, RoutedModelInfo } from "@/lib/types";
import {
  enqueueExtensionUiRequest,
  removeExtensionUiRequest,
  retainExtensionUiRequests,
  upsertExtensionUiRequest,
} from "@/lib/extension-ui-queue";
import {
  createPayloadEstimator,
  getLiveFollowAttached,
  hasEarlierAfterPrepend,
  isScrollAtTail,
  loadedWindowByteCap,
  loadedWindowCap,
  shouldShowScrollToLatest,
  trimLoadedWindow,
  trimLoadedWindowByBytes,
  oldestRetainedEntryId,
  newestRetainedEntryId,
  VISIBLE_PAGE_SIZE,
  FIRST_PAINT_TAIL_TURNS,
} from "@/lib/chat-lazy-load";
import { findChatScrollAnchor, type ChatScrollPosition } from "@/lib/chat-scroll-position";
import { useI18n } from "@/hooks/useI18n";
import { createSideChat, SIDE_REFUSAL_MESSAGES } from "@/lib/side-chat-client";
import { branchSummaryHolds, useBranchSummary } from "@/hooks/useBranchSummary";
import { compactNoopMessage, useCompactNotice } from "@/hooks/useCompactNotice";
import { useScopeWarningDismissal } from "@/hooks/useScopeWarningDismissal";
import { useSessionAutomation, useSessionAutomationActions } from "@/hooks/useSessionAutomation";
import { useForkAgentEvents, type PendingBash, type SummarizationRetry } from "@/hooks/useForkAgentEvents";
import {
  createStreamingStore,
  type ClientAssistantMessageEvent,
  type StreamingStore,
} from "@/lib/streaming-message";
import { errorMessage } from "@/lib/errors";
import { scheduledApi, ScheduledApiError, type TaskInput } from "@/lib/scheduled-tasks/client";
import { onScheduledTaskEvent, refreshScheduledTasks, retainScheduledTaskStream, upsertScheduledTask } from "./useScheduledTasks";
import type { ScheduledTaskView } from "@/lib/scheduled-tasks/types";
import { buildSendLaterTaskInput, readSendLaterDockIds, sendLaterTimeIsValid, uniqueSendLaterName } from "@/lib/send-later";
import { createTailFollowScheduler, syncChatTailToBottom } from "@/lib/chat-tail-follow";

export interface SessionData {
  sessionId: string;
  filePath: string;
  totalActiveMs: number;
  tree: SessionTreeNode[];
  leafId: string | null;
  toolNames?: string[];
  /** Opaque freshness token for the session view cache (summary tree reads). */
  snapshotRevision?: string | null;
  /** "summary" when `tree` carries the body-free navigation format. */
  treeFormat?: "summary";
  context: {
    messages: AgentMessage[];
    entryIds: string[];
    oldestEntryId: string | null;
    hasMore: boolean;
    hasLater?: boolean;
    newestEntryId?: string | null;
    branchToken?: string;
    cursorFound?: boolean;
    thinkingLevel: string;
    model: { provider: string; modelId: string } | null;
  };
  /** Cumulative usage over ALL session-file entries (incl. compacted history). */
  stats?: SessionFileStats;
  /**
   * The context reading derived from the session file (lib/session-context-usage.ts), sent when
   * the runtime does not hold the session. It is what gives a completed conversation a real
   * percentage in the header's context chip instead of nothing.
   */
  contextUsage?: ContextUsage | null;
  /** True when GET ?force=1 dropped a stale live wrapper and rebuilt from disk. */
  wrapperRebuilt?: boolean;
  /**
   * The session's durable Task Progress plan (the newest `pi-desk-task-plan` entry, or the
   * `update_plan` tool result a pre-entry session carries). The chat window's plan tool result
   * list is a *window*, so the plan a long conversation wrote ten pages back is not in it, and the
   * extension's live widget exists only once the runtime has built the session's wrapper: the card
   * printed `0/0` for the whole cold open. The session read answers the plan beside the tree, so
   * the card paints the plan on its first frame.
   */
  taskPlan?: TaskPlan | null;
}

interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

interface CompactCommandResult {
  tokensBefore?: number;
  estimatedTokensAfter?: number;
}

interface LastAssistantTextResponse {
  text?: string;
}

type AgentStateResponse = {
  model?: { provider: string; id: string };
  contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null } | null;
  systemPrompt?: string;
  thinkingLevel?: string;
  isStreaming?: boolean;
  isPromptRunning?: boolean;
  isBashRunning?: boolean;
  isCompacting?: boolean;
  /** The server's phase and silence for the run; a stalled run reconciles from here. */
  runLiveness?: AgentRunLiveness | null;
  /** In-memory partial assistant message, present while a run is streaming. */
  streamingMessage?: AgentMessage;
  extensionStatuses?: ExtensionStatusItem[];
  extensionWidgets?: ExtensionWidgetItem[];
  /** The server's per-key widget generations behind `extensionWidgets` (lost-update guard). */
  widgetGenerations?: Record<string, number> | null;
  routedModel?: RoutedModelInfo;
  cacheWarming?: CacheWarmingInfo;
  queuedMessages?: { steering?: string[]; followUp?: string[]; pending?: PendingComposerMessage[]; pendingVersion?: number } | null;
  autoCompactionEnabled?: boolean;
  autoRetryEnabled?: boolean;
  steeringMode?: string;
  followUpMode?: string;
};

export type { SessionAutomation } from "@/hooks/useSessionAutomation";

export interface QueuedMessages {
  steering: string[];
  followUp: string[];
  pending?: PendingComposerMessage[];
  pendingVersion?: number;
}

function mergeQueuedMessages(previous: QueuedMessages, q?: AgentStateResponse["queuedMessages"]): QueuedMessages {
  return { steering: q?.steering ?? [], followUp: q?.followUp ?? [], ...mergeComposerQueueSnapshot(previous, q ?? {}) };
}

type ExtensionUiDialogRequest = Extract<ExtensionUiRequest, { method: "select" | "confirm" | "input" | "editor" }>;
type ExtensionUiCustomRequest = Extract<ExtensionUiRequest, { method: "custom" }>;
export type NoticeType = "info" | "success" | "warning" | "error";

export type NoticeItem = {
  id: string;
  message: string;
  type: NoticeType;
  /** Override only brief action feedback; errors keep the default duration. */
  durationMs?: number;
  exiting?: boolean;
};

type NoticeState = {
  visible: NoticeItem[];
  pending: NoticeItem[];
};

type NoticeAction =
  | { type: "add"; notice: NoticeItem }
  | { type: "mark_oldest_exiting" }
  | { type: "remove"; id: string };

export type AgentPhase =
  | { kind: "sending_prompt" }
  | { kind: "waiting_model" }
  | { kind: "running_command" }
  | { kind: "running_tools"; tools: { id: string; name: string; progress?: string }[] }
  | null;

/**
 * A run the server says is busy, that has produced no event of its own for a while, in a
 * phase where only a request the app cannot see inside is outstanding (lib/agent-run-liveness.ts).
 * It is the difference between "Waiting for model…" forever and a number the user can act on.
 * Its clock — the silence's own start, and the rule that the announced length is a floor and
 * never a verdict that outlives the silence — lives in lib/chat-run-stall.ts; this is the name
 * the chat column and the Task Progress card import.
 */
export type { AgentRunStall };

export interface CompactResultInfo {
  reason: "manual" | "threshold" | "overflow" | "auto" | string;
  tokensBefore: number;
  estimatedTokensAfter: number;
}

export interface SlashCommandInfo {
  name: string;
  description?: string;
  source: "extension" | "prompt" | "skill";
  sourceInfo?: {
    path: string;
    source: string;
    scope: "user" | "project" | "temporary";
    origin: "package" | "top-level";
    baseDir?: string;
  };
}

export type BuiltinSlashCommandResult =
  | { handled: false }
  | {
    handled: true;
    message?: string;
    error?: string;
    action?: "openSessionStats" | "openSettings" | "openSideChat" | "openBackgroundTasks";
  };

/** How a run ended, for completion feedback: `aborted` when it was stopped rather than finished. */
export interface AgentEndInfo {
  aborted: boolean;
  /**
   * When the hook saw the run begin (the prompt submit, or its `agent_start` event).
   * With `endedAt` this is the span a finished run is described with (the server says it in
   * "the task lasted …" — lib/completion-notification.ts).
   */
  startedAt?: number;
  /** When the run settled. */
  endedAt?: number;
}

export interface UseAgentSessionOptions {
  session: SessionInfo | null;
  sessionRunning?: boolean;
  newSessionCwd: string | null;
  newSessionDraftKey: string | null;
  /** Hidden model-only workspace: always no tools and no shell commands. */
  chatWorkspace?: boolean;
  /** A run ended; `aborted` when it was stopped rather than finished (pi's `agent_settled.aborted`). */
  onAgentEnd?: (end: AgentEndInfo) => void;
  /**
   * The sidebar's optimistic running mark. **Send now** on a task this page can send into
   * starts a scheduler run whose `agent_start` the server publishes only seconds later; this
   * callback names the conversation the click put at work (null when the send is taken back),
   * so the row's refreshing icon rises with "Waiting for model..." and the server's running
   * feed takes the mark over from its own frame.
   */
  onSendNowRunningChange?: (sessionId: string | null) => void;
  onAttentionNeeded?: (request: BlockingExtensionUiRequest) => void;
  onSessionCreated?: (session: SessionInfo, sourceDraftKey: string) => void;
  onSessionForked?: (newSessionId: string) => void;
  /** C1 (`/side`, ADR 0007): a side chat was forked from this session; open its tab.
   *  `prompt` is the first message the tab sends, or null to start empty. */
  onSideSession?: (session: SessionInfo, prompt: string | null) => void;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  /**
   * The composer a "Edit from here" row carries, when one is open. A rejected send from that
   * row returns to *that* box — never to the conversation's composer at the bottom, which is
   * typing its own message (components/ChatWindow.tsx).
   */
  editChatInputRef?: React.RefObject<ChatInputHandle | null>;
  /** The pixels the conversation's tail is about to gain or lose while the composer's band animates
   *  (the spacer effect in components/ChatWindow.tsx reports it). `scrollToBottom` adds it to its
   *  target, so a tail-follow that fires during a composer gesture aims at the height the band
   *  settles at instead of the height it has mid-flight. */
  composerBandPendingDelta?: () => number;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null, options?: LeafChangeOptions) => void, locked: boolean) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSystemToolsChange?: (tools: ToolEntry[] | null) => void;
  /** Registers an action that lazily starts the session and loads its prompt and tools. */
  onSystemInfoLoaderChange?: (
    loader: ((kind: "system" | "tools" | "mcp") => Promise<void>) | null,
  ) => void;
  onSessionStatsPanelOpen?: () => void;
  /**
   * Opens the header's background-tasks card.
   *
   * `pi-background-tasks` registers `/bg-tasks` to open its task manager, a terminal component;
   * this is the app's surface for the same thing, so the command opens the card (see
   * `lib/background-tasks/command.ts` for when the command belongs to it).
   */
  onOpenBackgroundTasks?: () => void;
  /** Opens Settings on a section; a bare `/mcp` the built-in MCP extension owns opens Settings › MCP. */
  onOpenSettings?: (section: SettingsSection) => void;
  setToolPreset?: (preset: ToolPreset) => void;
  deferInitialScroll?: boolean;
  onScrollPositionChange?: (sessionId: string, position: ChatScrollPosition) => void;
  /**
   * The loaded-window policy (Phase 6, lib/chat-lazy-load.ts). The page owns the
   * rendered window, so it reports how many rows it renders and which rows a
   * navigation is currently standing on; the hook evicts what is past the cap.
   */
  loadedWindow?: {
    visibleCount: () => number;
    keepEntryIds?: () => Iterable<string>;
  };
}

export type ThinkingLevelOption = "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
type ConcreteThinkingLevel = Exclude<ThinkingLevelOption, "auto">;

function asConcreteThinkingLevel(value?: string | null): ConcreteThinkingLevel | null {
  if (!value || value === "auto") return null;
  return value as ConcreteThinkingLevel;
}

// Session id -> user entry being edited. ChatWindow remounts per session, so a
// pending edit lives here as long as that session's in-memory draft does.
const pendingHistoryEdits = new Map<string, string>();

const PROMPT_SETTLE_INITIAL_DELAY_MS = 800;
const PROMPT_SETTLE_POLL_MS = 600;
const PROMPT_SETTLE_MAX_MS = 20_000;
const EVENT_STREAM_IDLE_GRACE_MS = 30_000;
const AGENT_STATE_RECONCILE_MS = 15_000;
/**
 * A Stop the runtime accepted settles the page's view of the run at once; one bounded
 * beat later the page re-reads the transcript so the aborted run's committed rows land.
 * The SDK appends them while the run unwinds, so this is the reader's Stop seeing its
 * final shape without waiting on the events stream (a run that ignores the abort
 * signal emits no settle frames - docs/agents/sessions.md).
 */
const STOPPED_RUN_RELOAD_MS = 1_500;
const BASH_STATE_RECONCILE_MS = 1_000;
/**
 * How long an assistant row that ends on a model error (`stopReason === "error"`: a 404
 * model-not-found, an auth failure, a request the provider refused) waits before the page
 * verifies the run against the server. The server's settle frames (`agent_end`,
 * `agent_settled`, `prompt_done`) follow this row within milliseconds of it (measured), so
 * on a healthy stream the composer's Stop is already gone when this fires and the check is
 * a no-op. It exists for the dropped-settle-frame case: a phone whose event stream dies
 * mid-run keeps the composer at Stop with "Waiting for model…" under the red error row for
 * the full 15-second reconcile, which reads as "the session is still running" after the
 * model call has already failed. One bounded state read 500ms after the row answers the
 * question: an idle server settles the composer; a retried error reports `isPromptRunning`
 * and keeps the run visibly alive.
 */
const MODEL_ERROR_RECONCILE_MS = 500;
const EVENT_STREAM_READY_TIMEOUT_MS = 60_000;
/**
 * The ceiling on the readiness wait, counted from the socket. The 60s above is a
 * silence window — the server's 30s heartbeat re-arms it — so this is what bounds a
 * session that starts forever while its stream stays healthy. A slow start is the
 * session's own work (extensions, MCP servers, a large transcript, a dev route
 * compile), so the page gives it minutes and says so, rather than reporting a dead
 * server and discarding a stream that was answering.
 */
const EVENT_STREAM_READY_CEILING_MS = 300_000;
const EVENT_STREAM_RECONNECT_DELAY_MS = 1_000;
/** Coalesce reconnect flaps and cap recovery reads during a prolonged outage. */
const STREAM_RESUME_RECOVERY_DEBOUNCE_MS = 1_500;
const STREAM_RESUME_RECOVERY_MIN_INTERVAL_MS = 5_000;
/**
 * A ready stream that delivered nothing at all — heartbeats included — for three of them
 * is dead: a half-open TCP connection, a proxy that dropped it, a phone whose tab the
 * browser froze. `EventSource` does not notice those (its socket stays OPEN and no `error`
 * fires), so without this the chat sits on a stream that will never deliver again, and the
 * only recovery left is the 15-second state poll, which reports the run as running.
 */
const EVENT_STREAM_STALE_AFTER_MS = AGENT_EVENT_HEARTBEAT_MS * 3;
const SESSION_LEASE_RENEW_INTERVAL_MS = 30_000;
// Retry temporary model-list failures without requiring a page refresh.
const MODELS_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];
/** Longest the model list waits for the session read before it is requested anyway. */
const MODELS_AFTER_SESSION_MAX_WAIT_MS = 1_500;
const MAX_NOTICES = 5;
/** The empty set of live tool call ids. One instance, so an idle session's state never
 * changes identity and the cards that read it never re-render for a run that is not running. */
const NO_TOOL_CALL_IDS: string[] = [];
const NOTICE_VISIBLE_MS = 5000;
const NOTICE_EXIT_ANIMATION_MS = 180;
function createNoticeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * A coordinator notice row's identity: its instant and its text.
 *
 * The page meets the same row from two places — the frame the stream delivers and the file a reload reads —
 * so the live append has one key to compare its tail against, the job `userMessageKey` does for a delivered
 * prompt. `""` means "not a notice", so no ordinary row ever matches one.
 */
function supervisorNoticeKey(message: AgentMessage | undefined): string {
  const custom = message as CustomMessage | undefined;
  if (!isSupervisorNotice(custom?.customType)) return "";
  const text = typeof custom?.content === "string" ? custom.content : JSON.stringify(custom?.content ?? "");
  return `${String(custom?.timestamp ?? "")}|${text}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function markOldestNoticeExiting(notices: NoticeItem[]): NoticeItem[] {
  const index = notices.findIndex((notice) => !notice.exiting);
  if (index === -1) return notices;
  return notices.map((notice, i) => (
    i === index ? { ...notice, exiting: true } : notice
  ));
}

function fillPendingNotices(visible: NoticeItem[], pending: NoticeItem[]): NoticeState {
  let nextVisible = visible;
  let nextPending = pending;
  while (nextPending.length > 0 && nextVisible.length < MAX_NOTICES) {
    const [next, ...rest] = nextPending;
    nextVisible = [...nextVisible, next];
    nextPending = rest;
  }
  if (nextPending.length > 0 && !nextVisible.some((notice) => notice.exiting)) {
    nextVisible = markOldestNoticeExiting(nextVisible);
  }
  return { visible: nextVisible, pending: nextPending };
}

function noticeReducer(state: NoticeState, action: NoticeAction): NoticeState {
  switch (action.type) {
    case "add": {
      // Identical retries (for example repeated Edit from here clicks) should
      // not create a stack of notices for one unchanged user action.
      if (state.visible.some((notice) => notice.id === action.notice.id)
        || state.pending.some((notice) => notice.id === action.notice.id)) return state;
      if (state.visible.some((notice) => notice.exiting) || state.visible.length >= MAX_NOTICES) {
        return {
          visible: state.visible.some((notice) => notice.exiting)
            ? state.visible
            : markOldestNoticeExiting(state.visible),
          pending: [...state.pending, action.notice],
        };
      }
      return { ...state, visible: [...state.visible, action.notice] };
    }
    case "mark_oldest_exiting":
      return { ...state, visible: markOldestNoticeExiting(state.visible) };
    case "remove": {
      const visible = state.visible.filter((notice) => notice.id !== action.id);
      return fillPendingNotices(visible, state.pending);
    }
    default:
      return state;
  }
}

function readCompactResult(result: unknown, reason: string): CompactResultInfo | null {
  if (!result || typeof result !== "object") return null;
  const r = result as CompactCommandResult;
  if (typeof r.tokensBefore !== "number" || typeof r.estimatedTokensAfter !== "number") return null;
  return { reason, tokensBefore: r.tokensBefore, estimatedTokensAfter: r.estimatedTokensAfter };
}

export interface ChatInputHandle {
  insertText: (text: string) => void;
  insertIfEmpty: (content: string) => void;
  replaceMessage: (message: UserMessage) => boolean;
  prependText: (text: string) => void;
  addImages: (files: File[]) => void;
  rekeyDraft: (previousKey: string, nextKey: string) => void;
  /** `sendLaterAt` re-arms the moment the returned press was scheduling for (`components/ChatInput.tsx`). */
  restoreSubmission: (
    text: string,
    images?: Array<{ data: string; mimeType: string }>,
    targetDraftKey?: string,
    sendLaterAt?: number | null,
  ) => void;
  clearPendingSubmission: (expectedValue: string, targetDraftKey: string) => boolean;
}

export interface AttachedImage {
  data: string;
  mimeType: string;
  previewUrl: string;
}

type SelectedModel = { provider: string; modelId: string };
type ModelEntry = { id: string; name: string; provider: string; providerName?: string };
type ModelsResponse = {
  models: Record<string, string>;
  modelList?: ModelEntry[];
  defaultModel?: SelectedModel | null;
  defaultThinkingLevel?: string | null;
  savedDefaultThinkingLevel?: string | null;
  thinkingLevels?: Record<string, string[]>;
  thinkingLevelMaps?: Record<string, Record<string, string | null>>;
  thinkingLevelPins?: Record<string, string>;
  modelError?: string;
  modelScopeWarnings?: ModelScopeWarning[];
};

type SlashCommandsResponse = {
  commands?: SlashCommandInfo[];
};

/** The names every scheduled task holds right now; none when the list cannot be read. */
async function takenScheduledTaskNames(): Promise<string[]> {
  try {
    const { tasks } = await scheduledApi.list();
    return tasks.map((task) => task.name);
  } catch {
    // A schedule this tab cannot read is no reason to refuse the send. The server's own
    // validation stays the authority, and the create below retries once for the race this hides.
    return [];
  }
}

/** The answer the scheduler gives when two tasks would carry one name. */
function isScheduledNameTakenError(error: unknown): boolean {
  return error instanceof ScheduledApiError
    && (error.key === "scheduled.error.nameTaken" || /already exists/i.test(error.message));
}

/**
 * Create a Send Later task under a name no other task holds.
 *
 * Try the generated name first: listing every task before the common create added a network
 * round trip to the very gesture that should show the waiting card. The scheduler remains the
 * authority on duplicates. If it rejects the name, read the current names and make one bounded
 * retry with a free suffix (a second tab can win the race after the first attempt).
 */
async function createSendLaterTask(input: TaskInput): Promise<{ task: ScheduledTaskView }> {
  const baseName = input.name ?? "";
  try {
    return await scheduledApi.create({ ...input, name: baseName });
  } catch (error) {
    if (!isScheduledNameTakenError(error)) throw error;
    const taken = await takenScheduledTaskNames();
    // Include the base even when the list could not be read: an empty taken set must not send
    // the same conflicting name straight back to the scheduler.
    const name = uniqueSendLaterName(baseName, [baseName, ...taken]);
    return scheduledApi.create({ ...input, name });
  }
}

/**
 * A user message's plain prompt text: the string content, or the text blocks joined. The
 * Send-now merge matches an optimistic row against a delivered entry by these words: the
 * prompt the page put up and the entry the scheduler's run wrote are the same prompt, and
 * the page has no entry id for its own row until the stream names one.
 */
function userPromptTextOf(message: unknown): string {
  const content = (message as { content?: unknown } | null | undefined)?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && typeof part === "object" && (part as { type?: string }).type === "text")
      .map((part) => String((part as { text?: string }).text ?? ""))
      .join("\n");
  }
  return "";
}

export function useAgentSession(opts: UseAgentSessionOptions) {
  const {
    session, newSessionCwd, newSessionDraftKey, onAgentEnd, onSendNowRunningChange, onAttentionNeeded, onSessionCreated, onSessionForked, onSideSession,
    modelsRefreshKey, onBranchDataChange, onSystemPromptChange, onSystemToolsChange, onSystemInfoLoaderChange, onSessionStatsPanelOpen,
    onOpenBackgroundTasks,
    onOpenSettings, chatWorkspace = false, loadedWindow,
  } = opts;
  const { t } = useI18n();

  const isNew = session === null && newSessionCwd !== null;

  const [data, setData] = useState<SessionData | null>(null);
  const [loading, setLoading] = useState(!isNew);
  const [error, setError] = useState<string | null>(null);
  const [activeLeafId, setActiveLeafId] = useState<string | null>(null);
  const [historyRows, dispatchHistoryRows] = useReducer(historyRowsReducer, {
    messages: [], entryIds: [], olderCursor: null, hasOlder: false,
    newerCursor: null, hasNewer: false, branchToken: null,
  });
  const [retentionRetryTick, setRetentionRetryTick] = useState(0);
  const messages = historyRows.messages;
  const entryIds = historyRows.entryIds;
  const setMessages = useCallback((update: HistoryRowsUpdate<AgentMessage>) => dispatchHistoryRows({ type: "messages", update }), []);
  const setEntryIds = useCallback((update: HistoryRowsUpdate<string>) => dispatchHistoryRows({ type: "entryIds", update }), []);
  const [activeToolResults, setActiveToolResults] = useState<Map<string, ToolResultMessage>>(new Map());
  /**
   * The session whose history `messages` and `entryIds` are — the half of an address
   * that is not in the rows.
   *
   * A deferred thinking block is read from `/api/sessions/<session>/entries/<entry>/thinking`,
   * and that pair resolves only in the file the window was read from. The shell's session
   * id is not it: on a session switch this hook keeps the previous conversation's rows on
   * screen (the shell keeps ChatWindow mounted so the composer does not flash) while the
   * prop already names the next session, and the newest reply's thinking card opens by
   * rule. In that window the card asked the **next** session's file for an entry that
   * lives in the **previous** one: four 404s down the retry ladder, a console warning, and
   * a card calling complete reasoning unavailable for an entry that exists. The owner
   * travels with the window — every place that installs a window names the session it was
   * read for — and the rows read from that, never from the id the shell is pointed at.
   */
  const [historySessionId, setHistorySessionId] = useState<string | null>(null);
  /**
   * Entry ids the event stream named for messages this tab appended (Phase 5),
   * waiting for the render that puts the message in the list. `entryIds` is
   * parallel to `messages`, so the ids are handed over in queue order by the
   * alignment effect below; an id that never lands is dropped, and a live
   * message whose id is unknown keeps its content inline (what it did before).
   */
  const pendingEntryIdsRef = useRef<string[]>([]);
  const queueLiveEntryId = useCallback((entryId: string) => {
    const queue = pendingEntryIdsRef.current;
    // Bound the queue: a run whose messages are appended by another path (a
    // reconcile, a session reload) must not leave ids to be handed to strangers.
    if (queue.length > 200) queue.length = 0;
    queue.push(entryId);
  }, []);
  /**
   * Name the entry of the row that is already the list's last row.
   *
   * A queued id fills the slot the *next* render opens. A row that replaced the row
   * already on screen — the delivered copy of the prompt the composer appended
   * optimistically — has its slot in `entryIds` already, so its id goes into that
   * slot. Pushing it into the queue leaves an id with no row of its own, and the next
   * live append takes it: from there every live row is addressed by its neighbour's
   * entry, the thinking card's read names a user entry, the route answers 404 down
   * the retry ladder, and the card calls a complete reply's reasoning
   * "unavailable" while the run is still going.
   */
  const replaceTrailingEntryId = useCallback((entryId: string) => {
    const queue = pendingEntryIdsRef.current;
    // A row whose slot has not been handed over yet is the newest queued id: same row.
    if (queue.length > 0) {
      queue[queue.length - 1] = entryId;
      return;
    }
    setEntryIds((prev) => (prev.length === 0 ? prev : [...prev.slice(0, -1), entryId]));
  }, [setEntryIds]);
  /**
   * Name the entry of a row replaced **in the list's middle**.
   *
   * A delivered prompt replacing the row a claim put on screen keeps that row's position (the
   * claim landed first, tool rows streamed above it since), so its `entryIds` slot is its index
   * — an in-place replacement opens no new slot for the alignment effect, and the tail queue
   * (`replaceTrailingEntryId`) would name the neighbour's row: every live row after it addressed
   * by its neighbour's entry, the thinking card naming a user entry, the 404 ladder, "Thinking
   * content unavailable" under a complete reply.
   */
  const assignEntryIdAtIndex = useCallback((index: number, entryId: string) => {
    setEntryIds((prev) => {
      if (index < 0 || index >= prev.length || prev[index] === entryId) return prev;
      const next = [...prev];
      next[index] = entryId;
      return next;
    });
  }, [setEntryIds]);
  /**
   * Forget the ids queued for rows that are no longer on screen.
   *
   * The queue is handed to rows in order by the alignment effect, so an id left behind by a
   * window that was replaced wholesale (a session switch, the view cache's fast path, a session
   * reload, a 404) is a surplus — and one surplus shifts every row after it. The thinking card
   * then names its neighbour's entry, the route answers 404 down the retry ladder, and the card
   * calls a complete reply's reasoning "unavailable" until the page is reloaded.
   */
  const resetLiveEntryIds = useCallback(() => {
    pendingEntryIdsRef.current.length = 0;
  }, []);
  /**
   * Forget the id queued for one row this page is taking back: the optimistic bubble of a prompt
   * the server rejected. `handleSend` queued its slot; leaving the id behind is the same shift.
   */
  const dropQueuedLiveEntryId = useCallback(() => {
    const queue = pendingEntryIdsRef.current;
    if (queue.length > 0) queue.pop();
  }, []);
  /**
   * Put a tray prompt claimed for delivery on the transcript at the moment of the claim.
   *
   * A claimed row leaves the outbox at `take()`; pi injects the prompt at the next tool
   * boundary, and the injected copy's `message_end` is the row's only way in. Lose that frame
   * (the stream closed mid-run) and the report is "the session took my prompt and shows nothing
   * until I reload". The claim frame names the prompt, so the row goes on screen at once, marked
   * with its `userMessageKey`: the stream's delivered copy **replaces that row in place** —
   * entry id included — instead of printing the prompt twice.
   */
  const appendClaimedUserMessage = useCallback((
    message: string,
    images?: Array<{ type: "image"; data: string; mimeType: string }>,
  ) => {
    const imageBlocks = images?.length
      ? images.map((img) => ({
          type: "image" as const,
          source: { type: "base64" as const, media_type: img.mimeType, data: img.data },
        }))
      : undefined;
    const userMsg = {
      role: "user" as const,
      content: imageBlocks?.length
        ? [...(message.trim() ? [{ type: "text" as const, text: message }] : []), ...imageBlocks]
        : message,
      timestamp: Date.now(),
    };
    const claimedKey = userMessageKey(userMsg);
    // A replayed claim frame must not print the prompt a second time: if the tail already
    // carries this claim, the row is on screen and the slot is open.
    let appended = false;
    setMessages((prev) => {
      const last = prev[prev.length - 1] as AgentMessage & { claimedDeliveryKey?: string } | undefined;
      if (last?.role === "user" && last.claimedDeliveryKey === claimedKey) return prev;
      appended = true;
      return [...prev, { ...userMsg, claimedDeliveryKey: claimedKey } as unknown as AgentMessage];
    });
    if (!appended) return;
    // The bubble's slot opens now, unfilled: the delivered copy names the entry it became.
    queueLiveEntryId("");
  }, [queueLiveEntryId, setMessages]);
  // The pagination metadata shares the same reducer as the message/entry-ID pair. A page
  // transition can therefore publish its rows and the cursors that address them atomically.
  const historyCursor = historyRows.olderCursor ?? null;
  const hasEarlierMessages = historyRows.hasOlder ?? false;
  const historyAfterCursor = historyRows.newerCursor ?? null;
  const hasLaterMessages = historyRows.hasNewer ?? false;

  // The streamed reply lives outside React state: a chunk updates only the components that
  // subscribe to the part of it they show (StreamingReply, and the boolean selectors ChatWindow
  // asks for), not the hook body, the transcript loop and the composer. Chunks that land between
  // two paints batch into one subscriber render.
  const streamingStoreRef = useRef<StreamingStore | null>(null);
  if (!streamingStoreRef.current) streamingStoreRef.current = createStreamingStore();
  const streamingStore = streamingStoreRef.current;
  const dispatch = streamingStore.dispatch;
  // External-store subscribers include StreamingReply. Reset only after ChatWindow commits;
  // dispatching during this hook's render would update that sibling while it is rendering.
  const pendingStreamingResetRef = useRef(false);
  const [agentRunning, setAgentRunning] = useState(false);
  // The Stop press is acknowledged the moment it happens: the disc reads Stopping from the
  // click on, and a repeat press adds nothing (the Stop is on its way). It clears when the
  // run's own settle event lands - Stop is a fact about the run, not about the POST - and
  // on a session switch, and when the stop request itself failed and the run is live.
  const [stopping, setStopping] = useState(false);
  const [bashRunning, setBashRunning] = useState(false);
  const [pendingBash, setPendingBash] = useState<PendingBash | null>(null);
  const { automation, setAutomation, syncAutomation } = useSessionAutomation();
  // Retry backoff for compaction/branch-summary regeneration (SDK 0.86
  // `summarization_retry_*`): shown next to the compact indicator so a
  // stuck-looking "Compacting…" explains itself.
  const [summarizationRetry, setSummarizationRetry] = useState<SummarizationRetry | null>(null);
  const [modelNames, setModelNames] = useState<Record<string, string>>({});
  const [modelList, setModelList] = useState<ModelEntry[]>([]);
  const [modelError, setModelError] = useState<string | null>(null);
  const [modelScopeWarnings, setModelScopeWarnings] = useState<ModelScopeWarning[]>([]);
  const { visibleModelScopeWarnings, dismissModelScopeWarnings } = useScopeWarningDismissal(modelScopeWarnings);
  const [modelThinkingLevels, setModelThinkingLevels] = useState<Record<string, string[]>>({});
  const [modelThinkingLevelMaps, setModelThinkingLevelMaps] = useState<Record<string, Record<string, string | null>>>({});
  const [newSessionModel, setNewSessionModel] = useState<SelectedModel | null>(null);
  const [newSessionDefaultModel, setNewSessionDefaultModel] = useState<SelectedModel | null>(null);
  const [toolPreset, setToolPreset] = useState<ToolPreset>(
    chatWorkspace ? "none" : CONFIGURED_TOOL_PRESET,
  );
  const [newSessionThinkingLevel, setNewSessionThinkingLevel] = useState<ConcreteThinkingLevel | null>(null);
  const [newSessionDefaultThinkingLevel, setNewSessionDefaultThinkingLevel] = useState<ConcreteThinkingLevel | null>(null);
  // The same, for a switch back to automatic to send once a pending start has answered.
  const newSessionDefaultThinkingLevelRef = useRef<ConcreteThinkingLevel | null>(null);
  const setDefaultThinkingLevel = useCallback((level: ConcreteThinkingLevel | null) => {
    newSessionDefaultThinkingLevelRef.current = level;
    setNewSessionDefaultThinkingLevel(level);
  }, []);
  const [savedDefaultThinkingLevel, setSavedDefaultThinkingLevel] = useState<ConcreteThinkingLevel | null>(null);
  const [currentThinkingOverride, setCurrentThinkingOverride] = useState<ConcreteThinkingLevel | null>(null);
  const [liveThinkingLevel, setLiveThinkingLevel] = useState<ConcreteThinkingLevel | null>(null);
  const [retryInfo, setRetryInfo] = useState<{ attempt: number; maxAttempts: number; errorMessage?: string } | null>(null);
  const [contextUsage, setContextUsage] = useState<ContextUsage | null>(null);
  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);
  const [forkingEntryId, setForkingEntryId] = useState<string | null>(null);
  const [currentModelOverride, setCurrentModelOverride] = useState<{ provider: string; modelId: string } | null>(null);
  const [liveModel, setLiveModel] = useState<{ provider: string; modelId: string } | null>(null);
  // Under a virtual model: where the latest response was routed (pi's footer "auto → …").
  const [routedModel, setRoutedModel] = useState<RoutedModelInfo | null>(null);
  const [cacheWarming, setCacheWarming] = useState<CacheWarmingInfo | null>(null);
  const [pendingModel, setPendingModel] = useState<{ provider: string; modelId: string } | null>(null);
  const [modelSwitching, setModelSwitching] = useState(false);
  const [isCompacting, setIsCompacting] = useState(false);
  /**
   * A run the server reports busy with nothing arriving (lib/agent-run-liveness.ts). The
   * server owns the clock — it sees the SDK's events — and this is only its mirror: set by
   * the `agent_stalled` event and by any state read that reports silence, and cleared when
   * an event says the run moved, when a read says it is moving again, when a run boundary
   * passes, and on a session switch.
   */
  const [runStall, setRunStall] = useState<AgentRunStall | null>(null);
  const runStallRef = useRef<AgentRunStall | null>(null);
  runStallRef.current = runStall;
  /**
   * Mirror the server's liveness read. A state response with no silence, or one whose run
   * moved on, clears the notice: a run that resumes must not stay marked stuck, and a
   * client that reconnects mid-run learns the stall from `get_state` alone.
   */
  const syncRunStall = useCallback((state?: AgentStateResponse | null) => {
    const next = runStallFromLiveness(state?.runLiveness, Date.now());
    setRunStall((previous) => (isSameRunStall(previous, next) ? previous : next));
  }, []);

  /**
   * The tool calls the server says this run is holding, from the same liveness read.
   *
   * A tool card with no result concludes "cancelled" from `!isStreaming && !result`, and the
   * client's own `agentPhase` only knows the calls **its** event stream opened: a reload
   * replays no events, so a page that opens a session mid-command paints a finished card
   * over a live process. This is the half that survives the reload.
   */
  const [serverToolCallIds, setServerToolCallIds] = useState<string[]>(NO_TOOL_CALL_IDS);
  const syncRunningToolCallIds = useCallback((state?: AgentStateResponse | null) => {
    const ids = state?.runLiveness?.runningToolCallIds;
    const next = ids && ids.length > 0 ? ids : NO_TOOL_CALL_IDS;
    setServerToolCallIds((previous) => (
      previous === next
      || (previous.length === next.length && previous.every((id, index) => id === next[index]))
        ? previous
        : next
    ));
  }, []);
  const [compactError, setCompactError] = useState<string | null>(null);
  const [compactResult, setCompactResult] = useState<CompactResultInfo | null>(null);
  const { compactNotice, setCompactNotice, reportCompactFailure } = useCompactNotice({ compactError, setCompactError, setCompactResult });
  const [agentPhase, setAgentPhase] = useState<AgentPhase>(null);

  /**
   * Every tool call the app has a right to paint as running: the calls this view's event
   * stream opened (`agentPhase`), plus the calls the server says the run holds
   * (`serverToolCallIds`, the half a reload has). A tool card that has no result asks this
   * set before it says "cancelled" — the inference it used to make was a lie about a command
   * the runtime is still running.
   */
  const runningToolCallIds = useMemo<ReadonlySet<string>>(() => {
    const ids = new Set<string>(serverToolCallIds);
    if (agentPhase?.kind === "running_tools") {
      for (const tool of agentPhase.tools) ids.add(tool.id);
    }
    return ids;
  }, [agentPhase, serverToolCallIds]);
  const [promptAnchorActive, setPromptAnchorActive] = useState(false);
  // The stream follow reads this synchronously. While a sent prompt pins its row at the top of
  // the scrollport, the follow scroll is the thing that moves the prompt the reader just sent:
  // the composer band grows ("Sending prompt...", "Waiting for model...") on a fitting phone
  // page, the spacer opens below, and a follow scroll to the new bottom slides every row up.
  // The band's growth belongs to the band; the pinned row keeps its pixels.
  const promptAnchorActiveRef = useRef(false);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [slashCommands, setSlashCommands] = useState<SlashCommandInfo[]>([]);
  const [slashCommandsLoading, setSlashCommandsLoading] = useState(false);
  const [noticeState, dispatchNotice] = useReducer(noticeReducer, { visible: [], pending: [] });
  const [sessionStatsOverride, setSessionStatsOverride] = useState<SessionStatsInfo | null>(null);
  const [extensionDialogs, setExtensionDialogs] = useState<ExtensionUiDialogRequest[]>([]);
  const [extensionCustomUis, setExtensionCustomUis] = useState<ExtensionUiCustomRequest[]>([]);
  const [extensionStatuses, setExtensionStatuses] = useState<ExtensionStatusItem[]>([]);
  const [extensionWidgets, setExtensionWidgets] = useState<ExtensionWidgetItem[]>([]);
  // The latest widget snapshot also guards event bursts that arrive before React commits a render.
  const extensionWidgetsRef = useRef(extensionWidgets);
  extensionWidgetsRef.current = extensionWidgets;
  // The newest widget generation applied per key, from setWidget events and accepted
  // snapshots. A snapshot at or below the applied generation is older than the frame the
  // page already shows, and a replayed event of the same age is refused: the stamp, not
  // the arrival order, decides which widget state wins.
  const widgetStampsRef = useRef<Map<string, number>>(new Map());
  const syncExtensionWidgetState = useCallback((state: AgentStateResponse | null | undefined) => {
    if (state?.extensionWidgets === undefined) return;
    const incoming = state.extensionWidgets ?? [];
    setExtensionWidgets((previous) =>
      mergeSnapshotWidgets(previous, incoming, state.widgetGenerations, widgetStampsRef.current));
  }, []);
  // The plan the session read recovered, for the Task Progress card's first paint. Owned by the
  // conversation: the identity reset below clears it, so a plan read for session A is never painted
  // on session B.
  const [taskPlanSeed, setTaskPlanSeed] = useState<TaskPlan | null>(null);
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessages>({ steering: [], followUp: [] });
  // Queue rows animate inside ChatInput, but their state is owned here alongside the transcript.
  // Keep those visual updates interruptible so a queue change does not block composer motion.
  const updateQueuedMessages = useCallback((update: QueuedMessages | ((previous: QueuedMessages) => QueuedMessages)) => {
    startTransition(() => setQueuedMessages(update));
  }, []);

  const eventConnectionRef = useRef<AgentEventConnection | null>(null);
  const eventStreamGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const eventStreamGraceGenerationRef = useRef(0);
  const eventStreamGraceActiveRef = useRef(false);
  const sessionIdRef = useRef<string | null>(session?.id ?? null);
  const [appliedIdentity, setAppliedIdentity] = useState<string | null>(session?.id ?? null);
  // Bumped whenever the applied session identity changes: two loads of the
  // SAME session id (A -> B -> A) must still be distinguishable, so a
  // straggler async refresh from the first A load cannot overwrite state
  // written after the second A load landed.
  const sessionGenerationRef = useRef(0);
  const pendingInitialScrollTopRef = useRef<number | null>(null);
  const sessionPropIdRef = useRef<string | null>(session?.id ?? null);
  // False while the session carries no tool selection of its own, so its loadout
  // follows settings.json defaultTools and the picker must say so rather than
  // labelling it with whichever preset the resolved tools happen to match.
  const sessionToolsPinnedRef = useRef(false);
  const agentRunningRef = useRef(false);
  const sdkAgentActiveRef = useRef(false);
  const rpcPromptPendingRef = useRef(false);
  const notifiedPromptRunIdRef = useRef(-1);
  const bashRunningRef = useRef(false);
  const bashRecoveryIdRef = useRef(0);
  const handleAgentEventRef = useRef<((event: AgentEvent) => void) | null>(null);
  // The dropped stream's recovery read (#2070): declared here because the
  // connection is created before the callback exists, assigned beside it.
  const recoverAfterStreamResumeRef = useRef<((sid: string) => void) | null>(null);
  // A reconnect flap can produce several `connected` events in quick succession.
  // Keep only the last recovery request in that burst; the final session read
  // contains all durable events missed while the stream was unstable.
  const streamResumeRecoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const streamResumeRecoverySessionRef = useRef<string | null>(null);
  const lastStreamResumeRecoveryAtRef = useRef(0);
  const initialScrollDoneRef = useRef(Boolean(opts.deferInitialScroll));
  const lastUserMsgRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollToUserRef = useRef(false);
  const isNearBottomRef = useRef(true);
  const previousScrollTopRef = useRef(0);
  const liveFollowSchedulerRef = useRef<ReturnType<typeof createTailFollowScheduler> | null>(null);
  if (liveFollowSchedulerRef.current === null) {
    liveFollowSchedulerRef.current = createTailFollowScheduler(
      (callback) => requestAnimationFrame(callback),
      (frame) => cancelAnimationFrame(frame),
    );
  }
  const cancelLiveFollowFrame = useCallback(() => {
    liveFollowSchedulerRef.current?.cancel();
  }, []);
  const executeBashRef = useRef<(command: string, excludeFromContext: boolean) => Promise<void> | undefined>(undefined);
  const handleNavigateRef = useRef<((entryId: string) => Promise<boolean>) | undefined>(undefined);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const ensuringNewSessionRef = useRef<Promise<string | null> | null>(null);
  const stoppingRef = useRef(false);
  // A Stop clicked on a new session before its id was minted: the in-flight
  // ensureNewSession mints the id and sends that Stop the moment it exists.
  const pendingStopBeforeIdRef = useRef(false);
  // The command list as last loaded, and the get_commands request under way, if
  // any. A bare /mcp reads them to tell whose /mcp it is (handleBuiltinSlashCommand).
  // The generation moves on with every request and every clear, and only a request
  // still current writes its answer: one that set_tools outdated (or a newer request)
  // would otherwise put back the list of a session that is no longer there.
  const slashCommandsRef = useRef<SlashCommandInfo[]>([]);
  const slashCommandsLoadRef = useRef<Promise<SlashCommandInfo[] | null> | null>(null);
  const slashCommandsGenerationRef = useRef(0);
  const newSessionPromotedRef = useRef(false);
  // Set by promoteNewSession: the identity change it causes (draft key -> real
  // id) is the same live conversation, not a session switch.
  const promotedIdentityRef = useRef<{ from: string; to: string } | null>(null);
  const promotedLoadRef = useRef(false);
  /** The opening read of the current session; the model list is requested after it. */
  const sessionOpenLoadRef = useRef<Promise<unknown> | null>(null);
  const newSessionModelOverrideRef = useRef<SelectedModel | null>(null);
  const thinkingLevelOverrideRef = useRef<ConcreteThinkingLevel | null>(null);
  const thinkingLevelPinsRef = useRef<Record<string, string>>({});
  const defaultThinkingLevelRef = useRef<ConcreteThinkingLevel | null>(null);
  const promptRunIdRef = useRef(0);
  // Unique across page reloads: Stop can race the prompt POST before it reaches the runtime.
  const promptClientRequestIdRef = useRef<string | null>(null);
  // Cancels the pre-dispatch work (session creation / event-stream handshake) when Stop wins.
  const promptPreparationAbortRef = useRef<AbortController | null>(null);
  const optimisticUserMessageKeyRef = useRef<string | null>(null);
  // Keep the submitted row available to an opening history read that races the
  // first React render or the server's first persisted transcript snapshot.
  const optimisticPendingMessageRef = useRef<AgentMessage | null>(null);
  const modelSwitchPendingRef = useRef(false);
  const draftKeyAliasesRef = useRef(new Map<string, string>());
  const sessionHookMountedRef = useRef(true);
  // In-flight session reads, keyed by session id (or force:<id> for fresh reads).
  const loadFlightsRef = useRef(new Map<string, Promise<unknown>>());
  // The ticket `invalidateSessionReads()` last retired: reads taken up to it
  // predate a run's end, and a settle handler invalidates again only while no
  // read has been taken since (a fresh read is the one to join).
  const invalidatedReadTicketRef = useRef(0);
  // `addNotice` is declared further down the hook (it belongs to the notice block). The refs are
  // the hook's own established answer for a callback used by an earlier-declared one; referencing
  // `addNotice` in `loadSession`'s dependency array is a render-time TDZ crash, since the array
  // is evaluated in declaration order.
  const addNoticeRef = useRef<(notice: { id?: string; message: string; type?: NoticeType; durationMs?: number }) => void>(() => {});
  // Newest-wins tickets for the reads of this session: opening it (forced), the
  // hydration/reconcile paths and the SSE settle handler all read, and the responses can
  // land in the opposite order. Only the newest claim may apply what it fetched — see
  // lib/session-load-order.ts for the stale-transcript bug this closes.
  const sessionLoadSequenceRef = useRef(createLoadSequence());
  /**
   * The conversation that currently owns the "Loading session..." flag.
   *
   * The flag is a fact about the conversation, not about one call: the identity switch
   * raises it, and only a read of that conversation may end it. A background read - the
   * `connected` resnapshot of a stream reconnect, the `stream_gap` repair, the
   * `agent_end` sync, the reconcile net, the model-switch sync - is issued with
   * `showLoading = false` and takes a ticket that abandons the open read, whose
   * `finally` was the only code clearing the flag. When that background read then
   * fails (mobile: deadline, dead socket, 404), neither clear runs: the switch's
   * spinner sits over an empty list, the conversation never arrives, and scrolling up
   * has no rows to page from - the report that switching to a session on a phone left
   * it stuck on "Loading session...". Ownership is a ref so the first settle of that
   * conversation (rows landed, failure, 404), with nothing newer in flight, owns the
   * release - and a released flag is released for good: the ref goes with it.
   */
  const loadingOwnerRef = useRef<string | null>(null);
  // Latest settled view state, readable from the unmount cleanup without
  // re-subscribing it. Assigned every render like sessionPropIdRef below.
  const dataRef = useRef<SessionData | null>(null);
  const messagesRef = useRef<AgentMessage[]>([]);
  const queuedMessagesRef = useRef<QueuedMessages>({ steering: [], followUp: [] });
  const toolUpdateStatesRef = useRef<Map<string, ToolUpdateState>>(new Map());
  const entryIdsRef = useRef<string[]>([]);
  const activeLeafIdRef = useRef<string | null>(null);
  const historyCursorRef = useRef<string | null>(null);
  const hasEarlierMessagesRef = useRef(false);
  const historyAfterCursorRef = useRef<string | null>(null);
  const newerBoundaryEntryIdRef = useRef<string | null>(null);
  const hasLaterMessagesRef = useRef(false);
  const historyBranchTokenRef = useRef<string | null>(null);

  sessionPropIdRef.current = session?.id ?? null;
  dataRef.current = data;
  messagesRef.current = messages;
  queuedMessagesRef.current = queuedMessages;
  entryIdsRef.current = entryIds;
  activeLeafIdRef.current = activeLeafId;
  historyCursorRef.current = historyCursor;
  hasEarlierMessagesRef.current = hasEarlierMessages;
  historyAfterCursorRef.current = historyAfterCursor;
  newerBoundaryEntryIdRef.current = historyRows.newerBoundaryEntryId ?? null;
  hasLaterMessagesRef.current = hasLaterMessages;
  historyBranchTokenRef.current = historyRows.branchToken ?? null;

  /**
   * The history pair as the view cache and the freshness check store it, written together and
   * never apart.
   *
   * "Older history exists" is a promise the row keeps to the reader, and the promise cannot be
   * kept without the watermark to ask with. A snapshot written as `hasMore: true` with no
   * `oldestEntryId` restores a "Load earlier messages" row that answers nothing at all — no
   * request, no spinner, no state change — and the freshness read that follows deliberately keeps
   * the cached window on an unchanged revision, so it never repairs the pair: the dead row
   * reappears on every visit. `canRenderOlderSentinel` is the read side of the same rule.
   */
  const cachedHistoryFlags = useCallback((branchToken = historyBranchTokenRef.current ?? activeLeafIdRef.current ?? "empty") => {
    const firstRetainedEntryId = oldestRetainedEntryId(entryIdsRef.current);
    const lastRetainedEntryId = newestRetainedEntryId(entryIdsRef.current);
    const newestEntryId = historyAfterCursorRef.current ?? lastRetainedEntryId;
    return {
      oldestEntryId: historyCursorRef.current,
      hasMore: hasEarlierMessagesRef.current && Boolean(historyCursorRef.current),
      firstRetainedEntryId,
      newestEntryId,
      lastRetainedEntryId,
      hasLater: hasLaterMessagesRef.current && Boolean(newestEntryId),
      newerBoundaryEntryId: hasLaterMessagesRef.current
        ? newerBoundaryEntryIdRef.current ?? lastRetainedEntryId
        : null,
      branchToken,
    };
  }, []);

  /**
   * `entryIds` is parallel to `messages` (SessionContext). Two paths break the
   * parallelism, and this is the one place that repairs it:
   *
   *  - a live message is appended before the stream names its entry (Phase 5):
   *    the ids queue in `pendingEntryIdsRef` and fill the slots the render opened;
   *  - the loaded window evicts rows (Phase 6, lib/chat-lazy-load.ts): ids of
   *    messages that left the list leave too, and ids queued for them are
   *    dropped, never handed to a row that stayed.
   *
   * A slot with no known id is the empty string: the row has no entry to fetch
   * deferred content from, so its card shows what the message carries inline.
   */
  // Keep the forward cursor attached to the newest addressed row. Live streaming can
  // append rows while the reader is paging older history; a stale after-cursor would replay
  // those rows when the reader later moves forward.
  useEffect(() => {
    // When the newer edge was trimmed, its cursor is a stable boundary into the missing gap.
    // Live appends belong after that gap; advancing this cursor to the live tail would make the
    // intervening transcript entries permanently unreachable.
    if (hasLaterMessagesRef.current) return;
    const newest = newestRetainedEntryId(entryIds);
    if (newest && newest !== historyAfterCursorRef.current) {
      dispatchHistoryRows({ type: "page", direction: "newer", messages: [], entryIds: [], newerCursor: newest });
    }
  }, [entryIds]);

  useEffect(() => {
    const queue = pendingEntryIdsRef.current;
    const deficit = messages.length - entryIds.length;
    if (deficit === 0) return;
    if (deficit > 0) {
      const ids = queue.splice(0, deficit);
      while (ids.length < deficit) ids.push("");
      setEntryIds((prev) => (prev.length === entryIds.length ? [...prev, ...ids] : prev));
      return;
    }
    queue.length = 0;
    setEntryIds((prev) => (prev.length > messages.length ? prev.slice(0, messages.length) : prev));
  }, [messages, entryIds, setEntryIds]);

  /** Payload estimates by message object, so a window of 600 stable rows is 600 lookups. */
  const estimatePayloadBytes = useRef(createPayloadEstimator());
  const historyWindowDirectionRef = useRef<"older" | "newer">("newer");

  /**
   * Phase 6: the loaded window slides in both directions. Older paging evicts from
   * the newer edge; newer/live paging evicts from the older edge. The matching boundary
   * cursor moves with the retained window so either side can be fetched again on demand.
   *
   * The cap follows the window the page renders (plus slack), so a page never
   * evicts a row it is showing; rows named by the page (the anchor the viewport
   * is re-attaching to, a search target being scrolled to) are protected, so a
   * navigation in flight cannot be evicted out from under the reader. The policy
   * itself is `trimLoadedWindow`, and `lib/chat-lazy-load.test.mjs` pins it.
   *
   * A row count bounds the rows, not their bytes, and the session files say the two
   * are not proportional: across the sessions where the 600-row cap binds, a message is
   * 10.7 KB to 40.9 KB, and a screenshot-bearing session of 588 messages — under the cap,
   * so the count rule never fires — holds 23 MB of base64 in React state. The byte budget
   * is the same sliding window measured in payload, with the same floors: the rendered
   * window plus slack, the protected rows, and a cursor that names a row the window still
   * holds. `lib/chat-lazy-load.ts` carries the measurements the budget was chosen from.
   */
  useEffect(() => {
    const visibleCount = loadedWindow?.visibleCount() ?? VISIBLE_PAGE_SIZE;
    const direction = historyWindowDirectionRef.current;
    const keep = loadedWindow?.keepEntryIds?.();
    // The page has rows pinned: an anchor the viewport is re-attaching to, a search target
    // being scrolled to. That is the moment a navigation is in flight, and a navigation
    // gets the wider byte budget for as long as it lasts, exactly as the row cap rises.
    const keepIds = keep ? Array.from(keep) : [];
    const navigated = keepIds.length > 0;
    let nextMessages = messages;
    let nextEntryIds = entryIds;
    let evicted = 0;
    let stillOverBudget = false;
    // The cursor the window lands on, collected with the eviction and written with the "older
    // exists" claim below. The two are one fact: `entryIds[0]` is the empty string for the slots
    // the live-append path pads, and a sentinel that promises a page with no watermark to ask
    // for it is a dead row for the rest of the conversation.
    //
    // It is the oldest row the trimmed window *holds*, never the fetch watermark. `before=X`
    // asks for the ancestors strictly before X, so a cursor older than the kept head skips every
    // row between them — the rows the trim just dropped become unreachable for good, and the
    // server answers `hasMore: false` at the true start of the branch. That is the report "the
    // earliest turns with their thinking and tool calls, and the first prompt, never load; I
    // scroll up many times, it jitters, nothing arrives" on a session whose pages are bigger
    // than the window (measured: 300-411 rows a page against a 600-row cap).
    let nextCursor: string | null = null;
    if (messages.length > loadedWindowCap(visibleCount)) {
      const trimmed = trimLoadedWindow(messages, entryIds, { visibleCount, keepEntryIds: keepIds, direction });
      if (trimmed.evicted > 0) {
        evicted += trimmed.evicted;
        nextMessages = trimmed.messages;
        nextEntryIds = trimmed.entryIds;
        const retained = direction === "newer" ? oldestRetainedEntryId(trimmed.entryIds) : newestRetainedEntryId(trimmed.entryIds);
        if (retained) nextCursor = retained;
      }
    }
    let byteBudgetExceeded = false;
    if (nextMessages.length > 0) {
      const byBytes = trimLoadedWindowByBytes(nextMessages, nextEntryIds, estimatePayloadBytes.current, {
        visibleCount,
        bytes: loadedWindowByteCap(navigated),
        keepEntryIds: keepIds,
        direction,
      });
      byteBudgetExceeded = byBytes.over;
      if (byBytes.evicted > 0) {
        evicted += byBytes.evicted;
        nextMessages = byBytes.messages;
        nextEntryIds = byBytes.entryIds;
        const retained = direction === "newer" ? oldestRetainedEntryId(byBytes.entryIds) : newestRetainedEntryId(byBytes.entryIds);
        if (retained) nextCursor = retained;
      }
    }
    stillOverBudget = nextMessages.length > loadedWindowCap(visibleCount) || byteBudgetExceeded;
    if (evicted === 0) {
      if (!stillOverBudget) {
        historyWindowDirectionRef.current = "newer";
        return;
      }
      // A protected viewport/search row can temporarily prevent eviction. Re-check after
      // the scroll-anchor window expires; otherwise the retained window could stay over
      // budget forever because clearing a ref does not itself trigger a React render.
      if (keepIds.length > 0) {
        const timer = setTimeout(() => setRetentionRetryTick((tick) => tick + 1), 1_600);
        return () => clearTimeout(timer);
      }
      return;
    }
    // Publish the final retained rows and the matching cursor edge in one reducer transition,
    // after both count- and byte-based trimming have finished. Never expose an intermediate edge.
    const retainedOlderCursor: string | null = direction === "newer"
      ? nextCursor ?? historyCursorRef.current
      : historyCursorRef.current;
    const retainedNewerCursor: string | null = direction === "older"
      ? nextCursor ?? historyAfterCursorRef.current
      : historyAfterCursorRef.current;
    const retainedHasOlder = direction === "newer" ? Boolean(retainedOlderCursor) : hasEarlierMessagesRef.current;
    const retainedHasNewer = direction === "older" ? (nextCursor ? true : hasLaterMessagesRef.current) : hasLaterMessagesRef.current;
    if (direction === "older") {
      newerBoundaryEntryIdRef.current = retainedHasNewer ? retainedNewerCursor : null;
    }
    dispatchHistoryRows({
      type: "page",
      direction: "replace",
      messages: nextMessages,
      entryIds: nextEntryIds,
      ...(direction === "newer" ? { olderCursor: retainedOlderCursor, hasOlder: retainedHasOlder } : {}),
      ...(direction === "older" ? { newerCursor: retainedNewerCursor, hasNewer: retainedHasNewer } : {}),
      newerBoundaryEntryId: retainedHasNewer
        ? direction === "older" ? retainedNewerCursor : newerBoundaryEntryIdRef.current
        : null,
    });
    // Keep the data snapshot and the rendered row reducer in the same bounded address space.
    // Otherwise each page would remain retained in data.context after the visible window
    // evicted it, silently defeating the memory cap and leaving stale cursors for consumers.
    setData((previous) => previous ? {
      ...previous,
      context: {
        ...previous.context,
        messages: nextMessages,
        entryIds: nextEntryIds,
        oldestEntryId: direction === "newer" ? retainedOlderCursor : previous.context.oldestEntryId,
        hasMore: direction === "newer" ? retainedHasOlder : previous.context.hasMore,
        newestEntryId: direction === "older" ? retainedNewerCursor : previous.context.newestEntryId,
        hasLater: direction === "older" ? retainedHasNewer : previous.context.hasLater,
      },
    } : previous);
    // Older history still exists: the sentinel stays, and it fetches from the
    // cursor the window left behind. The claim is only made when there is a cursor
    // to fetch from — this line is the only writer in the app that can put
    // "older exists" back after the server answered `hasMore: false` (the real end
    // of the branch), and it used to make that claim with no cursor at all.
    historyWindowDirectionRef.current = stillOverBudget ? direction : "newer";
  }, [messages, entryIds, loadedWindow, retentionRetryTick, setData]);

  if (!eventConnectionRef.current) {
    eventConnectionRef.current = new AgentEventConnection({
      // `toolUpdates=delta`: this page reconstructs tool updates from deltas, so the
      // stream stops resending a tool's whole partial result every 150 ms (Phase 7).
      createSource: (sid) => new EventSource(`/api/agent/${encodeURIComponent(sid)}/events?toolUpdates=delta`),
      onEvent: (event) => handleAgentEventRef.current?.(event as AgentEvent),
      shouldMaintain: (sid) => (
        sessionHookMountedRef.current
        && sessionIdRef.current === sid
        && (
          agentRunningRef.current
          || eventStreamGraceActiveRef.current
          || sessionPropIdRef.current === sid
        )
      ),
      readinessTimeoutMs: EVENT_STREAM_READY_TIMEOUT_MS,
      readinessCeilingMs: EVENT_STREAM_READY_CEILING_MS,
      reconnectDelayMs: EVENT_STREAM_RECONNECT_DELAY_MS,
      // The connection reconnects a silent stream; `connected` then re-snapshots the run,
      // and the reconcile below catches anything the outage swallowed.
      staleAfterMs: EVENT_STREAM_STALE_AFTER_MS,
      // A stream that was live dropped and is connected again (#2070): every event
      // sent meanwhile is gone — a tool's result, whole assistant messages, a run
      // that settled. Read them, as the mount reads a session it just opened.
      onResumed: (sid) => {
        if (sessionHookMountedRef.current && sessionIdRef.current === sid) {
          recoverAfterStreamResumeRef.current?.(sid);
        }
      },
      onUnexpectedError: (error) => {
        console.error("Failed to maintain the agent event stream:", error);
      },
    });
  }

  const setToolPresetState = opts.setToolPreset ?? setToolPreset;
  const existingSessionId = session?.id;

  useLayoutEffect(() => {
    if (chatWorkspace) {
      setToolPresetState("none");
      return;
    }
    if (!existingSessionId && (!isNew || sessionIdRef.current)) return;
    setToolPresetState(getPreferredToolPreset());
  }, [chatWorkspace, existingSessionId, isNew, setToolPresetState]);

  // The composer's band is a spacer at the tail of this same document (components/ChatWindow.tsx),
  // and its height moves on a curve. A tail-follow that aims at the height the band has NOW lands
  // the tail under a band that is still arriving, and the growth that follows buries the line it
  // aimed at; on a collapse it aims at a document about to get shorter, and the browser's clamp
  // moves the view after the scroll has settled. Both are answered by aiming at the height the band
  // is travelling to: the pixels the tail is about to gain or lose.
  const composerBandPendingDeltaRef = useRef(opts.composerBandPendingDelta);
  composerBandPendingDeltaRef.current = opts.composerBandPendingDelta;

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const container = scrollContainerRef.current;
    if (!container) return;
    // Scroll the chat container itself instead of scrolling a sentinel element
    // into view: that propagates to every scrollable ancestor, and on mobile
    // the keyboard-shifted document layer visibly jumps the whole app while
    // streaming content follows the tail.
    // A target past the current maximum is clamped by the browser, so aiming past it costs nothing
    // while the band grows and lands on the bottom the document settles at.
    const pendingBandDelta = composerBandPendingDeltaRef.current?.() ?? 0;
    container.scrollTo({ top: Math.max(0, container.scrollHeight + pendingBandDelta), behavior });
    previousScrollTopRef.current = container.scrollTop;
  }, []);

  // Resize-driven tail correction uses the browser's completed layout, not a predicted spacer
  // height. Keep this in the session hook so programmatic writes also advance the previous-scroll
  // baseline used to distinguish user scrolling from automatic layout changes.
  const syncScrollToTail = useCallback(() => {
    const container = scrollContainerRef.current;
    if (
      !container
      || !isNearBottomRef.current
      || promptAnchorActiveRef.current
      || pendingScrollToUserRef.current
    ) return;
    if (!syncChatTailToBottom(container, true)) return;
    previousScrollTopRef.current = container.scrollTop;
  }, []);

  // ── Render-phase session-switch bookkeeping ──
  // Save the departing session's scroll position now, while the DOM still
  // shows it: the message list is emptied in this same commit and the browser
  // clamps scrollTop to 0 before any effect cleanup runs — a cleanup-time
  // read would record 0 for every switch (#scroll-restore).
  const sessionIdentity = isNew
    ? (newSessionDraftKey ?? "new")
    : (existingSessionId ?? "");
  const promotedIdentity = promotedIdentityRef.current;
  if (
    sessionIdentity !== appliedIdentity
    && promotedIdentity?.from === appliedIdentity
    && promotedIdentity.to === sessionIdentity
  ) {
    // A new session got its id after the first send. Resetting here emptied
    // the transcript and showed "loading" until the reload landed, so the
    // message just sent vanished and came back. Keep the view; the load
    // effect below still re-reads the session, without the loading state.
    promotedLoadRef.current = true;
    setAppliedIdentity(sessionIdentity);
  } else if (sessionIdentity !== appliedIdentity) {
    const previousIdentity = appliedIdentity;
    setAppliedIdentity(sessionIdentity);
    // A prompt belongs only to the session that received it. The promotion
    // branch above deliberately skips this reset; a real navigation must not
    // let a pending bubble leak into the next session's opening read.
    optimisticPendingMessageRef.current = null;
    optimisticUserMessageKeyRef.current = null;
    sessionGenerationRef.current += 1;
    if (previousIdentity && scrollContainerRef.current) {
      const container = scrollContainerRef.current;
      rememberScrollPosition(previousIdentity, container);
      if (opts.onScrollPositionChange) {
        if (isScrollAtTail(container.scrollTop, container.clientHeight, container.scrollHeight)) {
          opts.onScrollPositionChange(previousIdentity, { atBottom: true });
        } else {
          const viewportTop = container.getBoundingClientRect().top;
          const candidates = Array.from(
            container.querySelectorAll<HTMLElement>("[data-entry-id]:not([data-message-role])"),
          ).map((element) => {
            const rect = element.getBoundingClientRect();
            return { entryId: element.dataset.entryId ?? "", top: rect.top, bottom: rect.bottom };
          }).filter((candidate) => candidate.entryId);
          const anchor = findChatScrollAnchor(candidates, viewportTop);
          if (anchor) {
            opts.onScrollPositionChange(previousIdentity, {
              atBottom: false,
              ...anchor,
              oldestEntryId: historyCursor,
            });
          }
        }
      }
    }
    pendingInitialScrollTopRef.current = sessionScrollTops.get(sessionIdentity) ?? null;
    initialScrollDoneRef.current = Boolean(opts.deferInitialScroll);
    sessionIdRef.current = isNew ? null : existingSessionId ?? null;
    agentRunningRef.current = false;
    bashRunningRef.current = false;
    setData(null);
    setTaskPlanSeed(null);
    setLoading(!isNew);
    // The conversation being left stops owning the flag the moment the switch raises
    // it: a background read of the departed session must not clear the new one's
    // spinner, and the new session's open read takes ownership below.
    loadingOwnerRef.current = null;
    setError(null);
    setActiveLeafId(null);
    activeLeafIdRef.current = null;
    historyBranchTokenRef.current = null;
    dispatchHistoryRows({
      type: "page", direction: "replace", messages: [], entryIds: [],
      olderCursor: null, hasOlder: false, newerCursor: null, hasNewer: false, branchToken: null,
    });
    setActiveToolResults(new Map());
    resetLiveEntryIds();
    // The rows are gone with the identity, so their owner is gone too: an owner kept
    // from the last conversation would outlive the rows it described.
    setHistorySessionId(isNew ? null : existingSessionId ?? null);
    historyWindowDirectionRef.current = "newer";
    pendingStreamingResetRef.current = true;
    setAgentRunning(false);
    stoppingRef.current = false;
    setStopping(false);
    setBashRunning(false);
    setPendingBash(null);
    setIsCompacting(false);
    setCompactError(null);
    setCompactNotice(null);
    setCompactResult(null);
    setRetryInfo(null);
    setSummarizationRetry(null);
    setAgentPhase(null);
    setRunStall(null);
    setServerToolCallIds(NO_TOOL_CALL_IDS);
    setContextUsage(null);
    setSystemPrompt(null);
    setExtensionStatuses([]);
    setExtensionWidgets([]);
    widgetStampsRef.current.clear();
    setQueuedMessages({ steering: [], followUp: [] });
    setLiveModel(null);
    setRoutedModel(null);
    setCacheWarming(null);
    setLiveThinkingLevel(null);
  }

  // The session-switch reset above must stay in render so the departing transcript is cleared
  // atomically, but notifying StreamingReply is an external-store update. Flush it after commit,
  // before paint, so no stale streamed reply is shown for the newly selected session.
  useLayoutEffect(() => {
    if (!pendingStreamingResetRef.current) return;
    pendingStreamingResetRef.current = false;
    dispatch({ type: "end" });
  }, [sessionIdentity, dispatch]);

  const currentModel = currentModelOverride ?? liveModel ?? data?.context.model ?? pendingModel ?? null;
  const displayModel = isNew
    ? (newSessionModel ?? newSessionDefaultModel)
    : currentModel ?? (data?.context.messages.length === 0 ? newSessionDefaultModel : null);
  const contextThinkingLevel = asConcreteThinkingLevel(
    data?.context.thinkingLevel && data.context.thinkingLevel !== "off"
      ? data.context.thinkingLevel
      : null,
  );
  const currentThinkingLevel = currentThinkingOverride ?? liveThinkingLevel ?? contextThinkingLevel;
  // A level the session has yet to start with shows as pi will run it on the shown
  // model: a level the model does not offer (a `null` in its thinkingLevelMap) moves to
  // the nearest it does (#1986). A live session's level is already pi's.
  const displayModelLevels = displayModel
    ? modelThinkingLevels[`${displayModel.provider}:${displayModel.modelId}`]
    : undefined;
  const startingThinkingLevel = (level: ConcreteThinkingLevel | null) =>
    level && displayModelLevels ? clampThinkingLevel(level, displayModelLevels) : level;
  const displayThinkingLevel = isNew
    ? startingThinkingLevel(newSessionThinkingLevel ?? newSessionDefaultThinkingLevel)
    : currentThinkingLevel ?? (data?.context.messages.length === 0 ? startingThinkingLevel(newSessionDefaultThinkingLevel) : null);
  const composerDraftKey = session?.id ?? newSessionDraftKey ?? undefined;

  const syncLiveModel = useCallback((state?: AgentStateResponse) => {
    setLiveModel(state?.model
      ? { provider: state.model.provider, modelId: state.model.id }
      : null);
    if (state?.thinkingLevel !== undefined) {
      setLiveThinkingLevel(asConcreteThinkingLevel(state.thinkingLevel));
    }
    setRoutedModel(state?.routedModel ?? null);
    setCacheWarming(state?.cacheWarming ?? null);
    syncAutomation(state);
  }, [syncAutomation]);

  const resolveComposerDraftKey = useCallback((key: string | undefined) => {
    if (!key) return undefined;
    let resolved = key;
    const visited = new Set<string>();
    while (!visited.has(resolved)) {
      visited.add(resolved);
      const next = draftKeyAliasesRef.current.get(resolved);
      if (!next) break;
      resolved = next;
    }
    return resolved;
  }, []);

  const restoreSubmission = useCallback((
    text: string,
    images: AttachedImage[] | undefined,
    targetDraftKey: string | undefined,
    sendLaterAt?: number | null,
  ) => {
    const draftImages = images?.map(({ data, mimeType }) => ({ data, mimeType }));
    const destinationDraftKey = resolveComposerDraftKey(targetDraftKey);
    if (
      !sessionHookMountedRef.current
      && !newSessionPromotedRef.current
      && targetDraftKey === newSessionDraftKey
    ) return;
    // A rewrite that came back belongs to the row's composer, and the conversation's composer
    // keeps whatever the reader was typing in it. Keyed, so the two boxes never trade text.
    const editKey = session?.id ? historyEditDraftKey(session.id) : undefined;
    const input = destinationDraftKey && destinationDraftKey === editKey
      ? (opts.editChatInputRef?.current ?? opts.chatInputRef?.current)
      : opts.chatInputRef?.current;
    if (input) {
      input.restoreSubmission(text, draftImages, destinationDraftKey, sendLaterAt);
    } else if (destinationDraftKey) {
      restoreDraftSubmission(destinationDraftKey, text, draftImages, undefined, sendLaterAt);
    }
  }, [newSessionDraftKey, opts.chatInputRef, opts.editChatInputRef, resolveComposerDraftKey, session?.id]);

  // Editing a past message opens its own composer in the prompt's row; the branch moves when
  // that box sends, so cancelling or reloading never hides the rest of the conversation. The
  // conversation's composer at the bottom is never part of an edit: it keeps its draft.
  const editDraftKey = session?.id ? historyEditDraftKey(session.id) : undefined;
  const [editEntryId, setEditEntryId] = useState(() => {
    const sid = session?.id;
    // A pending edit survives a reload only with its own draft — the row's box is what holds
    // the rewritten text, and it lives under the edit key, not the session's.
    if (sid && !getDraft(historyEditDraftKey(sid))) pendingHistoryEdits.delete(sid);
    return (sid && pendingHistoryEdits.get(sid)) || null;
  });
  const setEdit = useCallback((entryId: string | null) => {
    if (!session?.id) return;
    if (entryId) pendingHistoryEdits.set(session.id, entryId);
    else {
      pendingHistoryEdits.delete(session.id);
      // The row's composer is destroyed with the edit, so its draft goes with it: the next
      // "Edit from here" starts from the prompt, not from a rewrite that was cancelled.
      clearDraft(historyEditDraftKey(session.id));
    }
    setEditEntryId(entryId);
  }, [session?.id]);
  const cancelEdit = useCallback(() => setEdit(null), [setEdit]);

  const sessionStats = useMemo(() => {
    const selectedModelKey = currentModel ? `${currentModel.provider}/${currentModel.modelId}` : undefined;
    if (sessionStatsOverride) {
      return {
        ...sessionStatsOverride,
        totalActiveMs: data?.totalActiveMs,
        ...(contextUsage ? { contextUsage } : {}),
        ...(selectedModelKey ? { selectedModelKey } : {}),
      };
    }
    const fileStats = data?.stats;
    const stats = mergeSessionStats(fileStats, data?.context.messages ?? [], messages);
    if (stats.tokens.total === 0 && messages.length === 0 && !fileStats) return null;
    return {
      sessionFile: data?.filePath || undefined,
      sessionId: sessionIdRef.current ?? session?.id ?? "",
      sessionName: session?.name,
      ...stats,
      totalActiveMs: data?.totalActiveMs,
      ...(contextUsage ? { contextUsage } : {}),
      ...(cacheWarming ? { cacheWarming } : {}),
      ...(selectedModelKey ? { selectedModelKey } : {}),
    } satisfies SessionStatsInfo;
  }, [messages, sessionStatsOverride, contextUsage, cacheWarming, currentModel, data?.context.messages, data?.filePath, data?.totalActiveMs, data?.stats, session?.id, session?.name]);

  // Re-connecting to a run already in flight (page refresh mid-stream, or a
  // session opened while the agent works): seed the streaming bubble from the
  // wrapper's in-memory message so the partial output is not dropped.
  const seedStreamingSnapshot = useCallback((message: unknown): boolean => {
    if (!message || typeof message !== "object" || (message as { role?: unknown }).role !== "assistant") return false;
    dispatch({ type: "snapshot", message: normalizeToolCalls(message as AgentMessage) });
    return true;
    // The streaming store's dispatch is stable for the hook's whole life, exactly like the
    // useReducer dispatch this replaced, so the dependency arrays keep it out on purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadSession = useCallback(async (sid: string, showLoading = false, includeState = false, options?: { force?: boolean; rebranch?: boolean; tail?: number }) => {
    // Single-flight: concurrent reads for the same session (mount + SSE settle +
    // reconcile) share one request unless the caller forces a fresh read.
    const flightKey = options?.force ? `force:${sid}` : sid;
    const inflight = options?.force ? undefined : loadFlightsRef.current.get(flightKey);
    if (inflight) return await inflight;
    const loadTicket = sessionLoadSequenceRef.current.take();
    // Capture the active leaf before the read. A live append may advance it while this request
    // is in flight, making the response a lagging snapshot rather than a branch switch.
    const branchTokenAtLoadStart = historyBranchTokenRef.current;
    // The ticket this read answers by. A rebranch read claims a fresh one on return (below),
    // because a background read that started after the reader moved the leaf must not refuse
    // the navigate's window by ticket age.
    let applyTicket = loadTicket;
  const flight = (async (): Promise<unknown> => {
    let messagesLoaded = false;
    const sessionGeneration = sessionGenerationRef.current;
    const isCurrent = () => (
      sessionIdRef.current === sid
      && sessionGenerationRef.current === sessionGeneration
      && sessionLoadSequenceRef.current.isLatest(applyTicket)
    );
    try {
      if (showLoading) {
        setLoading(true);
        loadingOwnerRef.current = sid;
      }
      const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1", tree: "summary", wholeTurns: "1" });
      if (options?.force) params.set("force", "1");
      // The first-paint window (FIRST_PAINT_TAIL_TURNS): the small whole-turn tail
      // the open effect asks the seed read for, so a cold open paints on ~40 KB
      // while the authoritative forced read carries the full 50-row window.
      if (options?.tail) params.set("tail", String(options.tail));
      // A normal state read is independent of the transcript snapshot, so start it
      // alongside the larger session request. Forced reads remain sequential: the
      // session route may rebuild a stale runtime wrapper, and state must observe it.
      const stateRequest = includeState && !options?.force
        ? fetchWithRetry(`/api/sessions/${encodeURIComponent(sid)}/state`, { shouldRetry: isCurrent })
          .then(async (response) => {
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return await readJsonWithDeadline<{ running: boolean; state?: AgentStateResponse }>(response, PANEL_READ_TIMEOUT_MS);
          })
          .then((value) => ({ value }), (error: unknown) => ({ error }))
        : null;
      // A hung first attempt must not leave "loading session" on screen
      // forever: abandon it, retry once with a longer deadline. The server
      // finishes its cold-start work regardless, so the retry usually lands
      // warm (see AGENTS.md — the session load must have a deadline).
      const res = await fetchWithRetry(`/api/sessions/${encodeURIComponent(sid)}?${params}`, {
        shouldRetry: isCurrent,
      });
      if (res.status === 404) {
        if (showLoading) {
          setData(null);
          setActiveLeafId(null);
          activeLeafIdRef.current = null;
          dispatchHistoryRows({
            type: "page", direction: "replace", messages: [], entryIds: [],
            olderCursor: null, hasOlder: false, newerCursor: null, hasNewer: false, branchToken: null,
          });
          resetLiveEntryIds();
          setTaskPlanSeed(null);
          setHistorySessionId(sid);
          historyWindowDirectionRef.current = "newer";
          setError(null);
        }
        deleteSessionViewSnapshot(sid);
        return null;
      }
      // The route answers an outage with the runtime's sentence; a status code alone made the chat
      // area say "Error: HTTP 500" over a session that exists on disk.
      if (!res.ok) {
        const failure = await res.json().catch(() => null) as { error?: unknown } | null;
        throw new Error(typeof failure?.error === "string" ? failure.error : `HTTP ${String(res.status)}`);
      }
      // The body of a session read is the big part of the switch (a full-suite session's window
      // is the largest page the chat ships); headers-then-silence on a starved HTTP/1.1 pool
      // used to leave "Loading session…" pending forever, because `res.json()` had no deadline.
      const d = await readJsonWithDeadline<SessionData>(res, PANEL_READ_TIMEOUT_MS);
      // The reader moved the leaf ("Edit from here"): this read carries the new leaf's window,
      // and a background read that merely **started** after the navigate (the settle burst at a
      // run's end, the `connected` resnapshot, the queue-drain re-read) took a newer ticket and
      // answers the **old** leaf. Refusing this read on ticket age is how the second "Edit from
      // here" and the run that starts a background task left the abandoned branch on screen:
      // the navigate's window never applied, the older-leaf read won, and the live-tail keep
      // then preserved those rows for the rest of the visit. The reader's gesture wins: claim
      // the newest position (a real session switch is still refused by the generation check),
      // so the older answers are the ones refused on their return.
      if (options?.rebranch
        && sessionIdRef.current === sid
        && sessionGenerationRef.current === sessionGeneration
        && !sessionLoadSequenceRef.current.isLatest(loadTicket)) {
        applyTicket = sessionLoadSequenceRef.current.take();
      }
      if (!isCurrent()) return null;
      if (options?.rebranch) {
        // The navigate command moved the server's branch before this read began. Invalidate
        // pages and replacement reads from the abandoned leaf before publishing the new window.
        contextPageIdRef.current += 1;
        contextLoadIdRef.current += 1;
      }
      // Pin the exact server-resolved branch identity before any cache decision or snapshot write.
      // A branch change invalidates revision and live-tail keeps, but the new page can still prove
      // a shared trunk: when its first row is inside the loaded window, only the prefix before
      // that row is retained and the abandoned tail is replaced.
      const nextBranchToken = d.context.branchToken ?? d.leafId ?? "empty";
      // A reload can happen after the runtime accepted the prompt but before the browser
      // received the POST acknowledgement. The composer keeps a compact fingerprint with
      // its durable pending draft; once a server transcript contains that exact user message,
      // retire the stale composer copy instead of resurrecting an already-sent prompt.
      if (composerDraftKey) {
        const pendingDraft = getDraft(composerDraftKey);
        const fingerprint = pendingDraft?.pendingSubmissionFingerprint;
        if (fingerprint && d.context.messages.some((message) => message.role === "user"
          && userMessageFingerprint(message) === fingerprint)) {
          const input = opts.chatInputRef?.current;
          if (input) {
            input.clearPendingSubmission(pendingDraft.value, composerDraftKey);
          } else {
            clearSentDraft(composerDraftKey);
            clearDeviceCopy(composerDraftKey);
          }
        }
      }
      // A session read can race both React's optimistic render and persistence of the
      // submitted prompt. A non-empty snapshot is not proof that it contains this prompt:
      // the server may already have written an assistant/tool row while the user row is
      // still absent. Keep the live window until the prompt appears in a server snapshot.
      const pendingPrompt = optimisticPendingMessageRef.current;
      // Send-now: the run writes the prompt with an entry id this page never held, so the
      // read's copy matches the page's optimistic row by its words, not by the key.
      const pendingPromptText = userPromptTextOf(pendingPrompt).trim();
      const pendingPromptKey = pendingPrompt ? userMessageKey(pendingPrompt) : null;
      const readNamesPrompt = (message: AgentMessage): boolean =>
        message.role === "user"
        && ((pendingPromptKey !== null && userMessageKey(message) === pendingPromptKey)
          || (pendingPromptText.length > 0 && userPromptTextOf(message).trim() === pendingPromptText));
      const pendingPromptMissingFromRead = Boolean(
        pendingPrompt
        && !d.context.messages.some(readNamesPrompt),
      );
      if (
        pendingPromptMissingFromRead
        && pendingPrompt
        && !messagesRef.current.some(readNamesPrompt)
      ) {
        const keptMessages = [...messagesRef.current, pendingPrompt];
        messagesRef.current = keptMessages;
        dispatchHistoryRows({ type: "messages", update: keptMessages });
      } else if (pendingPrompt && !pendingPromptMissingFromRead) {
        // The prompt is now durable in the session transcript. The delivered-message
        // key remains until its SSE frame can replace the optimistic row in place.
        optimisticPendingMessageRef.current = null;
      }
      const readLaggedBehindLiveAppend = !options?.rebranch && isLaggingLiveBranchRead({
        requestBranchToken: branchTokenAtLoadStart,
        currentBranchToken: historyBranchTokenRef.current,
        responseBranchToken: nextBranchToken,
        loadedIds: pendingEntryIdsRef.current.length > 0
          ? [...entryIdsRef.current, ...pendingEntryIdsRef.current]
          : entryIdsRef.current,
        freshIds: d.context.entryIds ?? [],
        hasLaterMessages: hasLaterMessagesRef.current,
      });
      const branchChanged = messagesRef.current.length > 0
        && !pendingPromptMissingFromRead
        && historyBranchTokenRef.current !== nextBranchToken
        && !readLaggedBehindLiveAppend;
      // A non-navigation refresh can discover that another client moved the active leaf. Retire
      // in-flight reads for that branch change. If this read started on the leaf it returned and
      // a live append advanced the leaf while it was in flight, preserve the newer live tail.
      if (branchChanged && !options?.rebranch) {
        contextPageIdRef.current += 1;
        contextLoadIdRef.current += 1;
      }
      const effectiveBranchToken = readLaggedBehindLiveAppend
        ? historyBranchTokenRef.current ?? nextBranchToken
        : nextBranchToken;
      historyBranchTokenRef.current = effectiveBranchToken;
      // Advance the branch identity independently of the row-pair replacement. The live stream
      // can leave entryIds temporarily shorter than messages while its alignment queue drains;
      // the page reducer correctly rejects a malformed pair, but that must not strand its branch
      // token on the previous leaf.
      dispatchHistoryRows({ type: "advance-branch", branchToken: effectiveBranchToken });
      dispatchHistoryRows({
        type: "page", direction: "replace",
        messages: messagesRef.current, entryIds: entryIdsRef.current,
        olderCursor: historyCursorRef.current, hasOlder: hasEarlierMessagesRef.current,
        newerCursor: historyAfterCursorRef.current, hasNewer: hasLaterMessagesRef.current,
        newerBoundaryEntryId: hasLaterMessagesRef.current ? newerBoundaryEntryIdRef.current : null,
        branchToken: effectiveBranchToken,
      });
      // Freshness check: when the disk snapshot is unchanged (same opaque
      // revision), keep any history the user already paged in instead of
      // collapsing back to the fresh 50-entry window. The state hooks then
      // only need the server's tree/leaf/stats — never a history reset.
      const cached = getSessionViewSnapshot(sid);
      // A rebranch read (`handleNavigate` after `navigate_tree`) is the moved leaf's truth, and
      // the live tail is the **abandoned** branch: the row the reader edited and everything the
      // old leaf appended after it. Both keeps below are built for a read that *lags* the live
      // window (a steer the file has not reached); a leaf jump is the opposite case, and the
      // live-tail keep's own doc says a leaf jump must not go through that rule. Applying the
      // keeps here is the report "Edit from here, and the chat keeps showing the old reply" —
      // only a session switch away and back cleared it, because the switch re-read the leaf.
      const revisionUnchanged = !options?.rebranch && !branchChanged && Boolean(
        d.snapshotRevision
        && cached?.revision === d.snapshotRevision
        // A cached window of zero rows is never "unchanged": keeping it is keeping the blank
        // conversation area. Fall through to the fresh window, which repairs the cache too.
        && cached.messages.length > 0
        && cached.entryIds.length >= (d.context.entryIds ?? []).length
        && cached.leafId === d.leafId
        && (!cached.branchToken || cached.branchToken === (d.context.branchToken ?? d.leafId ?? "empty")),
      );
      // The page can be ahead of this read: a steered prompt claimed from the tray is on screen
      // before the file carries it, and the stream's delivered copy names an entry the read's
      // snapshot never saw. The tail swap and the wholesale replace below both cut to the
      // snapshot's tail — which is how a steer "disappears until I reload". A read that is
      // behind the live tail keeps the live rows (its leaf/stats/plan meta still apply).
      const keepLiveTail = !options?.rebranch && !branchChanged && (
        pendingPromptMissingFromRead
        || readLaggedBehindLiveAppend
        || liveTailAheadOfRead(
          pendingEntryIdsRef.current.length > 0
            ? [...entryIdsRef.current, ...pendingEntryIdsRef.current]
            : entryIdsRef.current,
          d.context.entryIds ?? [],
          hasLaterMessagesRef.current,
        )
      );
      const keepLiveWindow = revisionUnchanged || keepLiveTail;
      // A fresh tail can replace the abandoned branch while retaining a proven shared prefix.
      // Compute the merged row pair and its cursor metadata once so the reducer, SessionData
      // mirror, and view cache all publish the exact same bounded window.
      const windowMerge = planLoadedWindowMerge(entryIdsRef.current, d.context.entryIds ?? []);
      const mergedWindowMessages = windowMerge
        ? [...messagesRef.current.slice(0, windowMerge.keepPrefix), ...d.context.messages]
        : null;
      const mergedWindowEntryIds = windowMerge
        ? [...entryIdsRef.current.slice(0, windowMerge.keepPrefix), ...(d.context.entryIds ?? [])]
        : null;
      const mergedWindowFlags = windowMerge && mergedWindowEntryIds
        ? {
            oldestEntryId: historyCursorRef.current,
            hasMore: hasEarlierMessagesRef.current && Boolean(historyCursorRef.current),
            firstRetainedEntryId: oldestRetainedEntryId(mergedWindowEntryIds),
            newestEntryId: d.context.newestEntryId ?? newestRetainedEntryId(mergedWindowEntryIds),
            lastRetainedEntryId: newestRetainedEntryId(mergedWindowEntryIds),
            hasLater: d.context.hasLater === true,
            newerBoundaryEntryId: d.context.hasLater ? newestRetainedEntryId(mergedWindowEntryIds) : null,
            branchToken: nextBranchToken,
          }
        : null;
      const persistedMessages = keepLiveWindow
        ? messagesRef.current
        : mergedWindowMessages ?? d.context.messages;
      const persistedEntryIds = keepLiveWindow
        ? entryIdsRef.current
        : mergedWindowEntryIds ?? (d.context.entryIds ?? []);
      const persistedHistoryFlags = keepLiveWindow
        ? cachedHistoryFlags(effectiveBranchToken)
        : mergedWindowFlags ?? {
            oldestEntryId: d.context.oldestEntryId,
            hasMore: d.context.hasMore,
            firstRetainedEntryId: oldestRetainedEntryId(d.context.entryIds ?? []),
            newestEntryId: d.context.newestEntryId ?? newestRetainedEntryId(d.context.entryIds ?? []),
            lastRetainedEntryId: newestRetainedEntryId(d.context.entryIds ?? []),
            hasLater: d.context.hasLater === true,
            newerBoundaryEntryId: d.context.hasLater ? newestRetainedEntryId(d.context.entryIds ?? []) : null,
            branchToken: nextBranchToken,
          };
      setData(keepLiveWindow || windowMerge
        ? {
            ...d,
            ...(keepLiveTail ? { leafId: effectiveBranchToken === "empty" ? null : effectiveBranchToken } : {}),
            context: {
              ...d.context,
              messages: persistedMessages,
              entryIds: persistedEntryIds,
              ...persistedHistoryFlags,
              branchToken: effectiveBranchToken,
            },
          }
        : d);
      const resolvedLeafId = keepLiveTail && effectiveBranchToken !== "empty"
        ? effectiveBranchToken
        : d.leafId;
      setActiveLeafId(resolvedLeafId);
      activeLeafIdRef.current = resolvedLeafId;
      // The window on screen — the kept one, merged one, or fresh one — is this session's, so
      // this session is what its rows read deferred content from.
      setHistorySessionId(sid);
      if (revisionUnchanged) {
        // Refresh the cached snapshot with the newest leaf/tree/stats while
        // preserving the wider loaded window.
        setSessionViewSnapshot({
          sessionId: sid,
          revision: d.snapshotRevision!,
          messages: messagesRef.current,
          entryIds: entryIdsRef.current,
          leafId: d.leafId,
          ...cachedHistoryFlags(effectiveBranchToken),
          summaryTree: d.tree,
          thinkingLevel: d.context.thinkingLevel,
          model: d.context.model,
          stats: d.stats,
          totalActiveMs: d.totalActiveMs,
          taskPlan: d.taskPlan ?? null,
          loadedEntryIds: entryIdsRef.current,
        });
      } else if (keepLiveTail) {
        // `setData` above kept the live window; the history pair stays the reader's and the
        // live entry-ids queue is untouched — the rows the page earned keep their slots. The
        // next whole-file read (the run's `agent_end`) lands the file's truth behind them.
      } else if (windowMerge) {
        // Keep only the shared head before the fresh floor and replace the abandoned tail.
        // Rows and both cursor edges move together, so the reducer, context mirror and cache
        // cannot disagree about which entries are currently retained.
        dispatchHistoryRows({
          type: "page",
          direction: "replace",
          messages: persistedMessages,
          entryIds: persistedEntryIds,
          olderCursor: persistedHistoryFlags.oldestEntryId,
          hasOlder: persistedHistoryFlags.hasMore,
          newerCursor: persistedHistoryFlags.newestEntryId,
          hasNewer: persistedHistoryFlags.hasLater,
          newerBoundaryEntryId: persistedHistoryFlags.newerBoundaryEntryId ?? null,
          branchToken: nextBranchToken,
        });
        if (branchChanged) resetLiveEntryIds();
      } else if (d.context.messages.length === 0 && messagesRef.current.length > 0 && !branchChanged) {
        // A whole-file read that carries **no rows** is not the file's word about a session that
        // has them — measured: the runtime's context view answered a live 1,200-entry session
        // with `{ messages: [], oldestEntryId: null, hasMore: false }` because the route's
        // `leafId: null` asked for the leaf of nothing. Replacing the rows here blanks the
        // conversation and erases the paging pair, which is the report "the chat shows nothing
        // until I reload" and "scrolling up loads nothing": the window, the entry ids and the
        // cursor stay the reader's, and the next read that carries rows is the file's word.
        //
        // A **rebranch** read is the file's word about a leaf the reader picked, and the branch
        // point of "Edit from here" is the prompt's system anchor - a path of header, model and
        // system entries carrying **zero chat rows**. The empty window is true, and keeping is
        // the measured bug: the abandoned branch stayed on screen through the whole re-run and
        // the settle read merged that prefix onto the new run, so the old prompt, its reply and
        // its background-task notice never left until a session switch. Apply the empty window;
        // the composer's re-queued prompt lands as the first live row of the new branch.
        if (options?.rebranch) {
          dispatchHistoryRows({
            type: "page", direction: "replace", messages: [], entryIds: [],
            olderCursor: d.context.oldestEntryId ?? d.leafId ?? null,
            hasOlder: Boolean(d.context.hasMore),
            newerCursor: d.context.newestEntryId ?? newestRetainedEntryId(d.context.entryIds ?? []),
            hasNewer: d.context.hasLater === true,
            branchToken: d.context.branchToken ?? d.leafId ?? "empty",
          });
          resetLiveEntryIds();
        }
      } else {
        dispatchHistoryRows({
          type: "page", direction: "replace", messages: persistedMessages, entryIds: d.context.entryIds ?? [],
          olderCursor: d.context.oldestEntryId,
          hasOlder: d.context.hasMore,
          newerCursor: d.context.newestEntryId ?? newestRetainedEntryId(d.context.entryIds ?? []),
          hasNewer: d.context.hasLater === true,
          newerBoundaryEntryId: d.context.hasLater
            ? newestRetainedEntryId(d.context.entryIds ?? [])
            : null,
          branchToken: d.context.branchToken ?? d.leafId ?? "empty",
        });
        resetLiveEntryIds();
      }
      // Tool-preset state is independent of the view cache: it must be applied
      // on every read, cached window or not (#700).
      sessionToolsPinnedRef.current = chatWorkspace || d.toolNames !== undefined;
      // The plan the card opens with, on the same rule as the tool preset: the view cache's fast
      // path never gates it, because the plan belongs to the conversation, not to the window.
      setTaskPlanSeed(d.taskPlan ?? null);
      setToolPresetState(chatWorkspace
        ? "none"
        : d.toolNames !== undefined
          ? getPresetFromToolNames(d.toolNames)
          : CONFIGURED_TOOL_PRESET);
      setCurrentModelOverride((current) => modelSwitchPendingRef.current ? current : null);
      setCurrentThinkingOverride(null);
      setError(null);
      // A conversation the runtime does not hold answers no live context usage, and the header's
      // context chip had nothing to show on a completed session. The read carries the file-derived
      // reading (lib/session-context-usage.ts), so the ring has a real percentage there too. The
      // live `get_state` read below is authoritative for a held session, so a live number is never
      // overwritten by the file's, and a live session simply answers without this field.
      if (d.contextUsage) setContextUsage(d.contextUsage);
      if (d.treeFormat === "summary" && d.snapshotRevision) {
        // A snapshot must describe the exact retained window. A freshness keep or a
        // shared-prefix merge can contain more rows than the fresh server tail, so the
        // persisted row pair and cursor pair below must travel together.
        setSessionViewSnapshot({
          sessionId: sid,
          revision: d.snapshotRevision,
          messages: persistedMessages,
          entryIds: persistedEntryIds,
          leafId: d.leafId,
          ...persistedHistoryFlags,
          summaryTree: d.tree,
          thinkingLevel: d.context.thinkingLevel,
          model: d.context.model,
          stats: d.stats,
          totalActiveMs: d.totalActiveMs,
          taskPlan: d.taskPlan ?? null,
          loadedEntryIds: persistedEntryIds,
        });
      }
      if (d.wrapperRebuilt) {
        eventConnectionRef.current?.close();
        eventConnectionRef.current?.maintain(sid);
      }
      if (!includeState && d.context.thinkingLevel && d.context.thinkingLevel !== "off") {
        setLiveThinkingLevel(asConcreteThinkingLevel(d.context.thinkingLevel));
      }

      messagesLoaded = true;
      if (loadingOwnerRef.current === sid) {
        // Rows landed for the conversation that owns the flag, so the flag is over -
        // whoever carried them. The open read is not the only path that fills the list:
        // the `connected` resnapshot of a reconnect, the `stream_gap` repair and the
        // reconcile net all apply full windows for the current session, and a spinner
        // that outlives the rows it describes is a spinner no one can dismiss.
        setLoading(false);
        loadingOwnerRef.current = null;
      }
      if (!includeState) return null;

      try {
        let agentState: { running: boolean; state?: AgentStateResponse };
        if (stateRequest) {
          const result = await stateRequest;
          if ("error" in result) throw result.error;
          agentState = result.value;
        } else {
          // Forced reads wait until the session route has finished any wrapper rebuild.
          const stateRes = await fetchWithRetry(`/api/sessions/${encodeURIComponent(sid)}/state`, { shouldRetry: isCurrent });
          if (!stateRes.ok) throw new Error(`HTTP ${stateRes.status}`);
          agentState = await readJsonWithDeadline<{ running: boolean; state?: AgentStateResponse }>(stateRes, PANEL_READ_TIMEOUT_MS);
        }
        if (!isCurrent()) return null;

        const liveState = agentState.state;
        syncLiveModel(liveState);
        if (liveState) {
          if (liveState.contextUsage !== undefined) setContextUsage(liveState.contextUsage ?? null);
          if (liveState.systemPrompt !== undefined) setSystemPrompt(liveState.systemPrompt ?? null);
          if (liveState.extensionStatuses !== undefined) setExtensionStatuses(liveState.extensionStatuses ?? []);
          syncExtensionWidgetState(liveState);
          if (liveState.queuedMessages !== undefined) updateQueuedMessages(previous => mergeQueuedMessages(previous, liveState.queuedMessages));
        } else if (!agentState.running) {
          updateQueuedMessages({ steering: [], followUp: [] });
        }
        if (agentState.running && liveState?.isStreaming) {
          seedStreamingSnapshot(liveState.streamingMessage);
        }
        return agentState;
      } catch (e) {
        console.error("Failed to load agent state:", e);
        return null;
      }
    } catch (e) {
      // A failed refresh of a conversation already on screen is a hiccup, not a lost chat. The
      // takeover screen (message list, composer and scroll all leaving the DOM) belongs to the
      // load that has nothing to show; a background caller - `agent_end`, the settlement loops -
      // used to replace a full, complete transcript with `Error: the runtime did not answer the
      // session read` plus Retry, which is the worst possible reading of a run that finished
      // fine. Say it as a notice and keep the rows.
      if (isCurrent()) {
        const message = e instanceof Error ? e.message : String(e);
        if (showLoading && messagesRef.current.length === 0) setError(message);
        else addNoticeRef.current({ id: "session-refresh-failed", type: "error", durationMs: 6_000, message });
      }
      return "error";
    } finally {
      // Every way out of a read for the conversation that owns the flag ends the flag -
      // the open read's failure, a 404, a deadline, and a reconnect resnapshot that
      // outlived the read it abandoned and then failed itself. The old guard cleared
      // only for a caller that passed showLoading, and that caller is the one whose
      // ticket the background read stole, so on a phone the switch's spinner had no
      // owner left to clear it: "Loading session..." over an empty list, forever.
      // One exception: a peer read of the same conversation still in flight is newer
      // than this settle, and the reader's content belongs to it - it owns the release.
      const peerInFlight = loadFlightsRef.current.has(flightKey === sid ? `force:${sid}` : sid);
      if (!messagesLoaded && isCurrent() && !peerInFlight && loadingOwnerRef.current === sid) {
        setLoading(false);
        loadingOwnerRef.current = null;
      }
    }
    })();
    if (!options?.force) loadFlightsRef.current.set(flightKey, flight);
    flight.finally(() => {
      if (loadFlightsRef.current.get(flightKey) === flight) loadFlightsRef.current.delete(flightKey);
    });
    return await flight;
  }, [cachedHistoryFlags, chatWorkspace, composerDraftKey, opts.chatInputRef, resetLiveEntryIds, seedStreamingSnapshot, setToolPresetState, syncExtensionWidgetState, syncLiveModel]);

  // A run's end makes every read already out stale: its snapshot lacks the run's
  // last messages and its state still shows the run (#2070's race). Taking a ticket
  // retires the older reads — `loadSession`'s isCurrent() refuses them when they
  // return — and letting this session's flights go means the end's own read starts
  // fresh instead of joining one that predated the run's end.
  const invalidateSessionReads = (sid: string) => {
    invalidatedReadTicketRef.current = sessionLoadSequenceRef.current.take();
    loadFlightsRef.current.delete(sid);
    loadFlightsRef.current.delete(`force:${sid}`);
  };

  const loadContext = useCallback(async (sid: string, leafId: string | null, before?: string | null, options?: { tail?: number; signal?: AbortSignal; after?: string | null; onLanded?: (rows: number, pageBytes: number) => void }) => {
    // Two staleness counters, because these are two unrelated reads wearing one name.
    //
    // A page (`before` set) *prepends* older rows; a read without it *replaces* the window (a
    // leaf switch, a view refresh). They shared one counter, so an unrelated replacement read
    // made an in-flight page stale and threw its rows away — and a discarded page changes no
    // state, so the row that asked for it never re-armed: the reader's scroll-up met silence.
    const after = options?.after ?? null;
    const isPage = Boolean(before || after);
    const requestId = isPage ? ++contextPageIdRef.current : ++contextLoadIdRef.current;
    const sessionGeneration = sessionGenerationRef.current;
    const isCurrent = () => (
      sessionIdRef.current === sid
      && sessionGenerationRef.current === sessionGeneration
      && (isPage ? contextPageIdRef.current : contextLoadIdRef.current) === requestId
      && (!isPage || activeLeafIdRef.current === leafId)
      && !options?.signal?.aborted
    );
    try {
      const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1", wholeTurns: "1" });
      if (leafId) params.set("leafId", leafId);
      // Page upward: ask the server for the `tail` ancestors preceding `before`,
      // then prepend them. Omitting `before` fetches the most-recent `tail`.
      if (before) params.set("before", before);
      if (after) params.set("after", after);
      if (options?.tail) params.set("tail", String(options.tail));
      const url = `/api/sessions/${encodeURIComponent(sid)}/context?${params}`;
      // Bounded, headers *and* body, like every read that drives a visible loading state.
      //
      // This was a bare `fetch`. The page owns the chat's paging right, and the release lived in
      // the settlement of this request: a read queued behind the conversation's long-lived SSE
      // streams over HTTP/1.1's handful of connections never settles, so the "Load earlier
      // messages" row froze on "loading…" and every later ask — a scroll, a re-check, the
      // reader's click — returned from a busy check for the rest of the open conversation. The
      // only reset lived in the session-switch block, which is exactly what made switching away
      // and back "fix" it.
      const res = await fetchWithRetry(url, {
        timeoutMs: PANEL_READ_TIMEOUT_MS,
        retryTimeoutMs: PANEL_READ_TIMEOUT_MS,
        signal: options?.signal,
        shouldRetry: isCurrent,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await readJsonWithDeadline<{
        context: SessionData["context"];
        page: { sessionId: string; leafId: string | null; before: string | null; after: string | null; cursor: string | null; nextCursor: string | null; hasMore: boolean; hasLater: boolean; cursorFound: boolean; branchToken: string };
      }>(res, PANEL_READ_TIMEOUT_MS, { signal: options?.signal });
      // The response cursor and branch identity are authoritative. Refuse a page that belongs
      // to another session/leaf or whose metadata disagrees with the actual context.
      if (
        d.page?.sessionId !== sid
        || d.page.before !== (before ?? null)
        || d.page.after !== (after ?? null)
        || (leafId !== null && d.page.leafId !== leafId)
        || d.page.cursor !== (d.context.oldestEntryId ?? null)
        || d.page.nextCursor !== (d.context.newestEntryId ?? null)
        || d.page.hasMore !== (d.context.hasMore === true)
        || d.page.hasLater !== (d.context.hasLater === true)
        || (d.page.cursorFound !== true)
        || d.context.messages.length !== (d.context.entryIds?.length ?? 0)
        || (d.context.hasMore && !d.context.oldestEntryId)
        || (d.context.hasLater && !d.context.newestEntryId)
        || (typeof before === "string" && d.context.oldestEntryId === before)
        || (typeof after === "string" && d.context.newestEntryId === after && (d.context.hasLater || d.context.messages.length > 0))
        || !d.page.branchToken
        || d.page.branchToken !== d.context.branchToken
        || d.page.branchToken !== (d.page.leafId ?? "empty")
        || (isPage && historyBranchTokenRef.current !== null && d.page.branchToken !== historyBranchTokenRef.current)
      ) {
        throw new Error("The session history response did not match the requested page.");
      }
      if (!sessionHookMountedRef.current) return false;
      if (!isCurrent()) {
        if (isPage) historyWindowDirectionRef.current = "newer";
        return false;
      }
      // The server resolves a null leaf to the active branch. Keep its opaque branch token
      // independently of the UI leaf selector (null means "follow the active leaf"). A changed
      // token means this is a different branch snapshot, so an empty answer must not preserve rows
      // from the branch the reader has just left.
      const branchChanged = !isPage
        && messagesRef.current.length > 0
        && d.page.branchToken !== historyBranchTokenRef.current;
      if (!isPage) historyBranchTokenRef.current = d.page.branchToken;
      // A "before" request prepends history; it is not a new tail message.
      // Keep the message-length layout effect from pulling the reader back to
      // the bottom before the browser delivers its pending scroll event.
      if (before) isNearBottomRef.current = false;
      else if (after) isNearBottomRef.current = true;
      if (before) historyWindowDirectionRef.current = "older";
      else if (after) historyWindowDirectionRef.current = "newer";
      // A replacement read (no `before`) that carries **no rows** is not the file's word about a
      // session that has them, and it must not be written as if it were. Measured: the runtime's
      // context view answered a live 1,200-entry session with
      // `{ messages: [], oldestEntryId: null, hasMore: false }` (its `leafId: null` asked for the
      // leaf of nothing), and this call replaced the window with nothing, set the paging cursor
      // to null and claimed there was no older history — the conversation blanked, the
      // "Load earlier messages" row disappeared for the rest of the visit, and 204 real rows sat
      // behind the top of the screen. An empty answer writes nothing here: the window, the cursor
      // and the older-exists claim keep what the reader had, and the settle is answered as no
      // progress (`false`), which is what re-arms the reader's next ask (a settle is an arm,
      // `olderSettleSeq` in components/ChatWindow.tsx).
      if (!before && !after && d.context.messages.length === 0 && messagesRef.current.length > 0 && !branchChanged) {
        return false;
      }

      // A live stream can append an entry while a forward page is in flight. Drop rows
      // already present in the retained window before merging so the same entry cannot be
      // rendered twice when the page response crosses the stream update.
      const pageContext: SessionData["context"] = isPage
        ? {
          ...d.context,
          ...deduplicateHistoryPageRows(
            d.context.messages,
            d.context.entryIds ?? [],
            pendingEntryIdsRef.current.length > 0
              ? [...entryIdsRef.current, ...pendingEntryIdsRef.current]
              : entryIdsRef.current,
          ),
        }
        : d.context;
      if (isPage && pageContext.messages.length === 0) {
        // A bounded page can consist entirely of hidden tool/meta entries. Its visible row
        // arrays are empty, but the raw branch cursor still moved. Advance that cursor so the
        // next request walks past the hidden span instead of asking the same page forever.
        historyWindowDirectionRef.current = "newer";
        if (before) {
          const nextCursor = d.context.oldestEntryId ?? null;
          if (d.context.hasMore) {
            if (!nextCursor || nextCursor === before) {
              throw new Error("The older history page did not advance its cursor.");
            }
            dispatchHistoryRows({
              type: "page", direction: "older", messages: [], entryIds: [],
              olderCursor: nextCursor, hasOlder: true, branchToken: d.page.branchToken,
            });
            setData((previous) => previous ? {
              ...previous,
              context: { ...previous.context, oldestEntryId: nextCursor, hasMore: true },
            } : previous);
            return pageContext;
          }
          dispatchHistoryRows({
            type: "page", direction: "older", messages: [], entryIds: [],
            olderCursor: null, hasOlder: false, branchToken: d.page.branchToken,
          });
          setData((previous) => previous ? {
            ...previous,
            context: { ...previous.context, oldestEntryId: null, hasMore: false },
          } : previous);
          return false;
        }
        if (after) {
          const nextCursor = d.context.newestEntryId ?? null;
          if (d.context.hasLater && nextCursor && nextCursor !== after) {
            // A deduplicated page may be empty because its visible rows already arrived on the
            // live stream. Those raw IDs still advance the visible boundary; a hidden-only page
            // has no IDs and therefore keeps the previous boundary.
            const nextBoundary = newestRetainedEntryId(d.context.entryIds ?? [])
              ?? newerBoundaryEntryIdRef.current;
            newerBoundaryEntryIdRef.current = nextBoundary;
            dispatchHistoryRows({
              type: "page", direction: "newer", messages: [], entryIds: [],
              newerCursor: nextCursor, hasNewer: true,
              newerBoundaryEntryId: nextBoundary,
              branchToken: d.page.branchToken,
            });
            setData((previous) => previous ? {
              ...previous,
              context: { ...previous.context, newestEntryId: nextCursor, hasLater: true },
            } : previous);
            return pageContext;
          }
          if (!d.context.hasLater) {
            newerBoundaryEntryIdRef.current = null;
            const retainedForwardCursor = newestRetainedEntryId(entryIdsRef.current);
            dispatchHistoryRows({
              type: "page", direction: "newer", messages: [], entryIds: [],
              newerCursor: retainedForwardCursor, hasNewer: false, branchToken: d.page.branchToken,
            });
            setData((previous) => previous ? {
              ...previous,
              context: { ...previous.context, newestEntryId: retainedForwardCursor, hasLater: false },
            } : previous);
            return false;
          }
          throw new Error("The forward history page did not advance its cursor.");
        }
        return false;
      }

      // A page that answers no rows leaves the cursor where it was: it proved nothing about where
      // the window's floor is, and a null cursor under the "older exists" claim is the dead row
      // `canRenderOlderSentinel` refuses to draw (`lib/history-page-control.ts:228`). The
      // eviction effect republishes the cursor from the retained window; this write keeps the same
      // rule as the settle it reports.
      // Commit the row pair and every cursor/availability field affected by this page in one
      // reducer transition. The opposite edge is deliberately omitted so a directional page
      // cannot overwrite the cursor for the other side of the retained window.
      const previousNewerBoundaryEntryId = newerBoundaryEntryIdRef.current;
      const nextNewerBoundaryEntryId = pageContext.hasLater
        ? newestRetainedEntryId(d.context.entryIds ?? []) ?? previousNewerBoundaryEntryId
        : null;
      if (after) {
        // Advance from the raw server page, not its deduplicated rows. Keep the previous boundary
        // separately for insertion: a hidden raw cursor may not exist in the visible row array.
        newerBoundaryEntryIdRef.current = nextNewerBoundaryEntryId;
      }
      const olderCursor = before
        ? pageContext.oldestEntryId
        : !after ? pageContext.oldestEntryId : undefined;
      const hasOlder = before
        ? hasEarlierAfterPrepend(messagesRef.current.length + pageContext.messages.length, pageContext.hasMore)
        : !after ? pageContext.hasMore : undefined;
      const newerCursor = after || !before
        ? pageContext.newestEntryId ?? newestRetainedEntryId(pageContext.entryIds ?? [])
        : undefined;
      const hasNewer = after || !before ? pageContext.hasLater === true : undefined;
      setData((prev) => {
        if (!prev || prev.sessionId !== sid) return prev;
        // The reducer performs the same branch check when React commits its action. Mirror it
        // here too: otherwise a branch switch between response validation and this functional
        // updater could reject the visible rows but still publish the stale page into SessionData.
        if (isPage && (
          pageContext.branchToken !== historyBranchTokenRef.current
          || activeLeafIdRef.current !== leafId
        )) return prev;
        // Reconcile again against the SessionData mirror at commit time. A live append can land
        // after the request's first dedupe (above) but before React applies this functional update;
        // using the callback's current entry IDs keeps the cache/freshness mirror aligned with
        // the reducer, which performs the same final dedupe against its own current state.
        const committedPage = deduplicateHistoryPageRows(
          pageContext.messages,
          pageContext.entryIds ?? [],
          prev.context.entryIds ?? [],
        );
        const context = before ? {
          ...prev.context,
          messages: [...committedPage.messages, ...prev.context.messages],
          entryIds: [...committedPage.entryIds, ...(prev.context.entryIds ?? [])],
          oldestEntryId: pageContext.oldestEntryId,
          hasMore: pageContext.hasMore,
        } : after ? {
          ...prev.context,
          ...insertNewerHistoryPageRows(
            d.context.messages,
            d.context.entryIds ?? [],
            prev.context.messages,
            prev.context.entryIds ?? [],
            after,
            previousNewerBoundaryEntryId,
          ),
          hasLater: pageContext.hasLater,
          newestEntryId: pageContext.newestEntryId ?? newestRetainedEntryId(pageContext.entryIds ?? []),
          branchToken: pageContext.branchToken,
        } : d.context;
        return { ...prev, context };
      });
      dispatchHistoryRows({
        type: "page",
        direction: before ? "older" : after ? "newer" : "replace",
        messages: pageContext.messages,
        entryIds: pageContext.entryIds ?? [],
        olderCursor,
        hasOlder,
        newerCursor,
        hasNewer,
        branchToken: d.page.branchToken,
        ...(after ? {
          afterEntryId: after,
          newerBoundaryEntryId: nextNewerBoundaryEntryId,
        } : {}),
      });
      // Direction-aware retention evicts from the opposite edge, keeping the rows the reader
      // just requested. The payload travels with the count so the byte budget can decide how
      // much of a large page is retained.
      if (before && pageContext.messages.length > 0) {
        const pageBytes = pageContext.messages.reduce((sum, message) => sum + estimatePayloadBytes.current(message), 0);
        options?.onLanded?.(pageContext.messages.length, pageBytes);
      }
      if (!before && !after) resetLiveEntryIds();
      // The page came from this session's file, and it joined this session's rows: the
      // window's owner is unchanged, and naming it here keeps that a fact rather than an
      // assumption (the same value is a React no-op).
      setHistorySessionId(sid);
      return pageContext;
    } catch (e) {
      if (isCurrent()) {
        if (isPage) historyWindowDirectionRef.current = "newer";
        console.error("Failed to load context:", e);
      }
    }
  }, [resetLiveEntryIds]);

  const loadNewerMessages = useCallback(async (options?: { tail?: number; signal?: AbortSignal; onLanded?: (rows: number, pageBytes: number) => void }) => {
    const sid = sessionIdRef.current;
    const cursor = historyAfterCursorRef.current ?? newestRetainedEntryId(entryIdsRef.current);
    if (!sid || !cursor || !hasLaterMessagesRef.current) return false;
    return loadContext(sid, activeLeafIdRef.current, null, { ...options, after: cursor });
  }, [loadContext]);

  const loadTools = useCallback(async (sid: string) => {
    const requestId = ++toolsLoadIdRef.current;
    const isCurrent = () => (
      sessionIdRef.current === sid
      && toolsLoadIdRef.current === requestId
    );
    try {
      const tools = await sendAgentCommand<ToolEntry[]>(sid, { type: "get_tools" });
      if (!tools || !isCurrent() || !sessionHookMountedRef.current) return null;
      setToolPresetState(chatWorkspace
        ? "none"
        : sessionToolsPinnedRef.current
          ? getPresetFromTools(tools)
          : CONFIGURED_TOOL_PRESET);
      onSystemToolsChange?.(tools);
      return tools;
    } catch (e) {
      // Two of the three ways this fails are states the reader is told about elsewhere. A
      // request the page navigated out from under, and a request that never reached a server
      // that is down or restarting, reject with the engines' transport failure (`TypeError:
      // Load failed` in WebKit) — the reconnect banner and the runtime-outage notice are where
      // those are read, and the tool preset simply stays as the session loaded it. A stale
      // load (the reader switched away) has no one left to report to. A server refusal —
      // `AgentCommandError` with a status — keeps its line: that is the log this is for.
      if (isCurrent() && !isTransportFailure(e)) console.error("Failed to load tools:", e);
      return null;
    }
  }, [chatWorkspace, onSystemToolsChange, setToolPresetState]);

  const promoteNewSession = useCallback((
    // The minted conversation's id, traveling with the request that minted it. NEVER
    // read `sessionIdRef.current` here: a send whose mint outlived a session switch
    // would promote the session the reader switched TO — rekeying the new-session draft
    // onto that other conversation, aliasing its draft key, and painting a run state
    // over its composer (the prompt reappearing in the other session's composer).
    sid: string,
    messageCount = 0,
    firstMessage = "(no messages)",
  ) => {
    if (!isNew || !newSessionCwd || !sid || newSessionPromotedRef.current) return;
    newSessionPromotedRef.current = true;
    const provisionalDraftKey = newSessionDraftKey;
    if (!provisionalDraftKey) return;
    promotedIdentityRef.current = { from: provisionalDraftKey, to: sid };
    if (provisionalDraftKey !== sid) {
      draftKeyAliasesRef.current.set(provisionalDraftKey, sid);
      const input = opts.chatInputRef?.current;
      if (input) input.rekeyDraft(provisionalDraftKey, sid);
      else rekeyDraft(provisionalDraftKey, sid);
    }
    onSessionCreated?.({
      id: sid,
      path: "",
      cwd: newSessionCwd,
      name: undefined,
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
      messageCount,
      firstMessage: attachmentAwareTitle(firstMessage),
      transient: true,
      workspaceKind: chatWorkspace ? "chat" : "project",
    }, provisionalDraftKey);
  }, [chatWorkspace, isNew, newSessionCwd, newSessionDraftKey, onSessionCreated, opts.chatInputRef]);

  const addNotice = useCallback((notice: { id?: string; message: string; type?: NoticeType; durationMs?: number }) => {
    const message = notice.message.trim();
    if (!message) return;
    dispatchNotice({
      type: "add",
      notice: {
        id: notice.id ?? createNoticeId(),
        message,
        type: notice.type ?? "info",
        ...(notice.durationMs !== undefined ? { durationMs: notice.durationMs } : {}),
      },
    });
  }, []);
  addNoticeRef.current = addNotice;

  // Send the Stop for a running session. The UI is already in the stopping state (the
  // click set it); the answer decides what the press does next: an accepted Stop is
  // answered `true` and handleAbort settles the page's view of the run at once (a run
  // that ignores the abort signal emits no settle frames, and waiting for one left the
  // disc breathing), and a refused Stop clears the acknowledgement at once and says so,
  // because the run is live and the reader must know the button did not take.
  const requestSessionStop = useCallback(async (sid: string, clientRunId?: string): Promise<boolean> => {
    try {
      // Stop is the one command whose answer depends on a run that may be stuck: a run in
      // `waiting_model` with the stall abort disabled unwinds when the provider answers, which
      // can be minutes or never. Asked without a deadline, the request sits in the browser's
      // small connection pool until the page goes away, where the browser cancels it and WebKit
      // rejects with `Canceled` - the dev overlay's `Runtime Canceled`, and one of the six
      // connections held for the whole stall. The deadline gives the connection back and says
      // what is true: the app asked, and the run has not answered.
      const response = await fetchWithDeadline(
        `/api/agent/${encodeURIComponent(sid)}`,
        STOP_REQUEST_TIMEOUT_MS,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "abort", ...(clientRunId ? { clientRunId } : {}) }),
          // The page's open event streams own the browser's six connections per origin; the
          // Stop is the one request that must not sit behind them. Engines that know fetch
          // priority order this first; the rest ignore the field.
          priority: "high",
        } as RequestInit,
        { message: t("chat.stopStalled") },
      );
      const body = (await response.json().catch(() => ({}) as unknown)) as { error?: string };
      if (!response.ok || body.error) throw new Error(body.error ?? `HTTP ${response.status}`);
      return true;
    } catch (e) {
      console.error("Failed to abort:", e);
      stoppingRef.current = false;
      setStopping(false);
      addNotice({
        type: "warning",
        message: isRequestTimeout(e) ? t("chat.stopStalled") : t("chat.stopFailed"),
      });
      return false;
    }
  }, [addNotice, t]);

  const ensureNewSession = useCallback(async () => {
    if (sessionIdRef.current) return sessionIdRef.current;
    if (!isNew || !newSessionCwd) return sessionIdRef.current;
    if (ensuringNewSessionRef.current) return ensuringNewSessionRef.current;

    const promise = (async () => {
      // Pin the exact model the composer displays, including the API-resolved default.
      // The model-list runtime and a session's runtime can see deferred extension providers
      // at different times; letting each independently resolve settings can start on a model
      // other than the one shown in the selector. The server still validates/resolves this
      // choice against its live and deferred model catalogs.
      const selectedModelOverride = newSessionModelOverrideRef.current;
      const selectedModel = selectedModelOverride ?? newSessionDefaultModel;
      const selectedThinkingLevel = thinkingLevelOverrideRef.current;
      if (selectedModel) setPendingModel(selectedModel);
      // Undefined means the user never overrode the loadout: omit the field entirely
      // so pi resolves settings.json defaultTools instead of being pinned to ours (#700).
      const toolNames = chatWorkspace ? [] : getToolNamesForPreset(toolPreset);
      sessionToolsPinnedRef.current = chatWorkspace || toolNames !== undefined;
      // The new-session page's dot is an in-memory choice for a conversation with no id, so it
      // travels with the request that mints the id: `/api/agent/new` writes the supervision
      // record with it, and the conversation is supervised (or not) from its first run. Only
      // "off" is sent -- on is the absence of a record in memory exactly as on the server.
      const supervisor = readNewSessionSupervisor();
      const res = await fetch("/api/agent/new", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd: newSessionCwd,
          type: "ensure_session",
          ...(supervisor ? {} : { supervisor: false }),
          ...(toolNames !== undefined ? { toolNames } : {}),
          ...(selectedModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : {}),
          ...(selectedThinkingLevel
            ? { thinkingLevel: selectedThinkingLevel }
            : {}),
        }),
      });
      // The body names the failure. Throwing `HTTP 500` hid the sentence the route answered -
      // "the runtime token is missing or wrong", "The Pi SDK runtime is not running. Start it with
      // `npm run dev`" - and the reader saw a status code where there was an instruction.
      if (!res.ok) {
        const failure = await res.json().catch(() => null) as { error?: unknown; message?: unknown } | null;
        const reason = typeof failure?.error === "string"
          ? failure.error
          : typeof failure?.message === "string" ? failure.message : null;
        throw new Error(reason ?? `HTTP ${String(res.status)}`);
      }
      const result = await res.json() as {
        sessionId: string;
        model?: SelectedModel | null;
        thinkingLevel?: ThinkingLevelOption;
      };
      const realId = result.sessionId;
      // The reader can leave the new-session page while this mint is in flight (the
      // creation is a server call; a sidebar click lands during it). `sessionIdRef`
      // names the conversation this hook renders: claiming the freshly minted id for
      // a page the reader left re-arms every `sessionIdRef.current === sid` guard for
      // the departed send, and the new session's event stream, run state and history
      // address land in the conversation the reader switched to — the new session's
      // chat displayed under the other session's title. Only a page that still shows
      // the new-session screen (no session prop) takes the id.
      const pageLeftForOtherSession = sessionPropIdRef.current !== null;
      if (!pageLeftForOtherSession) {
        sessionIdRef.current = realId;
        // The rows this tab appended live in the file the server just named: from here
        // their thinking cards have an address to ask.
        setHistorySessionId(realId);
      }
      // A Stop clicked while this id was being minted: the run this page is about to
      // start is already on its way to being stopped.
      if (pendingStopBeforeIdRef.current) {
        pendingStopBeforeIdRef.current = false;
        void requestSessionStop(realId, promptClientRequestIdRef.current ?? undefined);
      }
      if (
        !pageLeftForOtherSession
        && result.model
        && newSessionModelOverrideRef.current === selectedModelOverride
      ) {
        setPendingModel(result.model);
        if (!selectedModelOverride) setNewSessionDefaultModel(result.model);
      }
      if (
        !pageLeftForOtherSession
        && result.thinkingLevel
        && thinkingLevelOverrideRef.current === selectedThinkingLevel
      ) {
        setLiveThinkingLevel(asConcreteThinkingLevel(result.thinkingLevel));
        if (!selectedThinkingLevel) {
          setDefaultThinkingLevel(asConcreteThinkingLevel(result.thinkingLevel));
        }
      }
      return realId;
    })();

    ensuringNewSessionRef.current = promise;
    try {
      return await promise;
    } catch (error) {
      // A Stop queued before the id existed is only meaningful for this mint attempt.
      // If creation fails, do not carry that stale Stop into a later retry.
      pendingStopBeforeIdRef.current = false;
      throw error;
    } finally {
      ensuringNewSessionRef.current = null;
    }
  }, [chatWorkspace, isNew, newSessionCwd, newSessionDefaultModel, requestSessionStop, setDefaultThinkingLevel, toolPreset]);

  // Opening the System or Tools panel may initialize an otherwise dormant
  // session. This is deliberately a non-prompt command: it creates no message
  // or model run, but lets users inspect the exact prompt before sending one.
  const loadSystemInfo = useCallback(async () => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid) return;

    const [state] = await Promise.all([
      sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" }),
      loadTools(sid),
    ]);
    if (!sessionHookMountedRef.current || sessionIdRef.current !== sid) return;
    syncLiveModel(state);
    setSystemPrompt(state.systemPrompt ?? "");
  }, [ensureNewSession, loadTools, syncLiveModel]);

  const loadSystemInfoFor = useCallback(async (kind: "system" | "tools" | "mcp") => {
    await loadSystemInfo();
    void kind;
    return undefined;
  }, [loadSystemInfo]);

  const replaceSlashCommands = useCallback((commands: SlashCommandInfo[]) => {
    slashCommandsRef.current = commands;
    setSlashCommands(commands);
  }, []);

  // The session's tools changed (set_tools may have rebuilt it as Chat only): forget the
  // list and the request under way, so the next reader asks the session as it is now.
  const clearSlashCommands = useCallback(() => {
    slashCommandsGenerationRef.current += 1;
    slashCommandsLoadRef.current = null;
    replaceSlashCommands([]);
  }, [replaceSlashCommands]);

  // Null when get_commands failed, which an empty list (a Chat-only session's) must not be mistaken for.
  const requestSlashCommands = useCallback((): Promise<SlashCommandInfo[] | null> => {
    const generation = ++slashCommandsGenerationRef.current;
    const current = () => slashCommandsGenerationRef.current === generation;
    const load = (async () => {
      const sid = sessionIdRef.current ?? await ensureNewSession();
      if (!sid) {
        if (current()) replaceSlashCommands([]);
        return [] as SlashCommandInfo[];
      }
      setSlashCommandsLoading(true);
      try {
        const data = await sendAgentCommand<SlashCommandsResponse>(sid, { type: "get_commands" });
        const commands = data?.commands ?? [];
        if (current()) replaceSlashCommands(commands);
        return commands;
      } catch (e) {
        console.error("Failed to load slash commands:", e);
        if (current()) replaceSlashCommands([]);
        return null;
      } finally {
        // A newer request under way keeps the palette's "Loading" until it answers.
        if (current() || !slashCommandsLoadRef.current) setSlashCommandsLoading(false);
      }
    })();
    slashCommandsLoadRef.current = load;
    const settle = () => {
      if (slashCommandsLoadRef.current === load) slashCommandsLoadRef.current = null;
    };
    load.then(settle, settle);
    return load;
  }, [ensureNewSession, replaceSlashCommands]);

  const loadSlashCommands = useCallback(async () => (await requestSlashCommands()) ?? [], [requestSlashCommands]);

  // The list a composer command is decided by: the request under way (the palette starts
  // one as "/mcp" is typed, often still unanswered at Enter), else the list already
  // loaded, else a new request. Null when it cannot be read: guessing would either
  // swallow another extension's /mcp or send one Settings should have taken.
  const slashCommandsForCommand = useCallback(async (): Promise<SlashCommandInfo[] | null> => {
    const pending = slashCommandsLoadRef.current;
    const known = slashCommandsRef.current;
    if (!pending && known.length > 0) return known;
    const loaded = await (pending ?? requestSlashCommands()).catch(() => null);
    return loaded ?? (known.length > 0 ? known : null);
  }, [requestSlashCommands]);

  const cancelEventStreamGrace = useCallback(() => {
    eventStreamGraceGenerationRef.current += 1;
    eventStreamGraceActiveRef.current = false;
    if (eventStreamGraceTimerRef.current) {
      clearTimeout(eventStreamGraceTimerRef.current);
      eventStreamGraceTimerRef.current = null;
    }
  }, []);

  const closeEvents = useCallback(() => {
    eventConnectionRef.current?.close();
  }, []);

  const ensureEventsConnected = useCallback((sid: string) => (
    eventConnectionRef.current!.ensureConnected(sid)
  ), []);

  // The stream handshake for a send belongs to the conversation the prompt was composed
  // for, and a conversation switch tears that stream down (selection cleanup, release, the
  // reconnect churn): a waiter for the departed session can stay pending through the whole
  // readiness window. A send must not sit on it - the reader moved on - so the handshake
  // races this signal: 60ms after the page shows a different conversation the send stops
  // waiting, dispatches to its own conversation, and keeps its effects off the new page.
  const conversationSwitchSignal = useCallback((sid: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const promise = new Promise<"switched">((done) => {
      const tick = () => {
        const prop = sessionPropIdRef.current;
        if (prop !== null && prop !== sid) {
          done("switched");
          return;
        }
        timer = setTimeout(tick, 60);
      };
      timer = setTimeout(tick, 60);
    });
    return { promise, stop: () => clearTimeout(timer) };
  }, []);

  const maintainEventsConnected = useCallback((sid: string) => {
    eventConnectionRef.current!.maintain(sid);
  }, []);

  // Keep the selected session warm even while its agent is idle. The SSE lease
  // is renewed separately below and expires if the browser disappears.
  useEffect(() => {
    const sid = session?.id;
    if (!sid) return;
    // React Strict Mode re-runs every effect after a simulated unmount, in
    // declaration order. The mount-only effect below flips this ref to false
    // in its cleanup and only restores it when it re-runs *after* this one,
    // so without re-asserting it here shouldMaintain() refuses the connection
    // and the selected session never opens its event stream.
    sessionHookMountedRef.current = true;
    maintainEventsConnected(sid);
    return () => {
      if (sessionIdRef.current === sid) eventConnectionRef.current?.close("selection-cleanup");
    };
  }, [maintainEventsConnected, session?.id]);

  useEffect(() => {
    const sid = session?.id;
    if (!sid) return;
    let disposed = false;
    let renewing = false;

    const renewLease = async () => {
      if (disposed || renewing) return;
      renewing = true;
      try {
        const response = await fetch(`/api/agent/${encodeURIComponent(sid)}/lease`, {
          method: "POST",
          cache: "no-store",
          // A renewal queued behind a starved connection pool never answers;
          // without a deadline the `renewing` latch above stays set for the
          // life of the session and the lease never renews again — the page
          // looks fine while every server-side keep-alive has silently stopped.
          signal: AbortSignal.timeout(SESSION_LEASE_TIMEOUT_MS),
          // The page's own memory numbers ride on the renewal it already sends
          // (lib/client-memory.ts): the server meters the heap, the page meters
          // its DOM and loaded window. A body the server does not understand
          // leaves the renewal exactly as it was.
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            memory: sampleClientMemory({
              messages: messagesRef.current.length,
              queuedPrompts: queuedMessagesRef.current.steering.length + queuedMessagesRef.current.followUp.length,
            }),
          }),
        });
        if (!response.ok || disposed) return;
        // Drain the reply without judging it. The route answers the session's
        // liveness flags (a run, an unanswered dialog, a subagent left to
        // finish) and the one-countdown design (#1445) stopped sending a lease
        // count: the stream's own liveness is watched by the heartbeat /
        // stale detector in `lib/agent-event-connection.ts`, not by the
        // renewal. The old `renewed === 0` reconnect branch was inert against
        // this route and is gone.
      } catch {
        // Retry on the next interval; the SSE connection remains the primary path.
      } finally {
        renewing = false;
      }
    };

    const interval = setInterval(() => void renewLease(), SESSION_LEASE_RENEW_INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void renewLease();
        // Mobile browsers can drop a stream without a pagehide/pageshow cycle.
        // maintain() is idempotent for a healthy connection, so this repairs only
        // a missing or stale connection rather than replacing a live one.
        maintainEventsConnected(sid);
      }
    };
    // A restore from the back/forward cache (the phone's ordinary return to a
    // page left open) comes back with its sockets torn down: the event stream
    // is dead and the lease is stale, and `visibilitychange` alone does not
    // reliably re-arm either on every engine. Re-renew and re-maintain here;
    // both are no-ops against a live connection, so a plain load costs nothing.
    const onPageShow = () => {
      void renewLease();
      maintainEventsConnected(sid);
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      disposed = true;
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onPageShow);
      // The page is leaving this session — to another one, to a closed tab, to a
      // closed side chat. Every renewal restarted the server's idle countdown, so
      // the server learns about the leaving here and releases the transcript in
      // seconds (POST /api/agent/[id]/release) instead of an idle timeout.
      // `keepalive` so a tab that closes still delivers it; best effort, and the
      // idle timeout is the backstop when the browser drops the request.
      void fetch(`/api/agent/${encodeURIComponent(sid)}/release`, {
        method: "POST",
        cache: "no-store",
        keepalive: true,
      }).catch(() => {});
    };
  }, [closeEvents, maintainEventsConnected, session?.id]);

  const respondToExtensionUi = useCallback(async (
    request: ExtensionUiDialogRequest,
    response: { value: string } | { confirmed: boolean } | { cancelled: true },
  ) => {
    const sid = sessionIdRef.current;
    setExtensionDialogs((queue) => removeExtensionUiRequest(queue, request.id));
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_response",
        id: request.id,
        ...response,
      });
    } catch (e) {
      console.error("Failed to send extension UI response:", e);
    }
  }, []);

  const sendExtensionCustomInput = useCallback(async (request: ExtensionUiCustomRequest, data: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_input",
        id: request.id,
        data,
      });
    } catch (e) {
      console.error("Failed to send extension custom UI input:", e);
    }
  }, []);

  const handleEditContent = useCallback((message: UserMessage, entryId: string) => {
    if (!session?.id) return;
    // The prompt's row opens its own composer, so the conversation's composer is never touched
    // and never has to be "restorable": a draft in the bottom box is no reason to refuse an
    // edit. The row's box prefills itself from this message (components/ChatWindow.tsx).
    // The click is a pure editing gesture and never stops anything, on any prompt and at any
    // moment: the chat offers "Edit from here" while a run is waiting for the model, streaming, in
    // a shell command, on the newest prompt and on an older one (components/ChatWindow.tsx). The
    // run keeps running, and pi's `navigate_tree` needs an idle session, so a send made while the
    // run is live is refused and the rewritten text lands back in the row's box (handleSend's
    // running guard) — the run never decides whether the rewrite can be written.
    setEdit(entryId);
  }, [session?.id, setEdit]);

  const { branchSummarySessionIdRef, branchSummaryPending, summarizeAndNavigate, handleAbortBranchSummary } = useBranchSummary({
    sessionId: session?.id ?? null, sessionIdRef, loadSession, addNotice, t,
  });

  const handleExtensionUiRequest = useCallback((request: ExtensionUiRequest) => {
    if (isBlockingExtensionUiRequest(request)) onAttentionNeeded?.(request);

    switch (request.method) {
      case "select":
      case "confirm":
      case "input":
      case "editor":
        setExtensionDialogs((queue) => enqueueExtensionUiRequest(queue, request));
        break;
      case "notify": {
        addNotice({
          id: request.id,
          message: request.message,
          type: request.notifyType ?? "info",
        });
        break;
      }
      case "setStatus":
        setExtensionStatuses((prev) => {
          // An answer the list cannot use changes nothing. An extension that republishes the
          // same status (the task card's beat, a widget tick) must not buy a render per frame:
          // a new array on every repeat is React's "Maximum update depth exceeded" at one
          // cycle per event — the same rule `file-tab-state.ts` pins for the tab reducers.
          const existing = prev.find((item) => item.key === request.statusKey);
          if (request.statusText === undefined) {
            return existing ? prev.filter((item) => item.key !== request.statusKey) : prev;
          }
          if (existing?.text === request.statusText) return prev;
          const rest = prev.filter((item) => item.key !== request.statusKey);
          return [...rest, { key: request.statusKey, text: request.statusText }];
        });
        break;
      case "setWidget": {
        // The stamp decides over arrival order: a replayed frame at or below the newest
        // generation this page applied carries the widget's past, and painting it back over
        // the live frame is the lost update. A frame with no stamp (pre-stamp server) applies.
        if (request.widgetGeneration !== undefined) {
          const applied = widgetStampsRef.current.get(request.widgetKey);
          if (applied !== undefined && request.widgetGeneration <= applied) break;
          widgetStampsRef.current.set(request.widgetKey, request.widgetGeneration);
        }
        const previous = extensionWidgetsRef.current;
        const next = updateExtensionWidgets(
          previous,
          request.widgetKey,
          request.widgetLines,
          request.widgetPlacement,
        );
        // Do not schedule React state at all for a repeated, value-identical widget event.
        if (next !== previous) {
          extensionWidgetsRef.current = next;
          setExtensionWidgets(next);
        }
        break;
      }
      case "setTitle":
        if (request.title) document.title = request.title;
        break;
      case "set_editor_text":
        opts.chatInputRef?.current?.insertText(request.text);
        break;
      case "custom":
        setExtensionCustomUis((queue) => request.closed
          ? removeExtensionUiRequest(queue, request.id)
          : upsertExtensionUiRequest(queue, request));
        break;
    }
  }, [addNotice, onAttentionNeeded, opts.chatInputRef]);

  const settleUiStage = useCallback(() => {
    const wasRunning = agentRunningRef.current;
    agentRunningRef.current = false;
    setAgentRunning(false);
    // The run is over: the Stop it answers has been honoured, so the disc's Stopping is
    // released here - the run's end, not the stop request's response, is the confirmation.
    stoppingRef.current = false;
    setStopping(false);
    setAgentPhase(null);
    setRetryInfo(null);
    setActiveToolResults(new Map());
    dispatch({ type: "end" });
    return wasRunning;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stable store dispatch (see above)
  }, []);

  // A run's wall clock, for the completion notification's start/end times. The start is
  // stamped when the prompt is sent (an extension-triggered run has no local submit) and
  // kept until the run settles, so the several agent_end/agent_settled paths agree.
  const runStartedAtRef = useRef<number | null>(null);
  const beginRunTiming = useCallback(() => {
    if (runStartedAtRef.current === null) runStartedAtRef.current = Date.now();
  }, []);
  const endRunTiming = useCallback((aborted: boolean): AgentEndInfo => {
    const startedAt = runStartedAtRef.current;
    runStartedAtRef.current = null;
    return startedAt === null ? { aborted } : { aborted, startedAt, endedAt: Date.now() };
  }, []);

  const notifyPromptStage = useCallback((runId: number, aborted = false) => {
    if (notifiedPromptRunIdRef.current === runId) return false;
    notifiedPromptRunIdRef.current = runId;
    onAgentEnd?.(endRunTiming(aborted));
    return true;
  }, [endRunTiming, onAgentEnd]);

  const scheduleEventStreamClose = useCallback((sid: string) => {
    if (sessionPropIdRef.current === sid) {
      cancelEventStreamGrace();
      return;
    }
    cancelEventStreamGrace();
    eventStreamGraceActiveRef.current = true;
    const generation = eventStreamGraceGenerationRef.current;

    const checkServerIdle = async () => {
      if (
        generation !== eventStreamGraceGenerationRef.current
        || sessionIdRef.current !== sid
        || !eventStreamGraceActiveRef.current
      ) return;

      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
        if (
          generation !== eventStreamGraceGenerationRef.current
          || sessionIdRef.current !== sid
          || !eventStreamGraceActiveRef.current
        ) return;

        const state = data.state;
        syncLiveModel(state);
        const promptActive = Boolean(data.running && state && (state.isStreaming || state.isPromptRunning));
        if (promptActive) {
          eventStreamGraceActiveRef.current = false;
          eventStreamGraceTimerRef.current = null;
          sdkAgentActiveRef.current = Boolean(state?.isStreaming);
          rpcPromptPendingRef.current = Boolean(state?.isPromptRunning);
          agentRunningRef.current = true;
          setAgentRunning(true);
          setAgentPhase(state?.isStreaming ? { kind: "waiting_model" } : { kind: "running_command" });
          return;
        }

        if (data.running && state?.isCompacting) {
          setIsCompacting(true);
          eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), PROMPT_SETTLE_POLL_MS);
          return;
        }

        eventStreamGraceActiveRef.current = false;
        eventStreamGraceTimerRef.current = null;
        closeEvents();
      } catch {
        // Keep the stream alive while state cannot be verified.
        if (
          generation !== eventStreamGraceGenerationRef.current
          || sessionIdRef.current !== sid
          || !eventStreamGraceActiveRef.current
        ) return;
        eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), PROMPT_SETTLE_POLL_MS);
      }
    };

    eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), EVENT_STREAM_IDLE_GRACE_MS);
  }, [cancelEventStreamGrace, closeEvents, syncLiveModel]);

  const finishPromptWithoutStream = useCallback(async (sid: string | null = sessionIdRef.current, runId = promptRunIdRef.current) => {
    // Bail out before loadSession too: a stale finish for a previous run
    // must not overwrite the messages of the run currently streaming.
    if (promptRunIdRef.current !== runId) return;
    try {
      if (sid) await loadSession(sid);
    } finally {
      if (promptRunIdRef.current !== runId) return;
      const promptWasPending = rpcPromptPendingRef.current;
      const agentWasActive = sdkAgentActiveRef.current;
      rpcPromptPendingRef.current = false;
      sdkAgentActiveRef.current = false;
      optimisticUserMessageKeyRef.current = null;
      optimisticPendingMessageRef.current = null;
      const wasRunning = settleUiStage();
      if (promptWasPending) {
        notifyPromptStage(runId);
      } else if (agentWasActive && wasRunning) {
        onAgentEnd?.(endRunTiming(false));
      }
      if (sid) scheduleEventStreamClose(sid);
    }
  }, [loadSession, notifyPromptStage, onAgentEnd, scheduleEventStreamClose, settleUiStage, endRunTiming]);

  /**
   * Settle this page's view of a run whose Stop the runtime accepted. The server applies
   * the abort signal synchronously and arms the wrapper's forced teardown
   * (lib/rpc-manager.ts `case "abort"`): the reader's stop-immediately is the signal, not
   * the unwind. A run held by a promise that ignores the signal - an extension handler, a
   * request that never returns (docs/agents/sessions.md) - emits no `agent_settled` /
   * `prompt_done` at all, and waiting for those frames left the composer's disc breathing
   * with every later Stop press swallowed by the in-flight guard. The end is told as
   * `aborted`, so no completion sound and no completion notice fire
   * (components/ChatWindow.tsx), and the unwinding run's late settle frames are refused
   * by the same `agentRunningRef` guards that refuse a dropped stream's stragglers.
   */
  const settleStoppedRun = useCallback((runId: number, sessionGeneration: number) => {
    const sid = sessionIdRef.current;
    if (!sid || promptRunIdRef.current !== runId || sessionGenerationRef.current !== sessionGeneration) return;
    const promptWasPending = rpcPromptPendingRef.current;
    const agentWasActive = sdkAgentActiveRef.current;
    rpcPromptPendingRef.current = false;
    sdkAgentActiveRef.current = false;
    optimisticUserMessageKeyRef.current = null;
    optimisticPendingMessageRef.current = null;
    setRunStall(null);
    setServerToolCallIds(NO_TOOL_CALL_IDS);
    setIsCompacting(false);
    const wasRunning = settleUiStage();
    if (promptWasPending) notifyPromptStage(runId, true);
    else if (agentWasActive && wasRunning) onAgentEnd?.(endRunTiming(true));
    setTimeout(() => {
      // The SDK appends the aborted run's final rows as it unwinds; one guarded read
      // lands them. A new run, a session switch, or a fresh page generation refuses it.
      if (
        sessionIdRef.current === sid
        && promptRunIdRef.current === runId
        && sessionGenerationRef.current === sessionGeneration
      ) {
        void Promise.resolve(loadSession(sid, false, false)).catch(() => { /* the streams own this */ });
      }
    }, STOPPED_RUN_RELOAD_MS);
  }, [endRunTiming, loadSession, notifyPromptStage, onAgentEnd, settleUiStage]);

  const waitForPromptSettlement = useCallback(async (sid: string, runId?: number) => {
    await delay(PROMPT_SETTLE_INITIAL_DELAY_MS);
    const startedAt = Date.now();

    while (agentRunningRef.current && Date.now() - startedAt < PROMPT_SETTLE_MAX_MS) {
      if (runId !== undefined && promptRunIdRef.current !== runId) return;
      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
        if (res.ok) {
          const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
          const state = data.state;
          syncLiveModel(state);
          if (!data.running || !state || (!state.isStreaming && !state.isPromptRunning)) {
            await finishPromptWithoutStream(sid, runId);
            return;
          }
        }
      } catch {
        // SSE remains the primary completion path.
      }
      await delay(PROMPT_SETTLE_POLL_MS);
    }
  }, [finishPromptWithoutStream, syncLiveModel]);

  // A stream that was live dropped and is connected again (#2070): events sent
  // while it was down are gone, and the server replays only what is still under
  // way. Recover from the durable session history and state once the connection
  // has stayed up briefly. Debouncing reconnect flaps avoids repeatedly reading
  // the same session while a proxy or network is cycling the stream.
  //
  // The final read still covers every event missed during the outage. The poll
  // carries the current run id, so a late idle answer cannot end the next prompt.
  const recoverAfterStreamResume = useCallback((sid: string) => {
    if (!sessionHookMountedRef.current || sessionIdRef.current !== sid) return;
    if (streamResumeRecoveryTimerRef.current !== null) {
      clearTimeout(streamResumeRecoveryTimerRef.current);
    }
    streamResumeRecoverySessionRef.current = sid;
    const runRecovery = () => {
      if (
        !sessionHookMountedRef.current
        || sessionIdRef.current !== sid
        || streamResumeRecoverySessionRef.current !== sid
      ) return;
      // Debounce reconnect flaps, then enforce a small per-session interval.
      // If another outage occurs during the cooldown, keep one trailing read
      // rather than dropping recovery for the events missed by that outage.
      const cooldownRemaining = STREAM_RESUME_RECOVERY_MIN_INTERVAL_MS
        - (Date.now() - lastStreamResumeRecoveryAtRef.current);
      if (lastStreamResumeRecoveryAtRef.current > 0 && cooldownRemaining > 0) {
        streamResumeRecoveryTimerRef.current = setTimeout(runRecovery, cooldownRemaining);
        return;
      }
      streamResumeRecoveryTimerRef.current = null;
      streamResumeRecoverySessionRef.current = null;
      lastStreamResumeRecoveryAtRef.current = Date.now();
      void loadSession(sid, false, true).then((agentState) => {
        if (!sessionHookMountedRef.current || sessionIdRef.current !== sid) return;
        // The flight map is Promise<unknown>, so the answer is cast, not narrowed.
        const state = agentState !== null && typeof agentState === "object"
          ? agentState as { running: boolean; state?: AgentStateResponse }
          : null;
        // A run that settled while the stream was down sent its end to nobody:
        // confirm with a fresh status read, then settle it as a missed end would.
        const live = Boolean(state?.running && (state.state?.isStreaming || state.state?.isPromptRunning));
        if (state && !live && agentRunningRef.current) void waitForPromptSettlement(sid, promptRunIdRef.current);
      });
    };
    streamResumeRecoveryTimerRef.current = setTimeout(runRecovery, STREAM_RESUME_RECOVERY_DEBOUNCE_MS);
  }, [loadSession, waitForPromptSettlement]);
  recoverAfterStreamResumeRef.current = recoverAfterStreamResume;

  const waitForBashSettlement = useCallback(async (sid: string) => {
    const recoveryId = bashRecoveryIdRef.current + 1;
    bashRecoveryIdRef.current = recoveryId;

    while (
      bashRunningRef.current
      && bashRecoveryIdRef.current === recoveryId
      && sessionIdRef.current === sid
    ) {
      await delay(BASH_STATE_RECONCILE_MS);
      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
        if (!res.ok) continue;
        const data = await res.json() as { state?: AgentStateResponse };
        syncLiveModel(data.state);
        if (data.state?.isBashRunning) continue;

        await loadSession(sid);
        if (bashRecoveryIdRef.current !== recoveryId || sessionIdRef.current !== sid) return;
        bashRunningRef.current = false;
        setBashRunning(false);
        setPendingBash(null);
        return;
      } catch {
        // Keep polling while the page is mounted; network recovery is transparent.
      }
    }
  }, [loadSession, syncLiveModel]);

  // Reconcile client streaming state with the server. When SSE events are
  // missed (network drop, mobile tab backgrounded, half-open connection),
  // agent_end never arrives and the UI stays in streaming state forever.
  // If the server reports idle while we still think it's running, finish
  // through the same settlement path used by non-streaming prompts.
  const reconcileAgentState = useCallback(async (sid: string) => {
    if (!agentRunningRef.current || sessionIdRef.current !== sid) return;
    const sessionGeneration = sessionGenerationRef.current;
    const runId = promptRunIdRef.current;
    try {
      const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
      if (!res.ok) {
        // A runtime failure answers with its name (503/504 + `runtime: true`), and the route
        // stamps the web process's connection state. `reconnecting` is a transport actively
        // re-probing: keep the rows, keep the running state, the next tick retries. `unavailable`
        // / `incompatible` is definitive - no runtime owns this session any more - and the old
        // `if (!res.ok) return` made this recovery net a no-op exactly then, leaving the composer
        // spinning "Running" forever for an agent that no longer exists.
        const body = await res.json().catch(() => null) as { runtime?: boolean; runtimeState?: string } | null;
        if (res.status === 503 && body?.runtime === true
          && (body.runtimeState === "unavailable" || body.runtimeState === "incompatible")) {
          if (
            sessionIdRef.current === sid
            && sessionGenerationRef.current === sessionGeneration
            && promptRunIdRef.current === runId
            && agentRunningRef.current
          ) {
            await finishPromptWithoutStream(sid, runId);
          }
        }
        return;
      }
      const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
      // A slow response can straddle a run boundary (previous run finished
      // and the user already started the next one while this request was in
      // flight) — everything in it is stale, drop it.
      if (
        sessionIdRef.current !== sid
        || sessionGenerationRef.current !== sessionGeneration
        || promptRunIdRef.current !== runId
      ) return;
      const state = data.state;
      syncLiveModel(state);
      // Usage advances between tool calls while the logical prompt is still busy.
      // Sync before the busy return so the ring and stats panel follow the run.
      if (state?.contextUsage !== undefined) setContextUsage(state.contextUsage ?? null);
      // Mirror compaction state unconditionally: a missed compaction_end
      // would otherwise leave the "Stop compaction" UI stuck. No state
      // (wrapper destroyed) means nothing is compacting.
      setIsCompacting(state?.isCompacting ?? false);
      syncRunStall(state);
      syncRunningToolCallIds(state);
      updateQueuedMessages(previous => mergeQueuedMessages(previous, state?.queuedMessages));
      const busy = data.running && state
        && (state.isStreaming || state.isPromptRunning || state.isCompacting);
      if (busy) {
        sdkAgentActiveRef.current = Boolean(state.isStreaming);
        rpcPromptPendingRef.current = Boolean(state.isPromptRunning);
        if (state.isStreaming) seedStreamingSnapshot(state.streamingMessage);
        return;
      }
      if (!agentRunningRef.current) return;
      if (state) {
        if (state.systemPrompt !== undefined) setSystemPrompt(state.systemPrompt ?? null);
        if (state.extensionStatuses !== undefined) setExtensionStatuses(state.extensionStatuses ?? []);
        syncExtensionWidgetState(state);
      }
      await finishPromptWithoutStream(sid, runId);
    } catch {
      // Network still down — the next poll / visibility / online tick retries.
    }
  }, [finishPromptWithoutStream, seedStreamingSnapshot, syncExtensionWidgetState, syncLiveModel, syncRunStall, syncRunningToolCallIds]);

  // Recovery net for missed SSE events: while the agent is running, verify
  // against the server periodically and whenever the tab returns to the
  // foreground or the network comes back.
  useEffect(() => {
    if (!agentRunning) return;
    const reconcile = () => {
      // Read the ref on every tick: for brand-new sessions the id is
      // assigned only after ensure_session returns.
      const sid = sessionIdRef.current;
      if (sid) void reconcileAgentState(sid);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") reconcile();
    };
    const interval = setInterval(reconcile, AGENT_STATE_RECONCILE_MS);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", reconcile);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", reconcile);
    };
  }, [agentRunning, reconcileAgentState]);

  useEffect(() => {
    agentRunningRef.current = agentRunning;
  }, [agentRunning]);

  const { handleForkAgentEvent } = useForkAgentEvents({
    sessionIdRef, agentRunningRef, bashRunningRef, setPendingBash, setSummarizationRetry, loadSession, onSessionForked,
  });

  const handleAgentEvent = useCallback((event: AgentEvent) => {
    // The server's notice measures a silence, and this stream is the fastest witness that the
    // silence is over: the first token, tool event or turn boundary of a live turn drops the
    // mirror here, without waiting for a state read to say it. A page that only ever printed
    // the frame's frozen number could accuse a turn that started seconds ago with a wait from
    // earlier in the same run — a steer, a drained queued prompt, a retry and a subagent
    // report all continue one run with no new `agent_start` to reset the line.
    if (isAgentProgressEvent(event)) {
      if (runStallRef.current !== null) {
        runStallRef.current = null;
        setRunStall(null);
      }
    }
    switch (event.type as string) {
      case "connected": {
        dispatch({ type: "end" });
        // A stream is a delta sequence of its own: the server's encoder starts
        // this connection at `rev 1`, so the reconstructions of the one before
        // are worthless from here on.
        toolUpdateStatesRef.current.clear();
        if (Array.isArray(event.pendingExtensionUiIds)) {
          // The server replays what it still holds right after this event.
          const pending = new Set(event.pendingExtensionUiIds as string[]);
          setExtensionDialogs((queue) => retainExtensionUiRequests(queue, pending));
          setExtensionCustomUis((queue) => retainExtensionUiRequests(queue, pending));
        }
        if (event.isStreaming === true) {
          cancelEventStreamGrace();
          sdkAgentActiveRef.current = true;
          agentRunningRef.current = true;
          setAgentRunning(true);
          setAgentPhase({ kind: "waiting_model" });
          // A stream answers only from its subscribe point on: to a mid-run reconnect the
          // server replays the open dialogs and the running tools, never transcript rows.
          // Every row that landed while this view's stream was closed - a delivered
          // steering prompt, a drained queued prompt, a supervisor notice - stays invisible
          // until the reader reloads: the report "my steer message did not show up until I
          // reloaded", with the model's reply to the steer streaming live above a
          // transcript that never received it, and the steer sitting in the Steering tray
          // because the drained queue_update was lost with it. The full snapshot from the
          // routes is the hole-free window, exactly the repair stream_gap prescribes;
          // includeState so the steering / follow-up tray re-reads the truth as well.
          const connectedSid = sessionIdRef.current;
          if (connectedSid) {
            void Promise.resolve(loadSession(connectedSid, false, true)).catch(() => { /* the stream owns the next frames */ });
          }
        }
        break;
      }
      case "stream_gap": {
        // The runtime's replay window no longer reaches this view: events of this session were
        // dropped while the stream was closed, and streaming deltas onto a transcript with a hole
        // is what the replay contract forbids (a lost tool start with its end kept is a card
        // running forever). The stream closes right after this frame and the browser reconnects;
        // meanwhile the full snapshot from the routes is the hole-free window - the transcript,
        // the running state, and the mirror's new subscribe point that makes the next stream
        // clean. Without this re-snapshot the reconnect meets the same stale drop marker, closes
        // again, and the page loops between the two.
        const gapSid = sessionIdRef.current;
        if (gapSid) {
          void Promise.resolve(loadSession(gapSid, false, true)).catch(() => { /* the reconnect path owns this */ });
        }
        break;
      }
      case "agent_start":
        cancelEventStreamGrace();
        beginRunTiming();
        // A run begins: the last run's silence is over, whatever it was.
        setRunStall(null);
        setServerToolCallIds(NO_TOOL_CALL_IDS);
        sdkAgentActiveRef.current = true;
        agentRunningRef.current = true;
        setAgentRunning(true);
        setAgentPhase({ kind: "waiting_model" });
        dispatch({ type: "start" });
        break;
      case "agent_stalled": {
        // The server saw no SDK event for a run that is waiting on a request it cannot
        // see inside. Nothing here changes the run's state: it says so, out loud, in the
        // status line and as a notice, and leaves Stop to the user.
        // A stall of a run this view has already finished is stale (a buffered frame after
        // a reconnect, an event that straddled a switch): the same guard the streaming
        // cases use keeps a late event from dressing up a settled session as working.
        if (!agentRunningRef.current) break;
        const noProgressMs = typeof event.noProgressMs === "number" && event.noProgressMs > 0 ? event.noProgressMs : 0;
        setRunStall(runStallFromNotice(event, Date.now()));
        addNotice({
          type: "warning",
          message: t("chat.stalledNotice", { duration: formatTurnDurationCompact(noProgressMs, { withSeconds: true }) }),
        });
        break;
      }
      case "agent_end":
        // One logical prompt can emit multiple agent_end events before retrying,
        // compacting, or continuing messages queued by extension handlers.
        // Keep the stream open until prompt_done/agent_settled and the idle grace.
        if (!agentRunningRef.current) break;
        // No tool call streams past the end of a run: drop the reconstructions.
        toolUpdateStatesRef.current.clear();
        setAgentPhase(null);
        setRunStall(null);
        setServerToolCallIds(NO_TOOL_CALL_IDS);
        setRetryInfo(null);
        dispatch({ type: "end" });
        {
          // Capture identity before the async refresh: a slow response can
          // straddle a session switch (A -> B -> A) or a newer run boundary,
          // and must not resurrect the old session's state on top.
          const sid = sessionIdRef.current;
          const sessionGeneration = sessionGenerationRef.current;
          const runId = promptRunIdRef.current;
          if (!sid) break;
          // The run ended: let go of every read already out (a dropped stream's
          // reconnect read, #2070) so this one starts fresh and theirs are
          // refused when they return.
          invalidateSessionReads(sid);
          loadSession(sid);
          fetch(`/api/agent/${encodeURIComponent(sid)}`)
            .then((r) => r.json())
            .then((d: { state?: AgentStateResponse }) => {
              if (
                sessionIdRef.current !== sid
                || sessionGenerationRef.current !== sessionGeneration
                || promptRunIdRef.current !== runId
              ) return;
              syncLiveModel(d.state);
              if (d.state?.contextUsage !== undefined) setContextUsage(d.state.contextUsage ?? null);
              if (d.state?.systemPrompt !== undefined) setSystemPrompt(d.state.systemPrompt ?? null);
              if (d.state?.extensionStatuses !== undefined) setExtensionStatuses(d.state.extensionStatuses ?? []);
              syncExtensionWidgetState(d.state);
              // Aborted turns can leave messages queued in pi (delivered with the
              // next turn); dead wrapper (no state) means the queue is gone.
              updateQueuedMessages(previous => mergeQueuedMessages(previous, d.state?.queuedMessages));
            })
            .catch(() => {});
        }
        break;
      case "agent_settled": {
        const runId = promptRunIdRef.current;
        const agentWasActive = sdkAgentActiveRef.current;
        sdkAgentActiveRef.current = false;
        setRunStall(null);
        setServerToolCallIds(NO_TOOL_CALL_IDS);
        if (!agentWasActive || rpcPromptPendingRef.current) break;

        const sid = sessionIdRef.current;
        const wasRunning = settleUiStage();
        setIsCompacting(false);
        if (sid) {
          // agent_end already let go of the reads older than the run's end, and
          // the read it started came after it: only with none taken since does
          // one predate the end, so invalidate again before reading.
          if (sessionLoadSequenceRef.current.current() === invalidatedReadTicketRef.current) {
            invalidateSessionReads(sid);
          }
          void loadSession(sid).finally(() => {
            if (promptRunIdRef.current !== runId) return;
            optimisticUserMessageKeyRef.current = null;
            optimisticPendingMessageRef.current = null;
          });
          scheduleEventStreamClose(sid);
        }
        if (wasRunning) onAgentEnd?.(endRunTiming(event.aborted === true));
        break;
      }
      case "prompt_done":
        {
          const runId = promptRunIdRef.current;
          const promptWasPending = rpcPromptPendingRef.current;
          rpcPromptPendingRef.current = false;
          setRunStall(null);
          setServerToolCallIds(NO_TOOL_CALL_IDS);
          const firstNotification = notifyPromptStage(runId, event.aborted === true);
          if (!promptWasPending && !firstNotification) break;

          const sid = sessionIdRef.current;
          if (sid) {
            void loadSession(sid).finally(() => {
              if (promptRunIdRef.current !== runId || sdkAgentActiveRef.current) return;
              optimisticUserMessageKeyRef.current = null;
              optimisticPendingMessageRef.current = null;
            });
          }
          // An extension-injected agent may already have started before the
          // command's prompt_done. Keep that active stage visible and let its
          // agent_settled event perform the next completion transition.
          if (!sdkAgentActiveRef.current) {
            settleUiStage();
            if (sid) scheduleEventStreamClose(sid);
          }
        }
        break;
      case "prompt_error":
        addNotice({ type: "error", message: (event.errorMessage as string | undefined) ?? "Command failed" });
        break;
      case "extension_error":
        addNotice({
          type: "error",
          message: (event.error as string | undefined) ?? "Extension command failed",
        });
        break;
      case "message_start":
      case "message_update": {
        // Ignore streaming events arriving after this run already finished
        // (e.g. SSE data buffered while the tab was frozen, flushed after
        // reconcile) — they would resurrect a ghost streaming bubble.
        if (!agentRunningRef.current) break;
        // Transcript system messages (prompt and tool loadout) are filtered
        // server-side; keep them out of the chat should one arrive.
        if (isSystemMessageEvent(event)) break;
        if (event.type === "message_start") {
          const msg = event.message as AgentMessage | undefined;
          if (msg?.role === "user") break;
          if (msg?.role === "assistant") {
            dispatch({ type: "snapshot", message: msg });
            if (msg.content.length > 0) setAgentPhase(null);
          } else if (msg) {
            setAgentPhase(null);
          }
        } else {
          const delta = event.assistantMessageEvent as ClientAssistantMessageEvent | undefined;
          if (delta) {
            dispatch({ type: "delta", event: delta });
            if (delta.type !== "toolcall_start" && delta.type !== "toolcall_delta") {
              setAgentPhase(null);
            }
          }
        }
        // Live-follow the streaming output only when the user is already near
        // the bottom of the message list. If they scrolled up, leave them there.
        if (!pendingScrollToUserRef.current && !promptAnchorActiveRef.current && isNearBottomRef.current) {
          // Coalesce streaming bursts, but bind the frame to this session generation.
          // Cancellation invalidates even a callback the browser has already dequeued.
          liveFollowSchedulerRef.current?.schedule(
            sessionGenerationRef.current,
            (generation) => sessionHookMountedRef.current && sessionGenerationRef.current === generation,
            () => {
              if (isNearBottomRef.current && !promptAnchorActiveRef.current) scrollToBottom("auto");
            },
          );
        }
        break;
      }
      case "message_end": {
        if (isSystemMessageEvent(event)) break;
        const completed = event.message as AgentMessage | undefined;
        // Same late-event guard: after reconcile finished this run,
        // loadSession already loaded this message from the session file —
        // appending it again would duplicate it. A user row is no streaming bubble, so it
        // keeps its way in: a queued prompt is delivered by the server, and its frame can
        // name the entry before this view has marked the run active (the run began while the
        // stream was closed, and the reconnect's replay starts after the user message). Dropping
        // that frame is the report "the session took my queued prompt and the conversation shows
        // nothing until I reload".
        const idleUserRow = !agentRunningRef.current && completed?.role === "user";
        // The coordinator's verdict is written into a conversation that is **idle by definition** — a blocked
        // worker waiting on the reader — and pi commits it with `triggerTurn: false`, so its `message_end`
        // names an entry no run ever marked active. That is the same shape as a queued prompt's frame, and
        // dropping it is the same report one frame later: "the supervisor's row only shows up after I
        // reload", in the one screen the reader is watching. It lands in this frame.
        const idleSupervisorNotice = !agentRunningRef.current
          && isSupervisorNotice((completed as CustomMessage | undefined)?.customType)
          && (completed as CustomMessage | undefined)?.display !== false;
        if (!agentRunningRef.current && !idleUserRow && !idleSupervisorNotice) break;
        // The stream names the session entry this message became (Phase 5), so a
        // live message's deferred thinking and media are fetched by the same
        // entry-scoped route a historical one uses, and the row carries an entry
        // id for Fork / navigate / search-jump. `entryIds` stays parallel to
        // `messages` (lib/types.ts SessionContext); ids queued here are applied
        // by the alignment effect below, because a message can land before React
        // has rendered the message it belongs to.
        const liveEntryId = typeof event.entryId === "string" ? event.entryId : "";
        // The branch token is the server's active leaf ID, not a stable branch root. Every
        // persisted live message can advance that leaf while a page request is in flight.
        // Keep the reducer/ref/cache identity current so a valid page from the advanced branch
        // is accepted, while the reducer still rejects a response from the previous leaf.
        if (liveEntryId && liveEntryId !== historyBranchTokenRef.current) {
          historyBranchTokenRef.current = liveEntryId;
          // The active leaf is also the cursor scope used by subsequent older/newer reads.
          // Keep it current so a later forward page does not query the leaf from before this
          // live append. An in-flight page for the prior leaf will fail its generation check.
          activeLeafIdRef.current = liveEntryId;
          setActiveLeafId(liveEntryId);
          dispatchHistoryRows({ type: "advance-branch", branchToken: liveEntryId });
          setData((previous) => previous && previous.sessionId === sessionIdRef.current
            ? { ...previous, leafId: liveEntryId, context: { ...previous.context, branchToken: liveEntryId } }
            : previous);
        }
        const marker = event.payloadTruncated as PayloadTruncation | undefined;
        // The stream's marker belongs on the message the card renders, so a
        // shortened value cannot look complete (Phase 7). It rides on the
        // normalized copy: the normalization rule is the same one every append
        // path uses, and the marker must survive it.
        const withMarker = (message: AgentMessage): AgentMessage =>
          (marker ? { ...message, payloadTruncated: marker } as AgentMessage : message);
        const completedWithMarker = completed ? withMarker(completed) : completed;
        if (completed && completedWithMarker?.role === "user") {
          // Delivered steering/follow-up messages surface here as user
          // messages. The run's initial prompt also emits one, but handleSend
          // already appended it optimistically. Consume only the still-adjacent
          // optimistic bubble; later same-text queue deliveries must render.
          const delivered = withMarker(normalizeToolCalls(completed));
          const deliveredKey = userMessageKey(delivered);
          // A Send-now row was put up by this page from the task's words; the delivered entry
          // carries its own entry id the page never held. The words are the match: same prompt
          // text, same adjacent row — one bubble, addressed by the delivered entry from here on.
          const deliveredText = userPromptTextOf(delivered).trim();
          const pendingIsThisDelivery = Boolean(
            optimisticPendingMessageRef.current
            && (
              userMessageKey(optimisticPendingMessageRef.current) === deliveredKey
              || (deliveredText.length > 0
                && userPromptTextOf(optimisticPendingMessageRef.current).trim() === deliveredText)
            ),
          );
          if (pendingIsThisDelivery) {
            optimisticPendingMessageRef.current = null;
          }
          const optimisticKey = optimisticUserMessageKeyRef.current;
          optimisticUserMessageKeyRef.current = null;
          const lastRendered = messagesRef.current[messagesRef.current.length - 1];
          const consumesOptimistic = Boolean(
            (optimisticKey && lastRendered?.role === "user" && userMessageKey(lastRendered) === optimisticKey)
            || (pendingIsThisDelivery && lastRendered?.role === "user"
              && deliveredText.length > 0 && userPromptTextOf(lastRendered).trim() === deliveredText),
          );
          // A page whose last row is already this delivery has the row from the file (a reload,
          // a reconcile) or from a claim that put it up — appending the frame again would print
          // the prompt twice. Mid-run too: a trailing user row wearing the delivered text is
          // this delivery (a fresh read that landed first), and taking its slot is the same
          // rule the optimistic bubble gets — never a second copy of the prompt.
          const tailIsTheDelivery =
            lastRendered?.role === "user" && userMessageKey(lastRendered) === deliveredKey;
          let replacedClaimIndex = -1;
          setMessages((prev) => {
            // The row a claim put on screen: the delivery replaces it **in place** — same
            // position, marker dropped, count unchanged — so the prompt is printed once and
            // the rows that streamed above it keep their slots.
            for (let i = prev.length - 1; i >= 0; i -= 1) {
              const row = prev[i] as AgentMessage & { claimedDeliveryKey?: string };
              // Match on the claim marker itself, not the key: the stream's delivered copy
              // can carry the same prompt in a different content shape (array blocks vs. a
              // plain string), so a key comparison misses and the delivery appends a second row.
              if (row?.role === "user" && Boolean(row.claimedDeliveryKey)) {
                replacedClaimIndex = i;
                const next = [...prev];
                next[i] = delivered;
                return next;
              }
            }
            const last = prev[prev.length - 1];
            if (optimisticKey && last?.role === "user" && userMessageKey(last) === optimisticKey) {
              if (optimisticKey === deliveredKey) {
                // The bubble the page already shows. Take the entry's copy only
                // when the stream deferred something out of it (Phase 5): the
                // attachment's base64 leaves React state, the card reads the
                // entry URL. An undeferred delivery keeps the object identity.
                return event.deferredContent === true ? [...prev.slice(0, -1), delivered] : prev;
              }
              return [...prev.slice(0, -1), delivered];
            }
            if (tailIsTheDelivery && last?.role === "user" && userMessageKey(last) === deliveredKey) {
              return event.deferredContent === true ? [...prev.slice(0, -1), delivered] : prev;
            }
            return [...prev, delivered];
          });
          // One slot for one message. A delivery that *replaced* the last row is
          // addressed by the array's tail slot, because that slot exists; a delivery
          // the page appended as a new row takes the next slot the render opens; a delivery
          // that replaced a claimed row **in the middle** is addressed at its own index —
          // no slot opened, and the tail slot belongs to a neighbour.
          if (consumesOptimistic || tailIsTheDelivery) replaceTrailingEntryId(liveEntryId);
          else if (replacedClaimIndex >= 0) assignEntryIdAtIndex(replacedClaimIndex, liveEntryId);
          else queueLiveEntryId(liveEntryId);
        } else if (idleSupervisorNotice && completedWithMarker) {
          // The notice's identity is its instant and its text: a page that reloaded has the row from the
          // file, and the replay of the same frame must not print the supervisor twice.
          const noticeKey = supervisorNoticeKey(completedWithMarker);
          const tailIsTheNotice = noticeKey !== "" && supervisorNoticeKey(messagesRef.current[messagesRef.current.length - 1]) === noticeKey;
          setMessages((prev) => {
            const tail = prev[prev.length - 1];
            if (noticeKey !== "" && supervisorNoticeKey(tail) === noticeKey) return prev;
            return [...prev, withMarker(normalizeToolCalls(completedWithMarker))];
          });
          if (tailIsTheNotice) replaceTrailingEntryId(liveEntryId);
          else queueLiveEntryId(liveEntryId);
          // No run state is touched: this row is not the end of anything. The queued-prompt path above
          // settles a run and moves the phase to `waiting_model` because a run follows its row; a
          // coordinator notice is written to a conversation that is idle and stays idle, so a phase change
          // here would paint a waiting indicator over a conversation that is waiting on the **reader**.
          break;
        } else if (completedWithMarker) {
          setMessages((prev) => [...prev, withMarker(normalizeToolCalls(completedWithMarker))]);
          queueLiveEntryId(liveEntryId);
          // A reply the model failed to produce is the run's terminal outcome: pi emits the
          // settle frames within a millisecond behind this row. When the stream is healthy
          // the run has already settled and the verification below is a no-op; when the
          // settle frames were lost with the stream, the row on screen is the only witness
          // the conversation has, and the composer would sit at Stop and "Waiting for
          // model…" on the 15-second reconcile. Ask the server now, bounded by one read.
          // A retried error is covered by the same read: `pendingPromptCount` keeps
          // `isPromptRunning` true through the backoff, so reconcile sees the run busy.
          if (completed?.role === "assistant"
            && (completed as { stopReason?: string }).stopReason === "error"
            && agentRunningRef.current) {
            const errorSid = sessionIdRef.current;
            if (errorSid) {
              setTimeout(() => { void reconcileAgentState(errorSid); }, MODEL_ERROR_RECONCILE_MS);
            }
          }
        }
        dispatch({ type: "end" });
        setAgentPhase({ kind: "waiting_model" });
        break;
      }
      case "tool_execution_start": {
        // A call a tool made itself (a codemode script's) belongs to its
        // parent's card; listed here it would show as a top-level running tool,
        // and a call cut off by its script can end after the parent did.
        if (isNestedToolExecutionEvent(event)) break;
        const id = event.toolCallId as string;
        const name = event.toolName as string;
        setAgentPhase((prev) => {
          const tools = prev?.kind === "running_tools" ? [...prev.tools] : [];
          if (!tools.some((t) => t.id === id)) tools.push({ id, name });
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "tool_execution_update": {
        if (isNestedToolExecutionEvent(event)) break;
        const id = event.toolCallId as string;
        const name = event.toolName as string;
        // Phase 7: an update is often a delta against the partial result this tab
        // already holds. Rebuild it here, so a tool's live output costs the bytes
        // that changed instead of a fresh copy of everything the tool printed.
        const applied = applyToolUpdateDelta(toolUpdateStatesRef.current.get(id), event);
        if (applied.state) rememberToolUpdateState(toolUpdateStatesRef.current, id, applied.state);
        // The frame this update describes: the reconstruction when it arrived as
        // a delta, the event's own partial result when it arrived whole (the
        // non-delta client, the first frame of a call, a refused delta).
        const effectivePartialResult = (applied.state?.partialResult ?? event.partialResult) as
          Partial<ToolResultMessage> | undefined;
        const content = effectivePartialResult?.content;
        // Live output for shells; for codemode, the calls its script has made so far.
        const isSubagentProgress = Boolean(
          effectivePartialResult?.details
          && typeof effectivePartialResult.details === "object"
          && (effectivePartialResult.details as { kind?: unknown }).kind === "pi-web-subagent",
        );
        if (
          isSubagentProgress
          || ((name === "bash" || name === "powershell" || name === CODEMODE_TOOL_NAME) && Array.isArray(content))
        ) {
          setActiveToolResults((prev) => {
            const next = new Map(prev);
            next.set(id, {
              role: "toolResult",
              toolCallId: id,
              toolName: name,
              content: Array.isArray(content) ? content : [],
              isError: effectivePartialResult?.isError,
              details: effectivePartialResult?.details,
            });
            return next;
          });
        }
        const progress = name === CODEMODE_TOOL_NAME
          ? getCodemodeProgress(effectivePartialResult)
          : getToolExecutionProgress(effectivePartialResult);
        setAgentPhase((prev) => {
          const tools = prev?.kind === "running_tools" ? [...prev.tools] : [];
          const existing = tools.find((tool) => tool.id === id);
          const updated = {
            id,
            name: name || existing?.name || "tool",
            progress: progress ?? existing?.progress,
          };
          return {
            kind: "running_tools",
            tools: [...tools.filter((tool) => tool.id !== id), updated],
          };
        });
        break;
      }
      case "tool_execution_end": {
        if (isNestedToolExecutionEvent(event)) break;
        const id = event.toolCallId as string;
        // The call is over: its delta baseline and its live copy are history, and
        // the tool result message carries the authoritative content from here on.
        toolUpdateStatesRef.current.delete(id);
        setActiveToolResults((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Map(prev);
          next.delete(id);
          return next;
        });
        setAgentPhase((prev) => {
          if (prev?.kind !== "running_tools") return prev;
          const tools = prev.tools.filter((t) => t.id !== id);
          if (tools.length === 0) return { kind: "waiting_model" };
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "queue_update": {
        const nextSteering = [...((event.steering as string[] | undefined) ?? [])];
        const nextFollowUp = [...((event.followUp as string[] | undefined) ?? [])];
        // A list that shrank lost its rows to the agent: pi consumes a steered prompt at the
        // tool boundary, writes the user entry to the file, and announces it with a
        // `message_end` frame this page may not be connected to hear — and unlike the outbox,
        // the steering queue has no `composer_queue_update` claim machinery at all. The
        // consumption is the page's only durable notice, so it re-reads the session. (`Stop`
        // also shrinks these lists — the rows are dropped, not injected: the read answers the
        // file as it stands, which is the truth, and a dropped row never shows as a prompt.)
        const consumed =
          queuedMessagesRef.current.steering.length > nextSteering.length
          || queuedMessagesRef.current.followUp.length > nextFollowUp.length;
        updateQueuedMessages((previous) => ({
          ...previous,
          steering: nextSteering,
          followUp: nextFollowUp,
        }));
        if (consumed) {
          const sid = sessionIdRef.current;
          if (sid) {
            invalidateSessionReads(sid);
            void Promise.resolve(loadSession(sid, false, false)).catch(() => { /* the streams own this */ });
          }
        }
        break;
      }
      case "composer_message_claimed": {
        // The server claimed a tray prompt for delivery. A **steering** claim (`sendNow`/
        // "Send now" on a running session) is queued, not processed: pi keeps it in the
        // steering queue, so `queue_update` shows it in the tray, and the transcript must not
        // print it as a row yet — a prompt box above a reply that has not started reads as
        // "already processed", and next to the tray row it is the report "displayed on the
        // top and bottom at the same time". The row arrives at injection: the stream's
        // `message_end`, with the steering shrink's re-read as the durable net.
        if (event.steering === true) break;
        // The idle drain has no queue to wait in: the session is taking this prompt as its
        // next run, so the claim frame names it and the user row goes on screen at once; the
        // stream's delivered copy replaces that row in place (entry id included). The re-read
        // retires reads taken before the claim and lands the file's truth when the injection
        // has happened; while the claim row is unaddressed the live-tail rule keeps this read
        // from cutting it back.
        const claimText = typeof event.message === "string" ? event.message : "";
        const claimImages = Array.isArray(event.images)
          ? event.images as Array<{ type: "image"; data: string; mimeType: string }>
          : undefined;
        if (claimText.trim() || (claimImages?.length ?? 0) > 0) {
          appendClaimedUserMessage(claimText, claimImages);
          const sid = sessionIdRef.current;
          if (sid) void Promise.resolve(loadSession(sid, false, false)).catch(() => { /* the streams own this */ });
        }
        break;
      }
      case "composer_queue_update":
        {
          // A row that left the outbox left it because the server claimed it (a drained
          // queue, `Send now`) or the reader deleted it. The transcript must agree with the
          // file for the claim: the delivered prompt is a user row of the session, and a
          // page that never appended it shows a run with no prompt until the reader reloads.
          // The merge's own version rule decides what the list becomes, so a stale frame the
          // snapshot refuses cannot read the session for a change this page never accepted.
          const previousQueue = queuedMessagesRef.current;
          const frame = mergeComposerQueueSnapshot(previousQueue, {
            pending: event.items as PendingComposerMessage[], pendingVersion: event.pendingVersion as number | undefined,
          });
          const claimed = (frame.pending?.length ?? 0) < (previousQueue.pending?.length ?? 0);
          updateQueuedMessages(previous => ({ ...previous, ...mergeComposerQueueSnapshot(previous, {
            pending: event.items as PendingComposerMessage[], pendingVersion: event.pendingVersion as number | undefined,
          }) }));
          const sid = sessionIdRef.current;
          if (sid && claimed) {
            void Promise.resolve(loadSession(sid, false, false)).catch(() => { /* the streams own this */ });
          }
        }
        break;
      case "auto_retry_start":
        setRetryInfo({ attempt: event.attempt as number, maxAttempts: event.maxAttempts as number, errorMessage: event.errorMessage as string | undefined });
        break;
      case "auto_retry_end":
        setRetryInfo(null);
        break;
      case "auto_compaction_start":
        setIsCompacting(true);
        setCompactError(null);
        setCompactNotice(null);
        setCompactResult(null);
        agentRunningRef.current = (event as unknown as { running?: boolean }).running === true;
        setAgentRunning((event as unknown as { running?: boolean }).running === true);
        break;
      case "auto_compaction_end":
        setIsCompacting(false);
        agentRunningRef.current = (event as unknown as { running?: boolean }).running === true;
        setAgentRunning((event as unknown as { running?: boolean }).running === true);
        break;
      case "compaction_start":
        setIsCompacting(true);
        setCompactError(null);
        setCompactNotice(null);
        setCompactResult(null);
        break;
      case "compaction_end":
        setIsCompacting(false);
        if (event.errorMessage) {
          reportCompactFailure(event.errorMessage as string);
        } else if (!event.aborted) {
          setCompactResult(readCompactResult(event.result, (event.reason as string | undefined) ?? "auto"));
          if (sessionIdRef.current) loadSession(sessionIdRef.current);
        }
        // compaction_end.willRetry means the summary failed and the SDK will
        // retry generation; isCompacting visually ends here and the retry
        // countdown takes over via summarization_retry_scheduled.
        if (!event.willRetry) setSummarizationRetry(null);
        break;
      case "thinking_level_changed":
        setLiveThinkingLevel(asConcreteThinkingLevel(event.level as string));
        break;
      case "extension_ui_request":
        handleExtensionUiRequest(event as ExtensionUiRequest);
        break;
      case "extension_ui_closed":
        setExtensionDialogs((queue) => removeExtensionUiRequest(queue, event.id as string));
        break;
      default:
        handleForkAgentEvent(event);
        break;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stable store dispatch (see the snapshot site)
  }, [addNotice, appendClaimedUserMessage, assignEntryIdAtIndex, beginRunTiming, cancelEventStreamGrace, endRunTiming, handleExtensionUiRequest, handleForkAgentEvent, loadSession, notifyPromptStage, onAgentEnd, reconcileAgentState, reportCompactFailure, scheduleEventStreamClose, scrollToBottom, setCompactNotice, settleUiStage, syncLiveModel, t, queueLiveEntryId, replaceTrailingEntryId, setMessages]);
  handleAgentEventRef.current = handleAgentEvent;

  // The prompt's entrance into the conversation: the row is inserted at the fold's end,
  // and this gate is what holds the prompt RPC until the row has visibly travelled from
  // the composer into the transcript (components/ChatWindow.tsx plays the animation on the
  // row element and answers the gate when it finishes, is reduced-motion, or has no row to
  // animate). The gate resolves — it never rejects: the send's own stop race decides what a
  // cancelled entrance means, so a stopped prompt never strands the gate, and an answered
  // gate is exactly one animation completion.
  const [promptEntranceTarget, setPromptEntranceTarget] = useState<{ key: string; generation: number } | null>(null);
  const promptEntranceGateRef = useRef<{ generation: number; resolve: () => void; reject: (error: Error) => void } | null>(null);
  const promptEntranceGenerationRef = useRef(0);
  const armPromptEntrance = useCallback((rowKey: string): Promise<void> => {
    const generation = (promptEntranceGenerationRef.current += 1);
    let resolveGate!: () => void;
    let rejectGate!: (error: Error) => void;
    const gate = new Promise<void>((resolve, reject) => { resolveGate = resolve; rejectGate = reject; });
    promptEntranceGateRef.current = { generation, resolve: resolveGate, reject: rejectGate };
    setPromptEntranceTarget({ key: rowKey, generation });
    return gate;
  }, []);
  const completePromptEntrance = useCallback((generation: number) => {
    const gate = promptEntranceGateRef.current;
    if (gate && gate.generation === generation) {
      promptEntranceGateRef.current = null;
      setPromptEntranceTarget(null);
      gate.resolve();
    }
  }, []);
  const failPromptEntrance = useCallback((generation: number, reason: Error) => {
    const gate = promptEntranceGateRef.current;
    if (gate && gate.generation === generation) {
      promptEntranceGateRef.current = null;
      setPromptEntranceTarget(null);
      gate.reject(reason);
    }
  }, []);
  const clearPromptEntrance = useCallback(() => {
    const gate = promptEntranceGateRef.current;
    promptEntranceGateRef.current = null;
    setPromptEntranceTarget(null);
    if (gate) gate.resolve();
  }, []);

  // A Send Later prompt from the moment its dock entrance is armed until the scheduler's
  // create answers. On a new-session page the session transition happens first; then the dock
  // renders this prompt's waiting row in the slot the real card occupies, so acceptance
  // replaces the row in place and the prompt visibly travels from the composer into the schedule.
  const [sendLaterOptimistic, setSendLaterOptimistic] = useState<
    { key: string; prompt: string; images: AttachedImage[]; atMs: number } | null
  >(null);

  /**
   * The tasks this page pressed **Send now** on, from the click to the run's start. The card
   * retires at the click and stays gone while the run is in flight: until the run's entry
   * lands, the task names this conversation with its prompt "not arrived", and the dock would
   * otherwise re-serve the card for the seconds it takes to open the conversation and start
   * the run — the report "the send later message would incorrectly appear again above the
   * chat composer", and the vanishing-then-returning-then-vanishing flicker.
   */
  const sendNowInFlightRef = useRef<Set<string>>(new Set());
  const [sendNowInFlight, setSendNowInFlight] = useState<ReadonlySet<string>>(sendNowInFlightRef.current);
  /** Optimistic rows created for timer-started runs, keyed by the scheduler run id. */
  const automaticScheduledPresentationRef = useRef(new Map<string, { sessionId: string; messageKey: string }>());
  /** Prevent duplicate preparation frames from racing while the task detail read is in flight. */
  const automaticScheduledPreparationRequestsRef = useRef(new Set<string>());

  const handleSend = useCallback(async (
    message: string,
    images?: AttachedImage[],
    // Which box sent: the conversation's composer at the bottom, or the composer a prompt's row
    // opened by "Edit from here". Only the latter carries a branch, so a send from the bottom
    // box while a row is being rewritten adds a message and never moves the leaf.
    source: "dock" | "edit" = "dock",
    // Stable identity of the click's submission. The composer generates it at the press and
    // persists it with the durable pending record, so it survives a reload: it is the row's
    // entrance key, the prompt RPC's idempotency key (clientRunId), and the recovery
    // reconciliation's identity. A send without one (a quote, a "Continue", a shell answer)
    // mints its own here.
    submissionIdArg?: string,
  ) => {
    const trimmedMessage = message.trim();
    if (!trimmedMessage && !images?.length) return false;
    const sendDraftKey = source === "edit" ? editDraftKey : composerDraftKey;
    if (agentRunningRef.current || bashRunningRef.current || branchSummaryHolds(branchSummarySessionIdRef.current, sessionIdRef.current)) {
      restoreSubmission(message, images, sendDraftKey);
      return false;
    }
    const editTarget = source === "edit" ? editEntryId : null;
    if (editTarget) {
      // Navigate and prompt are two RPCs: a prompt rejected after navigating
      // keeps the new leaf until the server can apply both atomically.
      const entryId = editTarget;
      setEdit(null);
      if (!(await handleNavigateRef.current?.(entryId))) {
        setEdit(entryId);
        restoreSubmission(message, images, sendDraftKey);
        return false;
      }
    }
    // The composer serializes text attachments into the message before onSend.
    // Keep command admission aligned with its attachment-aware UI: otherwise
    // !text plus a pasted file could be passed to the shell as a script.
    // Parse the existing attachment format rather than trusting a marker alone.
    const hasAttachments = Boolean(images?.length) || splitAttachedFiles(message).files.length > 0;
    const isSlashCommandPrompt = !hasAttachments && trimmedMessage.startsWith("/");

    const isBashCommand = !hasAttachments && trimmedMessage.startsWith("!");
    if (isBashCommand) {
      const isExcluded = trimmedMessage.startsWith("!!");
      const bashCmd = (isExcluded ? trimmedMessage.slice(2) : trimmedMessage.slice(1)).trim();
      if (!bashCmd) {
        restoreSubmission(message, images, composerDraftKey);
        return false;
      }
      if (chatWorkspace) {
        addNotice({ type: "error", message: t("chat.chatOnlyNoShell") });
        restoreSubmission(message, images, composerDraftKey);
        return false;
      }
      await executeBashRef.current?.(bashCmd, isExcluded);
      return true;
    }

    const promptRunId = promptRunIdRef.current + 1;
    const submissionId = submissionIdArg ?? createNoticeId();
    const clientRunId = submissionId;
    promptClientRequestIdRef.current = clientRunId;
    const promptPreparationAbort = new AbortController();
    promptPreparationAbortRef.current = promptPreparationAbort;
    let rejectPromptPreparation!: (error: Error) => void;
    const promptStopped = new Promise<never>((_resolve, reject) => { rejectPromptPreparation = reject; });
    const onPromptPreparationAbort = () => rejectPromptPreparation(new Error("Prompt stopped before dispatch"));
    promptPreparationAbort.signal.addEventListener("abort", onPromptPreparationAbort, { once: true });
    const awaitPromptPreparation = async <T,>(operation: Promise<T>): Promise<T> => Promise.race([operation, promptStopped]);
    cancelEventStreamGrace();

    const imageBlocks = images?.map((img) => ({ type: "image" as const, source: { type: "base64" as const, media_type: img.mimeType, data: img.data } }));
    const userMsg = {
      role: "user",
      content: imageBlocks?.length
        ? [...(message.trim() ? [{ type: "text" as const, text: message }] : []), ...imageBlocks]
        : message,
      timestamp: Date.now(),
      // The row's stable submission identity: carried to its DOM node (components/MessageView.tsx)
      // so the entrance gate plays on this exact committed row - never on a same-content
      // neighbour - and survives into the durable pending record for reload recovery.
      submissionId,
    } as AgentMessage;
    const insertOptimisticPromptRow = () => {
      // The row lands in the conversation at the fold's end — before the session is created
      // and before the event stream connects. It is the real pending submission (the exact
      // prompt, the exact target conversation) and the element the entrance animation moves;
      // the new-session welcome yields to this row, not to a placeholder, and the transition
      // never waits on the runtime's session birth. The run's timing, phase and RPC stay at
      // the dispatch boundary: they begin once the entrance animation has finished.
      optimisticPendingMessageRef.current = userMsg;
      optimisticUserMessageKeyRef.current = userMessageKey(userMsg);
      promptRunIdRef.current = promptRunId;
      agentRunningRef.current = true;
      // The row's own notice: the prompt is on its way ("Sending prompt...");
      // `beginDispatchRun` replaces it with the run phase at the RPC boundary.
      // The bubble's slot in `entryIds` opens now and is filled when the stream
      // names the entry the delivered message became.
      pendingScrollToUserRef.current = true;
      startTransition(() => {
        setMessages((prev) => [...prev, userMsg]);
        queueLiveEntryId("");
        setAgentRunning(true);
        setAgentPhase(isSlashCommandPrompt ? { kind: "running_command" } : { kind: "sending_prompt" });
        dispatch({ type: "start" });
        setPromptAnchorActive(true);
        promptAnchorActiveRef.current = true;
      });
    };
    const beginDispatchRun = () => {
      // A run becomes a run — timing, "Waiting for model", the RPC-pending marker — only as
      // the prompt RPC starts, after the entrance animation completed. No phase is shown
      // while the session is created or the event stream is connecting.
      // The durable pending record learns the dispatch boundary was crossed (reload recovery
      // distinguishes "folded, never dispatched" from "request in flight, acknowledgement lost").
      if (composerDraftKey) markPendingSubmissionDispatched(composerDraftKey, submissionId);
      beginRunTiming();
      rpcPromptPendingRef.current = true;
      setAgentPhase(isSlashCommandPrompt ? { kind: "running_command" } : { kind: "waiting_model" });
    };

    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    let sentSessionId: string | null = null;
    let promptRequestStarted = false;
    let optimisticStarted = false;

    try {
      if (isNew && newSessionCwd) {
        const selectedModel = newSessionModel;
        const existingSid = sessionIdRef.current;
        // The row and its entrance come first. Session creation runs in parallel with the
        // animation — creation reserves the conversation; it is transport setup, not the
        // dispatch. The prompt RPC below is the dispatch, and it starts only after the
        // entrance animation has answered the gate.
        insertOptimisticPromptRow();
        optimisticStarted = true;
        const entranceDone = source === "edit" ? Promise.resolve() : armPromptEntrance(submissionId);
        // A prompt-entrance rejection is always a teardown of the row by a conversation
        // switch (failPromptEntrance fires from the row's cleanup and the animation's
        // cancel). The press belongs to the prompt's own conversation, so the gate ANSWERS
        // null and the on-screen chain below lets the minted run proceed there - the
        // dispatch is not aborted and the prompt is not restored into the reader's new page.
        const [sid] = await Promise.all([
          awaitPromptPreparation(existingSid ? Promise.resolve(existingSid) : ensureNewSession()),
          awaitPromptPreparation(entranceDone).catch(() => null),
        ]);

        if (!sid) throw new Error("Unable to create a session for the prompt");
        sentSessionId = sid;
        // The mint is a server call, and a sidebar click on another conversation can land
        // during it (the stream handshake, one beat later, is a second window). The minted
        // conversation is the one the click asked for — its prompt dispatches and its run
        // starts there, so the press is honored and the conversation is not left empty.
        // What must NOT travel to the conversation now on screen is every UI effect: the
        // promotion (it rekeyed the new-session draft onto the other session and aliased
        // its draft key — the prompt then reappeared in the other session's composer),
        // the pending model, the event stream (its frames would write rows into the
        // transcript on screen), the phase line, the run timing, and any draft restore.
        const onScreenAfterMint = sessionPropIdRef.current;
        let pageMoved = onScreenAfterMint !== null && onScreenAfterMint !== sid;
        if (pageMoved) clearPromptEntrance();
        if (!pageMoved) {
          // Promote the conversation as soon as its ID exists. The prompt RPC may remain
          // pending while the model starts, but the sidebar must not wait for that response.
          promoteNewSession(sid, 1, message);
          if (selectedModel) {
            setPendingModel(selectedModel);
            if (existingSid) {
              await awaitPromptPreparation(sendAgentCommand(sid, { type: "set_model", provider: selectedModel.provider, modelId: selectedModel.modelId }));
            }
          }
          const handshakeSwitch = conversationSwitchSignal(sid);
          const handshakeAnswer = await awaitPromptPreparation(
            Promise.race([ensureEventsConnected(sid).then(() => "ready" as const), handshakeSwitch.promise]),
          ).finally(handshakeSwitch.stop);
          const onScreenAfterEvents = sessionPropIdRef.current;
          if (handshakeAnswer === "switched" || (onScreenAfterEvents !== null && onScreenAfterEvents !== sid)) {
            // The switch landed during the handshake: the explicit-waiter rule rode the
            // selection cleanup out, so this stream to the departed session is live —
            // close it and hand the connection back before any of its frames arrive.
            pageMoved = true;
            clearPromptEntrance();
            closeEvents();
            maintainEventsConnected(onScreenAfterEvents ?? sid);
          }
        }
        if (promptPreparationAbortRef.current === promptPreparationAbort) promptPreparationAbortRef.current = null;
        promptPreparationAbort.signal.removeEventListener("abort", onPromptPreparationAbort);
        if (pageMoved) {
          // The prompt leaves the new-session page for real: settle its durable pending
          // record (the prompt is dispatched, not awaiting a retry) and leave the draft
          // clean for the folder's next new session. The record's key moves with the
          // send: the new-page key, the minted session's key once promoted, and the
          // folder's parked key once the switch parked it - the switch happens on the
          // page's clock, not this function's, so all three are retired together.
          // (Never the composer key read at completion: after the switch that names
          // the conversation on screen, not this send.)
          for (const key of new Set([sendDraftKey, sid, newSessionCwd ? parkedNewSessionDraftKey(newSessionCwd) : null])) {
            if (!key) continue;
            markPendingSubmissionDispatched(key, submissionId);
            clearDraft(key);
          }
        } else {
          beginDispatchRun();
        }
        promptRequestStarted = true;
        await sendAgentCommand(sid, {
          type: "prompt",
          clientRunId,
          message,
          ...(piImages?.length ? { images: piImages } : {}),
        });
      } else if (session) {
        sentSessionId = session.id;
        insertOptimisticPromptRow();
        optimisticStarted = true;
        const entranceDone = source === "edit" ? Promise.resolve() : armPromptEntrance(submissionId);
        // The event stream connects while the entrance plays; the prompt RPC waits for both.
        // A rejected entrance is the row's teardown by a conversation switch: answer it and
        // let the on-screen check below route the effects. The handshake is raced against
        // the switch signal, because a switch tears this session's stream down and a waiter
        // for it can sit pending through the whole readiness window: 60ms after the page
        // shows another conversation the send stops waiting and dispatches to its own
        // conversation - the switch never restores the prompt into the page now on screen.
        const switchWatch = conversationSwitchSignal(session.id);
        const preparation = await awaitPromptPreparation(
          Promise.race([
            Promise.all([entranceDone.catch(() => null), ensureEventsConnected(session.id)]).then(() => "ready" as const),
            switchWatch.promise,
          ]),
        ).finally(switchWatch.stop);
        // The reader switched conversations during the entrance and the handshake. The
        // prompt belongs to the conversation it was composed for — it dispatches there
        // and the run starts — while the conversation now on screen keeps nothing: the
        // stream (which the explicit-waiter rule rode the selection cleanup out to keep)
        // goes back to it, and no phase line, timing, or draft write crosses over.
        const onScreenAfterEvents = sessionPropIdRef.current;
        const pageMoved = preparation === "switched" || (onScreenAfterEvents !== null && onScreenAfterEvents !== session.id);
        if (pageMoved) {
          clearPromptEntrance();
          closeEvents();
          // Hand the connection back to the conversation now on screen; the new-session
          // page (no conversation prop) streams nothing.
          if (onScreenAfterEvents !== null) maintainEventsConnected(onScreenAfterEvents);
        }
        if (promptPreparationAbortRef.current === promptPreparationAbort) promptPreparationAbortRef.current = null;
        promptPreparationAbort.signal.removeEventListener("abort", onPromptPreparationAbort);
        if (pageMoved) {
          // The record belongs to the conversation this send was composed for - its key
          // as captured at the press, never the composer key read after the switch.
          if (sendDraftKey) markPendingSubmissionDispatched(sendDraftKey, submissionId);
        } else {
          beginDispatchRun();
        }
        promptRequestStarted = true;
        await sendAgentCommand(session.id, {
          type: "prompt",
          clientRunId,
          message,
          ...(piImages?.length ? { images: piImages } : {}),
        });
      } else {
        throw new Error("No active session for the prompt");
      }
      if (isSlashCommandPrompt && sentSessionId) {
        void waitForPromptSettlement(sentSessionId, promptRunId);
      }
      return true;
    } catch (e) {
      // A rejected preparation (stop, refusal, failure) ends the entrance at once: the row's
      // animation stops, the gate answers, and the catch below takes the prompt back.
      clearPromptEntrance();
      // The event connection is shared by the selected conversation. Opening a
      // different session can intentionally replace this send's pending SSE
      // handshake; that old operation must not surface its replacement as a
      // failed prompt (or restore its draft over the newly selected session).
      // The new session owns the UI now, so leave its optimistic state untouched.
      if (promptPreparationAbortRef.current === promptPreparationAbort) promptPreparationAbortRef.current = null;
      promptPreparationAbort.signal.removeEventListener("abort", onPromptPreparationAbort);
      if (sentSessionId && sessionIdRef.current !== sentSessionId) return false;
      const definitivelyRejected = !promptRequestStarted || isPromptRejectedError(e);
      const cancelledByStop = stoppingRef.current && definitivelyRejected;
      if (!cancelledByStop) console.error("Failed to send message:", e);
      if (cancelledByStop) {
        // Stop may have won the race with ensureEventsConnected, before the prompt POST was
        // sent. There will be no agent_end event in that case, so settle the local Stop here.
        stoppingRef.current = false;
        setStopping(false);
      }
      // A transport/proxy failure after dispatch is ambiguous: the server may
      // have accepted the prompt before the response was lost. Keep SSE alive
      // until server state confirms the run is idle.
      if (!definitivelyRejected && sentSessionId) {
        // A lost HTTP response is ambiguous: the runtime may already have accepted the
        // prompt. Reconcile against authoritative runtime state/history before deciding
        // whether to retire the durable composer draft or return it for a retry.
        let acceptedByServer = false;
        try {
          const statusResponse = await fetch(`/api/agent/${encodeURIComponent(sentSessionId)}`);
          if (statusResponse.ok) {
            const status = await statusResponse.json() as { running?: boolean; state?: AgentStateResponse };
            acceptedByServer = Boolean(status.running && (status.state?.isStreaming || status.state?.isPromptRunning));
            if (!acceptedByServer) {
              await loadSession(sentSessionId, false, true, { force: true });
              acceptedByServer = optimisticPendingMessageRef.current === null;
            }
          }
        } catch {
          // No authoritative answer: preserve the prompt and let the composer return it.
        }
        if (acceptedByServer) {
          void waitForPromptSettlement(sentSessionId, promptRunId);
          return true;
        }
        // The runtime did not confirm acceptance. Fall through to the ordinary rejection
        // recovery below, which removes the optimistic row and restores the original prompt.
      }
      if (optimisticStarted) {
        rpcPromptPendingRef.current = false;
        setMessages((prev) => {
          const optimisticIndex = prev.lastIndexOf(userMsg);
          return optimisticIndex === -1
            ? prev
            : [...prev.slice(0, optimisticIndex), ...prev.slice(optimisticIndex + 1)];
        });
        // The bubble is back out of the list, so the id queued for its slot is a surplus: left
        // in the queue it is taken by the next live row, and every live row after it is then
        // addressed by its neighbour's entry.
        dropQueuedLiveEntryId();
        optimisticUserMessageKeyRef.current = null;
        optimisticPendingMessageRef.current = null;
      }
      if (!cancelledByStop) addNotice({ type: "error", message: errorMessage(e) });
      restoreSubmission(message, images, sendDraftKey);
      // Rejection only describes this submission. Another tab or an event we
      // missed may still have a real run active for the same session, so keep
      // its SSE connection until server state says the wrapper is idle.
      if (sentSessionId) {
        void reconcileAgentState(sentSessionId);
        return false;
      }
      agentRunningRef.current = false;
      closeEvents();
      setAgentRunning(false);
      setAgentPhase(null);
      dispatch({ type: "end" });
      return false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stable store dispatch (see the snapshot site)
  }, [isNew, newSessionCwd, newSessionModel, session, ensureNewSession, ensureEventsConnected, maintainEventsConnected, promoteNewSession, waitForPromptSettlement, loadSession, addNotice, beginRunTiming, cancelEventStreamGrace, clearPromptEntrance, chatWorkspace, closeEvents, composerDraftKey, editDraftKey, reconcileAgentState, restoreSubmission, editEntryId, setEdit, branchSummarySessionIdRef, t, queueLiveEntryId, dropQueuedLiveEntryId, setMessages]);

  /**
   * Send Later: the prompt is scheduled, not sent. It becomes a `Scheduled task` of the
   * `Once` kind pointed at this conversation (`lib/send-later.ts`, `targetSessionId`), so
   * the existing scheduler, lease, run index and the Scheduled page all describe it — the
   * feature is the `Once` task with a target, not a second timer.
   *
   * The prompt is not sent, so it joins no transcript: the conversation shows it as a
   * waiting card — the moment's pill, the × that cancels, and the words in a dashed bubble —
   * derived from the task itself (components/ComposerSendLater.tsx `SendLaterPendingCard`),
   * and the run at the chosen moment delivers it here as an ordinary prompt. Nothing about
   * the conversation's state decides whether a send can be scheduled: a running, completed,
   * existing or brand-new session all take it.
   *
   * The composer a prompt's row opens ("Edit from here") is the exception, and the exception
   * is the conversation's state, not the schedule: a rewrite is a **branch**, so that row
   * moves the leaf to the edited prompt at the moment the reader schedules it, exactly as an
   * immediate send from the row does (`handleSend`'s `source === "edit"`). The old prompt and
   * its reply leave the conversation, and the waiting card's dashed bubble sits in their place.
   * The branch cannot be moved later by the run: the moment arrives hours on, and by then the
   * conversation has walked past that prompt — scheduling without the branch left the old
   * prompt on screen with the scheduled words appended below its reply, which is the report
   * "Send Later did not replace the prompt I edited". Because the branch is a `navigate_tree`,
   * that one send needs an idle conversation for the same reason pi refuses `navigate_tree`
   * mid-run, and it says so instead of scheduling a prompt that would land on the old branch.
   */
  const handleSendLater = useCallback(async (
    message: string,
    images?: AttachedImage[],
    at?: string,
    source: "dock" | "edit" = "dock",
  ): Promise<boolean> => {
    const trimmed = message.trim();
    if (!trimmed && !images?.length) return false;
    const sendDraftKey = source === "edit" ? editDraftKey : composerDraftKey;
    const atMs = at ? new Date(at).getTime() : Number.NaN;
    const cwdForTask = session?.cwd ?? newSessionCwd;
    if (!cwdForTask) {
      // Nothing to schedule into: the task's folder is the conversation's own, and a task with
      // no folder would run in a folder the reader never chose.
      addNotice({ type: "error", message: t("chat.sendLaterUnavailable") });
      // The moment comes back with the words: a scheduled prompt returned without its pill is a
      // prompt whose Send fires at once, the opposite of what the reader wrote it for.
      restoreSubmission(message, images, sendDraftKey, atMs);
      return false;
    }
    if (!sendLaterTimeIsValid(atMs)) {
      addNotice({ type: "error", message: t("chat.sendLaterPast") });
      restoreSubmission(message, images, sendDraftKey, atMs);
      return false;
    }

    // A rewrite from the prompt's own row is a rewrite, scheduled or not: the branch moves
    // now, so the conversation reads as the old prompt replaced by the waiting bubble.
    const editTarget = source === "edit" ? editEntryId : null;
    // The leaf the branch is moved off, kept so a schedule that fails puts the conversation
    // back where it was instead of leaving the reader on an empty branch with no task on it.
    let movedLeafFrom: string | null = null;
    if (editTarget) {
      if (agentRunningRef.current || bashRunningRef.current || branchSummaryHolds(branchSummarySessionIdRef.current, sessionIdRef.current)) {
        // pi refuses `navigate_tree` while a run is live, so the rewrite cannot branch — and
        // a prompt scheduled onto the un-moved leaf is the bug this branch exists to fix.
        // Nothing moves and nothing is created; the words stay in the row's box.
        addNotice({ type: "error", message: t("chat.sendLaterEditBusy") });
        restoreSubmission(message, images, sendDraftKey, atMs);
        return false;
      }
      const entryId = editTarget;
      movedLeafFrom = activeLeafIdRef.current;
      setEdit(null);
      if (!(await handleNavigateRef.current?.(entryId))) {
        // The refusal left the leaf where it was, so the prompt's row is still on screen:
        // re-arm its composer and hand the words back to it.
        setEdit(entryId);
        restoreSubmission(message, images, sendDraftKey, atMs);
        return false;
      }
    }

    // A Send Later prompt belongs to this conversation even when the page is still the
    // provisional New Session page. Reserve its real session identity now (without starting
    // an AgentSession or sending a prompt), so every later scheduled message from this page
    // targets the same durable session instead of independently creating new conversations.
    const optimisticKey = `send-later-${crypto.randomUUID()}`;
    let targetSessionId: string | null = session?.id ?? sessionIdRef.current ?? null;

    try {
      const targetSessionPromise = targetSessionId
        ? Promise.resolve(targetSessionId)
        : ensureNewSession();
      // Open the real conversation before beginning the prompt's entrance. On a provisional
      // New Session page this runs the same promotion transition as ordinary Send first, so
      // the project and branch pickers disappear before the Send Later row moves into chat.
      targetSessionId = await targetSessionPromise;
      if (!targetSessionId) {
        throw new Error("Unable to establish a conversation for this scheduled message");
      }
      if (!session && isNew
        && sessionIdRef.current === targetSessionId
        && sessionPropIdRef.current === null) {
        promoteNewSession(targetSessionId, 0, message);
        // Let AppShell commit the selected-session transition before arming the entrance.
        // Otherwise React can batch promotion and the optimistic row into one render, making
        // the prompt appear to move before the New Session composer has left the page.
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }

      // Only start the dock-row entrance after promotion. Existing sessions still take the
      // same immediate entrance path; a New Session page first completes its session switch.
      const entranceDone = source === "edit" ? Promise.resolve() : armPromptEntrance(optimisticKey);
      setSendLaterOptimistic({ key: optimisticKey, prompt: trimmed, images: images ?? [], atMs });
      await entranceDone;
      // A targeted Send Later run keeps the conversation's own tools; its task preset is
      // descriptive metadata, not the tool allow-list used by the run. Do not put the user's
      // Send Later gesture behind get_tools: a just-created session may still be binding
      // extensions, and that read used to delay the waiting card by several seconds. Keep the
      // conservative read-only value in the create request, then reconcile the label in the
      // background once the session can answer.
      const sendLaterToolPreset: ConcreteToolPreset | undefined =
        toolPreset !== CONFIGURED_TOOL_PRESET ? toolPreset : undefined;
      const createdTask = await createSendLaterTask(buildSendLaterTaskInput({
        ...(sendLaterToolPreset ? { toolPreset: sendLaterToolPreset } : {}),
        prompt: message,
        ...(images?.length ? { images: images.map(({ data, mimeType }) => ({ data, mimeType })) } : {}),
        cwd: cwdForTask,
        atMs,
        sessionId: targetSessionId,
        // The prompt this one replaces, when the schedule came from the prompt's own row. The
        // branch moved in the conversation above for the waiting card to read as a replacement;
        // this is the same branch carried to the run, hours later, on a session opened fresh.
        ...(editTarget ? { leafId: editTarget } : {}),
        // The Scheduled page names this row by the conversation it sends into — the row is
        // how the reader finds their way back to that chat, and "continue" names nothing.
        sessionTitle: session?.name || session?.firstMessage || null,
        model: displayModel,
        // The conversation's own level. `displayThinkingLevel` is the concrete one (the
        // composer's "auto" is resolved before it reaches here), and null means the session's
        // default — what a normal send of this prompt would use.
        thinkingLevel: displayThinkingLevel,
      }));
      // The create response is authoritative for this row. Publish it immediately so a slow
      // or starved list request cannot hide the waiting card, sidebar mark, or Scheduled row.
      // The shared app-events stream and a background list refresh then reconcile the rest of
      // the store; they must not hold up the gesture that just created the task.
      upsertScheduledTask(createdTask.task);
      // The real card has taken the optimistic row's slot in the dock.
      setSendLaterOptimistic(null);
      void refreshScheduledTasks();
      if (toolPreset === CONFIGURED_TOOL_PRESET && targetSessionId) {
        // The task already exists and its waiting card is visible. Resolve the configured
        // preset after the user-facing operation, then correct only the task's descriptive
        // preset. Targeted execution continues to use the target session's own live tools.
        void (async () => {
          const liveTools = await loadTools(targetSessionId);
          if (!liveTools) return;
          const resolvedPreset = getPresetFromTools(liveTools);
          if (!resolvedPreset || resolvedPreset === createdTask.task.toolPreset) return;
          try {
            const updated = await scheduledApi.update(createdTask.task.id, {
              expectedUpdatedAt: createdTask.task.updatedAt,
              toolPreset: resolvedPreset,
              ...(resolvedPreset === "default" || resolvedPreset === "full"
                ? { acknowledgeUnattendedWrites: true }
                : {}),
            });
            upsertScheduledTask(updated.task);
          } catch (error) {
            // The task may have been deleted while this best-effort metadata read was in flight.
            // A 404 is the expected result of that race, not an application failure worth logging.
            // The prompt is already scheduled; never turn reconciliation into a send error.
            if (!(error instanceof ScheduledApiError && error.status === 404)) {
              console.warn("Could not reconcile the Send Later tool preset:", error);
            }
          }
        })();
      }
      // Nothing is added to the transcript: the prompt waits as a task, and the conversation
      // shows it as a waiting card derived from that task (components/ComposerSendLater.tsx
      // `SendLaterPendingCard`, `pendingSendLaterTasks`). The bubble a normal send appends is
      // the prompt itself, and this prompt has not been sent — a second copy of the words in
      // the chat, one of them a lie about the moment, is what the reader has to reconcile.
      // When the moment arrives the run delivers the prompt here and the card goes away.
      //
      // The scheduled prompt is still a waiting card, not a transcript row. The page
      // was promoted above at the same lifecycle boundary as ordinary Send; clear its
      // submitted draft only now that task creation has succeeded.
      if (!session && isNew && targetSessionId
        && sessionIdRef.current === targetSessionId
        && source === "dock") {
        for (const key of new Set([sendDraftKey, targetSessionId])) {
          if (!key) continue;
          clearSentDraft(key);
          clearDeviceCopy(key);
        }
      }
      // No success toast: the conversation shows the waiting card the instant the task exists,
      // so the toast repeated the same news in a plate that covered the composer's own words.
      return true;
    } catch (error) {
      console.error("Failed to schedule the prompt:", error);
      // The dock row folds away and the gate opens: the prompt is on its way back to the
      // box, not stranded in a half-created schedule.
      setSendLaterOptimistic(null);
      clearPromptEntrance();
      addNotice({ type: "error", message: errorMessage(error) });
      if (editTarget) {
        // The branch moved and no task exists to fill it: put the conversation back on the
        // leaf it came from and re-open the prompt's row, so the words go back to the box
        // the reader typed them in rather than to a row no longer on screen.
        if (movedLeafFrom) await handleNavigateRef.current?.(movedLeafFrom);
        setEdit(editTarget);
      }
      restoreSubmission(message, images, sendDraftKey, atMs);
      return false;
    }
  }, [addNotice, armPromptEntrance, branchSummarySessionIdRef, clearPromptEntrance, composerDraftKey, displayModel, displayThinkingLevel, editDraftKey, editEntryId, isNew, loadTools, newSessionCwd, promoteNewSession, restoreSubmission, ensureNewSession, session, setEdit, t, toolPreset]);

  /**
   * **Send now** on a Send Later card, in the page's own hands. The reader pressed send:
   * the prompt is being sent, so it takes the ordinary send's beats — the waiting card
   * retires at the click (the in-flight filter, the dock folding closed on the same curve
   * as the card's ×), the prompt lands as the conversation's own user row with the
   * entrance animation a normal send plays and "Sending prompt...", and the run starts
   * with "Waiting for model..." at the dispatch boundary. For a folder-targeted row the
   * page also travels to the conversation (the same promotion a normal send performs) and
   * retargets the task at it. The sidebar's refreshing icon is asked for at the same
   * moment (`onSendNowRunningChange`) because the scheduler's `agent_start` lands seconds
   * later. The run's delivered entry is merged into this row by its words, so the prompt
   * prints once and carries the file's own entry id from then on. A failed send takes the
   * row back, the mark off, and the card returns with the task.
   *
   * A conversation already at work keeps the old shape: the scheduler's run is the only
   * mover (the delivered user entry joins through the stream's queue rules), so no
   * optimistic row is put up beside a streaming answer.
   */
  const handleSendNowTask = useCallback(async (task: ScheduledTaskView, dispatchRun = true, automaticRunId?: string, presentationSessionId?: string): Promise<void> => {
    const promptText = task.prompt;
    const imageBlocks = (task.images ?? []).length
      ? [
        ...(promptText.trim() ? [{ type: "text" as const, text: promptText }] : []),
        ...(task.images ?? []).map((img) => ({
          type: "image" as const,
          source: { type: "base64" as const, media_type: img.mimeType, data: img.data },
        })),
      ]
      : null;
    // The row's stable submission identity: the entrance gate plays on this exact committed
    // row (components/MessageView.tsx registers it), exactly as an ordinary send's does.
    const submissionId = crypto.randomUUID();
    const userMsg: AgentMessage = {
      role: "user",
      content: imageBlocks ?? promptText,
      timestamp: Date.now(),
      submissionId,
    } as AgentMessage;
    if (!dispatchRun && automaticRunId) {
      automaticScheduledPresentationRef.current.set(automaticRunId, {
        sessionId: presentationSessionId ?? task.targetSessionId ?? "",
        messageKey: userMessageKey(userMsg),
      });
    }
    // The task names the conversation this page is showing: the click can send into it here.
    const targetSessionId = presentationSessionId ?? task.targetSessionId ?? null;
    const localTarget = targetSessionId != null
      && (targetSessionId === sessionIdRef.current
        || targetSessionId === session?.id
        || (!dispatchRun && isNew && sessionIdRef.current === null));
    if (localTarget && (agentRunningRef.current || bashRunningRef.current)) {
      // Already at work: pi's queue rules own the delivery, so the scheduler's run stays the
      // only mover — the card retires when the delivered entry lands, as it always did.
      if (!dispatchRun) return;
      const { run } = await scheduledApi.run(task.id);
      await refreshScheduledTasks();
      if (run.status !== "running" && !run.sessionId) {
        throw new Error(run.error ?? t("chat.sendLaterPendingSendNowNoSession"));
      }
      return;
    }
    if (!dispatchRun && !localTarget) return;
    promptRunIdRef.current += 1;
    optimisticPendingMessageRef.current = userMsg;
    optimisticUserMessageKeyRef.current = userMessageKey(userMsg);
    agentRunningRef.current = true;
    pendingScrollToUserRef.current = true;
    if (dispatchRun) {
      sendNowInFlightRef.current = new Set([...sendNowInFlightRef.current, task.id]);
      setSendNowInFlight(sendNowInFlightRef.current);
    }
    cancelEventStreamGrace();
    // The row is the click's answer: it lands in the conversation (the New Session page
    // yields to it) with the prompt's words, before any session is opened.
    startTransition(() => {
      setMessages((prev) => [...prev, userMsg]);
      queueLiveEntryId("");
      setAgentRunning(true);
      setAgentPhase({ kind: "sending_prompt" });
      dispatch({ type: "start" });
      setPromptAnchorActive(true);
      promptAnchorActiveRef.current = true;
    });
    // The click put this conversation at work (the scheduler's own `agent_start` will take
    // the mark over from the running feed a few seconds later).
    if (localTarget) onSendNowRunningChange?.(targetSessionId);
    const entranceDone = armPromptEntrance(submissionId);
    const settleInFlight = () => {
      const next = new Set(sendNowInFlightRef.current);
      next.delete(task.id);
      sendNowInFlightRef.current = next;
      setSendNowInFlight(next);
    };
    // The row and its rollback belong to the page that received the click. Track the
    // session identity that owns that page so a late scheduler error cannot remove rows,
    // clear entry ids, or reset run state on a conversation the reader switched to.
    const originPageSessionId = sessionPropIdRef.current;
    let ownedSessionId: string | null = targetSessionId;
    let pageMoved = false;
    const takeBackRow = () => {
      optimisticPendingMessageRef.current = null;
      optimisticUserMessageKeyRef.current = null;
      agentRunningRef.current = false;
      const key = userMessageKey(userMsg);
      setMessages((prev) => prev.filter((m) => !(m.role === "user" && userMessageKey(m) === key)));
      dropQueuedLiveEntryId();
      setAgentRunning(false);
      setAgentPhase(null);
      dispatch({ type: "end" });
      clearPromptEntrance();
      onSendNowRunningChange?.(null);
    };
    try {
      if (localTarget) {
        // The task already names this conversation: the row's entrance is the only
        // preparation, and the run prompts it at the same dispatch boundary an ordinary
        // send's RPC crosses. A rejected entrance is the row's teardown by a conversation
        // switch - the run starts in the conversation the card lives in, not in the page.
        await entranceDone.catch(() => null);
        // The reader switched conversations while the entrance played: the run belongs
        // to the conversation the card lives in, so start it THERE — the send-now press
        // is honored — and touch nothing on the conversation now on screen: no phase
        // line, and no takeBackRow (the switch's reset already folded the row, and
        // dropQueuedLiveEntryId would steal the new page's tail entry id).
        const onScreen = sessionPropIdRef.current;
        if (onScreen !== targetSessionId) {
          pageMoved = true;
          clearPromptEntrance();
          if (!dispatchRun) {
            // A folder-targeted Send Later has no session until the timer fires. The runner
            // has now created it; promote this task's owning New Session page after the
            // same prompt entrance, rather than minting a second conversation.
            if (isNew && presentationSessionId && onScreen === null) {
              promoteNewSession(presentationSessionId, 1, promptText);
            }
            return;
          }
          const { run: movedRun } = await scheduledApi.run(task.id);
          await refreshScheduledTasks();
          settleInFlight();
          if (movedRun.status !== "running" && !movedRun.sessionId) {
            // Off screen: leave the task scheduled (its card returns on the refresh) and
            // say nothing in the conversation now shown.
            console.error("Send now for the departed conversation failed:", movedRun.error);
          }
          return;
        }
        if (!dispatchRun) {
          // The scheduler already owns this run. This path prepares only the UI; the backend
          // runner remains the one and only prompt dispatcher.
          return;
        }
        beginRunTiming();
        rpcPromptPendingRef.current = true;
        setAgentPhase({ kind: "waiting_model" });
        const { run } = await scheduledApi.run(task.id);
        if (run.status !== "running" && !run.sessionId) {
          throw new Error(run.error ?? t("chat.sendLaterPendingSendNowNoSession"));
        }
        await refreshScheduledTasks();
        settleInFlight();
        return;
      }
      const sid = await ensureNewSession();
      if (!sid) throw new Error(t("chat.sendLaterPendingSendNowNoSession"));
      // The mint is a server call; a click on another conversation can land during it
      // (the entrance gate is a second window). The send-now press is honored: the task
      // retargets at the minted conversation and runs there. The conversation now on
      // screen keeps nothing: no promotion (the stale closure read sessionIdRef — the
      // switched-to session — and rekeyed the new-session draft onto it, the prompt
      // reappearing in that composer), no "Waiting for model...", no timing.
      const onScreenAfterMint = sessionPropIdRef.current;
      pageMoved = onScreenAfterMint !== null && onScreenAfterMint !== sid;
      if (!pageMoved) ownedSessionId = sid;
      if (pageMoved) clearPromptEntrance();
      onSendNowRunningChange?.(sid);
      // The entrance first: the prompt travels into the row while the page waits to travel
      // with it, exactly as an ordinary send's dispatch gate orders these two movements.
      // A rejected entrance is the row's teardown by a conversation switch: the task runs in
      // the conversation it was composed for, and the prompt is never restored into the page.
      await entranceDone.catch(() => null);
      if (!pageMoved) {
        const onScreenAfterEntrance = sessionPropIdRef.current;
        if (onScreenAfterEntrance !== null && onScreenAfterEntrance !== sid) {
          pageMoved = true;
          clearPromptEntrance();
        }
      }
      if (!pageMoved) {
        // The page travels with the prompt: the same promotion a normal send performs at the
        // row's landing, so the welcome yields, the header names the conversation, and the
        // events this run produces arrive at a page that is watching them.
        promoteNewSession(sid, 1, promptText);
      }
      // The task is no longer a future moment: it names this conversation now, and the run
      // prompts it — the ordinary send's road, taken by the scheduler's own runner.
      await scheduledApi.update(task.id, { targetSessionId: sid });
      if (!pageMoved) {
        // A run becomes a run — timing and "Waiting for model..." — only as the run starts.
        beginRunTiming();
        rpcPromptPendingRef.current = true;
        setAgentPhase({ kind: "waiting_model" });
      }
      const { run } = await scheduledApi.run(task.id);
      if (run.status !== "running" && !run.sessionId) {
        if (pageMoved) {
          // Off screen: leave the task scheduled (its card returns on the refresh) and say
          // nothing in the conversation now shown.
          console.error("Send now for the departed conversation failed:", run.error);
          settleInFlight();
          return;
        }
        throw new Error(run.error ?? t("chat.sendLaterPendingSendNowNoSession"));
      }
      await refreshScheduledTasks();
      settleInFlight();
    } catch (error) {
      settleInFlight();
      if (!dispatchRun && automaticRunId) automaticScheduledPresentationRef.current.delete(automaticRunId);
      // A switch can happen after the entrance check too (including while the scheduler
      // request is in flight). Only roll the optimistic row back while this page still
      // owns it; the switched-to page's render/reset is authoritative for its own state.
      const currentPageMoved = ownedSessionId !== null
        ? sessionPropIdRef.current !== ownedSessionId
        : sessionPropIdRef.current !== originPageSessionId;
      if (!pageMoved && !currentPageMoved) takeBackRow();
      throw error;
    }
  }, [
    armPromptEntrance, beginRunTiming, cancelEventStreamGrace, clearPromptEntrance, dispatch,
    dropQueuedLiveEntryId, ensureNewSession, isNew, onSendNowRunningChange, promoteNewSession,
    queueLiveEntryId, session?.id, setMessages, t,
  ]);

  // Timer-started Send Later runs reuse the Send Now optimistic row and entrance animation.
  // This listener prepares presentation only: the scheduler remains the sole prompt dispatcher.
  // The runner gives a connected page a bounded head start; with no browser connected, it proceeds.
  useEffect(() => {
    const unsubscribe = onScheduledTaskEvent((event) => {
    if (event.type === "run_preparing") {
      const visibleSessionId = sessionIdRef.current ?? session?.id ?? null;
      const ownsExistingConversation = visibleSessionId !== null && event.sessionId === visibleSessionId;
      const ownsFolderPage = visibleSessionId === null
        && isNew
        && Boolean(newSessionCwd)
        && readSendLaterDockIds(newSessionCwd).includes(event.taskId);
      if (!ownsExistingConversation && !ownsFolderPage) return;
      // This hook has one optimistic-message slot. A prior timer-started delivery may
      // already have put its row in the transcript while its real user entry is still in
      // flight. Do not let a later Send Later overwrite that slot: the earlier delivery
      // would then fail to replace its own row and would be appended as a duplicate.
      if (agentRunningRef.current || bashRunningRef.current
        || optimisticPendingMessageRef.current !== null
        || optimisticUserMessageKeyRef.current !== null) return;
      if (automaticScheduledPresentationRef.current.has(event.runId)
        || automaticScheduledPreparationRequestsRef.current.has(event.runId)) return;
      automaticScheduledPreparationRequestsRef.current.add(event.runId);
      void scheduledApi.get(event.taskId).then(({ task }) => {
        if (!automaticScheduledPreparationRequestsRef.current.has(event.runId)) return;
        const currentSessionId = sessionIdRef.current ?? session?.id ?? null;
        const stillOwnsExistingConversation = currentSessionId !== null && currentSessionId === event.sessionId;
        const stillOwnsFolderPage = currentSessionId === null
          && isNew
          && Boolean(newSessionCwd)
          && newSessionCwd === task.cwd
          && readSendLaterDockIds(newSessionCwd).includes(event.taskId);
        if ((!stillOwnsExistingConversation && !stillOwnsFolderPage)
          || (task.targetSessionId && task.targetSessionId !== event.sessionId)
          || agentRunningRef.current
          || bashRunningRef.current
          || optimisticPendingMessageRef.current !== null
          || optimisticUserMessageKeyRef.current !== null
          || automaticScheduledPresentationRef.current.has(event.runId)) {
          automaticScheduledPreparationRequestsRef.current.delete(event.runId);
          return;
        }
        return handleSendNowTask(task, false, event.runId, event.sessionId);
      }).catch((error) => {
        automaticScheduledPreparationRequestsRef.current.delete(event.runId);
        automaticScheduledPresentationRef.current.delete(event.runId);
        console.warn("Could not prepare the Send Later transcript row:", error);
      });
      return;
    }
    if (event.type === "run_started") {
      automaticScheduledPreparationRequestsRef.current.delete(event.runId);
      automaticScheduledPresentationRef.current.delete(event.runId);
      return;
    }
    if (event.type === "run_finished") {
      automaticScheduledPreparationRequestsRef.current.delete(event.runId);
      const pending = automaticScheduledPresentationRef.current.get(event.runId);
      if (!pending) return;
      automaticScheduledPresentationRef.current.delete(event.runId);
      // No run_started means the runner never accepted the prompt. Take back only this run's
      // optimistic row, and only while its originating conversation is still on screen.
      if ((sessionIdRef.current ?? session?.id ?? null) !== pending.sessionId) return;
      optimisticPendingMessageRef.current = null;
      optimisticUserMessageKeyRef.current = null;
      agentRunningRef.current = false;
      rpcPromptPendingRef.current = false;
      setMessages((prev) => prev.filter((message) => userMessageKey(message) !== pending.messageKey));
      dropQueuedLiveEntryId();
      setAgentRunning(false);
      setAgentPhase(null);
      dispatch({ type: "end" });
      clearPromptEntrance();
      onSendNowRunningChange?.(null);
    }
    });
    const releaseStream = retainScheduledTaskStream();
    return () => {
      unsubscribe();
      releaseStream();
    };
  }, [clearPromptEntrance, dispatch, dropQueuedLiveEntryId, handleSendNowTask, isNew, newSessionCwd, onSendNowRunningChange, session?.id, setMessages]);

  const executeBash = useCallback(async (command: string, excludeFromContext: boolean) => {
    if (agentRunningRef.current || bashRunningRef.current) return;
    const inputText = `${excludeFromContext ? "!!" : "!"}${command}`;
    if (chatWorkspace) {
      addNotice({ type: "error", message: t("chat.chatOnlyNoShell") });
      restoreSubmission(inputText, undefined, composerDraftKey);
      return;
    }
    bashRunningRef.current = true;
    setPendingBash({ command, excludeFromContext, output: "" });
    setBashRunning(true);
    try {
      const sid = sessionIdRef.current ?? session?.id ?? await ensureNewSession();
      if (!sid) throw new Error("Unable to create a session for the shell command");
      // The reader switched conversations while this command's session was being minted.
      // The command runs in the conversation it was composed for; the conversation now on
      // screen keeps nothing: the minted session's stream never opens over it, its
      // transcript is never loaded into it, and the departed page is never promoted.
      const onScreen = sessionPropIdRef.current;
      const pageMoved = onScreen !== null && onScreen !== sid;
      let connectedSid: string | null = null;
      if (pageMoved) {
        // The live "!" overlay belongs to the page that is gone; the switch's reset has
        // taken it back. The output streams into the minted conversation's own file.
        bashRunningRef.current = false;
        setBashRunning(false);
        setPendingBash(null);
      } else {
        // Connect SSE before dispatching: `bash_execution_update` chunks stream
        // through the per-session event stream, without which a long `!command`
        // shows nothing until it finishes.
        await ensureEventsConnected(sid);
        connectedSid = sid;
      }
      await sendAgentCommand(sid, {
        type: "bash",
        command,
        excludeFromContext,
      });
      const onScreenAfterRun = sessionPropIdRef.current;
      if (onScreenAfterRun !== null && onScreenAfterRun !== sid) {
        // The command ran in a conversation the reader has left (switched during the
        // run): its output belongs to its file, never to the transcript on screen.
        if (connectedSid === sid) {
          closeEvents();
          maintainEventsConnected(onScreenAfterRun);
        }
        return;
      }
      await loadSession(sid);
      promoteNewSession(sid, 1, inputText);
    } catch (e) {
      console.error("Failed to execute shell command:", e);
      addNotice({ type: "error", message: errorMessage(e) });
      restoreSubmission(inputText, undefined, composerDraftKey);
    } finally {
      bashRunningRef.current = false;
      setPendingBash(null);
      setBashRunning(false);
    }
  }, [addNotice, chatWorkspace, closeEvents, composerDraftKey, ensureEventsConnected, ensureNewSession, loadSession, maintainEventsConnected, promoteNewSession, restoreSubmission, session, t]);
  executeBashRef.current = executeBash;

  const handleAbort = useCallback(async () => {
    if (stoppingRef.current) return;
    // The same fallback a send uses: a new session's reserve puts its id in sessionIdRef
    // long before the first prompt's POST answers, and the session prop covers a page that
    // opened an existing conversation. Requiring the ref alone is what made a Stop clicked
    // in the first seconds of a new session do nothing at all.
    const sid = sessionIdRef.current ?? session?.id ?? null;
    // The press is acknowledged now: the disc reads Stopping from this press on. An
    // accepted Stop settles this page's view of the run (settleStoppedRun) - the server
    // applies the Stop signal synchronously and answers immediately, and a run that
    // ignores the signal emits no settle frame to wait for. A refused Stop clears the
    // acknowledgement and says so.
    stoppingRef.current = true;
    setStopping(true);
    const promptPreparation = promptPreparationAbortRef.current;
    if (promptPreparation) {
      promptPreparationAbortRef.current = null;
      promptPreparation.abort();
    }
    if (bashRunningRef.current) {
      if (sid) {
        try {
          await sendAgentCommand(sid, { type: "abort_bash" });
        } catch (e) {
          console.error("Failed to abort bash:", e);
        }
      }
      stoppingRef.current = false;
      setStopping(false);
      return;
    }
    if (!sid) {
      // A new session whose id has not been minted yet: the in-flight ensureNewSession will
      // mint it. Record the Stop and send it the moment the id exists - the first seconds of
      // a new conversation have a stop now, and it lands the moment the id does.
      if (isNew && (ensuringNewSessionRef.current || newSessionCwd)) {
        pendingStopBeforeIdRef.current = true;
      } else {
        stoppingRef.current = false;
        setStopping(false);
      }
      return;
    }
    const runId = promptRunIdRef.current;
    const sessionGeneration = sessionGenerationRef.current;
    const accepted = await requestSessionStop(sid, promptClientRequestIdRef.current ?? undefined);
    // Accepted: the runtime holds the signal and the wrapper's forced teardown is armed,
    // so the conversation is stopped as far as this page is concerned - settle the run's
    // view at once. A run boundary crossed during the POST (a new run, a session switch)
    // refuses the settle, and that run breathes honestly.
    if (accepted) settleStoppedRun(runId, sessionGeneration);
  }, [isNew, newSessionCwd, requestSessionStop, session, settleStoppedRun]);

  const { handleAbortRetry, handleSetAutomation } = useSessionAutomationActions<AgentStateResponse>({
    sessionIdRef, setAutomation, addNotice, resync: syncLiveModel,
  });

  const handleFork = useCallback(async (entryId: string) => {
    if (bashRunningRef.current) return;
    const sid = sessionIdRef.current;
    if (!sid) return;
    setForkingEntryId(entryId);
    try {
      const result = await sendAgentCommand<{ cancelled?: boolean; newSessionId?: string }>(sid, {
        type: "fork",
        entryId,
      });
      const { cancelled, newSessionId } = result ?? {};
      if (!cancelled && newSessionId) {
        onSessionForked?.(newSessionId);
      }
    } catch (e) {
      console.error("Fork failed:", e);
      addNotice({ type: "error", message: t("chat.forkFailed", { error: errorMessage(e) }) });
    } finally {
      setForkingEntryId(null);
    }
  }, [addNotice, onSessionForked, t]);
  /**
   * "Branch in new chat" on a finished reply: pi's `fork_branch` copies the branch
   * that ends at this entry — the reply itself included — into a new session file,
   * and leaves this session running (unlike `fork`, which copies only what comes
   * before the entry, and unlike `clone`, which refuses mid-turn). The browser moves
   * to the copy, as with the sidebar's Fork.
   */
  const handleBranchInNewChat = useCallback(async (entryId: string) => {
    if (bashRunningRef.current) return;
    const sid = sessionIdRef.current;
    if (!sid) return;
    setForkingEntryId(entryId);
    try {
      const result = await sendAgentCommand<{ cancelled?: boolean; newSessionId?: string }>(sid, {
        type: "fork_branch",
        entryId,
      });
      const { cancelled, newSessionId } = result ?? {};
      if (!cancelled && newSessionId) {
        onSessionForked?.(newSessionId);
      }
    } catch (e) {
      console.error("Branch in new chat failed:", e);
      addNotice({ type: "error", message: t("chat.forkFailed", { error: errorMessage(e) }) });
    } finally {
      setForkingEntryId(null);
    }
  }, [addNotice, onSessionForked, t]);

  const handleNavigate = useCallback(async (entryId: string): Promise<boolean> => {
    if (bashRunningRef.current) return false;
    const sid = sessionIdRef.current;
    if (!sid) return false;
    try {
      const result = await sendAgentCommand<{ cancelled?: boolean }>(sid, {
        type: "navigate_tree",
        targetId: entryId,
      });
      if (result?.cancelled || sessionIdRef.current !== sid) return false;
      // The leaf moved without the file changing: the read's revision moves (the leaf is part of
      // it), and the read must **apply** — force so it cannot join an in-flight read of the old
      // leaf, rebranch so the keeps designed for a lagging read never preserve the abandoned
      // branch on screen. The windowMerge head rule still protects older pages the reader
      // scrolled in: rows above the branch point are shared trunk.
      await loadSession(sid, false, false, { force: true, rebranch: true });
      return sessionIdRef.current === sid;
    } catch (e) {
      console.error("Failed to navigate:", e);
      addNotice({ type: "error", message: t("chat.navigateFailed", { error: errorMessage(e) }) });
      return false;
    }
  }, [addNotice, loadSession, t]);
  handleNavigateRef.current = handleNavigate;

  const handleLeafChange = useCallback(async (leafId: string | null, options?: LeafChangeOptions) => {
    // pi refuses navigate_tree mid-run: it moves the one leaf the running agent
    // appends to. Switching only the view would render the live run under
    // another branch, so the switch waits for the run like the server does.
    if (bashRunningRef.current || agentRunningRef.current || isCompacting || branchSummaryHolds(branchSummarySessionIdRef.current, sessionIdRef.current)) return;
    if (options?.summarize && leafId) {
      await summarizeAndNavigate(leafId, options.customInstructions);
      return;
    }
    setActiveLeafId(leafId);
    activeLeafIdRef.current = leafId;
    const sid = sessionIdRef.current;
    if (!sid) return;
    // A branch switch invalidates both page directions. Clear the old branch window before
    // starting the replacement read so a shared ancestor cursor cannot mix sibling rows.
    historyBranchTokenRef.current = null;
    historyWindowDirectionRef.current = "newer";
    contextPageIdRef.current += 1;
    contextLoadIdRef.current += 1;
    historyCursorRef.current = null;
    historyAfterCursorRef.current = null;
    newerBoundaryEntryIdRef.current = null;
    dispatchHistoryRows({
      type: "page", direction: "replace", messages: [], entryIds: [],
      olderCursor: null, hasOlder: false, newerCursor: null, hasNewer: false, branchToken: null,
    });
    setData((previous) => previous ? {
      ...previous,
      leafId,
      context: {
        ...previous.context,
        messages: [],
        entryIds: [],
        oldestEntryId: null,
        newestEntryId: null,
        hasMore: false,
        hasLater: false,
        branchToken: leafId ?? "empty",
        cursorFound: true,
      },
    } : previous);
    const loaded = await loadContext(sid, leafId);
    if (loaded && leafId && sessionIdRef.current === sid) {
      // The view already shows the chosen branch; if the agent's pointer cannot
      // follow, the next prompt would continue the old one — say so.
      sendAgentCommand(sid, { type: "navigate_tree", targetId: leafId }).catch((e) => {
        if (sessionIdRef.current !== sid) return;
        addNotice({ type: "error", message: t("chat.navigateFailed", { error: errorMessage(e) }) });
      });
    }
  }, [addNotice, branchSummarySessionIdRef, isCompacting, loadContext, setData, summarizeAndNavigate, t]);

  const handleModelChange = useCallback(async (provider: string, modelId: string) => {
    if (isNew) {
      const selectedModel = { provider, modelId };
      newSessionModelOverrideRef.current = selectedModel;
      setNewSessionModel(selectedModel);
      setPendingModel(selectedModel);
      // The new model's automatic level, which a pick hides until it goes back to automatic.
      setDefaultThinkingLevel(
        asConcreteThinkingLevel(thinkingLevelPinsRef.current[`${provider}/${modelId}`]) ?? defaultThinkingLevelRef.current,
      );
      const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
      if (!sid) return;
      // A session already started behind the composer (a `/` menu, the System panel) runs the
      // level a start with these picks would: pi's set_model takes the new model's own level or
      // the default instead, while the composer still showed the pick (#1986).
      const stillShown = () => sessionHookMountedRef.current && sessionIdRef.current === sid
        && newSessionModelOverrideRef.current === selectedModel;
      try {
        await sendAgentCommand(sid, { type: "set_model", provider, modelId });
        if (!stillShown()) return;
        // Read once pi has switched: a level picked meanwhile may have reached it first.
        const startLevel = thinkingLevelOverrideRef.current
          ?? asConcreteThinkingLevel(thinkingLevelPinsRef.current[`${provider}/${modelId}`]);
        if (startLevel) {
          await sendAgentCommand(sid, { type: "set_thinking_level", level: startLevel });
        } else {
          // Without a pick or pin the composer shows the level pi took, as a start's answer does.
          const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`).catch(() => null);
          const d = res?.ok ? await res.json().catch(() => null) as { state?: AgentStateResponse } | null : null;
          const level = asConcreteThinkingLevel(d?.state?.thinkingLevel);
          if (level && stillShown() && thinkingLevelOverrideRef.current === null) setDefaultThinkingLevel(level);
        }
      } catch (e) {
        console.error("Failed to set model:", e);
      }
      return;
    }
    const sid = sessionIdRef.current;
    if (!sid || modelSwitchPendingRef.current) return;
    const target = { provider, modelId };
    const previousOverride = currentModelOverride;
    modelSwitchPendingRef.current = true;
    setCurrentModelOverride(target);
    setModelSwitching(true);
    // C2 (upstream #1527): a switch during a run applies from the run's next
    // model request, as the reasoning level does. Reading the file then would
    // swap the run's messages under the stream, so take the model and level
    // from the live state; the run's end reads the file.
    const midRun = agentRunningRef.current || bashRunningRef.current;
    const syncLiveState = async () => {
      const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`).catch(() => null);
      const d = res?.ok ? await res.json().catch(() => null) as { state?: AgentStateResponse } | null : null;
      if (d?.state && sessionHookMountedRef.current && sessionIdRef.current === sid) syncLiveModel(d.state);
    };
    try {
      const selected = await sendAgentCommand<{ provider: string; id: string }>(sid, { type: "set_model", provider, modelId });
      setLiveModel({ provider: selected.provider, modelId: selected.id });
      modelSwitchPendingRef.current = false;
      if (midRun) {
        setCurrentModelOverride(null);
        await syncLiveState();
      } else {
        // Pi persists model_change synchronously. Reload the canonical session so
        // the model, thinking level, and active leaf all advance together.
        await loadSession(sid);
      }
    } catch (e) {
      console.error("Failed to set model:", e);
      modelSwitchPendingRef.current = false;
      setCurrentModelOverride(previousOverride);
      addNotice({
        type: "error",
        message: `Failed to switch model: ${errorMessage(e)}`,
      });
      // A failed response can still follow a server-side write (for example, a
      // dropped connection), so let the server settle the displayed model.
      if (midRun) await syncLiveState();
      else await loadSession(sid, false, true);
    } finally {
      modelSwitchPendingRef.current = false;
      setModelSwitching(false);
    }
  }, [addNotice, currentModelOverride, isNew, loadSession, setNewSessionModel, syncLiveModel, setDefaultThinkingLevel]);

  const handleCompact = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid || isCompacting) return;
    setIsCompacting(true);
    setCompactError(null);
    setCompactNotice(null);
    setCompactResult(null);
    try {
      const result = await sendAgentCommand<CompactCommandResult>(sid, { type: "compact" });
      setCompactResult(readCompactResult(result, "manual"));
      // includeState: manual compact ends no model run, so no agent_end ever
      // refreshes contextUsage — the ring would keep the pre-compact percentage
      // until the next turn (PR #38).
      await loadSession(sid, true, true);
    } catch (e) {
      reportCompactFailure(errorMessage(e));
    } finally {
      setIsCompacting(false);
    }
  }, [isCompacting, loadSession, reportCompactFailure, setCompactNotice]);

  const loadModels = useCallback(async (signal?: AbortSignal) => {
    const modelCwd = newSessionCwd ?? session?.cwd ?? "";
    const modelsUrl = modelCwd ? `/api/models?cwd=${encodeURIComponent(modelCwd)}` : "/api/models";
    let d: ModelsResponse;
    try {
      const res = await fetch(modelsUrl, signal ? { signal } : undefined);
      if (!res.ok) {
        let detail = "";
        try {
          const body: unknown = await res.json();
          if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
            detail = body.error;
          }
        } catch (e) {
          if (e instanceof DOMException && e.name === "AbortError") throw e;
          // Non-JSON error responses fall back to the HTTP status.
        }
        throw new Error(detail || `Failed to load models (HTTP ${res.status})`);
      }
      d = await res.json() as ModelsResponse;
      signal?.throwIfAborted();
    } catch (e) {
      if (!signal?.aborted && !(e instanceof DOMException && e.name === "AbortError")) {
        setModelError(errorMessage(e));
      }
      throw e;
    }
    setModelNames(d.models);
    setModelError(d.modelError ?? null);
    setModelScopeWarnings(d.modelScopeWarnings ?? []);
    setModelThinkingLevels(d.thinkingLevels ?? {});
    setModelThinkingLevelMaps(d.thinkingLevelMaps ?? {});
    const nextModelList = d.modelList ?? [];
    setModelList(nextModelList);
    const displayDefaultModel = d.defaultModel
      ? nextModelList.find((m) => m.id === d.defaultModel?.modelId && m.provider === d.defaultModel?.provider)
      : undefined;
    setNewSessionDefaultModel(displayDefaultModel
      ? { provider: displayDefaultModel.provider, modelId: displayDefaultModel.id }
      : null);
    thinkingLevelPinsRef.current = d.thinkingLevelPins ?? {};
    defaultThinkingLevelRef.current = asConcreteThinkingLevel(d.defaultThinkingLevel);
    setSavedDefaultThinkingLevel(asConcreteThinkingLevel(d.savedDefaultThinkingLevel));
    if (isNew && !sessionIdRef.current) {
      // The first listed model is not necessarily the runtime's automatic choice.
      // An `enabledModels` pattern may pin a thinking level (`anthropic/*:high`).
      // Like pi, apply it to the model a new session starts with.
      const pinned = displayDefaultModel && d.thinkingLevelPins?.[`${displayDefaultModel.provider}/${displayDefaultModel.id}`];
      if (thinkingLevelOverrideRef.current === null) {
        setDefaultThinkingLevel(
          asConcreteThinkingLevel(pinned) ?? defaultThinkingLevelRef.current,
        );
      }
    }
  }, [isNew, newSessionCwd, session?.cwd, setDefaultThinkingLevel]);

  // Picking a model or reasoning level is session-scoped, as in the TUI. The
  // selectors' star is the explicit Ctrl+S equivalent: it saves the global
  // default new sessions start with and also selects it for this chat.
  const saveDefaultPreferences = useCallback(async (
    edit: { provider: string; modelId: string } | { thinkingLevel: ConcreteThinkingLevel },
  ) => {
    const cwd = newSessionCwd ?? session?.cwd;
    const res = await fetch("/api/models/default", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...(cwd ? { cwd } : {}), ...edit }),
    });
    if (res.ok) return;
    let detail = "";
    try {
      const body: unknown = await res.json();
      if (body && typeof body === "object" && "error" in body && typeof body.error === "string") detail = body.error;
    } catch {
      // Non-JSON error responses fall back to the HTTP status.
    }
    throw new Error(detail || `HTTP ${res.status}`);
  }, [newSessionCwd, session?.cwd]);

  const reloadModelsQuietly = useCallback(() => {
    // The star already updated the marker; a failed refresh keeps the old list.
    loadModels().catch(() => {});
  }, [loadModels]);

  const handleSetDefaultModel = useCallback(async (provider: string, modelId: string) => {
    try {
      await saveDefaultPreferences({ provider, modelId });
    } catch (e) {
      addNotice({ type: "error", message: `Failed to save default model: ${errorMessage(e)}` });
      return;
    }
    addNotice({ type: "success", message: `Default model: ${provider}/${modelId}` });
    setNewSessionDefaultModel({ provider, modelId });
    if (displayModel?.provider !== provider || displayModel?.modelId !== modelId) {
      await handleModelChange(provider, modelId);
    }
    reloadModelsQuietly();
  }, [addNotice, displayModel, handleModelChange, reloadModelsQuietly, saveDefaultPreferences]);

  /**
   * Fork this session into a side chat and open its tab: `/side`, the Agents
   * switcher and the selected-text popover (C1). `prompt` is its first message,
   * `name` what to call it instead of that message's first line. Answers the
   * refusal to show, or null.
   */
  const startSideChat = useCallback(async (prompt: string | null, name?: string): Promise<string | null> => {
    // The route refuses these too; a tab has nowhere to open another tab from.
    const relationKind = opts.session?.relation?.kind;
    if (relationKind === "side" || relationKind === "subagent") return t(SIDE_REFUSAL_MESSAGES[relationKind]);
    // No ensureNewSession(): forking a session that does not exist yet has nothing to inherit.
    const sourceId = sessionIdRef.current;
    if (!sourceId) return t("sideChat.error.noSession");
    const result = await createSideChat(sourceId, t, name);
    if ("error" in result) return result.error;
    onSideSession?.(result.session, prompt);
    return null;
  }, [onSideSession, opts.session?.relation?.kind, t]);

  const handleBuiltinSlashCommand = useCallback(async (text: string): Promise<BuiltinSlashCommandResult> => {
    if (!text.startsWith("/")) return { handled: false };
    const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (!match) return { handled: false };

    const [, commandName, rawArgs = ""] = match;
    const args = rawArgs.trim();
    if (commandName === "side") {
      // Before ensureNewSession(): a fresh composer has nothing to fork.
      const error = await startSideChat(args || null);
      if (error) addNotice({ type: "error", message: error });
      return error ? { handled: true, error } : { handled: true, action: "openSideChat" };
    }
    const sid = sessionIdRef.current ?? await ensureNewSession();
    const complete = (result: BuiltinSlashCommandResult): BuiltinSlashCommandResult => {
      if (!result.handled) return result;
      if (result.error) {
        addNotice({ type: "error", message: result.error });
      } else if (!result.action) {
        // A command that opens a panel says nothing: the panel is the answer.
        addNotice({ type: "success", message: result.message ?? "Command completed" });
      }
      return result;
    };

    try {
      switch (commandName) {
        case "compact": {
          if (!sid || isCompacting) return complete({ handled: true, error: "No active session to compact" });
          setIsCompacting(true);
          setCompactError(null);
          setCompactNotice(null);
          setCompactResult(null);
          const result = await sendAgentCommand<CompactCommandResult>(sid, {
            type: "compact",
            ...(args ? { customInstructions: args } : {}),
          });
          setCompactResult(readCompactResult(result, "manual"));
          // includeState refreshes contextUsage — see handleCompact (PR #38).
          if (await loadSession(sid, true, true)) promoteNewSession(sid);
          return complete({ handled: true, message: "Compacted context" });
        }

        case "auto-compact": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          // Read the live wrapper (this POST starts it if idle) so the toggle
          // follows settings.json, not the React default of `true`.
          const liveState = await sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" });
          const nextEnabled = !(liveState?.autoCompactionEnabled ?? true);
          await sendAgentCommand(sid, {
            type: "set_auto_compaction",
            enabled: nextEnabled,
          });
          setAutomation((prev) => ({ ...prev, autoCompactionEnabled: nextEnabled }));
          return complete({
            handled: true,
            message: nextEnabled
              ? "Auto-compaction enabled"
              : "Auto-compaction disabled",
          });
        }

        case "reload": {
          if (!sid) return complete({ handled: true, error: "No active session to reload" });
          await sendAgentCommand(sid, { type: "reload" });
          await Promise.all([
            loadSession(sid, false, true),
            loadTools(sid),
            loadSlashCommands(),
            loadModels(),
          ]);
          return complete({ handled: true, message: "Reloaded session resources" });
        }

        case "name": {
          if (!sid) return complete({ handled: true, error: "No active session to name" });
          if (!args) return complete({ handled: true, error: "Usage: /name <name>" });
          await sendAgentCommand(sid, { type: "set_session_name", name: args });
          if (await loadSession(sid)) promoteNewSession(sid);
          return complete({ handled: true, message: `Session renamed to ${args}` });
        }

        case "session": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          const sessionGeneration = sessionGenerationRef.current;
          const runId = promptRunIdRef.current;
          const stats = await sendAgentCommand<SessionStatsInfo>(sid, { type: "get_session_stats" });
          if (
            sessionIdRef.current !== sid
            || sessionGenerationRef.current !== sessionGeneration
            || promptRunIdRef.current !== runId
          ) return { handled: true };
          if (stats) {
            setSessionStatsOverride(stats);
            if (stats.contextUsage !== undefined) setContextUsage(stats.contextUsage ?? null);
          }
          onSessionStatsPanelOpen?.();
          return complete({ handled: true, action: "openSessionStats" });
        }

        case "mcp": {
          // Only a bare /mcp, and only when pi's built-in MCP extension owns it or
          // nothing does (lib/mcp-command.ts): another extension's /mcp is sent as
          // before, and so is every subcommand, since `/mcp login`, `logout` and
          // `reconnect` act on this session's own connections. Returning before
          // onSend leaves no "/mcp" bubble and no sidebar row for a new chat; a
          // streaming run is not touched.
          if (args || !onOpenSettings) return { handled: false };
          const commands = await slashCommandsForCommand();
          if (!commands || !bareMcpOpensSettings(commands)) return { handled: false };
          onOpenSettings("mcp");
          return complete({ handled: true, action: "openSettings" });
        }

        case "bg-tasks": {
          // The extension's `/bg-tasks` opens its task manager, which is a TUI component: sent
          // here it draws its rows as text in the chat. The app has the same surface as the
          // header's card, fed by the extension's own host frames, so the command opens that —
          // and only when the extension owns the command (`lib/background-tasks/command.ts`): a
          // prompt template named `bg-tasks` expands, and another extension's command of the same
          // name belongs to its owner. No pi-web-only field is asked of the extension.
          const commands = await slashCommandsForCommand();
          if (!commands || !bgTasksCommandOpensPanel(`/${commandName}${args ? ` ${args}` : ""}`, commands)) {
            return { handled: false };
          }
          onOpenBackgroundTasks?.();
          return complete({ handled: true, action: "openBackgroundTasks" });
        }

        case "copy": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          const data = await sendAgentCommand<LastAssistantTextResponse>(sid, { type: "get_last_assistant_text" });
          const textToCopy = data?.text ?? "";
          if (!textToCopy) return complete({ handled: true, error: "No assistant message to copy" });
          await navigator.clipboard.writeText(textToCopy);
          return complete({ handled: true, message: "Copied last assistant message" });
        }

        case "clone": {
          if (!sid) return complete({ handled: true, error: "No active session to clone" });
          if (agentRunningRef.current || bashRunningRef.current) {
            return complete({ handled: true, error: "Cannot clone while the session is running" });
          }
          const result = await sendAgentCommand<{ cancelled?: boolean; newSessionId?: string }>(sid, {
            type: "clone",
            leafId: activeLeafId,
          });
          if (result?.cancelled || !result?.newSessionId) {
            return complete({ handled: true, error: "Cannot clone an empty or unsaved session" });
          }
          const completed = complete({ handled: true, message: "Cloned current session branch" });
          onSessionForked?.(result.newSessionId);
          return completed;
        }

        default:
          return { handled: false };
      }
    } catch (e) {
      const message = errorMessage(e);
      if (commandName === "compact" && compactNoopMessage(message)) {
        // The composer banner already says why; an error toast on top would repeat it.
        reportCompactFailure(message);
        return { handled: true };
      }
      return complete({ handled: true, error: message });
    } finally {
      if (commandName === "compact") setIsCompacting(false);
    }
  }, [activeLeafId, addNotice, reportCompactFailure, ensureNewSession, startSideChat, isCompacting, loadModels, loadSession, loadSlashCommands, loadTools, promoteNewSession, onOpenBackgroundTasks, onOpenSettings, onSessionForked, onSessionStatsPanelOpen, slashCommandsForCommand, setAutomation, setCompactNotice]);

  // Let AgentSession.prompt decide atomically whether to queue against the
  // current run or start a new turn if it settled while the request was in
  // flight. Direct steer/followUp calls can strand a message in an idle queue.
  const sendStreamingPrompt = useCallback(async (
    message: string,
    behavior: "steer" | "followUp",
    images?: AttachedImage[],
  ) => {
    const sid = sessionIdRef.current;
    const restore = () => restoreSubmission(message, images, composerDraftKey);
    if (!sid) {
      restore();
      addNotice({ type: "error", message: "No active session for the queued message" });
      return;
    }
    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    try {
      await sendAgentCommand(sid, {
        type: "prompt",
        message,
        streamingBehavior: behavior,
        ...(piImages?.length ? { images: piImages } : {}),
      });
    } catch (e) {
      console.error("Failed to submit streaming prompt:", e);
      // A transport failure after dispatch is ambiguous: the server may have
      // accepted the queued prompt before the response was lost. Restoring in
      // that case would invite a duplicate turn.
      if (isPromptRejectedError(e)) restore();
      addNotice({
        type: "error",
        message: errorMessage(e),
      });
    }
  }, [addNotice, composerDraftKey, restoreSubmission]);

  const handleSteer = useCallback(async (message: string, images?: AttachedImage[]) => {
    await sendStreamingPrompt(message, "steer", images);
  }, [sendStreamingPrompt]);

  const handlePromptWithStreamingBehavior = useCallback(async (
    message: string,
    behavior: "steer" | "followUp",
    images?: AttachedImage[],
  ) => {
    await sendStreamingPrompt(message, behavior, images);
  }, [sendStreamingPrompt]);

  const handleFollowUp = useCallback(async (message: string, images?: AttachedImage[]) => {
    const sid = sessionIdRef.current;
    const generation = sessionGenerationRef.current;
    if (!sid) {
      restoreSubmission(message, images, composerDraftKey);
      return;
    }
    try {
      await sendAgentCommand(sid, {
        type: "queue_composer", message,
        images: images?.map(image => ({ type: "image", data: image.data, mimeType: image.mimeType })),
      });
    } catch (error) {
      // Only explicit server rejection proves the outbox did not accept it.
      if (error instanceof Error && "status" in error) restoreSubmission(message, images, composerDraftKey);
      if (sessionGenerationRef.current === generation) addNotice({ type: "error", message: String(error) });
    }
  }, [addNotice, composerDraftKey, restoreSubmission]);

  const handleQueuedMessageAction = useCallback(async (id: string, action: "send" | "edit" | "delete") => {
    const sid = sessionIdRef.current;
    const generation = sessionGenerationRef.current;
    if (!sid) return;
    const key = composerDraftKey;
    try {
      const result = await sendAgentCommand<ComposerQueueActionResult>(sid, {
        type: action === "send" ? "send_composer_message" : "take_composer_message", id,
      });
      if (sessionGenerationRef.current === generation) {
        updateQueuedMessages(previous => ({ ...previous, ...mergeComposerQueueSnapshot(previous, result) }));
      }
      const item = result.item;
      if (action === "edit" && item) {
        const images = item.images?.map(image => ({
          data: image.data, mimeType: image.mimeType,
          previewUrl: `data:${image.mimeType};base64,${image.data}`,
        }));
        // Restores into the captured session draft, preserving any text already typed.
        restoreSubmission(item.message, images, key);
      }
    } catch (error) {
      if (sessionGenerationRef.current === generation) addNotice({ type: "error", message: errorMessage(error) });
    }
  }, [addNotice, composerDraftKey, restoreSubmission]);

  const handleAbortCompaction = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "abort_compaction" });
    } catch (e) {
      console.error("Failed to abort compaction:", e);
    }
  }, []);

  const handleRecallQueue = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      const result = await sendAgentCommand<{
        steering?: string[];
        followUp?: string[];
        images?: Array<{ data: string; mimeType: string }>;
      }>(sid, { type: "clear_queue" });
      // clearQueue also emits an empty queue_update, but that only reaches us
      // while SSE is connected — clear locally so idle recalls update the UI.
      updateQueuedMessages(previous => ({ ...previous, steering: [], followUp: [] }));
      const texts = [...(result?.steering ?? []), ...(result?.followUp ?? [])];
      // The recalled prompt comes back whole: the same restore a queued row's "Edit" uses, so a
      // steer recalled from pi's queue lands in the composer with its images, not just its text.
      const images = result?.images?.map(image => ({
        data: image.data, mimeType: image.mimeType,
        previewUrl: `data:${image.mimeType};base64,${image.data}`,
      }));
      const text = texts.join("\n\n");
      if (text.trim() || images?.length) {
        restoreSubmission(text, images, composerDraftKey);
      }
    } catch (e) {
      console.error("Failed to recall queued messages:", e);
      addNotice({ type: "error", message: "Failed to recall queued messages" });
    }
  }, [composerDraftKey, restoreSubmission, addNotice]);

  const handleThinkingLevelChange = useCallback(async (level: ThinkingLevelOption) => {
    if (level === "auto") {
      thinkingLevelOverrideRef.current = null;
      setNewSessionThinkingLevel(null);
      setCurrentThinkingOverride(null);
      if (!isNew) return;
      // A session already started behind the composer still runs the earlier pick: it gets the
      // automatic level the composer now shows, as a start without a pick would (#1986).
      const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
      const automatic = newSessionDefaultThinkingLevelRef.current;
      if (!sid || !automatic || !sessionHookMountedRef.current || sessionIdRef.current !== sid
        || thinkingLevelOverrideRef.current !== null) return;
      await sendAgentCommand(sid, { type: "set_thinking_level", level: automatic })
        .catch((e) => console.error("Failed to set thinking level:", e));
      return;
    }
    if (isNew) {
      thinkingLevelOverrideRef.current = level;
      setNewSessionThinkingLevel(level);
    } else {
      setCurrentThinkingOverride(level);
    }
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "set_thinking_level", level });
      if (sessionHookMountedRef.current && sessionIdRef.current === sid) {
        setLiveThinkingLevel(level);
        setCurrentThinkingOverride(null);
      }
    } catch (e) {
      console.error("Failed to set thinking level:", e);
      setCurrentThinkingOverride(null);
    }
  }, [isNew]);

  const handleSetDefaultThinkingLevel = useCallback(async (level: ConcreteThinkingLevel) => {
    try {
      await saveDefaultPreferences({ thinkingLevel: level });
    } catch (e) {
      addNotice({ type: "error", message: `Failed to save default reasoning level: ${errorMessage(e)}` });
      return;
    }
    addNotice({ type: "success", message: `Default reasoning level: ${level}` });
    setSavedDefaultThinkingLevel(level);
    if (displayThinkingLevel !== level) await handleThinkingLevelChange(level);
    reloadModelsQuietly();
  }, [addNotice, displayThinkingLevel, handleThinkingLevelChange, reloadModelsQuietly, saveDefaultPreferences]);

  const handleToolPresetChange = useCallback(async (preset: ToolPreset) => {
    if (chatWorkspace) {
      setToolPresetState("none");
      return;
    }
    const toolNames = getToolNamesForPreset(preset);
    setPreferredToolPreset(preset);
    setToolPresetState(preset);
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) {
      sessionToolsPinnedRef.current = toolNames !== undefined;
      return;
    }
    try {
      // Omitting toolNames retracts the session's pin so it follows the configured
      // defaults again; the server rebuilds the session to resolve them.
      const result = await sendAgentCommand<{ sessionId?: string; recreated?: boolean }>(sid, {
        type: "set_tools",
        ...(toolNames !== undefined ? { toolNames } : {}),
      });
      sessionToolsPinnedRef.current = toolNames !== undefined;
      const activeSessionId = result?.sessionId ?? sid;
      if (activeSessionId !== sid || result?.recreated) {
        cancelEventStreamGrace();
        closeEvents();
        // The old wrapper cancels its pending extension UI only after its stream has
        // closed, so those close events never arrive; drop the requests here instead
        // of leaving them queued in front of the new wrapper's.
        setExtensionDialogs([]);
        setExtensionCustomUis([]);
        sessionIdRef.current = activeSessionId;
        setHistorySessionId(activeSessionId);
        if (result?.recreated && sessionPropIdRef.current === activeSessionId) {
          maintainEventsConnected(activeSessionId);
        }
      }
      clearSlashCommands();
      setExtensionStatuses([]);
      setExtensionWidgets([]);
      widgetStampsRef.current.clear();
      const [state] = await Promise.all([
        sendAgentCommand<AgentStateResponse>(activeSessionId, { type: "get_state" }),
        loadTools(activeSessionId),
      ]);
      if (sessionHookMountedRef.current && sessionIdRef.current === activeSessionId) {
        setSystemPrompt(state.systemPrompt ?? "");
        syncLiveModel(state);
      }
    } catch (e) {
      console.error("Failed to set tools:", e);
    }
  }, [cancelEventStreamGrace, chatWorkspace, clearSlashCommands, closeEvents, loadTools, maintainEventsConnected, setToolPresetState, syncLiveModel]);

  // The server rebuilt this chat's session (the user let it use the computer, or took that back):
  // drop the old stream and what hung off it, then pick the new session up like a tool change does.
  const handleChatAccessRebuilt = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    cancelEventStreamGrace();
    closeEvents();
    setExtensionDialogs([]);
    setExtensionCustomUis([]);
    if (sessionPropIdRef.current === sid) maintainEventsConnected(sid);
    clearSlashCommands();
    setExtensionStatuses([]);
    setExtensionWidgets([]);
    widgetStampsRef.current.clear();
    try {
      const [state] = await Promise.all([
        sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" }),
        loadTools(sid),
      ]);
      if (sessionHookMountedRef.current && sessionIdRef.current === sid) {
        setSystemPrompt(state.systemPrompt ?? "");
        syncLiveModel(state);
      }
    } catch (e) {
      console.error("Failed to refresh the chat after a change:", e);
    }
  }, [cancelEventStreamGrace, clearSlashCommands, closeEvents, loadTools, maintainEventsConnected, syncLiveModel]);

  const scrollToMessage = useCallback((element: HTMLElement, viewportOffset = 16) => {
    const container = scrollContainerRef.current;
    if (!container) return;
    cancelLiveFollowFrame();
    initialScrollDoneRef.current = true;
    pendingScrollToUserRef.current = false;
    isNearBottomRef.current = false;
    setPromptAnchorActive(false);
    promptAnchorActiveRef.current = false;
    container.scrollTo({
      top: element.getBoundingClientRect().top
        - container.getBoundingClientRect().top
        + container.scrollTop
        - viewportOffset,
      behavior: "instant",
    });
    previousScrollTopRef.current = container.scrollTop;
  }, [cancelLiveFollowFrame]);

  const scrollUserMsgToTop = useCallback(() => {
    const container = scrollContainerRef.current;
    const el = lastUserMsgRef.current;
    if (!container || !el) return;
    const elAbsTop = el.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
    const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
    const targetTop = Math.min(Math.max(0, elAbsTop - 16), maxScrollTop);

    cancelLiveFollowFrame();
    isNearBottomRef.current = true;
    previousScrollTopRef.current = targetTop;
    container.scrollTo({ top: targetTop, behavior: "auto" });
  }, [cancelLiveFollowFrame]);

  const handleScrollPositionChange = useCallback(() => {
    const container = scrollContainerRef.current;
    if (container) {
      const { scrollTop, clientHeight, scrollHeight } = container;
      // The tail is the only follow rule, running or not. A downward scroll that stops
      // short of the tail leaves the view where the reader put it: the 96 px reattach
      // band used to reclaim a detached viewport mid-run and pull it the last stretch
      // to the bottom (the desktop jump, the mobile glide). The scroll-to-latest
      // button is the explicit way back, and a viewport at the tail stays attached
      // through the stream's growth.
      const wasAttached = isNearBottomRef.current;
      const isAttached = getLiveFollowAttached(
        wasAttached,
        previousScrollTopRef.current,
        scrollTop,
        clientHeight,
        scrollHeight,
      );
      isNearBottomRef.current = isAttached;
      previousScrollTopRef.current = scrollTop;
      const shouldShow = shouldShowScrollToLatest(scrollTop, clientHeight, scrollHeight);
      setShowScrollToBottom((previous) => (previous === shouldShow ? previous : shouldShow));
      if (!isAttached) cancelLiveFollowFrame();
    }
  }, [cancelLiveFollowFrame]);

  // Load session on mount and whenever the stable ChatWindow changes identity.
  // AppShell deliberately keeps the component mounted so the composer does not flash.
  useEffect(() => {
    sessionHookMountedRef.current = true;
    sessionOpenLoadRef.current = null;
    if (session) {
      sessionIdRef.current = session.id;
      // Snapshot fast path: show the cached history window immediately, then
      // run the normal forced read in the background as the freshness check.
      // Only the settled history fields are restored — no streaming, queue, or
      // run state — and the background read remains authoritative.
      const promoted = promotedLoadRef.current;
      promotedLoadRef.current = false;
      promotedIdentityRef.current = null;
      const stored = promoted ? null : getSessionViewSnapshot(session.id);
      // Restoring an empty window is the blank conversation area this fast path exists to prevent;
      // show nothing from it and let the forced read below fill the screen.
      const cached = stored && stored.messages.length > 0 ? stored : null;
      if (cached) {
        setData({
          sessionId: session.id,
          filePath: "",
          totalActiveMs: cached.totalActiveMs ?? 0,
          tree: cached.summaryTree as SessionData["tree"],
          leafId: cached.leafId,
          context: {
            messages: cached.messages,
            entryIds: cached.entryIds,
            oldestEntryId: cached.oldestEntryId,
            hasMore: cached.hasMore,
            newestEntryId: cached.newestEntryId ?? null,
            hasLater: cached.hasLater === true,
            branchToken: cached.branchToken,
            thinkingLevel: cached.thinkingLevel,
            model: cached.model,
          },
          stats: cached.stats as SessionData["stats"],
          taskPlan: (cached.taskPlan as TaskPlan | null | undefined) ?? null,
        });
        setActiveLeafId(cached.leafId);
        activeLeafIdRef.current = cached.leafId;
        dispatchHistoryRows({
          type: "page", direction: "replace", messages: cached.messages, entryIds: cached.entryIds,
          olderCursor: cached.oldestEntryId,
          hasOlder: cached.hasMore,
          newerCursor: cached.newestEntryId ?? newestRetainedEntryId(cached.entryIds),
          hasNewer: cached.hasLater === true,
          newerBoundaryEntryId: cached.newerBoundaryEntryId
            ?? (cached.hasLater ? cached.lastRetainedEntryId ?? newestRetainedEntryId(cached.entryIds) : null),
          branchToken: cached.branchToken ?? cached.leafId ?? "empty",
        });
        setTaskPlanSeed((cached.taskPlan as TaskPlan | null | undefined) ?? null);
        resetLiveEntryIds();
        setHistorySessionId(session.id);
        setError(null);
        setLoading(false);
      }
      // A cold open (no snapshot to restore) painted only when the full forced read
      // landed: the standard 50-row window is 289 rows / 502 KB on a measured
      // tool-heavy session, and its transfer, parse and render are the 5-10 second
      // "Loading session..." on a phone. Seed the screen with the small whole-turn
      // window (26 rows / 41 KB measured) and let the forced read that follows
      // replace it - the same two-stage shape the snapshot fast path uses, with the
      // forced read staying authoritative and continuing to own the run-state
      // resume. A seed that fails hands the loading flag back to the forced read,
      // exactly as a cold open without a seed behaves.
      const coldOpen = !cached && !promoted;
      const seedLoad = coldOpen
        ? loadSession(session.id, true, false, { tail: FIRST_PAINT_TAIL_TURNS })
        : null;
      const openLoad = (seedLoad
        ? seedLoad.then(() => false, () => true)
        : Promise.resolve(coldOpen)
      ).then((showLoading) => loadSession(session.id, showLoading, true, { force: true }));
      sessionOpenLoadRef.current = openLoad;
      openLoad.then((loadedAgentState) => {
        const agentState = loadedAgentState as { running: boolean; state?: AgentStateResponse } | null;
        if (agentState?.running) {
          loadTools(session.id);
          if (agentState.state?.isStreaming || agentState.state?.isPromptRunning) {
            sdkAgentActiveRef.current = Boolean(agentState.state.isStreaming);
            rpcPromptPendingRef.current = Boolean(agentState.state.isPromptRunning);
            agentRunningRef.current = true;
            setAgentRunning(true);
            setAgentPhase(agentState.state.isStreaming ? { kind: "waiting_model" } : { kind: "running_command" });
            dispatch({ type: "resume" });
            if (!agentState.state.isStreaming && agentState.state.isPromptRunning) {
              void waitForPromptSettlement(session.id);
            }
          }
          if (agentState.state?.isBashRunning) {
            bashRunningRef.current = true;
            setBashRunning(true);
            void waitForBashSettlement(session.id);
          }
        }
        if (agentState?.state) {
          // The calls the run is holding, and how long it has said nothing about them: asked at
          // the open, not only by the reconcile net. A page that opens a session mid-command
          // holds no tool events at all - they belong to a run that started before this view
          // existed - and the tool card's "is this call live?" set is built from this read plus
          // its own events. Synced here, the row does not paint "cancelled" over a command the
          // runtime is running while it waits for the first reconcile tick.
          syncRunStall(agentState.state);
          syncRunningToolCallIds(agentState.state);
          if (agentState.state.isCompacting !== undefined) setIsCompacting(agentState.state.isCompacting);
          if (agentState.state.contextUsage !== undefined) setContextUsage(agentState.state.contextUsage ?? null);
          if (agentState.state.systemPrompt !== undefined) setSystemPrompt(agentState.state.systemPrompt ?? null);
          if (agentState.state.extensionStatuses !== undefined) setExtensionStatuses(agentState.state.extensionStatuses ?? []);
          syncExtensionWidgetState(agentState.state);
          if (agentState.state.queuedMessages !== undefined) updateQueuedMessages(previous => mergeQueuedMessages(previous, agentState.state?.queuedMessages));
        }
      });
    }
    return () => {
      sessionHookMountedRef.current = false;
      if (streamResumeRecoveryTimerRef.current !== null) {
        clearTimeout(streamResumeRecoveryTimerRef.current);
        streamResumeRecoveryTimerRef.current = null;
      }
      streamResumeRecoverySessionRef.current = null;
      lastStreamResumeRecoveryAtRef.current = 0;
      const abandonedDraftKey = isNew ? newSessionDraftKey : null;
      if (abandonedDraftKey) {
        queueMicrotask(() => {
          if (!sessionHookMountedRef.current && !newSessionPromotedRef.current) {
            clearDraft(abandonedDraftKey);
          }
        });
      }
      // Persist the settled view of the outgoing session so switching back can
      // restore it instantly. Only when the cached window still covers every
      // entry the UI has loaded (paged-in history included).
      const sid = sessionIdRef.current;
      const currentData = dataRef.current;
      if (sid && currentData && currentData.sessionId === sid && currentData.snapshotRevision) {
        const existing = getSessionViewSnapshot(sid);
        const entryIds = entryIdsRef.current;
        const coverable = !existing || entryIds.every((id) => existing.entryIds.includes(id) || (existing.loadedEntryIds ?? []).includes(id));
        if (coverable) {
          setSessionViewSnapshot({
            sessionId: sid,
            revision: currentData.snapshotRevision,
            messages: messagesRef.current,
            entryIds: entryIdsRef.current,
            leafId: historyBranchTokenRef.current && historyBranchTokenRef.current !== "empty" ? historyBranchTokenRef.current : null,
            ...cachedHistoryFlags(),
            summaryTree: currentData.tree,
            thinkingLevel: currentData.context.thinkingLevel,
            model: currentData.context.model,
            stats: currentData.stats,
            totalActiveMs: currentData.totalActiveMs,
            taskPlan: currentData.taskPlan ?? null,
            loadedEntryIds: entryIdsRef.current,
          });
        } else {
          deleteSessionViewSnapshot(sid);
        }
      }
      cancelLiveFollowFrame();
      bashRecoveryIdRef.current += 1;
      cancelEventStreamGrace();
      eventConnectionRef.current?.close("session-identity-cleanup");
    };
    // The identity is the intentional trigger. The callbacks are stable for
    // the lifetime of this hook and including them would restart live sessions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionIdentity]);

  useEffect(() => {
    onSystemPromptChange?.(systemPrompt);
  }, [systemPrompt, onSystemPromptChange]);

  useEffect(() => {
    onSystemInfoLoaderChange?.(loadSystemInfoFor);
    return () => onSystemInfoLoaderChange?.(null);
  }, [loadSystemInfoFor, onSystemInfoLoaderChange]);

  const branchSwitchLocked = agentRunning || bashRunning || isCompacting || branchSummaryPending;
  useEffect(() => {
    if (!onBranchDataChange) return;
    onBranchDataChange(data?.tree ?? [], activeLeafId, handleLeafChange, branchSwitchLocked);
  }, [data?.tree, activeLeafId, handleLeafChange, branchSwitchLocked, onBranchDataChange]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    previousScrollTopRef.current = container.scrollTop;
    container.addEventListener("scroll", handleScrollPositionChange, { passive: true });
    return () => {
      container.removeEventListener("scroll", handleScrollPositionChange);
    };
  }, [messages.length, loading, handleScrollPositionChange]);

  useEffect(() => {
    if (!agentRunning) {
      setPromptAnchorActive(false);
      promptAnchorActiveRef.current = false;
    }
  }, [agentRunning]);

  useLayoutEffect(() => {
    if (messages.length > 0) {
      if (pendingScrollToUserRef.current) {
        pendingScrollToUserRef.current = false;
        initialScrollDoneRef.current = true;
        scrollUserMsgToTop();
      } else if (!initialScrollDoneRef.current) {
        initialScrollDoneRef.current = true;
        // A remembered position wins; a viewport that was at the bottom is
        // deliberately not remembered, so tail-followers keep following.
        const savedScrollTop = pendingInitialScrollTopRef.current;
        pendingInitialScrollTopRef.current = null;
        if (savedScrollTop == null) {
          isNearBottomRef.current = true;
          scrollToBottom("instant");
        } else {
          const container = scrollContainerRef.current;
          isNearBottomRef.current = false;
          if (container) {
            container.scrollTop = savedScrollTop;
            previousScrollTopRef.current = container.scrollTop;
          }
        }
      } else if (!agentRunningRef.current && isNearBottomRef.current) {
        scrollToBottom("auto");
      }
    }
  }, [messages.length, agentRunning, scrollToBottom, scrollUserMsgToTop]);

  // Load the model list with bounded retries; loadModels exposes each failure.
  // It waits for the session's opening read (set by the load effect above, which runs
  // first in the same commit): a cold /api/models builds the SDK services and blocks
  // the server, so sent alongside it could hold the conversation back by up to a second.
  useEffect(() => {
    const controller = new AbortController();
    const openLoad = sessionOpenLoadRef.current;
    (async () => {
      if (openLoad) {
        await Promise.race([openLoad.catch(() => {}), delay(MODELS_AFTER_SESSION_MAX_WAIT_MS)]);
        if (controller.signal.aborted) return;
      }
      for (let attempt = 0; ; attempt++) {
        try {
          await loadModels(controller.signal);
          return;
        } catch (e) {
          if (controller.signal.aborted) return;
          if (e instanceof DOMException && e.name === "AbortError") return;
          if (attempt >= MODELS_RETRY_DELAYS_MS.length) return;
          await delay(MODELS_RETRY_DELAYS_MS[attempt]);
          if (controller.signal.aborted) return;
        }
      }
    })();
    return () => controller.abort();
  }, [loadModels, modelsRefreshKey]);

  useEffect(() => {
    if (!compactResult) return;
    const t = setTimeout(() => setCompactResult(null), 6000);
    return () => clearTimeout(t);
  }, [compactResult]);

  // Pause notice expiry while hovered or focused.
  // The remainingMs/startedAt/oldestId refs implement a true pause-and-resume instead of resetting the 5s timer.
  const [pausedNoticeId, setPausedNoticeId] = useState<string | null>(null);
  const noticeRemainingMsRef = useRef(NOTICE_VISIBLE_MS);
  const noticeTimerStartedAtRef = useRef<number | null>(null);
  const noticeOldestIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (noticeState.visible.length === 0) {
      noticeOldestIdRef.current = null;
      return;
    }
    const exiting = noticeState.visible.find((notice) => notice.exiting);
    if (exiting) {
      const t = setTimeout(() => {
        dispatchNotice({ type: "remove", id: exiting.id });
      }, NOTICE_EXIT_ANIMATION_MS);
      return () => clearTimeout(t);
    }
    const oldest = noticeState.visible[0];
    if (!oldest) return;
    // Oldest visible notice changed; restart the countdown
    if (noticeOldestIdRef.current !== oldest.id) {
      noticeOldestIdRef.current = oldest.id;
      noticeRemainingMsRef.current = oldest.durationMs ?? NOTICE_VISIBLE_MS;
    }
    if (noticeState.visible.some((notice) => notice.id === pausedNoticeId)) return;
    noticeTimerStartedAtRef.current = Date.now();
    const t = setTimeout(() => {
      dispatchNotice({ type: "mark_oldest_exiting" });
    }, noticeRemainingMsRef.current);
    return () => {
      clearTimeout(t);
      // Accrue the elapsed time so the countdown resumes from the remaining time
      if (noticeTimerStartedAtRef.current !== null) {
        noticeRemainingMsRef.current = Math.max(
          0,
          noticeRemainingMsRef.current - (Date.now() - noticeTimerStartedAtRef.current),
        );
        noticeTimerStartedAtRef.current = null;
      }
    };
  }, [noticeState.visible, pausedNoticeId]);

  useEffect(() => {
    setSessionStatsOverride(null);
  }, [messages.length, contextUsage?.tokens, contextUsage?.percent, contextUsage?.contextWindow]);

  const thinkingLevel: ThinkingLevelOption = displayThinkingLevel ?? "auto";
  // The head of each queue is on screen; the rest wait behind it.
  const extensionDialog = extensionDialogs[0] ?? null;
  const waitingExtensionDialogCount = Math.max(0, extensionDialogs.length - 1);
  const extensionCustomUi = extensionCustomUis[0] ?? null;
  const waitingExtensionCustomUiCount = Math.max(0, extensionCustomUis.length - 1);

  /** Re-run the initial session load after a failed fetch (error-state Retry). */
  // Async reads that write session-scoped UI state need their own monotonic
  // request ids. Checking only the session id is not enough when the user
  // switches A -> B -> A before the first request settles.
  const contextLoadIdRef = useRef(0);
  /**
   * The page reads' own counter (`before` set — an older page that prepends).
   *
   * It used to share `contextLoadIdRef` with the replacement reads, so a leaf switch, a view
   * refresh or the scroll-restore walk's own iteration made a valid older page stale and dropped
   * its rows. A dropped page writes no state, so the sentinel that asked for it never re-armed.
   */
  const contextPageIdRef = useRef(0);
  const toolsLoadIdRef = useRef(0);

  const retryLoad = useCallback(() => {
    const sid = sessionIdRef.current;
    if (sid) void loadSession(sid, true, true);
  }, [loadSession]);

  return {
    // State
    data, loading, error, activeLeafId, messages, activeToolResults, entryIds, historySessionId, historyCursor, hasEarlierMessages, historyAfterCursor, hasLaterMessages, loadNewerMessages, streamingStore,
    agentRunning, stopping, modelNames, modelList, modelError, modelScopeWarnings: visibleModelScopeWarnings, modelThinkingLevels, modelThinkingLevelMaps, newSessionModel, toolPreset, thinkingLevel,
    retryInfo, contextUsage, systemPrompt, forkingEntryId, retryLoad, dismissModelScopeWarnings,
    taskPlanSeed,
    isCompacting, compactError, compactNotice, compactResult, currentModel, displayModel, modelSwitching, sessionStats,
    slashCommands, slashCommandsLoading, queuedMessages,
    notices: noticeState.visible, addNotice, extensionDialog, waitingExtensionDialogCount, extensionCustomUi, waitingExtensionCustomUiCount, extensionStatuses, extensionWidgets, respondToExtensionUi, sendExtensionCustomInput,
    isAutoModelSelection: isNew && newSessionModel === null,
    isAutoThinkingSelection: isNew && newSessionThinkingLevel === null,
    defaultModel: newSessionDefaultModel,
    savedDefaultThinkingLevel,
    agentPhase,
    runningToolCallIds,
    runStall,
    isNew,
    editEntryId,
    // The draft key of the composer an editing prompt's row carries, when the session exists.
    editDraftKey,
    promptAnchorActive,
    showScrollToBottom,
    // Refs
    sessionIdRef, scrollContainerRef,
    lastUserMsgRef, pendingScrollToUserRef, initialScrollDoneRef,
    // Actions
    branchSummaryPending, handleAbortBranchSummary, routedModel,
    handleSend, handleSendLater, handleAbort, handleAbortRetry, startSideChat, handleFork, handleBranchInNewChat, handleNavigate, handleModelChange,
    promptEntranceTarget, completePromptEntrance, failPromptEntrance, clearPromptEntrance, sendLaterOptimistic,
    handleSendNowTask, sendNowInFlight,
    ensureNewSession, promoteNewSession,
    handleCompact, handleSteer, handleFollowUp, handlePromptWithStreamingBehavior, handleAbortCompaction, handleQueuedMessageAction,
    handleRecallQueue,
    handleBuiltinSlashCommand,
    handleEditContent,
    // Present only while a history edit is pending.
    cancelEdit: editEntryId ? cancelEdit : undefined,
    setNoticePaused: setPausedNoticeId,
    handleToolPresetChange, handleChatAccessRebuilt, handleThinkingLevelChange, handleSetDefaultModel, handleSetDefaultThinkingLevel, loadTools, loadSlashCommands, setActiveLeafId, setData, setMessages, loadContext,
    scrollToBottom, syncScrollToTail, tailFollowAttachedRef: isNearBottomRef, promptAnchorActiveRef, scrollUserMsgToTop, scrollToMessage,
    dispatch, setAgentRunning, setForkingEntryId,
    bashRunning, pendingBash, summarizationRetry, automation, handleSetAutomation,
    // Subscriptions
    handleAgentEventRef,
  };
}
