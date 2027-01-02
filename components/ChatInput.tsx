"use client";

import React, { useRef, useState, useCallback, useEffect, useLayoutEffect, useMemo, useImperativeHandle, forwardRef, memo, KeyboardEvent, startTransition } from "react";
import type { BuiltinSlashCommandResult, CompactResultInfo, QueuedMessages, SlashCommandInfo } from "@/hooks/useAgentSession";
import type { SkillsResponse } from "@/lib/api-types";
import type { ModelScopeWarning } from "@/lib/model-scope-warnings";
import type { UnavailableWorkspaceNotice } from "@/lib/workspace-availability";
import type { TextContent, UserMessage } from "@/lib/types";
import {
  clearDraft,
  clearSentDraft,
  flushDraftImmediately,
  getDraft,
  loadStoredDraftAttachments,
  mergeRestoredSubmissionDraft,
  mergeRestoredSubmissionText,
  normalizeSendLaterAt,
  rekeyDraft as rekeyStoredDraft,
  setDraft,
  type ChatDraft,
  type ChatDraftFile,
  type ChatDraftImage,
} from "@/lib/draft-store";
import { clearDeviceCopy, pushDeviceCopy, watchDeviceCopies } from "@/lib/composer-copies";
import {
  getTopbarBoundary,
  getUpwardMenuMaxHeight,
  getVisibleTopBoundary,
} from "@/lib/composer-panel-placement";
import type { ComposerDeviceCopy } from "@/lib/composer-copy-store";
import { userMessageFingerprint } from "@/lib/prompt-recovery";
import type { ComposerHistoryEntry } from "@/lib/composer-history";
import {
  MAX_ATTACHED_IMAGES,
  isBase64ImageWithinLimits,
} from "@/lib/image-attachments";
import { compressImageFile, pickImageFiles } from "@/lib/image-compress";
import {
  buildEntriesFromFiles, buildAtInsertText, buildSessionMentionText, extractHashQuery, nextAtQuery,
  filterFileEntries,
  type AtQueryMatch, type FileIndexEntry,
} from "@/lib/file-fuzzy";
import { resolveSessionReferences, sessionMentionTitle } from "@/lib/session-reference";
import type { RoutedModelInfo } from "@/lib/types";
import { getMarkdownListContinuation } from "@/lib/markdown-list-continuation";
import { quoteSeparator } from "@/lib/quoted-selection";
import { isBareMcpCommand, isBuiltinMcpCommand } from "@/lib/mcp-command";
import { formatCompactCount } from "@/lib/session-stats-format";
import { FolderIcon, getFileIcon } from "./FileIcons";
import { useCoarsePointer, useIsMobile } from "@/hooks/useIsMobile";
import { useMenuNavigation } from "@/hooks/useMenuNavigation";
import { useEnterSendMode } from "@/hooks/useEnterSendMode";
import { useI18n } from "@/hooks/useI18n";
import type { ReactNode } from "react";
import { useChatAppearance } from "@/hooks/useChatAppearance";
import type { ToolPreset } from "@/lib/tool-presets";
import {
  composeMessageWithAttachedFiles,
  createPastedTextAttachment,
  LONG_PASTE_MIN_CHARACTERS,
  extractDocxText,
  formatAttachmentSize,
  readChatTextAttachments,
  splitMessageForComposer,
  type ChatAttachmentRejection,
  type ChatTextAttachment,
} from "@/lib/chat-attachments";
import { SessionMentionMenu } from "./SessionMentionMenu";
import { ChatAccessRows } from "./ChatAccessRows";
import type { ChatAccessControls } from "@/hooks/useChatAccess";
import { ComposerProjectChip, getProjectLabel } from "./ComposerProjectChip";
import { ComposerBranchChip } from "./ComposerBranchMenu";
import { ComposerOutbox, type ComposerQueueAction } from "./ComposerOutbox";
import {
  AttachmentFileInput,
  AttachedFileChips,
  AttachedImageStrip,
  revokeImagePreview,
  type AttachedImage,
} from "./ComposerAttachments";
import { SendLaterPill, sendLaterValueLabel, useSendLaterClock } from "./ComposerSendLater";
import { ComposerPrepareRow, PREPARE_ROW_ANIM_MS } from "./ComposerPrepareRow";
import { formatSendLaterTime, sendLaterTimeIsValid } from "@/lib/send-later";
import { ComposerDeviceCopies } from "./ComposerDeviceCopies";
import { ComposerPlusMenu, type ComposerPlusPage } from "./ComposerPlusMenu";
import { applyComposerTextareaHeight, growComposerTextarea, measureComposerTextLines, prefersReducedMotion } from "@/lib/composer-textarea-height";
import { TOOL_PRESET_MAP, type ThinkingLevelChoice } from "@/lib/composer-option-data";
import { ComposerExpandIcon } from "./ComposerExpandIcon";
import { AgentRunningIcon } from "./TopbarSubagents";
import { BackgroundTasksIcon } from "./BackgroundTasksIcon";
import { EvaluatorIcon } from "./EvaluatorIcon";
import { useSessionMentionPalette } from "@/hooks/useSessionMentionPalette";
import { useComposerCaret } from "@/hooks/useComposerCaret";
import { useOverlayScrollbarScroll } from "@/hooks/useOverlayScrollbar";
import { armComposerCaret, isTouchPointer, repaintComposerCaret } from "@/lib/composer-caret";


/** One attached image. The type lives with the shared attachment surface
 *  (components/ComposerAttachments.tsx) so every box that takes a prompt — the composer
 *  card, the editing row's card, the Scheduled prompt box — speaks the same shape. */
export type { AttachedImage } from "./ComposerAttachments";

interface Props {
  onSend: (
    message: string,
    images?: AttachedImage[],
    source?: "dock" | "edit",
    submissionId?: string,
  ) => void | boolean | Promise<void | boolean>;
  /** Keeps a brand-new conversation in its welcome layout until its optimistic prompt is dispatched. */
  onSubmissionPendingChange?: (pending: boolean) => void;
  /**
   * Send Later: schedule this prompt into this conversation at an ISO moment, showing the
   * prompt in the chat now and sending it then. Absent means the box cannot schedule (a
   * quote card, a panel with no folder); the `+` then shows no Send Later row.
   * A running, completed, existing or not-yet-created session all take it: the moment is
   * what is scheduled, not the conversation's state.
   */
  onSendLater?: (message: string, images: AttachedImage[] | undefined, at: string) => void | boolean | Promise<void | boolean>;
  /** Files picked with "+": images and other files. Without it the picker takes images only.
   *  The second argument is this composer's own `placement`: the conversation has two cards with
   *  two drafts (the dock's and the one a prompt's row opens with "Edit from here"), and files
   *  belong to the box whose `+` opened the picker — not to the dock by default. */
  onAttachFiles?: (files: File[], source: "dock" | "inline") => void;
  onAbort: () => void;
  /** Stop has been taken and the conversation is unwinding: the disc reads Stopping, the
   *  press acknowledged at once, and a repeat press adds nothing - the Stop is already on
   *  its way to the run. (hooks/useAgentSession.ts clears it when the accepted Stop settles
   *  the run's view, when the Stop request fails, and at a run's settle event.) */
  isStopping?: boolean;
  /** A subagent run of this conversation is live while the main session is idle (a
   *  background run, a queued one). The disc is Stop, not the send arrow: the run is
   *  the one thing here the user can act on, and an idle arrow asked for a prompt. */
  subagentsRunning?: boolean;
  /** Stop the conversation's live subagent runs (the Agents panel's Stop, per run). */
  onAbortSubagents?: () => void;
  /** How many of this conversation's background shell tasks are running, by the extension's own
   *  count. While one runs the disc is Stop, not the send arrow: an idle arrow on a conversation
   *  whose tasks are running asked for a prompt, and the work had no control on the composer. */
  backgroundTasksRunning?: number;
  /** Stop this conversation's running background tasks: the frozen running set, in the extension. */
  onAbortBackgroundTasks?: () => void;
  /** True while one of this conversation's supervisor evaluator sessions is running. It paints the
   *  disc's plain square as the judge's shield, breathing (the header's mark after the branch name
   *  reads the same fact). It is a **glyph only**: it does not widen Stop's action, because an
   *  evaluator is a conversation of its own — the disc is this conversation's Stop, and a disc that
   *  lights on a run the button cannot end is a control that lies. */
  evaluatorRunning?: boolean;
  onSteer?: (message: string, images?: AttachedImage[]) => void;
  /** C1: while a run streams, send the draft to a new side chat instead (no images, as `/side`). */
  onSideChat?: (message: string) => void;
  onFollowUp?: (message: string, images?: AttachedImage[]) => void;
  onPromptWithStreamingBehavior?: (message: string, behavior: "steer" | "followUp", images?: AttachedImage[]) => void;
  isStreaming: boolean;
  /** Text-only composer without the session controls or outer spacing. */
  compact?: boolean;
  /** Initial tall-editor preference. Expansion is owned locally by this composer. */
  initialExpanded?: boolean;
  /** Whether this composer can open its tall editor. Compact/side-panel composers cannot. */
  canExpand?: boolean;
  /** Notifies the owner so it can persist the preference; it does not control rendering. */
  onExpandedChange?: (expanded: boolean) => void;
  model?: { provider: string; modelId: string } | null;
  isAutoModelSelection?: boolean;
  modelNames?: Record<string, string>;
  modelList?: { id: string; name: string; provider: string; providerName?: string; input?: string[] }[];
  modelError?: string | null;
  /** The cwd can no longer host a run (deleted, replaced by a file, unreadable): sending is blocked and the draft stays. */
  workspaceUnavailable?: UnavailableWorkspaceNotice | null;
  /** Probe the cwd again, e.g. after the folder was restored. */
  onRecheckWorkspace?: () => void;
  /** Diagnostics from resolving `enabledModels`, e.g. a pattern that matched nothing. */
  modelScopeWarnings?: ModelScopeWarning[];
  /** Dismiss the current scope warnings for this conversation only. */
  onDismissModelScopeWarnings?: () => void;
  /** Open the provider/auth configuration modal (offered for unauthenticated-provider warnings). */
  onOpenModelsConfig?: () => void;
  onModelChange?: (provider: string, modelId: string) => void;
  modelSwitching?: boolean;
  /** The model new sessions start with, starred in the model selector. */
  defaultModel?: { provider: string; modelId: string } | null;
  /** Saves a model as the default for new sessions and selects it here. */
  onSetDefaultModel?: (provider: string, modelId: string) => void;
  onCompact?: () => void;
  onAbortCompaction?: () => void;
  isCompacting?: boolean;
  compactError?: string | null;
  /** A compact the SDK declined with nothing to do — informational, not a failure. */
  compactNotice?: string | null;
  compactResult?: CompactResultInfo | null;
  /** Compaction/branch-summary generation is in retry backoff (attempt/max). */
  summarizationRetry?: { attempt: number; maxAttempts: number } | null;
  toolPreset?: ToolPreset;
  onToolPresetChange?: (preset: ToolPreset) => void;
  thinkingLevel?: "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  /** New session has not committed a thinking level; the button still shows the resolved default. */
  isAutoThinkingSelection?: boolean;
  onThinkingLevelChange?: (level: "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max") => void;
  availableThinkingLevels?: string[] | null;
  thinkingLevelMap?: Record<string, string | null> | null;
  /** `defaultThinkingLevel` saved in settings, starred in the reasoning menu. */
  savedDefaultThinkingLevel?: string | null;
  /** Saves a reasoning level as the default for new sessions and selects it here. */
  onSetDefaultThinkingLevel?: (level: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max") => void;
  retryInfo?: { attempt: number; maxAttempts: number; errorMessage?: string } | null;
  /** Cancel the auto-retry backoff (pi ≥ 0.86) shown in the retry banner. */
  onAbortRetry?: () => void;
  /** Under a virtual model, the physical model the latest response was routed to. */
  routedModel?: RoutedModelInfo | null;
  /** A summarized branch switch is generating its summary (blocking; abortable). */
  branchSummaryPending?: boolean;
  onAbortBranchSummary?: () => void;
  automation?: { autoCompactionEnabled: boolean | null; autoRetryEnabled: boolean | null; steeringMode: string | null; followUpMode: string | null };
  onSetAutomation?: (change: {
    autoCompaction?: boolean;
    autoRetry?: boolean;
    steeringMode?: "all" | "one-at-a-time";
    followUpMode?: "all" | "one-at-a-time";
  }) => void;
  queuedMessages?: QueuedMessages | null;
  onQueuedMessageAction?: (id: string, action: ComposerQueueAction) => Promise<void>;
  /** Previous prompts (text only) — the composer restores their images too. */
  inputHistory?: ComposerHistoryEntry[];
  onRecallQueue?: () => void;
  slashCommands?: SlashCommandInfo[];
  slashCommandsLoading?: boolean;
  onLoadSlashCommands?: () => Promise<SlashCommandInfo[]> | SlashCommandInfo[];
  onBuiltinCommand?: (message: string) => Promise<BuiltinSlashCommandResult>;
  onAudioUnlock?: () => void;
  draftKey?: string;
  /** Session working directory — enables the @ file autocomplete menu */
  cwd?: string | null;
  /** The hidden model-only chat workspace: images only, no file/shell mentions. */
  chatOnly?: boolean;
  /** A chat's folder and computer access (null while unknown or for a legacy chat). */
  chatAccess?: ChatAccessControls | null;
  /** The user flipped "let this chat use my computer"; the parent confirms and applies it. */
  onToggleChatUnlocked?: (nextUnlocked: boolean) => void;
  /** Project root shown in the composer so the session context is always visible. */
  projectPath?: string | null;
  /** The project's folder is a linked git worktree: the checkout glyph, not the folder. */
  projectIsWorktree?: boolean;
  /** Open the project chooser and switch the active project. */
  onSelectProject?: () => void;
  /** Active project roots available to a new-session composer. */
  projectOptions?: string[];
  /** Show the project chip at all. A session that has run is pinned to its
   *  project — the header names it — so only a new-session composer gets the
   *  chip; an inert copy under an open composer is noise. */
  showProjectChip?: boolean;
  /** Switch the new-session composer to one of the active projects. */
  onProjectChange?: (projectRoot: string) => void;
  /** Fork: the project folder whose git branch the composer shows, for a new
   *  session only (components/ComposerBranchMenu.tsx). Absent: no branch chip. */
  branchChipCwd?: string | null;
  /** A branch was checked out in the composer's folder. */
  onBranchSwitched?: (branch: string) => void;
  /** A worktree was created from a branch; the new session moves to `path`. */
  onComposerWorktreeCreated?: (path: string, branch: string) => void;
  /** An existing worktree was picked from the chip's menu. */
  onComposerWorktreeSelected?: (path: string) => void;
  /** A worktree checkout was removed from the chip's menu. */
  onComposerWorktreeRemoved?: (path: string, fallbackRoot: string | null) => void;
  /** Focus the textarea on mount / when this becomes true (e.g. New task page). */
  autoFocus?: boolean;
  /**
   * Where the composer card is being drawn. `dock` (the default) is the conversation's
   * bottom band: the shell keeps the band's gutters and centres the card on the chat
   * column's axis. `inline` is the prompt row the reader is editing from
   * ("Edit from here", components/MessageView.tsx): the row owns the width and the
   * alignment, so the shell takes no gutter and centres nothing — the card fills the
   * row it was placed in. It is the same instance with the same controls either way;
   * only the box around it changes.
   */
  placement?: "dock" | "inline";
  /** The locale the Send Later pill and menu print their moment in. */
  sendLaterLocale?: string;
}

export interface ChatInputHandle {
  insertText: (text: string) => void;
  /** C3: a quote at the caret, starting a paragraph of its own. */
  insertQuote: (text: string) => void;
  insertIfEmpty: (text: string) => void;
  replaceMessage: (message: UserMessage) => boolean;
  prependText: (text: string) => void;
  addImages: (files: File[]) => void;
  /**
   * A session's `#` mention at the caret, in the shape the composer's own `#` autocomplete
   * writes, with the same label rule and the same label -> session target, so the send path
   * expands it. The sidebar's row menu inserts through here ("Insert into chat").
   */
  insertSessionMention: (session: { id: string; name?: string; firstMessage?: string }) => void;
  /** Chats only: read text files into chips that travel inside the next message. */
  addTextFiles: (files: File[]) => Promise<ChatAttachmentRejection[]>;
  focus: () => void;
  /**
   * The composer's prompt box (`.chat-composer-editor`) as it stands on screen. The sent
   * prompt's entrance starts from this exact box: the transcript's user row animates from
   * where the prompt was written (lib/prompt-entrance.ts).
   */
  getComposerPromptElement: () => HTMLElement | null;
  rekeyDraft: (previousKey: string, nextKey: string) => void;
  /**
   * A submission that came back (a queue refusal, a schedule the server refused): its words, pictures
   * and files return to the box that sent them. `sendLaterAt` re-arms the moment that press was
   * scheduling for, so a prompt returned without its schedule never becomes an immediate send.
   */
  restoreSubmission: (
    text: string,
    images?: ChatDraftImage[],
    targetDraftKey?: string,
    sendLaterAt?: number | null,
  ) => void;
  /** Clear a pending send only when the restored composer still matches the accepted payload. */
  clearPendingSubmission: (expectedValue: string, targetDraftKey: string) => boolean;
  /**
   * Reload recovery. The durable pending record (lib/draft-store.ts) survives the reload of
   * an interrupted Send; these three answer "what did this composer restore, and finish it".
   * The record is offered only when it names a prompt submission (id + fingerprint + target),
   * is not already in flight, and its attachments have returned from the byte store.
   * components/ChatWindow.tsx reconciles it against the transcript (an accepted prompt is
   * retired, never re-sent) and resumes the rest through the normal sequence.
   */
  getRecoveredPendingSubmission: () => {
    draftKey: string;
    submissionId: string;
    fingerprint: string;
    targetSessionId: string | null;
    value: string;
    images: AttachedImage[];
    files: ChatDraftFile[];
    dispatchedAt?: number;
  } | null;
  /** Retire a recovered record the server has already accepted (reconciliation). */
  clearRecoveredPendingSubmission: () => void;
  /** Resume the recovered prompt through the full sequence: capture, fold, optimistic row,
   *  entrance animation, dispatch behind the entrance gate — same submission id, same gate,
   *  same exactly-once keys as the click that was interrupted. */
  resumeRecoveredSubmission: () => Promise<boolean>;
  /**
   * A scheduled prompt the reader is taking back to rewrite: its words, pictures and attached
   * files return to this box (the composer's own restore path, attachments included) and the moment
   * rides above the card again, so this box's Send schedules the edited prompt. The waiting row's
   * pencil is the caller (components/ComposerSendLater.tsx `SendLaterPendingCard`).
   */
  restoreScheduledPrompt: (text: string, images?: ChatDraftImage[], at?: number | null) => void;
}

const COMPOSITION_END_ENTER_GRACE_MS = 100;
const TEXT_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
// The vertical half of the composer menu placement — the topbar boundary (#63), the
// ancestors that clip, the cap an upward menu gets from them — is the shared rule in
// lib/composer-panel-placement.ts, next to the horizontal half. These two are re-exported
// for the callers and tests that read them off the composer; there is no second path.
export { getTopbarBoundary, getUpwardMenuMaxHeight };

/**
 * The prompt's lines that raise the composer's corner (the way into the tall editor).
 *
 * The rule the user set: **more than one** line. A prompt that has already taken a second
 * line is a prompt that wants more room to write in, so the second line — typed or wrapped —
 * raises the corner, and the card's upper-right stays empty only over a single line. It
 * leaves with that line (it stays while the card is open as the editor, because the corner
 * is the only way back).
 */
export const COMPOSER_CORNER_MIN_LINES = 1;

/**
 * The same threshold on a mobile device: the user's rule is **more than two** lines.
 *
 * A phone's card is a third of the width a desktop card has, so an ordinary sentence wraps
 * past the desktop threshold before the reader has written anything that wants a taller
 * editor; the corner sat over a prompt that reads as a resting card (the report: the expand
 * button shows up on a phone over text that has not asked for the editor). The finger's card
 * keeps its first two lines quiet and raises the corner with the third.
 */
export const COMPOSER_CORNER_MIN_LINES_MOBILE = 2;

/**
 * The corner's threshold for the device. `finger` is the composer's own mobile test - a phone
 * (or any touch device: a phone in landscape, a tablet), where the row is the menu tier and
 * the card is narrow - not a narrow desktop window dragged to the same width.
 */
export function composerCornerMinLines(finger: boolean): number {
  return finger ? COMPOSER_CORNER_MIN_LINES_MOBILE : COMPOSER_CORNER_MIN_LINES;
}

export function cycleListIndex(index: number, length: number, delta: number): number {
  if (length <= 0) return 0;
  return ((index + delta) % length + length) % length;
}

export function replaceLinksWithMarkdown(
  text: string,
  links: Iterable<{ label: string; href: string; occurrence: number }>,
): string | null {
  let result = "";
  let searchFrom = 0;
  let replaced = false;

  for (const { label, href, occurrence } of links) {
    if (!label || !href) continue;
    let index = 0;
    for (let match = 0; match <= occurrence; match++) {
      index = text.indexOf(label, match ? index + label.length : 0);
      if (index < 0) break;
    }
    if (index < searchFrom) continue;
    const escapedLabel = label.replace(/([\\[\]])/g, "\\$1");
    const escapedHref = href.replace(/([\\()])/g, "\\$1");
    result += `${text.slice(searchFrom, index)}[${escapedLabel}](${escapedHref})`;
    searchFrom = index + label.length;
    replaced = true;
  }

  return replaced ? result + text.slice(searchFrom) : null;
}

type ComposerTier = "normal" | "compact" | "narrow";

interface ModelOption {
  provider: string;
  providerName?: string;
  modelId: string;
  name: string;
}

const MODEL_OPTION_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function compareModelOptions(a: ModelOption, b: ModelOption): number {
  return MODEL_OPTION_COLLATOR.compare(a.name || a.modelId, b.name || b.modelId)
    || MODEL_OPTION_COLLATOR.compare(a.provider, b.provider)
    || MODEL_OPTION_COLLATOR.compare(a.modelId, b.modelId);
}

export function filterModelOptions(options: ModelOption[], query: string): ModelOption[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return options;

  return options.filter((option) => (
    `${option.name} ${option.modelId}`
      .toLocaleLowerCase()
      .includes(normalizedQuery)
  ));
}

function subscribeUpwardMenuMaxHeight(
  menu: HTMLElement,
  onChange: (height: number) => void,
): () => void {
  let frameId: number | null = null;
  const update = () => {
    frameId = null;
    onChange(getUpwardMenuMaxHeight(
      menu.getBoundingClientRect().bottom,
      getVisibleTopBoundary(menu),
    ));
  };
  const scheduleUpdate = () => {
    if (frameId !== null) cancelAnimationFrame(frameId);
    frameId = requestAnimationFrame(update);
  };

  update();
  const parent = menu.parentElement;
  const layoutContainer = parent?.parentElement;
  const anchorObserver = typeof ResizeObserver === "undefined" || !parent
    ? null
    : new ResizeObserver(scheduleUpdate);
  if (parent) anchorObserver?.observe(parent);
  if (layoutContainer) anchorObserver?.observe(layoutContainer);
  const viewport = window.visualViewport;
  viewport?.addEventListener("resize", scheduleUpdate);
  viewport?.addEventListener("scroll", scheduleUpdate);
  window.addEventListener("resize", scheduleUpdate);
  window.addEventListener("scroll", scheduleUpdate, true);

  return () => {
    anchorObserver?.disconnect();
    viewport?.removeEventListener("resize", scheduleUpdate);
    viewport?.removeEventListener("scroll", scheduleUpdate);
    window.removeEventListener("resize", scheduleUpdate);
    window.removeEventListener("scroll", scheduleUpdate, true);
    if (frameId !== null) cancelAnimationFrame(frameId);
  };
}


type BuiltinSlashCommand = {
  name: string;
  description: string;
  source: "builtin";
  availableWhileStreaming?: boolean;
};

type SlashCommandPaletteItem = SlashCommandInfo | BuiltinSlashCommand;

type SlashCommandSource = SlashCommandPaletteItem["source"];

const BUILTIN_SLASH_COMMANDS: BuiltinSlashCommand[] = [
  { name: "compact", description: "chat.commandCompact", source: "builtin" },
  { name: "auto-compact", description: "chat.commandAutoCompact", source: "builtin" },
  { name: "reload", description: "chat.commandReload", source: "builtin" },
  { name: "name", description: "chat.commandName", source: "builtin" },
  { name: "session", description: "chat.commandSession", source: "builtin", availableWhileStreaming: true },
  { name: "copy", description: "chat.commandCopy", source: "builtin", availableWhileStreaming: true },
  { name: "clone", description: "chat.commandClone", source: "builtin" },
  // C1: a side chat forks the session while it runs (ADR 0007): a side question
  // during a long parent run is the main use, so it is offered mid-stream. The
  // fork is file-level and never touches the running agent.
  { name: "side", description: "chat.commandSide", source: "builtin", availableWhileStreaming: true },
];

function getBuiltinSlashCommand(message: string): BuiltinSlashCommand | undefined {
  const match = message.trim().match(/^\/([^\s]+)(?:\s|$)/);
  if (!match) return undefined;
  return BUILTIN_SLASH_COMMANDS.find((command) => command.name === match[1]);
}

export function canRunBuiltinSlashCommandWhileStreaming(message: string): boolean {
  return getBuiltinSlashCommand(message)?.availableWhileStreaming === true;
}

/**
 * Whether a message sent while a run streams goes to the built-in handler
 * first: a built-in that may run then, or a bare `/mcp`, which opens
 * Settings › MCP when pi's built-in MCP extension owns it (useAgentSession)
 * and is otherwise sent as before.
 */
export function offersBuiltinSlashCommandWhileStreaming(message: string): boolean {
  return canRunBuiltinSlashCommandWhileStreaming(message) || isBareMcpCommand(message);
}

export function isExactSlashCommand(message: string, command: SlashCommandPaletteItem): boolean {
  return command.source === "builtin" && message.trim() === `/${command.name}`;
}

/**
 * Whether Enter on the highlighted palette entry submits the message rather
 * than completing it to "/name ": a built-in typed in full (while a run
 * streams, only one that may run then), or a bare `/mcp` on pi's built-in
 * `/mcp`, which opens Settings › MCP at once, as it does before the command
 * list has loaded. Every other extension command still takes a second Enter.
 */
export function submitsSlashCommandOnEnter(message: string, command: SlashCommandPaletteItem, isStreaming: boolean): boolean {
  if (command.source === "builtin") {
    return isExactSlashCommand(message, command) && (!isStreaming || command.availableWhileStreaming === true);
  }
  return isBuiltinMcpCommand(command) && isBareMcpCommand(message);
}

export function canClearBuiltinCommandInput(message: string, imageCount: number, submittedMessage: string): boolean {
  return imageCount === 0 && message.trim() === submittedMessage;
}

const SLASH_SOURCES: SlashCommandSource[] = ["builtin", "extension", "prompt", "skill"];

const SLASH_SOURCE_GROUP_LABEL_KEYS: Record<SlashCommandSource, string> = {
  builtin: "chat.builtIn",
  extension: "chat.extensions",
  prompt: "chat.prompts",
  skill: "chat.skills",
};

const SLASH_SOURCE_ORDER: Record<SlashCommandSource, number> = {
  builtin: 0,
  extension: 1,
  prompt: 2,
  skill: 3,
};

function slashMatchRank(command: SlashCommandPaletteItem, query: string, t: (key: string) => string): number {
  const name = command.name.toLowerCase();
  const description = getSlashDescription(command, t).toLowerCase();
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (description.includes(query)) return 3;
  return 4;
}

function getSlashDescription(command: SlashCommandPaletteItem, t: (key: string) => string): string {
  return command.source === "builtin" ? t(command.description) : command.description ?? "";
}

// Skill slash commands are named "skill:<skillName>"; look the skill up in the
// dormancy map fetched from /api/skills. Unknown skills are treated as active.
function isDormantSkillCommand(command: SlashCommandPaletteItem, dormancy: Record<string, boolean>): boolean {
  if (command.source !== "skill" || !command.name.startsWith("skill:")) return false;
  return dormancy[command.name.slice("skill:".length)] === true;
}

export function buildSlashCommandLayout(
  commands: SlashCommandPaletteItem[],
  dormancy: Record<string, boolean>,
) {
  let index = 0;
  const groups = SLASH_SOURCES
    .map((source) => {
      const sourceCommands = commands.filter((command) => command.source === source);
      const orderedCommands = source === "skill"
        ? [
            ...sourceCommands.filter((command) => !isDormantSkillCommand(command, dormancy)),
            ...sourceCommands.filter((command) => isDormantSkillCommand(command, dormancy)),
          ]
        : sourceCommands;
      return {
        source,
        items: orderedCommands.map((command) => ({ command, index: index++ })),
      };
    })
    .filter((group) => group.items.length > 0);

  return {
    commands: groups.flatMap((group) => group.items.map(({ command }) => command)),
    groups,
  };
}

// The image pipeline moved to the module the composer shares with every other box
// that takes a prompt (lib/image-compress.ts, used by components/ComposerAttachments.tsx).
// It is re-exported here because the composer's own test names it.
export { compressImageFile, shouldCompressImageFile } from "@/lib/image-compress";

function imageToDraftImage(image: AttachedImage): ChatDraftImage {
  return { data: image.data, mimeType: image.mimeType };
}

function draftImageToAttachedImage(image: ChatDraftImage): AttachedImage {
  return {
    ...image,
    previewUrl: `data:${image.mimeType};base64,${image.data}`,
  };
}

function draftImagesToAttachedImages(images: ChatDraftImage[] | undefined): AttachedImage[] {
  return (images ?? [])
    .filter(isBase64ImageWithinLimits)
    .slice(0, MAX_ATTACHED_IMAGES)
    .map(draftImageToAttachedImage);
}

export function canRestoreUserMessage(
  value: string,
  attachedImageCount: number,
  pendingImageCount: number,
): boolean {
  return !value.trim() && attachedImageCount === 0 && pendingImageCount === 0;
}

export function getUserMessageText(message: UserMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

export function getUserMessageDraftImages(message: UserMessage): ChatDraftImage[] {
  if (typeof message.content === "string") return [];
  return message.content.flatMap((block) => {
    if (block.type !== "image") return [];

    // Support both the current nested image format and older flat pi-ai entries.
    const flat = block as unknown as { data?: unknown; mimeType?: unknown };
    const data = block.source?.type === "base64" ? block.source.data : flat.data;
    const mimeType = block.source?.type === "base64" ? block.source.media_type : flat.mimeType;
    if (typeof data !== "string" || typeof mimeType !== "string") return [];

    const image = { data, mimeType };
    return isBase64ImageWithinLimits(image) ? [image] : [];
  });
}


/** The band's own opening curve (`composer-prepare-row-open`, 220ms in app/native-theme.css)
 *  plus a couple of frames. A row mounts `joining` only after this stretch. */
const COMPOSER_BAND_SETTLE_MS = 260;
/** The tray's fold in full: the row clip (200ms), the band (220ms), the kept ghost (260ms),
 *  plus the snapshot commit's lag. The steering panel waits this long when the tray is open
 *  at the open (the `Send now` hand-off folds the tray under the panel that just started rising).
 *  Measured: rise 18px/frame, then a 13px/frame sink, then a 12px dock step — the jitter. */
const COMPOSER_TRAY_FOLD_MS = 320;

/**
 * True once `open` has held for the length of the band's opening curve.
 *
 * The queue panel and the outbox tray carry their rows' own fade-in (`composer-queue-row-in`,
 * `composer-outbox-row-in`) for a row that joins a panel ALREADY open. When the panel itself
 * opens, every row mounts with the band, and the two animations stack: the panel rises and fades
 * while its text fades and slides a second time inside it — the "2 phase" jitter the steer panel
 * showed when `Send now` moved a queued prompt into steering. The band is the row's entrance
 * during opening: `settled` is false until the open curve has run, so rows mounting at the open
 * never take the joining class. It must be taken at the row's mount and kept for its life —
 * applying the `animation` property to an existing node starts it that frame, so a CSS class
 * flipped on later would fire the very fade this suppresses 260ms into the open.
 */
function useComposerBandSettled(open: boolean): boolean {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!open) {
      setSettled(false);
      return;
    }
    // Under `prefers-reduced-motion: reduce` the band paints at once, so there is no curve to
    // settle behind; the joining rows' own rule is switched off at the same media query.
    const reduced = typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) {
      setSettled(true);
      return;
    }
    const timer = setTimeout(() => setSettled(true), COMPOSER_BAND_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [open]);
  return settled;
}

function QueuedMessageRow({ kind, label, text, bandSettled }: { kind: "steer" | "follow-up"; label: string; text: string; bandSettled: boolean }) {
  // Taken at mount, never re-decided: a row arriving with the opening panel rides the band (no
  // own fade), a row joining an open panel fades in on the composer's own curve.
  const [joining] = useState(bandSettled);
  return (
    <div className={`composer-queue-row${joining ? " is-joining" : ""}`} title={text}>
      <span className="composer-queue-kind" data-kind={kind}>{label}</span>
      <span className="composer-queue-text">{text}</span>
    </div>
  );
}

function ModelNoticeBanner({ tone, title, body, action, onClose, dismissLabel, bordered = true }: { tone: "error" | "warning"; title: string; body: string; action?: ReactNode; onClose?: () => void; dismissLabel?: string; bordered?: boolean }) {
  const color = tone === "error" ? "239,68,68" : "234,179,8";
  return (
    <div
      role="alert"
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 8,
        maxHeight: 120,
        marginBottom: 8,
        padding: "7px 10px",
        overflowY: "auto",
        border: bordered ? `1px solid rgba(${color},0.3)` : "none",
        borderRadius: "var(--radius-sm)",
        background: `rgba(${color},0.07)`,
        color: `rgb(${color})`,
        fontSize: "var(--fs-micro)",
        lineHeight: 1.45,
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
        style={{ flexShrink: 0, marginTop: 1 }}
        aria-hidden="true"
      >
        <path d="M10.3 2.9 1.8 17a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 2.9a2 2 0 0 0-3.4 0Z" />
        <line x1="12" y1="9" x2="12" y2="13" />
        <line x1="12" y1="17" x2="12.01" y2="17" />
      </svg>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ fontWeight: "var(--fw-semibold)" }}>{title}</div>
        <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{body}</div>
        {action}
      </div>
      {onClose && (
        <button
          type="button"
          onClick={onClose}
          aria-label={dismissLabel ?? "Dismiss"}
          title={dismissLabel}
          style={{
            flexShrink: 0,
            background: "none",
            border: "none",
            padding: "0 2px",
            cursor: "pointer",
            color: "inherit",
            opacity: 0.7,
            fontSize: "var(--fs-body)",
            lineHeight: 1,
          }}
        >
          ×
        </button>
      )}
    </div>
  );
}

/** Shown instead of the model error that a missing cwd would otherwise cause (#1061). */
export function WorkspaceUnavailableBanner({ workspace, onRecheck }: { workspace?: UnavailableWorkspaceNotice | null; onRecheck?: () => void }) {
  const { t } = useI18n();
  if (!workspace) return null;
  const checking = workspace.recheck === "checking";
  const body = workspace.availability === "missing"
    ? t("chat.workspaceMissing", { cwd: workspace.cwd })
    : workspace.availability === "not-directory"
      ? t("chat.workspaceNotDirectory", { cwd: workspace.cwd })
      : t("chat.workspaceUnreadable", { cwd: workspace.cwd });
  return (
    <div data-workspace-unavailable={workspace.availability}>
      <ModelNoticeBanner
        tone="error"
        bordered={false}
        title={t("chat.workspaceUnavailable")}
        body={body}
        action={onRecheck ? (
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6, flexWrap: "wrap" }}>
          <button
            type="button"
            className="composer-notice-button"
            onClick={onRecheck}
            disabled={checking}
            aria-busy={checking}
          >
            {checking ? t("chat.workspaceRechecking") : t("chat.workspaceRecheck")}
          </button>
          {workspace.recheck === "unchanged" && (
            <span role="status">{t("chat.workspaceRecheckUnchanged")}</span>
          )}
          </div>
        ) : undefined}
      />
    </div>
  );
}

export function ModelErrorBanner({ error }: { error?: string | null }) {
  const { t } = useI18n();
  if (!error) return null;
  return <ModelNoticeBanner tone="error" title={t("chat.modelError")} body={error} />;
}

/** True when the selected model is known to accept image input (#584). Unknown modality info never blocks the user. */
export function modelSupportsImageInput(
  model: { provider: string; modelId: string } | null | undefined,
  modelList: { id: string; name: string; provider: string; providerName?: string; input?: string[] }[] | undefined
): boolean {
  if (!model) return true;
  const entry = modelList?.find((m) => m.provider === model.provider && m.id === model.modelId);
  if (!entry || !entry.input) return true;
  return entry.input.includes("image");
}

/** Surfaces `enabledModels` patterns that matched nothing, so a typo is visible (#307). */
export function ModelScopeWarningBanner({
  warnings,
  onDismiss,
  dismissLabel,
  onOpenModelsConfig,
}: {
  warnings?: ModelScopeWarning[];
  onDismiss?: () => void;
  dismissLabel?: string;
  onOpenModelsConfig?: () => void;
}) {
  const { t } = useI18n();
  if (!warnings || warnings.length === 0) return null;
  const mentionsUnauthenticated = warnings.some(
    (warning) => warning.code === "unauthenticated-provider" && (warning.unauthenticatedProviders?.length ?? 0) > 0,
  );
  const body = warnings.map((warning) => {
    if (warning.code === "unauthenticated-provider" && (warning.unauthenticatedProviders?.length ?? 0) > 0) {
      return t("chat.modelScopeUnauthenticated", {
        pattern: warning.pattern,
        providers: (warning.unauthenticatedProviders ?? []).join(", "),
      });
    }
    return warning.message;
  }).join("\n");
  return (
    <ModelNoticeBanner
      tone="warning"
      title={warnings.length > 1 ? t("chat.modelScopeWarnings") : t("chat.modelScopeWarning")}
      body={body}
      action={mentionsUnauthenticated && onOpenModelsConfig ? (
        <button
          type="button"
          onClick={onOpenModelsConfig}
          style={{
            flexShrink: 0,
            padding: "2px 8px",
            border: `1px solid rgba(234,179,8,0.45)`,
            borderRadius: "var(--radius-sm)",
            background: "transparent",
            color: "inherit",
            cursor: "pointer",
            fontSize: "var(--fs-micro)",
            lineHeight: 1.4,
            whiteSpace: "nowrap",
          }}
        >
          {t("chat.modelScopeConfigure")}
        </button>
      ) : undefined}
      onClose={onDismiss}
      dismissLabel={dismissLabel}
    />
  );
}

const ChatInputBase = forwardRef<ChatInputHandle, Props>(function ChatInput({
  onSend, onSubmissionPendingChange, onSendLater, sendLaterLocale, onAttachFiles, onAbort, isStopping = false, subagentsRunning, onAbortSubagents, backgroundTasksRunning = 0, onAbortBackgroundTasks, evaluatorRunning = false, onSteer, onSideChat, onFollowUp, isStreaming, model, modelNames, modelList, modelError, workspaceUnavailable, onRecheckWorkspace, modelScopeWarnings, onDismissModelScopeWarnings, onOpenModelsConfig, onModelChange, modelSwitching,
  defaultModel, onSetDefaultModel,
  onCompact, onAbortCompaction, isCompacting, compactError, compactNotice, compactResult, summarizationRetry, toolPreset, onToolPresetChange,
  thinkingLevel, isAutoThinkingSelection = false, onThinkingLevelChange, availableThinkingLevels, thinkingLevelMap,
  savedDefaultThinkingLevel, onSetDefaultThinkingLevel,
  retryInfo, onAbortRetry, routedModel, branchSummaryPending = false, onAbortBranchSummary, automation, onSetAutomation, queuedMessages, onQueuedMessageAction, inputHistory = [], onRecallQueue,
  slashCommands, slashCommandsLoading, onLoadSlashCommands,
  onBuiltinCommand,
  onAudioUnlock,
  onPromptWithStreamingBehavior,
  draftKey,
  cwd,
  chatOnly = false,
  chatAccess = null,
  onToggleChatUnlocked,
  projectPath,
  projectIsWorktree = false,
  onSelectProject,
  projectOptions = [],
  showProjectChip,
  onProjectChange,
  branchChipCwd,
  onBranchSwitched,
  onComposerWorktreeCreated,
  onComposerWorktreeSelected,
  onComposerWorktreeRemoved,
  autoFocus = false,
  compact = false,
  initialExpanded = false,
  canExpand: canExpandProp,
  onExpandedChange,
  placement = "dock",
}: Props, ref) {
  // Expansion is deliberately local: changing the tall-editor shape must not ask the
  // conversation owner to re-render its transcript. The callback below is notification
  // only (the dock uses it to persist the device preference).
  const composerRef = useRef<HTMLDivElement | null>(null);
  const pendingShapeStartHeightRef = useRef<number | null>(null);
  const captureShapeStartHeight = useCallback(() => {
    const card = composerRef.current;
    if (!card) return;
    const height = card.getBoundingClientRect().height;
    if (height > 0) pendingShapeStartHeightRef.current = height;
  }, []);
  const [expandedState, setExpandedState] = useState(initialExpanded);
  const canExpand = canExpandProp ?? Boolean(onExpandedChange);
  const expanded = canExpand && expandedState;
  const changeExpanded = useCallback((next: boolean) => {
    if (next !== expanded) captureShapeStartHeight();
    setExpandedState(next);
    onExpandedChange?.(next);
  }, [captureShapeStartHeight, expanded, onExpandedChange]);
  useEffect(() => {
    if (!canExpand && expandedState) setExpandedState(false);
  }, [canExpand, expandedState]);

  // The row's composer ("Edit from here") owns its own box: no band gutter, no centring.
  const inlinePlacement = placement === "inline";
  // The two queue bands: a row that mounts while its band is opening rides the band's animation;
  // a row that joins a band already settled fades in on its own (useComposerBandSettled).
  const queuePanelOpen = ((queuedMessages?.steering.length ?? 0) + (queuedMessages?.followUp.length ?? 0)) > 0;
  const pendingOpen = (queuedMessages?.pending?.length ?? 0) > 0;
  const [queuePanelShown, setQueuePanelShown] = useState(queuePanelOpen);
  const queueBandOpen = queuePanelOpen && queuePanelShown;
  const queueBandSettled = useComposerBandSettled(queueBandOpen);
  const outboxBandSettled = useComposerBandSettled(pendingOpen);
  // The tray fold's end, as a wall-clock deadline. The steering panel is stacked in flow ABOVE
  // the tray, so an open-while-folding hand-off moves the panel's box on three clocks: its own
  // rise, the tray folding under it (the top edge reverses and sinks), and the dock margin the
  // frame the closing ghost unmounts. The real page hands the two bands in two frames (pi's
  // `queue_update` grows the panel, the wrapper's snapshot folds the tray ~40ms later), measured:
  // rise 18px/frame, sink 13px/frame, a 12px one-frame step — the "2 phase" jitter of `Send now`.
  // The fold is the panel's first phase and the panel's opening the second: one band per moment.
  const trayFoldEndsAtRef = useRef(0);
  const trayWasOpenRef = useRef(pendingOpen);
  useLayoutEffect(() => {
    if (trayWasOpenRef.current && !pendingOpen) trayFoldEndsAtRef.current = Date.now() + COMPOSER_TRAY_FOLD_MS;
    trayWasOpenRef.current = pendingOpen;
  }, [pendingOpen]);
  useEffect(() => {
    if (!queuePanelOpen) {
      setQueuePanelShown(false);
      return;
    }
    const reduced = typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // The hand-off: the steering commit lands while the tray is still open (pi's `queue_update`
    // arrives before the wrapper's snapshot), and the fold follows a few frames later. Open the
    // panel over an open, about-to-fold tray and its box rides three clocks — its own rise, the
    // tray folding under it, the dock step at the fold's end. Let the fold be phase one and the
    // panel's rise phase two: one band moves per moment. A tray that is closing already (the
    // commits arrived in the other order) is measured from its own fold deadline; a closed,
    // settled tray is no clock at all and the panel opens at once.
    const trayFolding = Date.now() < trayFoldEndsAtRef.current;
    const wait = reduced
      ? 0
      : pendingOpen
        ? COMPOSER_TRAY_FOLD_MS
        : trayFolding
          ? Math.max(0, trayFoldEndsAtRef.current - Date.now())
          : 0;
    if (wait === 0) {
      setQueuePanelShown(true);
      return;
    }
    const timer = setTimeout(() => setQueuePanelShown(true), wait);
    return () => clearTimeout(timer);
    // `pendingOpen` is read at the commit that opens the panel — the hand-off's state at that
    // instant — and re-running on every tray change would restart the wait (queueing a second
    // prompt mid-rise would re-defer a panel that is already rising). One decision per open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queuePanelOpen]);
  // Send Later: the moment this box's Send will schedule for, in ms. `null` is the way
  // the composer always sent — now. It belongs to the box (the dock's card and the
  // editing row's card each arm their own), and it is one-shot: a scheduled send clears it,
  // so one pill never schedules two runs of the same prompt.
  // The moment is part of the draft, so it comes back with the words it was written for: a tab
  // switch, a file tab, a reload — the box reopens armed, and the pill above the card is where the
  // reader reads the wait again. A moment in the past restores armed too, and the existing rules
  // answer it: the pill says past, the press is refused in words, nothing sends at once.
  const [sendLaterAt, setSendLaterAt] = useState<number | null>(() => (
    draftKey ? normalizeSendLaterAt(getDraft(draftKey)?.sendLaterAt) : null
  ));
  const sendLaterAtRef = useRef(sendLaterAt);
  sendLaterAtRef.current = sendLaterAt;
  const sendLaterAvailable = !compact && Boolean(onSendLater);
  const sendLaterArmed = sendLaterAvailable && sendLaterAt !== null;
  // The armed moment is picked once and read for as long as the draft lives, so it goes stale:
  // the reader arms 13:35, writes, and presses Send at 13:40. The composer's own clock makes
  // that readable (components/ComposerSendLater.tsx) — the pill says the moment has passed, and
  // the press that meets one is refused in words above the card.
  const sendLaterNow = useSendLaterClock(sendLaterArmed);
  const sendLaterExpired = sendLaterArmed && sendLaterAt !== null
    && !sendLaterTimeIsValid(sendLaterAt, sendLaterNow);
  // A refusal the reader cannot reach is no refusal at all: the disabled Send carried the reason
  // as a tooltip (unreachable under a finger), so the press answered with nothing and the report
  // was "I set the time, clicked Send, and nothing happened". The press is taken now and refused
  // in words above the card, and the moment stays armed so the same gesture can fix it.
  const [sendLaterPastNotice, setSendLaterPastNotice] = useState(false);
  const armSendLaterAt = useCallback((at: number | null) => {
    setSendLaterAt(at);
    // Choosing a moment (or dropping the wait) is the answer to the notice, so it is dismissed by
    // the gesture that resolves it; a moment that goes past again raises it on the next press.
    if (at === null || sendLaterTimeIsValid(at)) setSendLaterPastNotice(false);
  }, []);
  const { t } = useI18n();
  const { fontSize } = useChatAppearance();
  const isMobile = useIsMobile();
  // A finger is not a pointer: on any touch device the composer is the menu tier, however
  // wide the window is (a phone in landscape, a tablet). The row keeps the `+`, the prompt,
  // the side chat and Send; the model, the reasoning, the tools, the session automation and
  // the file picker are rows of the `+`'s menu, where each one is a full-width target.
  const coarsePointer = useCoarsePointer();
  const [composerTier, setComposerTier] = useState<ComposerTier>(() => (isMobile ? "narrow" : "normal"));

  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;

    const updateTier = (width: number) => {
      let nextTier: ComposerTier = "normal";
      if (isMobile || coarsePointer || width < 400) {
        nextTier = "narrow";
      } else if (width < 560) {
        nextTier = "compact";
      }
      setComposerTier((prev) => (prev === nextTier ? prev : nextTier));
    };

    updateTier(el.offsetWidth);

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = entry.contentRect?.width ?? el.offsetWidth;
        updateTier(width);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [isMobile, coarsePointer]);

  const isNarrow = composerTier === "narrow";

  const enterSendMode = useEnterSendMode();
  const [value, setValue] = useState(() => (draftKey ? getDraft(draftKey)?.value ?? "" : ""));
  const [draftAttachmentRestoreVersion, setDraftAttachmentRestoreVersion] = useState(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [projectDropdownOpen, setProjectDropdownOpen] = useState(false);
  // The `+` is the row's one control besides Send, on every tier: it carries the attach,
  // the model, the reasoning level, the tool preset, the session's switches, the side chat
  // and a running compaction (components/ComposerPlusMenu). The open state stays here so
  // the one outside-click handler below closes it with the other composer menus.
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  // A caller-driven page for the hub: the Send Later pill opens the panel on its own page.
  const [plusMenuPage, setPlusMenuPage] = useState<ComposerPlusPage | null>(null);
  // Closing the hub forgets the page it was on, by every path that closes it — the outside
  // click, Esc, a row that picks and leaves — so the next press of the `+` shows the hub.
  // The pill's press sets its page and opens in one batch, so this never clears that.
  useEffect(() => {
    if (!plusMenuOpen) setPlusMenuPage(null);
  }, [plusMenuOpen]);
  const [attachedImages, setAttachedImages] = useState<AttachedImage[]>(() => (
    draftKey ? draftImagesToAttachedImages(getDraft(draftKey)?.images) : []
  ));
  const [attachedFiles, setAttachedFiles] = useState<ChatTextAttachment[]>(() => (
    draftKey ? getDraft(draftKey)?.files ?? [] : []
  ));
  const [pasteNotice, setPasteNotice] = useState<{ draftKey: string | undefined; message: string } | null>(null);
  const [previewFileId, setPreviewFileId] = useState<string | null>(null);
  const attachedFilesRef = useRef(attachedFiles);
  attachedFilesRef.current = attachedFiles;
  const projectLabel = getProjectLabel(projectPath, projectOptions);
  const trimmedValue = value.trimStart();
  const bashMode = !chatOnly && attachedImages.length === 0 && attachedFiles.length === 0 && trimmedValue.startsWith("!");
  const bashExcluded = bashMode && trimmedValue.startsWith("!!");
  const [slashMenuOpen, setSlashMenuOpen] = useState(false);
  const [slashActiveIndex, setSlashActiveIndex] = useState(0);
  const [slashMenuMaxHeight, setSlashMenuMaxHeight] = useState<number | null>(null);
  const [atQuery, setAtQuery] = useState<AtQueryMatch | null>(null);
  /** The file the @ menu just inserted, until the next edit: a backspace into it reopens the menu, as in the TUI. */
  const pickedFileRef = useRef<AtQueryMatch["folder"]>(undefined);
  const [atMenuOpen, setAtMenuOpen] = useState(false);
  const [atMenuMaxHeight, setAtMenuMaxHeight] = useState<number | null>(null);
  const [atActiveIndex, setAtActiveIndex] = useState(0);
  const [imageWarningDismissed, setImageWarningDismissed] = useState(false);
  const [historyMenuOpen, setHistoryMenuOpen] = useState(false);
  const [historyActiveIndex, setHistoryActiveIndex] = useState(0);
  const [builtinCommandPending, setBuiltinCommandPending] = useState(false);
  const builtinCommandPendingRef = useRef(false);
  const [fileIndex, setFileIndex] = useState<{ cwd: string; entries: FileIndexEntry[]; truncated: boolean } | null>(null);
  const [fileIndexLoading, setFileIndexLoading] = useState(false);
  const [atServerResult, setAtServerResult] = useState<{ cwd: string; query: string; matches: FileIndexEntry[] } | null>(null);
  const [skillDormancyState, setSkillDormancyState] = useState<{
    cwd: string;
    values: Record<string, boolean>;
  } | null>(null);
  const skillDormancy = cwd && skillDormancyState?.cwd === cwd
    ? skillDormancyState.values
    : {};

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Submission has one visible animation owner: the outer composer card. The fold is a
  // single WAAPI height animation from the exact box captured at the click to the measured
  // one-line height, so the expanded card never paints an intermediate shape (the CSS height
  // transition started from the last settled height: a tall expanded card hard-jumped ~400px
  // at the click and only the short last part animated — that jump was the submission flash).
  // The card folds directly into its empty one-line state: no second phase inside the composer.
  // The prompt's entrance into the conversation belongs to the conversation
  // (lib/prompt-entrance.ts), and the send dispatch waits for that animation to finish.
  const submissionFoldRef = useRef(false);
  const submissionFoldGenerationRef = useRef(0);
  const submissionFoldPromiseRef = useRef<Promise<void> | null>(null);
  const submissionFoldResolveRef = useRef<(() => void) | null>(null);
  const submissionFoldAnimationRef = useRef<Animation | null>(null);
  const shapeFoldAnimationRef = useRef<Animation | null>(null);
  const submissionStartHeightRef = useRef<number | null>(null);
  const skipNextExpandedTextareaEffectRef = useRef(false);
  const waitForSubmissionFold = useCallback((): Promise<void> => {
    if (!submissionFoldRef.current) return Promise.resolve();
    if (!submissionFoldPromiseRef.current) {
      submissionFoldPromiseRef.current = new Promise<void>((resolve) => {
        submissionFoldResolveRef.current = resolve;
      });
    }
    return submissionFoldPromiseRef.current;
  }, []);
  const finishSubmissionFold = useCallback(() => {
    const resolve = submissionFoldResolveRef.current;
    submissionFoldResolveRef.current = null;
    submissionFoldPromiseRef.current = null;
    if (resolve) resolve();
  }, []);
  // The phone's keyboard lifts the composer by shrinking the app, and WebKit paints
  // the caret where the field stood before the travel: this puts it back.
  useComposerCaret(textareaRef);
  // The prompt's scrollbar is the file list's: no bar at rest, the thumb painted only while
  // the box moves, gone one beat after the last scroll. The class and the timing are the app's
  // one overlay scrollbar (`app/native-theme.css`, `hooks/useOverlayScrollbar.ts`); this is the
  // composer's half of it. `userScrollOnly` because the composer scrolls its own box — the
  // caret the app repaints, the autosize that grows the field past its `min(40vh, 320px)` cap,
  // a selection the app sets on send-failure restore — and none of that is the reader's news.
  const handlePromptScroll = useOverlayScrollbarScroll<HTMLTextAreaElement>({ userScrollOnly: true });
  // The finger's pointer id while it is down on the prompt's text, so the release can
  // tell its own tap from a drag that ended elsewhere (see the text area's handlers).
  const caretGesturePointerIdRef = useRef<number | null>(null);

  // The corner's fold needs the box's own autosize to run again. The composer sizes the
  // textarea when its text changes; the tall editor is a class, and a class change that
  // removes the editor's bounds leaves the inline height behind — the collapsed card kept
  // the 340px box it had grown for the expanded one. Both writes go through
  // `applyComposerTextareaHeight`, the module that owns the box (lib/composer-textarea-height.ts):
  // a grow queued before the corner was pressed measured the OLD shape, and landing in the
  // next frame would replace the pair this animation runs between with a stale number.
  useEffect(() => {
    // Consume the one-shot even if the textarea was temporarily absent during a ref change.
    if (skipNextExpandedTextareaEffectRef.current) {
      skipNextExpandedTextareaEffectRef.current = false;
      return;
    }
    const ta = textareaRef.current;
    if (!ta) return;
    if (expanded) {
      ta.style.height = "auto";
      return;
    }
    // Read the text's height with the box released: inside the tall editor `scrollHeight`
    // reports the editor's height, and the collapsed card kept it. Pinned at the height
    // the reader is looking at, flushed, then sent to the text's — the pair the transition runs.
    const from = ta.offsetHeight;
    ta.style.height = "auto";
    const target = Math.min(ta.scrollHeight, 200);
    applyComposerTextareaHeight(ta, from);
    void ta.offsetHeight;
    applyComposerTextareaHeight(ta, target);
  }, [expanded]);
  // How many lines the prompt takes, and the card's two shapes that follow it. While the
  // text fits on a line the card is one row — the `+`, the prompt, Send (pic: `+ test`). With
  // the second line the text takes the card's top row at its full width and the `+` and Send
  // keep a row of their own under it, so the prompt is typed in the block and the band
  // between the `+` and Send is the card, not the field. The corner that opens the tall
  // editor arrives with the line past the device's threshold (`composerCornerMinLines`: past
  // one on a pointer, past two on a finger). The count is the composer's
  // own measurement, taken at the one-row width (lib/composer-textarea-height.ts) so the
  // layout never feeds back on it, and a resize (a window drag, a keyboard, a panel)
  // re-wraps the same text, so the box is observed too.
  const [textLines, setTextLines] = useState(1);
  const stacked = !compact && (expanded || textLines > 1);
  // The device's threshold: a finger's card (a phone, a tablet, a phone in landscape) is
  // narrow, so the corner waits for the line past two there and for the line past one
  // everywhere else. `isMobile || coarsePointer` is the composer's own mobile test, the same
  // pair that puts the row in the menu tier; a desktop window dragged narrow is not a phone.
  const cornerMinLines = composerCornerMinLines(isMobile || coarsePointer);
  const cornerVisible = !compact && canExpand
    && (expanded || textLines > cornerMinLines);
  // The card's height is its content's height, and the row -> stacked switch adds a whole
  // band under the text (the `+` and Send move to a row of their own), so left alone it is
  // one frame short and the next frame a band taller: the ask is that opening from one line
  // to two reads hard. The corner's tall editor is the same move taken further, so it is
  // animated the same way (`expanded` is in the effect's deps).
  //
  // The text's height already animates px -> px, so the card gets the same pair around the
  // shape change: pin the height it stands at, put the text at the height it is about to
  // take, measure the card's new height with the box open, write the pair and let the
  // transition run. `overflow: hidden` for the duration keeps the taller content inside the
  // card's own surface while the box grows; the box goes back to its content (and to
  // `overflow: visible`, which the `+`'s menu needs) when the transition ends.
  //
  // The height the card stood at is captured synchronously before the state change that
  // changes its shape. A layout effect runs after React has committed that shape, so reading
  // the card there would see the destination, not the frame the reader was looking at.
  // The width the prompt's line count is taken at. Measured from the layout while the card
  // shows its ONE row — the box the prompt is typed at — and handed back to the measurement
  // while the card shows a WIDER box (the stacked card, the tall editor), where the same count
  // taken at the wide box would drop to one line, un-stack the card, wrap again, and loop.
  const textRowWidthRef = useRef(0);
  // The shape the DOM is carrying in the commit that is being measured, and the flag that the
  // CARD's width moved while the card was stacked (so the recorded row width describes a card
  // that no longer exists).
  const cardShapeRef = useRef({ stacked: false, expanded: false });
  const cardWidthRef = useRef(0);
  // Fallback height for non-interactive shape changes; normal expand, collapse and text-wrap
  // transitions use the synchronous pre-change capture above.
  const cardHeightRef = useRef(0);
  const rowWidthStaleRef = useRef(false);
  useEffect(() => {
    const card = composerRef.current;
    if (!card) return;
    const cardStyle = getComputedStyle(card);
    const cardBounds = card.getBoundingClientRect();
    const pixels = (value: string) => Number.parseFloat(value) || 0;
    cardHeightRef.current = cardBounds.height;
    // Match ResizeObserverEntry.contentRect's content-box width so the first callback does
    // not look like a resize merely because the initial measurement included border/padding.
    cardWidthRef.current = cardBounds.width
      - pixels(cardStyle.borderLeftWidth)
      - pixels(cardStyle.borderRightWidth)
      - pixels(cardStyle.paddingLeft)
      - pixels(cardStyle.paddingRight);
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      // Width invalidates the one-row line-count measurement. This observer does not sample
      // height: height changes during a fold are
      // frequent animation frames; their starting geometry is captured synchronously before
      // the state change, not sampled asynchronously from ResizeObserver.
      const width = entry.contentRect.width;
      if (width !== cardWidthRef.current) {
        cardWidthRef.current = width;
        // A window drag, an open panel, a keyboard: the same text re-wraps in the new card. The
        // recorded one-row width is from the old one, so the next count goes to the box the text
        // has now — once, and only for a real width change, so this cannot loop.
        if (cardShapeRef.current.stacked || cardShapeRef.current.expanded) rowWidthStaleRef.current = true;
      }
    });
    observer.observe(card, { box: "border-box" });
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const card = composerRef.current;
    const ta = textareaRef.current;
    if (!card) return;
    // Prefer the actual pre-change geometry. Reading the DOM here would see the already-
    // committed destination and make an ordinary shape change jump.
    const capturedStart = pendingShapeStartHeightRef.current;
    pendingShapeStartHeightRef.current = null;
    const submissionFold = submissionFoldRef.current;
    const submissionFoldGeneration = submissionFoldGenerationRef.current;
    // During submission, disable descendant transitions before applying the final textarea
    // height. The outer card remains pinned and becomes the only animated surface.
    if (submissionFold) card.classList.add("is-measuring");
    // The text first, and written now rather than on the next frame: the card's target is
    // measured over the height the text is about to keep. Ordinary shape changes animate the
    // textarea's px -> px write; submission has already disabled descendant transitions so
    // the outer card alone animates the collapse.
    growComposerTextarea(ta, { animate: false });
    // The card's target is measured with every box in the card already at its final value.
    // The stacked shape moves the text's bottom margin (0 in the one row, 6px above the
    // control row), and a child mid-transition is read at the value it is LEAVING: the
    // measured target was then 6px shorter than the box the card lands in, so the card
    // animated 45 -> 96px, its child finished moving inside the short box, and the card
    // jumped 6px taller the moment the hand-written height was released. Measured: Send sat
    // against the card's bottom edge for the whole 240ms and dropped into place after it —
    // the padding that reads as wrong, then fixes itself.
    if (!submissionFold) card.classList.add("is-measuring");
    card.style.height = "auto";
    const to = card.offsetHeight;
    if (submissionFold) {
      // The submission fold animates the card with a keyframe animation, not a
      // transition, and its children keep their own: release the measuring class here.
      card.classList.remove("is-measuring");
      // Submission folds on the Web Animations API: from the exact box captured at the
      // click (before React committed the cleared, unfolded card) to the measured one-line
      // height, in one continuous animation. The CSS height transition is not used for the
      // submission: its `from` was the last settled height, so a tall expanded card painted
      // the stacked shape the next frame — one hard ~400px jump, then the short animated
      // rest. That jump was the visible flash of the send.
      const from = submissionStartHeightRef.current
        ?? capturedStart
        ?? (cardHeightRef.current || card.getBoundingClientRect().height);
      submissionStartHeightRef.current = null;
      card.style.height = "";
      cardHeightRef.current = to;
      const settleSubmission = () => {
        card.style.height = "";
        card.style.overflow = "";
        delete card.dataset.folding;
        if (submissionFoldRef.current
          && submissionFoldGenerationRef.current === submissionFoldGeneration) {
          submissionFoldRef.current = false;
          finishSubmissionFold();
        }
      };
      if (prefersReducedMotion() || from === to) {
        settleSubmission();
        return;
      }
      // `data-folding` is the animation's duration: while the box is smaller than its
      // content, the content is pinned to the card's BOTTOM edge, so the `+` and Send keep
      // the card's own bottom inset at every frame and the card opens upward around the text.
      card.style.overflow = "hidden";
      card.dataset.folding = "true";
      let animation: Animation;
      try {
        animation = card.animate(
          [{ height: `${from}px` }, { height: `${to}px` }],
          { duration: 240, easing: "cubic-bezier(0.32, 0.72, 0, 1)", fill: "both" },
        );
      } catch {
        settleSubmission();
        return;
      }
      submissionFoldAnimationRef.current = animation;
      const finished = (anim: Animation) => {
        if (submissionFoldAnimationRef.current === anim) submissionFoldAnimationRef.current = null;
        anim.cancel();
        settleSubmission();
      };
      void animation.finished.then(() => finished(animation)).catch(() => finished(animation));
      // The dispatch that awaits the fold is never stranded: when this effect's deps move
      // mid-fold, the cleanup lands the card on the frame it stands on and finishes the
      // fold, so the send proceeds to the prompt's entrance on a settled box.
      return () => {
        if (submissionFoldAnimationRef.current !== animation) return;
        submissionFoldAnimationRef.current = null;
        animation.cancel();
        cardHeightRef.current = card.getBoundingClientRect().height;
        settleSubmission();
      };
    }
    const from = capturedStart ?? (cardHeightRef.current || card.getBoundingClientRect().height);
    card.style.height = `${from}px`;
    void card.offsetHeight;
    // The measurement above released the card at its `auto` height — the destination box —
    // and the pin just written is the height the card stood at. Under the card's CSS
    // `transition: height` that pin is itself a height change: it schedules a transition, the
    // target write retargets it, and the engine fires `transitioncancel` for the replaced
    // transition on the fold's start frame. The pasted-prompt report was exactly this: the
    // fold's `transitionend`/`transitioncancel` handler took that cancel as the animation's
    // end, cleared the hand-written height, and the card jumped to its final box in one frame
    // (phase one: the prompt tall in the card, flush to its top border), while the padding,
    // border and text-gutter transitions kept running and finished the move (phase two) — the
    // two-phase height that reads as lag. A keyframe animation owns the height for the fold's
    // duration, so there is no transition to cancel and nothing to settle early: the same
    // mechanism the submission fold and the corner's collapse use ("the CSS height transition
    // started from the last settled height: a tall expanded card hard-jumped ~400px").
    card.classList.remove("is-measuring");
    if (prefersReducedMotion() || from === to) {
      card.style.height = "";
      cardHeightRef.current = to;
      return;
    }
    // `data-folding` is the duration of the animation: while the box is smaller than its
    // content, the content is pinned to the card's BOTTOM edge, so the `+` and Send keep the
    // card's own bottom inset at every frame and the card opens upward around the text.
    // Pinned to the top — the shape's resting alignment — the control row sits under the
    // card's bottom edge, clipped, for the whole fold: measured, 48px below the edge at the
    // fold's first frame. The card is at the bottom of the screen, so the reader saw the two
    // discs pressed against the card's lower border, then dropping into place.
    card.style.overflow = "hidden";
    card.dataset.folding = "true";
    // The fold's own numbers, mirroring `--dur-fold` / `--ease-fold` (app/native-theme.css).
    let animation: Animation;
    try {
      animation = card.animate(
        [{ height: `${from}px` }, { height: `${to}px` }],
        { duration: 240, easing: "cubic-bezier(0.32, 0.72, 0, 1)", fill: "both" },
      );
    } catch {
      card.style.height = "";
      card.style.overflow = "";
      delete card.dataset.folding;
      cardHeightRef.current = to;
      return;
    }
    shapeFoldAnimationRef.current = animation;
    const settleFold = (anim: Animation) => {
      if (shapeFoldAnimationRef.current === anim) shapeFoldAnimationRef.current = null;
      anim.cancel();
      card.style.height = "";
      card.style.overflow = "";
      delete card.dataset.folding;
      cardHeightRef.current = to;
    };
    // A finished animation hands the box back (the inline height is released and the card
    // stands at `to` by its content). The timer only covers an engine that never resolves
    // `finished` for an element it has taken over.
    let foldFallbackTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      if (shapeFoldAnimationRef.current === animation) settleFold(animation);
    }, 640);
    void animation.finished.then(() => settleFold(animation)).catch(() => settleFold(animation));
    return () => {
      if (foldFallbackTimer !== null) {
        clearTimeout(foldFallbackTimer);
        foldFallbackTimer = null;
      }
      // Preserve the in-flight visual height until the next layout effect takes ownership.
      // Clearing it here made a rapid expand/collapse briefly jump to the natural height.
      const interruptedHeight = card.getBoundingClientRect().height;
      cardHeightRef.current = interruptedHeight;
      if (shapeFoldAnimationRef.current === animation) {
        shapeFoldAnimationRef.current = null;
        animation.cancel();
      }
      card.style.height = `${interruptedHeight}px`;
      card.style.overflow = "";
      delete card.dataset.folding;
    };
  }, [stacked, expanded, finishSubmissionFold]);
  // Two numbers look like the width the count is taken at and neither is it. The stylesheet's
  // `--composer-text-row-width` is the card less two discs and two gaps, while the row's real
  // cluster is the `+`, the model / reasoning / preset chips, the side chat and Send — some 200px
  // more, so a paragraph that visibly wrapped to a second line counted as one, the caret sat at
  // the box's right edge, and the corner stayed away (the report: "not enough space for one line
  // … it didn't show up"). Measuring at the card's stacked width instead is the other cliff: it
  // describes the card, not the row, and it feeds back on the shape. So the count is taken at the
  // text's own box in the one-row shape, recorded, and re-used only where that box is wider than
  // the row ever gives (see `textRowWidthRef`).
  const measureTextLines = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) {
      setTextLines(1);
      return;
    }
    const shape = cardShapeRef.current;
    const commitLineCount = (lines: number) => {
      const nextStacked = !compact && (shape.expanded || lines > 1);
      if (nextStacked !== shape.stacked) captureShapeStartHeight();
      setTextLines((current) => (current === lines ? current : lines));
    };
    if (!shape.stacked && !shape.expanded) {
      // The one-row shape: this box IS the width the prompt is typed at. Record it, and count
      // at it (nothing is pinned, so the flex layout the reader is looking at is what answers).
      const width = ta.getBoundingClientRect().width;
      if (width > 0) textRowWidthRef.current = width;
    } else if (rowWidthStaleRef.current) {
      rowWidthStaleRef.current = false;
      const stale = measureComposerTextLines(ta);
      commitLineCount(stale);
      return;
    }
    const lines = measureComposerTextLines(ta, { width: textRowWidthRef.current });
    commitLineCount(lines);
  }, [compact, captureShapeStartHeight]);
  // The count is taken in the layout phase, in the commit that carries the new prompt: a
  // passive effect runs after the paint, so a paste showed the wrapped text clipped in the
  // one-row card for a frame and folded on the next — the composer jumped once. Measured
  // before the paint, the card's fold starts from the height the reader is standing on and
  // the paste and the fold are one motion.
  useLayoutEffect(() => {
    // The shape this commit carries, written before the count: the measurement has to know
    // whether the box in front of it is the one-row box (record its width) or a wider one
    // (count at the recorded width).
    cardShapeRef.current = { stacked, expanded };
    measureTextLines();
  }, [value, expanded, stacked, composerTier, measureTextLines]);
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta || typeof ResizeObserver !== "function") return;
    // The count is the prompt wrapped at a WIDTH; the box's HEIGHT animates on its own —
    // every frame of the card's 240ms fold (the row -> stacked switch, the corner's tall
    // editor, the collapse a send runs through from the expanded card). Measuring on those
    // height-only frames is the collapse jank: measureComposerTextLines releases the box's
    // inline bounds (eight `!important` writes), reads scrollHeight and four computed
    // styles, then restores — a forced synchronous layout of the composer and the whole
    // transcript, once per animation frame, on top of the send's React commit and the
    // spacer curve's own per-frame writes (lib/chat-composer-follow.ts exists to avoid
    // exactly that read). A height-only frame cannot change a count taken at the row's
    // width, so the observer reports work only when the width moved.
    let lastWidth = Number.NaN;
    const observer = new ResizeObserver((entries) => {
      const width = entries[entries.length - 1]?.contentRect.width ?? 0;
      if (width === lastWidth) return;
      lastWidth = width;
      measureTextLines();
    });
    observer.observe(ta);
    return () => observer.disconnect();
  }, [measureTextLines]);
  // A prompt that falls back to the threshold is a resting card again: the corner goes,
  // and with it the tall editor it had opened. The rule only closes a card the corner
  // opened — opening the editor on an empty box (to write a long prompt in) is kept.
  const wasCornerRef = useRef(false);
  useEffect(() => {
    if (textLines > cornerMinLines) {
      wasCornerRef.current = true;
      return;
    }
    if (wasCornerRef.current && expanded) changeExpanded(false);
    wasCornerRef.current = false;
  }, [textLines, cornerMinLines, expanded, changeExpanded]);
  const projectDropdownRef = useRef<HTMLDivElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const historyMenuRef = useRef<HTMLDivElement>(null);
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const slashCommandsRequestedRef = useRef(false);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const slashItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const atMenuRef = useRef<HTMLDivElement>(null);
  const atItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const historyItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const fileIndexMetaRef = useRef<{ cwd: string; fetchedAt: number } | null>(null);
  const fileIndexFetchingRef = useRef<string | null>(null);
  const draftKeyRef = useRef(draftKey);
  /** The other devices' copies of this composer (lib/composer-copies.ts). They are
   *  never applied on their own: the row above the composer prepends one when the
   *  user clicks it, and a copy belongs to the device that typed it. */
  const [deviceCopies, setDeviceCopies] = useState<ComposerDeviceCopy[]>([]);
  const valueRef = useRef(value);
  const attachedImagesRef = useRef(attachedImages);
  const pendingImageCountRef = useRef(0);
  // Explicit clearing invalidates attachment reads already in flight, so a late
  // image conversion/Word import cannot repopulate the cleared draft.
  const attachmentClearVersionRef = useRef(0);
  const {
    hashQuery, setHashQuery, hashMenuOpen, setHashMenuOpen, hashActiveIndex, setHashActiveIndex,
    hashMatches, hashItemRefs, sessionIndex, sessionMentionTargetsRef, updateHashQuery, applyHashCompletion,
  } = useSessionMentionPalette({ cwd: chatOnly ? null : cwd, value, setValue, setAtQuery, textareaRef });
  useEffect(() => {
    if (!chatOnly) return;
    setAtQuery(null);
    setAtMenuOpen(false);
    setHashQuery(null);
    setHashMenuOpen(false);
  }, [chatOnly, setHashMenuOpen, setHashQuery]);
  valueRef.current = value;
  attachedImagesRef.current = attachedImages;

  // A caret insertion the composer makes itself (a palette pick, a row menu's mention, the file
  // explorer's @ button): the separator, the text kept around the caret, the caret, the growth.
  // One path, so an inserted mention is edited exactly like a typed one.
  const insertTextAtCaret = useCallback((text: string) => {
    const ta = textareaRef.current;
    if (!ta) {
      setValue((v) => v + (v ? " " : "") + text);
      return;
    }
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? ta.value.length;
    const before = ta.value.slice(0, start);
    const after = ta.value.slice(end);
    const sep = before.length > 0 && !before.endsWith(" ") ? " " : "";
    const newVal = before + sep + text + after;
    valueRef.current = newVal;
    setValue(newVal);
    setAtQuery(null);
    setHashQuery(null);
    requestAnimationFrame(() => {
      if (!ta) return;
      const pos = start + sep.length + text.length;
      ta.setSelectionRange(pos, pos);
      ta.focus();
      growComposerTextarea(ta);
    });
  }, [setAtQuery, setHashQuery]);

  // The box's own commands. Named, not a bare literal: `restoreScheduledPrompt` is this object's
  // `restoreSubmission` plus the armed moment, so a scheduled prompt comes back through the one
  // restore path the composer already has (attached-file markup, pictures, the draft's own key).
  useImperativeHandle(ref, () => {
    const handle: ChatInputHandle = {
    insertIfEmpty(text: string) {
      const ta = textareaRef.current;
      const current = ta ? ta.value : value;
      if (current.trim()) return;
      valueRef.current = text;
      setValue(text);
      setAtQuery(null);
      setHashQuery(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        growComposerTextarea(ta);
      });
    },
    replaceMessage(message: UserMessage) {
      const ta = textareaRef.current;
      const current = ta ? ta.value : value;
      if (!canRestoreUserMessage(current, attachedImagesRef.current.length + attachedFilesRef.current.length, pendingImageCountRef.current)) return false;

      // The message's attached files come back as attachments, not as markup in the text.
      const split = splitMessageForComposer(getUserMessageText(message));
      const restoredText = split.text;
      const restoredImages = draftImagesToAttachedImages(getUserMessageDraftImages(message));
      valueRef.current = restoredText;
      attachedImagesRef.current = restoredImages;
      attachedFilesRef.current = split.files;
      setAttachedFiles(split.files);
      setValue(restoredText);
      setAtQuery(null);
      setHashQuery(null);
      setHistoryMenuOpen(false);
      setAttachedImages((prev) => {
        prev.forEach(revokeImagePreview);
        return restoredImages;
      });
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        growComposerTextarea(ta);
      });
      return true;
    },
    prependText(text: string) {
      if (!text.trim()) return;
      const ta = textareaRef.current;
      const current = ta ? ta.value : value;
      // Mirrors the TUI's queue restore: queued text first, then whatever
      // the user already typed, separated by a blank line.
      const combined = [text, current].filter((t) => t.trim()).join("\n\n");
      valueRef.current = combined;
      setValue(combined);
      setAtQuery(null);
      setHashQuery(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        ta.setSelectionRange(combined.length, combined.length);
        growComposerTextarea(ta);
      });
    },
    rekeyDraft(previousKey: string, nextKey: string) {
      if (previousKey === nextKey) return;
      if (draftKeyRef.current !== previousKey) {
        rekeyStoredDraft(previousKey, nextKey);
        return;
      }

      const pendingDraft = pendingSubmissionDraftRef.current;
      const pendingInFlight = Boolean(pendingSubmissionInFlightRef.current && pendingDraft?.pendingSubmissionFingerprint);
      // During promotion the visible composer is intentionally empty, but the pending
      // submission snapshot is the draft that must move to the new session key.
      const currentDraft = pendingInFlight && pendingDraft
        ? pendingDraft
        : {
            value: valueRef.current,
            images: attachedImagesRef.current.map(imageToDraftImage),
            files: attachedFilesRef.current,
            ...(sendLaterAtRef.current !== null
              ? { sendLaterAt: sendLaterAtRef.current }
              : {}),
            ...(pendingDraft?.pendingSubmissionFingerprint && valueRef.current === pendingDraft.value
              ? {
                  pendingSubmissionFingerprint: pendingDraft.pendingSubmissionFingerprint,
                  ...(pendingDraft.pendingSubmissionHasAttachments ? { pendingSubmissionHasAttachments: true } : {}),
                }
              : {}),
          };
      // The attachment rule ("the user's box is the truth") is keyed by draft key;
      // promotion moves the box, so the mark moves with it.
      if (attachmentsTouchedRef.current.has(previousKey)) {
        attachmentsTouchedRef.current.delete(previousKey);
        attachmentsTouchedRef.current.add(nextKey);
      }
      const moved = rekeyStoredDraft(previousKey, nextKey, currentDraft) ?? { value: "", images: [] };
      const unchanged = moved.value === currentDraft.value
        && (moved.files?.length ?? 0) === (currentDraft.files?.length ?? 0)
        && moved.images.length === currentDraft.images.length
        && moved.images.every((image, index) => (
          image.data === currentDraft.images[index]?.data
          && image.mimeType === currentDraft.images[index]?.mimeType
        ));
      draftKeyRef.current = nextKey;
      // Promotion changes draft ownership, not the visible composition. Do not repaint the
      // pending text while the send callback is still unresolved.
      if (pendingInFlight || unchanged) return;

      const movedImages = draftImagesToAttachedImages(moved.images);
      valueRef.current = moved.value;
      attachedImagesRef.current = movedImages;
      attachedFilesRef.current = moved.files ?? [];
      setAttachedFiles(attachedFilesRef.current);
      setValue(moved.value);
      setAttachedImages((current) => {
        current.forEach(revokeImagePreview);
        return movedImages;
      });
      setAtQuery(null);
      setHistoryMenuOpen(false);
    },
    clearPendingSubmission(expectedValue, targetDraftKey) {
      if (targetDraftKey !== draftKeyRef.current || valueRef.current !== expectedValue) return false;
      // A changed attachment set is a new composition even when its text stayed the same.
      if (attachmentsTouchedRef.current.has(targetDraftKey)) return false;
      pendingSubmissionDraftRef.current = null;
      pendingSubmissionInFlightRef.current = false;
      pendingSubmissionAttachmentsReadyRef.current = true;
      // A late IndexedDB restore must not repopulate attachments after this accepted send.
      draftAttachmentRestoreGenerationRef.current += 1;
      clearInput();
      return true;
    },
    getRecoveredPendingSubmission() {
      const key = draftKeyRef.current;
      if (!key) return null;
      const record = pendingSubmissionDraftRef.current;
      if (!record?.pendingSubmissionFingerprint || !record.pendingSubmissionId) return null;
      if (pendingSubmissionInFlightRef.current) return null;
      // A Send Later press owns its own recovery (the scheduler create, the dock's waiting
      // row); this prompt path is for "send now" only.
      if (record.sendLaterAt !== null && record.sendLaterAt !== undefined) return null;
      // Attachments are bytes in IndexedDB; a record whose bytes have not landed cannot
      // resume — the restore effect re-arms this path when they arrive.
      if (record.pendingSubmissionHasAttachments && !pendingSubmissionAttachmentsReadyRef.current) return null;
      return {
        draftKey: key,
        submissionId: record.pendingSubmissionId,
        fingerprint: record.pendingSubmissionFingerprint,
        targetSessionId: record.pendingSubmissionTargetSessionId ?? null,
        value: record.value,
        images: draftImagesToAttachedImages(record.images),
        files: record.files ?? [],
        ...(typeof record.pendingSubmissionDispatchedAt === "number"
          ? { dispatchedAt: record.pendingSubmissionDispatchedAt }
          : {}),
      };
    },
    clearRecoveredPendingSubmission() {
      const key = draftKeyRef.current;
      if (!key) return;
      // The prompt is on the transcript: the record's job is over. The restore generation
      // bump keeps a late IndexedDB answer from repainting attachments over the accepted
      // send — the same rule clearPendingSubmission follows.
      pendingSubmissionDraftRef.current = null;
      pendingSubmissionInFlightRef.current = false;
      pendingSubmissionAttachmentsReadyRef.current = true;
      draftAttachmentRestoreGenerationRef.current += 1;
      clearSentDraft(key);
      clearDeviceCopy(key);
    },
    resumeRecoveredSubmission() {
      const key = draftKeyRef.current;
      const record = pendingSubmissionDraftRef.current;
      if (!key || !record?.pendingSubmissionId || !record.pendingSubmissionFingerprint) {
        return Promise.resolve(false);
      }
      // Rebuild the exact composition, visibly, then hand it to the ordinary send path:
      // resolve references, capture, clear, fold, insert the optimistic row, play the
      // entrance, and dispatch only when the gate opens — with the same submission id,
      // which is the RPC's idempotency key.
      const split = splitMessageForComposer(record.value);
      valueRef.current = split.text;
      setValue(split.text);
      const restoredImages = draftImagesToAttachedImages(record.images);
      attachedImagesRef.current = restoredImages;
      setAttachedImages((current) => {
        current.forEach(revokeImagePreview);
        return restoredImages;
      });
      attachedFilesRef.current = record.files ?? [];
      setAttachedFiles(attachedFilesRef.current);
      pendingSubmissionInFlightRef.current = true;
      return submitResolvedMessage(
        split.text,
        restoredImages,
        (text, imgs) => onSend(text, imgs, "dock", record.pendingSubmissionId),
        true,
        record.pendingSubmissionId,
      );
    },
    restoreSubmission(
      text: string,
      images?: ChatDraftImage[],
      targetDraftKey?: string,
      scheduledAt?: number | null,
    ) {
      // A queued or rejected message carries its files as markup; they return as attachments.
      const { text: typedText, files: submittedFiles } = splitMessageForComposer(text);
      if (!typedText.trim() && !images?.length && !submittedFiles.length) return;

      // clearInput is queued before the submission handler runs. Compose with
      // that queued state so a fast rejection cannot observe stale DOM text and
      // then get overwritten by the clear.
      const currentDraftKey = draftKeyRef.current;
      const destinationDraftKey = targetDraftKey ?? currentDraftKey;
      const targetsCurrentComposer = destinationDraftKey === currentDraftKey;
      const storedDraft = !targetsCurrentComposer && destinationDraftKey
        ? getDraft(destinationDraftKey)
        : null;
      // The moment the box was armed for travels with the words: a schedule the app refused hands
      // the prompt back, and a prompt handed back without its pill is a prompt whose Send fires
      // now. The caller names the moment it was scheduling; a plain rejected queue keeps whatever
      // this box already had armed.
      const restoredMoment = normalizeSendLaterAt(scheduledAt)
        ?? normalizeSendLaterAt(targetsCurrentComposer ? sendLaterAtRef.current : storedDraft?.sendLaterAt);
      const restoredDraft = mergeRestoredSubmissionDraft(
        typedText,
        images,
        targetsCurrentComposer ? valueRef.current : (storedDraft?.value ?? ""),
        targetsCurrentComposer
          ? attachedImagesRef.current.map(imageToDraftImage)
          : (storedDraft?.images ?? []),
        submittedFiles,
        targetsCurrentComposer ? attachedFilesRef.current : storedDraft?.files,
        restoredMoment,
      );
      // The first optimistic message switches ChatWindow out of its empty-state
      // layout and remounts this component. Persist synchronously so recovery is
      // not lost if this instance is the one being unmounted.
      if (destinationDraftKey) setDraft(destinationDraftKey, restoredDraft);
      if (!targetsCurrentComposer) return;
      const restoredImages = images?.length
        ? [
            ...draftImagesToAttachedImages(images).slice(
              0,
              Math.max(0, MAX_ATTACHED_IMAGES - attachedImagesRef.current.length),
            ),
            ...attachedImagesRef.current,
          ].slice(0, MAX_ATTACHED_IMAGES)
        : attachedImagesRef.current;
      // Session promotion can rekey this composer before React flushes the
      // functional updates below, so update the imperative snapshot first.
      valueRef.current = restoredDraft.value;
      attachedImagesRef.current = restoredImages;
      attachedFilesRef.current = restoredDraft.files ?? [];
      setAttachedFiles(attachedFilesRef.current);
      setValue((current) => {
        const restored = mergeRestoredSubmissionText(typedText, current);
        valueRef.current = restored;
        return restored;
      });
      setAtQuery(null);
      setHistoryMenuOpen(false);
      // The moment comes back with the words it was scheduled for, so the same box and the same
      // Send are the ones that schedule it again.
      if (restoredMoment !== null) armSendLaterAt(restoredMoment);
      if (images?.length) {
        setAttachedImages((current) => {
          const available = Math.max(0, MAX_ATTACHED_IMAGES - current.length);
          const restored = draftImagesToAttachedImages(images)
            .slice(0, available);
          const next = restored.length > 0 ? [...restored, ...current] : current;
          attachedImagesRef.current = next;
          return next;
        });
      }
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (!ta) return;
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
        growComposerTextarea(ta);
      });
    },
    insertText(text: string) {
      insertTextAtCaret(text);
    },
    insertSessionMention(session: { id: string; name?: string; firstMessage?: string }) {
      // The palette's label rule and the palette's target: the label is what the user sees in the
      // box and what the send path looks up, so a mention from the row menu expands to this
      // session's transcript exactly like one completed with `#`.
      const label = sessionMentionTitle(session);
      sessionMentionTargetsRef.current.set(label, session.id);
      insertTextAtCaret(buildSessionMentionText(label));
    },
    insertQuote(text: string) {
      const ta = textareaRef.current;
      if (!ta) {
        setValue((v) => v + quoteSeparator(v) + text);
        return;
      }
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? ta.value.length;
      const before = ta.value.slice(0, start);
      const inserted = quoteSeparator(before) + text;
      const newVal = before + inserted + ta.value.slice(end);
      valueRef.current = newVal;
      setValue(newVal);
      setAtQuery(null);
      setHashQuery(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        const pos = start + inserted.length;
        ta.setSelectionRange(pos, pos);
        ta.focus();
        growComposerTextarea(ta);
      });
    },
    addImages(files: File[]) {
      processImageFiles(files);
    },
    async addTextFiles(files: File[]) {
      // Reading a Word file asks the server, so the user may have moved to another chat by
      // the time it answers: the files belong to the chat they were attached in.
      const startedIn = draftKeyRef.current;
      const clearVersion = attachmentClearVersionRef.current;
      const { accepted, rejected } = await readChatTextAttachments(files, attachedFilesRef.current, extractDocxText);
      if (clearVersion !== attachmentClearVersionRef.current) return rejected;
      if (accepted.length > 0) {
        if (draftKeyRef.current === startedIn) {
          const next = [...attachedFilesRef.current, ...accepted];
          attachedFilesRef.current = next;
          setAttachedFiles(next);
        } else if (startedIn) {
          const stored = getDraft(startedIn) ?? { value: "", images: [] };
          setDraft(startedIn, { ...stored, files: [...(stored.files ?? []), ...accepted] });
        }
      }
      return rejected;
    },
    focus() {
      textareaRef.current?.focus();
    },
    getComposerPromptElement() {
      const ta = textareaRef.current;
      return ta?.closest('.chat-composer-editor') ?? null;
    },
    restoreScheduledPrompt(text: string, images?: ChatDraftImage[], at?: number | null) {
      handle.restoreSubmission(text, images, undefined, at);
      // The moment returns with the words: the box that holds the prompt is the box whose Send
      // schedules it. A moment already in the past arms the same way and is refused in words by the
      // pill and the notice above the card, so the reader picks a new one with the prompt in place.
      if (typeof at === "number" && Number.isFinite(at)) armSendLaterAt(at);
    },
    };
    return handle;
  });

  // Activate the composer so New task / remounted chats are immediately typable
  // without an extra click. Defer past the click that opened the page (⌘N /
  // sidebar button) which would otherwise steal focus back.
  useEffect(() => {
    if (!autoFocus || isMobile) return;
    const id = window.setTimeout(() => {
      textareaRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(id);
  }, [autoFocus, isMobile, draftKey]);

  // The composer's own edits outrank the byte store's answer. A page that has pasted, moved, or
  // removed an attachment never takes a late restore's snapshot: that snapshot is the picture the
  // user just threw away, and a reload must not hand it back.
  const attachmentsTouchedRef = useRef<Set<string>>(new Set());
  // Invalidates an in-flight IndexedDB attachment restore after a send is accepted.
  const draftAttachmentRestoreGenerationRef = useRef(0);
  const markAttachmentsTouched = useCallback(() => {
    const key = draftKeyRef.current;
    if (key) attachmentsTouchedRef.current.add(key);
  }, []);

  const appendAttachedImages = useCallback((newImages: AttachedImage[]) => {
    markAttachmentsTouched();
    setAttachedImages((prev) => {
      const accepted = newImages.slice(0, Math.max(0, MAX_ATTACHED_IMAGES - prev.length));
      newImages.slice(accepted.length).forEach(revokeImagePreview);
      return [...prev, ...accepted];
    });
  }, [markAttachmentsTouched]);

  const processImageFiles = useCallback(async (files: File[]) => {
    if (compact) return;
    const remaining = Math.max(
      0,
      MAX_ATTACHED_IMAGES - attachedImagesRef.current.length - pendingImageCountRef.current,
    );
    const imageFiles = pickImageFiles(files, remaining);
    if (!imageFiles.length) return;
    const clearVersion = attachmentClearVersionRef.current;
    pendingImageCountRef.current += imageFiles.length;
    try {
      const newImages = await Promise.all(
        imageFiles.map(async (file) => ({
          ...await compressImageFile(file),
          previewUrl: URL.createObjectURL(file),
        }))
      );
      if (clearVersion !== attachmentClearVersionRef.current) newImages.forEach(revokeImagePreview);
      else appendAttachedImages(newImages);
    } finally {
      pendingImageCountRef.current -= imageFiles.length;
    }
  }, [appendAttachedImages, compact]);

  const removeImage = useCallback((index: number) => {
    markAttachmentsTouched();
    setAttachedImages((prev) => {
      const next = [...prev];
      const [removed] = next.splice(index, 1);
      if (removed) revokeImagePreview(removed);
      attachedImagesRef.current = next;
      return next;
    });
  }, [markAttachmentsTouched]);

  const clearImages = useCallback(() => {
    markAttachmentsTouched();
    attachedImagesRef.current = [];
    setAttachedImages((prev) => {
      prev.forEach(revokeImagePreview);
      return [];
    });
  }, [markAttachmentsTouched]);

  const clearAttachedFiles = useCallback(() => {
    markAttachmentsTouched();
    attachedFilesRef.current = [];
    setAttachedFiles([]);
    setPasteNotice(null);
    setPreviewFileId(null);
  }, [markAttachmentsTouched]);

  const removeAttachedFile = useCallback((id: string) => {
    markAttachmentsTouched();
    const next = attachedFilesRef.current.filter((file) => file.id !== id);
    attachedFilesRef.current = next;
    setAttachedFiles(next);
  }, [markAttachmentsTouched]);

  const clearInput = useCallback((preservePendingSubmission = false) => {
    // The prompt is leaving the box, and the tall editor is part of the box: fold both
    // shapes in this local state update. Expansion is owned by ChatInput, so this transition
    // does not render the conversation transcript. Every accepted send path comes through
    // here (send, builtin, queue, Send Later, side chat); a refused send never clears, so its
    // words keep the editor the reader wrote them in. The line count moves in the same batch:
    // the card leaves the expanded shape and the stacked shape at once, one fold, not a fold
    // into the stacked card followed by a second fold.
    // Reference resolution can await while the reader changes the editor shape. Read the
    // shape committed by the latest layout effect instead of the callback's captured render.
    const currentShape = cardShapeRef.current;
    if (currentShape.stacked) {
      // Capture the box the reader is looking at — the live rect, not the last settled
      // height: an expanded card's settled height is the stacked shape's, and using it as
      // the fold's start painted the stacked card the frame after the click (the flash).
      submissionStartHeightRef.current = composerRef.current?.getBoundingClientRect().height ?? null;
      captureShapeStartHeight();
      submissionFoldRef.current = true;
      submissionFoldGenerationRef.current += 1;
    }
    if (currentShape.expanded) {
      skipNextExpandedTextareaEffectRef.current = true;
      changeExpanded(false);
    }
    setTextLines(1);
    valueRef.current = "";
    setValue("");
    setAtQuery(null);
    setHashQuery(null);
    setHistoryMenuOpen(false);
    // The sent prompt is no longer a draft anywhere: the composer's key, the project's parked
    // copy of a New Session draft, and this device's composer copy all go together, so a reload
    // never offers back what was just sent.
    if (!preservePendingSubmission && draftKey) clearSentDraft(draftKey);
    if (draftKeyRef.current && draftKeyRef.current !== draftKey) clearDraft(draftKeyRef.current);
    // The sent prompt is no longer a draft anywhere: this device's copy goes too,
    // or the other devices' rows would keep offering what was just sent.
    if (!preservePendingSubmission && draftKey) clearDeviceCopy(draftKey);
    if (draftKeyRef.current && draftKeyRef.current !== draftKey) clearDeviceCopy(draftKeyRef.current);
    clearImages();
    clearAttachedFiles();
  }, [clearAttachedFiles, clearImages, draftKey, changeExpanded, setHashQuery, captureShapeStartHeight]);

  useEffect(() => {
    if (!draftKey || draftKeyRef.current !== draftKey) return;
    const pendingDraft = pendingSubmissionDraftRef.current;
    if (pendingDraft?.pendingSubmissionHasAttachments && !pendingSubmissionAttachmentsReadyRef.current) return;
    if (pendingDraft && !pendingSubmissionInFlightRef.current
      && (value !== pendingDraft.value || attachmentsTouchedRef.current.has(draftKey))) {
      pendingSubmissionDraftRef.current = null;
    }
    const activePendingDraft = pendingSubmissionDraftRef.current;
    const draft = activePendingDraft && (pendingSubmissionInFlightRef.current || value === activePendingDraft.value)
      ? activePendingDraft
      : {
          value,
          images: attachedImages.map(imageToDraftImage),
          files: attachedFiles,
          ...(sendLaterAt !== null ? { sendLaterAt } : {}),
        };
    setDraft(draftKey, draft);
    // This device's copy of its own composer (lib/composer-copies.ts). No other
    // device can write this record, so there is no race to lose and nothing that
    // can come back over what is being typed: the other devices read the copy as
    // a row, and a row never writes here. The copy carries the words and the
    // attachments only — the armed moment belongs to the machine that armed it, and
    // a row on another device has no pill to show it on (lib/composer-copies.ts
    // `sendPush` is where that field is dropped).
    pushDeviceCopy(draftKey, {
      value: draft.value,
      images: draft.images,
      files: draft.files ?? [],
    });
  }, [attachedFiles, attachedImages, draftKey, value, sendLaterAt, draftAttachmentRestoreVersion]);

  // A reload brings the prompt back from localStorage. The attachments are bytes, so they come
  // from the byte store a moment later (lib/draft-attachment-store.ts), and only a composer that
  // has nothing attached takes them: a screenshot pasted while the store was opening is the
  // user's, never something to overwrite. Without this, refreshing a New Session page threw away
  // the picture the prompt was written about.
  useEffect(() => {
    if (!draftKey) return;
    const startedIn = draftKey;
    const restoreGeneration = draftAttachmentRestoreGenerationRef.current;
    let alive = true;
    void loadStoredDraftAttachments(startedIn)
      .then((draft) => {
        if (!alive || restoreGeneration !== draftAttachmentRestoreGenerationRef.current
          || draftKeyRef.current !== startedIn) return;
        pendingSubmissionAttachmentsReadyRef.current = true;
        setDraftAttachmentRestoreVersion((version) => version + 1);
        if (pendingSubmissionDraftRef.current?.pendingSubmissionFingerprint && draft) {
          pendingSubmissionDraftRef.current = {
            ...pendingSubmissionDraftRef.current,
            images: draft.images,
            files: draft.files ?? [],
          };
        }
        // A send in flight owns its attachments: the box emptied on purpose, and the
        // pictures travel as the prompt's row, not as a draft. Repainting the stored
        // snapshot here is the sent prompt's images hanging above an empty composer
        // (measured on the new-session promotion, seconds after Send).
        if (pendingSubmissionInFlightRef.current
          && pendingSubmissionDraftRef.current?.pendingSubmissionFingerprint) {
          return;
        }
        if (!draft) return;
        // The user has edited this composer's attachments: their box is the truth now.
        if (attachmentsTouchedRef.current.has(startedIn)) return;
        const restoredImages = draftImagesToAttachedImages(draft.images);
        const restoredFiles = draft.files ?? [];
        setAttachedImages((current) => {
          if (current.length > 0) return current;
          attachedImagesRef.current = restoredImages;
          return restoredImages;
        });
        setAttachedFiles((current) => {
          if (current.length > 0) return current;
          attachedFilesRef.current = restoredFiles;
          return restoredFiles;
        });
      })
      .catch(() => {
        // Keep persistence gated: writing an empty attachment set after an IndexedDB
        // read failure could destroy the only recoverable copy of the pending send.
      });
    return () => { alive = false; };
  }, [draftKey]);

  useEffect(() => {
    const previousDraftKey = draftKeyRef.current;
    if (previousDraftKey === draftKey) return;

    if (previousDraftKey) {
      const pendingDraft = pendingSubmissionDraftRef.current;
      const pendingInFlight = Boolean(pendingSubmissionInFlightRef.current && pendingDraft?.pendingSubmissionFingerprint);
      const previousDraft = pendingInFlight && pendingDraft
        ? pendingDraft
        : {
            value: valueRef.current,
            images: attachedImagesRef.current.map(imageToDraftImage),
            files: attachedFilesRef.current,
            ...(sendLaterAtRef.current !== null
              ? { sendLaterAt: sendLaterAtRef.current }
              : {}),
            ...(pendingDraft?.pendingSubmissionFingerprint && valueRef.current === pendingDraft.value
              ? {
                  pendingSubmissionFingerprint: pendingDraft.pendingSubmissionFingerprint,
                  ...(pendingDraft.pendingSubmissionHasAttachments ? { pendingSubmissionHasAttachments: true } : {}),
                }
              : {}),
          };
      if (draftKey && attachmentsTouchedRef.current.has(previousDraftKey)) {
        attachmentsTouchedRef.current.delete(previousDraftKey);
        attachmentsTouchedRef.current.add(draftKey);
      }
      // The key move is the page's OWN promotion exactly when the old key is a
      // new-session key (the session that send just opened); the in-flight record
      // follows that move and nothing else. A move to another conversation's key is
      // the reader switching: rekeying the record there is what painted a departed
      // prompt's words over the new conversation's composer and let the reload-
      // recovery effect finish the send in the conversation the reader never chose.
      const promotesOwnPage = /^new:/.test(previousDraftKey);
      if (pendingInFlight && draftKey && promotesOwnPage) rekeyStoredDraft(previousDraftKey, draftKey, previousDraft);
      else setDraft(previousDraftKey, previousDraft);
    }

    // A promotion during an in-flight send changes ownership, not the visible composition.
    if (pendingSubmissionInFlightRef.current && pendingSubmissionDraftRef.current?.pendingSubmissionFingerprint) {
      if (/^new:/.test(previousDraftKey || "")) {
        draftKeyRef.current = draftKey;
        return;
      }
      // The reader switched conversations while this composer's send was in flight.
      // The record stays parked under its own key (written back above); this box ends
      // the transaction, bumps the submission generation so the departed send's clear
      // and copy pipeline cannot touch the new page, and repaints from the new key's
      // draft below - the prompt the reader sent on the old page never appears in the
      // conversation they switched to, and the run proceeds in its own conversation.
      pendingSubmissionInFlightRef.current = false;
      pendingSubmissionDraftRef.current = null;
      pendingSubmissionAttachmentsReadyRef.current = true;
      draftAttachmentRestoreGenerationRef.current += 1;
      submissionGenerationRef.current += 1;
    }

    const draft = draftKey ? getDraft(draftKey) : null;
    draftKeyRef.current = draftKey;
    const nextValue = draft?.value ?? "";
    const nextImages = draftImagesToAttachedImages(draft?.images);
    const nextFiles = draft?.files ?? [];
    // The box changes conversations with its own wait, and leaves the previous one's behind: the
    // pill belongs to the draft it was armed over, never to whichever conversation is on screen.
    setSendLaterAt(normalizeSendLaterAt(draft?.sendLaterAt));
    setSendLaterPastNotice(false);
    valueRef.current = nextValue;
    attachedImagesRef.current = nextImages;
    attachedFilesRef.current = nextFiles;
    setAttachedFiles(nextFiles);
    setValue(nextValue);
    setAtQuery(null);
    setHashQuery(null);
    setHistoryMenuOpen(false);
    setAttachedImages((prev) => {
      prev.forEach(revokeImagePreview);
      return nextImages;
    });
  }, [draftKey, setHashQuery]);

  // The other devices' copies of this composer: the prompt typed on the laptop,
  // listed on the phone. Nothing is applied from here. A copy arriving from the
  // server used to repaint the composer the user was typing in — text replaced,
  // screenshots gone — which is why the copies are a row the user picks up, and
  // never a write that lands on a live composer.
  useEffect(() => {
    if (!draftKey) {
      setDeviceCopies([]);
      return;
    }
    return watchDeviceCopies(draftKey, setDeviceCopies);
  }, [draftKey]);

  /** A copy the user picked up: its text goes *before* what is typed here, with
   *  its attachments joined to the composer's own, and the row stays — the same
   *  copy can be added again, and it belongs to the device that typed it. */
  const applyDeviceCopy = useCallback((copy: ComposerDeviceCopy) => {
    const ta = textareaRef.current;
    const merged = mergeRestoredSubmissionDraft(
      copy.value,
      copy.images,
      valueRef.current,
      attachedImagesRef.current.map(imageToDraftImage),
      copy.files,
      attachedFilesRef.current,
    );
    const nextImages = draftImagesToAttachedImages(merged.images);
    const nextFiles = merged.files ?? [];
    valueRef.current = merged.value;
    attachedImagesRef.current = nextImages;
    attachedFilesRef.current = nextFiles;
    setValue(merged.value);
    setAttachedFiles(nextFiles);
    setAtQuery(null);
    setHashQuery(null);
    setHistoryMenuOpen(false);
    setAttachedImages((prev) => {
      prev.forEach(revokeImagePreview);
      return nextImages;
    });
    if (draftKeyRef.current) {
      setDraft(draftKeyRef.current, {
        value: merged.value,
        images: nextImages.map(imageToDraftImage),
        files: attachedFilesRef.current,
      });
    }
    requestAnimationFrame(() => {
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(merged.value.length, merged.value.length);
      growComposerTextarea(ta);
    });
  }, [setHashQuery]);

  const resizeTextarea = useCallback(() => {
    growComposerTextarea(textareaRef.current);
  }, []);

  useLayoutEffect(resizeTextarea, [value, fontSize, stacked, resizeTextarea]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    let previousWidth = -1;
    const observer = new ResizeObserver(([entry]) => {
      // Height updates also notify the observer; only remeasure on width changes.
      if (entry.contentRect.width === previousWidth) return;
      previousWidth = entry.contentRect.width;
      resizeTextarea();
    });
    observer.observe(ta);
    return () => observer.disconnect();
  }, [resizeTextarea]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    // Shift+Enter on desktop, Enter on mobile keyboards: every newline the
    // textarea inserts arrives here, while IME confirmations and sends do not.
    const continueList = (event: InputEvent) => {
      if (event.inputType !== "insertLineBreak" || event.isComposing) return;
      const edit = getMarkdownListContinuation(ta.value, ta.selectionStart, ta.selectionEnd);
      if (!edit) return;
      event.preventDefault();
      ta.setSelectionRange(edit.start, edit.end);
      // insertText keeps the edit on the native undo stack and fires the input
      // event that updates the controlled value.
      document.execCommand(edit.text ? "insertText" : "delete", false, edit.text);
      // An ordered item's edit carries the renumbered siblings below it, so the
      // caret goes back to the new item's text, not to the end of that tail.
      ta.setSelectionRange(edit.caret, edit.caret);
    };
    ta.addEventListener("beforeinput", continueList);
    return () => ta.removeEventListener("beforeinput", continueList);
  }, []);

  useEffect(() => {
    return () => {
      attachedImagesRef.current.forEach(revokeImagePreview);
    };
  }, []);

  const runBuiltinCommand = useCallback(async (msg: string): Promise<boolean> => {
    if (attachedImages.length || attachedFilesRef.current.length || !msg.startsWith("/") || !onBuiltinCommand) return false;
    if (builtinCommandPendingRef.current) return true;
    builtinCommandPendingRef.current = true;
    setBuiltinCommandPending(true);
    try {
      const result = await onBuiltinCommand(msg);
      if (!result.handled) return false;
      if (!result.error && canClearBuiltinCommandInput(valueRef.current, attachedImagesRef.current.length, msg)) clearInput();
      return true;
    } finally {
      builtinCommandPendingRef.current = false;
      setBuiltinCommandPending(false);
    }
  }, [attachedImages.length, clearInput, onBuiltinCommand]);

  const submissionPendingRef = useRef(false);
  // Keep the clicked prompt durable through the fold, entrance animation, and server
  // acknowledgement. A reload during any of those phases must not lose the submission.
  const initialPendingDraft = draftKey ? getDraft(draftKey) : null;
  const pendingSubmissionDraftRef = useRef<ChatDraft | null>(
    initialPendingDraft?.pendingSubmissionFingerprint ? initialPendingDraft : null,
  );
  const pendingSubmissionInFlightRef = useRef(false);
  const pendingSubmissionAttachmentsReadyRef = useRef(!initialPendingDraft?.pendingSubmissionHasAttachments);
  useLayoutEffect(() => {
    // Session promotion can change the draft key while this send is still in flight.
    // Keep its snapshot attached to the transaction; the normal draft mirror/rekey path
    // moves it to the promoted session key.
    if (pendingSubmissionInFlightRef.current) return;
    const stored = draftKey ? getDraft(draftKey) : null;
    pendingSubmissionDraftRef.current = stored?.pendingSubmissionFingerprint ? stored : null;
    pendingSubmissionInFlightRef.current = false;
    pendingSubmissionAttachmentsReadyRef.current = !stored?.pendingSubmissionHasAttachments;
  }, [draftKey]);
  const submissionGenerationRef = useRef(0);
  useEffect(() => () => {
    submissionGenerationRef.current += 1;
    submissionPendingRef.current = false;
  }, [draftKey]);

  // Reference expansion can await network IO. One shared gate covers Send and
  // both queue actions, and an old request must never clear a newer draft.
  const submitResolvedMessage = useCallback(async (
    msg: string,
    images: AttachedImage[],
    submit: (message: string, images?: AttachedImage[]) => void | boolean | Promise<void | boolean>,
    clearBeforeSubmit = false,
    submissionId?: string,
  ): Promise<boolean> => {
    if (submissionPendingRef.current || draftKeyRef.current !== draftKey) return false;
    submissionPendingRef.current = true;
    const generation = submissionGenerationRef.current;
    const clearVersion = attachmentClearVersionRef.current;
    const text = valueRef.current;
    const files = attachedFilesRef.current;
    const targets = new Map(sessionMentionTargetsRef.current);
    try {
      // Resolve references while the original draft remains intact. Once resolution
      // succeeds, clearInput() resets the text, line count, and expanded state together:
      // the composer moves directly from its tall shape to the empty one-line shape.
      const resolved = await resolveSessionReferences(msg, targets);
      if (generation !== submissionGenerationRef.current
        || draftKeyRef.current !== draftKey
        || clearVersion !== attachmentClearVersionRef.current) return false;
      const unchanged = () => valueRef.current === text && attachedImagesRef.current === images
        && attachedFilesRef.current === files;
      // Capture the resolved payload, clear the visible draft, and let the composer finish
      // its collapse before invoking the send callback. This keeps transcript/loading work
      // out of the collapse's animation frames.
      if (clearBeforeSubmit && unchanged()) {
        // Preserve the exact composition (including images/files and Send Later state)
        // under its durable draft key while the visible editor folds to empty. The
        // persistence effect continues writing this snapshot until the server acknowledges it.
        const submittedMessage = composeMessageWithAttachedFiles(resolved, files);
        const submittedContent = images.length
          ? [
              ...(submittedMessage.trim() ? [{ type: "text" as const, text: submittedMessage }] : []),
              ...images.map((image) => ({
                type: "image" as const,
                source: { type: "base64" as const, media_type: image.mimeType, data: image.data },
              })),
            ]
          : submittedMessage;
        pendingSubmissionInFlightRef.current = true;
        pendingSubmissionAttachmentsReadyRef.current = true;
        pendingSubmissionDraftRef.current = {
          value: text,
          images: images.map((image) => imageToDraftImage(image)),
          files,
          pendingSubmissionFingerprint: userMessageFingerprint({ role: "user", content: submittedContent }),
          pendingSubmissionHasAttachments: images.length > 0 || files.length > 0,
          ...(sendLaterAtRef.current !== null ? { sendLaterAt: sendLaterAtRef.current } : {}),
          ...(submissionId ? {
            pendingSubmissionId: submissionId,
            // The conversation this press names: the session id, or null for the New Session
            // page (its parked key already carries the folder). Recovery refuses a page this
            // press did not name.
            pendingSubmissionTargetSessionId: draftKey && !draftKey.startsWith("new:") ? draftKey : null,
          } : {}),
        };
        // Do not rely on the normal debounced effect: the reader can reload during
        // the fold before its timer runs. Persist the accepted prompt (and its parked
        // New Session mirror) synchronously before clearing the visible editor.
        if (draftKey) {
          setDraft(draftKey, pendingSubmissionDraftRef.current);
          flushDraftImmediately(draftKey);
        }
        onSubmissionPendingChange?.(true);
        clearInput(true);
        // The card folds in one animation directly into its empty one-line state; the send
        // callback is invoked at the fold's end. The prompt itself enters the conversation as
        // the row the send callback puts on screen, and the row's entrance animation is what
        // gates the dispatch to the session (hooks/useAgentSession.ts, lib/prompt-entrance.ts).
        await waitForSubmissionFold();
        if (generation !== submissionGenerationRef.current || draftKeyRef.current !== draftKey) {
          pendingSubmissionDraftRef.current = null;
          pendingSubmissionInFlightRef.current = false;
          return false;
        }
      }
      // Keep the durable snapshot while the send callback is running. Its Promise is the
      // acknowledgement boundary: invoking it only starts the request; it does not prove
      // that the server accepted the prompt.
      let submissionResult: void | boolean | Promise<void | boolean> = undefined;
      startTransition(() => {
        submissionResult = submit(composeMessageWithAttachedFiles(resolved, files), images.length ? images : undefined);
      });
      const accepted = await (submissionResult as void | boolean | Promise<void | boolean>);
      if (accepted === false) {
        if (clearBeforeSubmit) {
          const refusedDraft = pendingSubmissionDraftRef.current;
          pendingSubmissionDraftRef.current = null;
          pendingSubmissionInFlightRef.current = false;
          const retryDraftKey = draftKeyRef.current;
          if (refusedDraft && retryDraftKey) {
            // The editor was cleared for the fold, but the server refused the prompt.
            // Return the exact snapshot to the visible composer and persist it as an
            // ordinary retryable draft (without the pending fingerprint, which would
            // otherwise make reload reconciliation mistake this refusal for acceptance).
            const retryDraft: ChatDraft = {
              value: refusedDraft.value,
              images: refusedDraft.images,
              files: refusedDraft.files ?? [],
              ...(refusedDraft.sendLaterAt !== undefined ? { sendLaterAt: refusedDraft.sendLaterAt } : {}),
            };
            const retryImages = draftImagesToAttachedImages(retryDraft.images);
            valueRef.current = retryDraft.value;
            attachedImagesRef.current = retryImages;
            attachedFilesRef.current = retryDraft.files ?? [];
            setValue(retryDraft.value);
            setAttachedImages(retryImages);
            setAttachedFiles(attachedFilesRef.current);
            setDraft(retryDraftKey, retryDraft);
            flushDraftImmediately(retryDraftKey);
            requestAnimationFrame(() => {
              const textarea = textareaRef.current;
              if (!textarea) return;
              textarea.focus();
              textarea.setSelectionRange(textarea.value.length, textarea.value.length);
              growComposerTextarea(textarea);
            });
          }
        }
        return false;
      }
      if (clearBeforeSubmit && pendingSubmissionDraftRef.current) {
        pendingSubmissionDraftRef.current = null;
        pendingSubmissionInFlightRef.current = false;
        // The sent prompt is retired under BOTH keys. The key captured at click time
        // is the New Session page's parked copy - clearing only it used to strand the
        // promoted session's snapshot (the rekey moves it mid-send) as a restorable
        // draft on the live conversation; clearing only the promoted key strands the
        // parked copy, so the next New Session page offers back what was just sent.
        const ackKey = draftKeyRef.current ?? draftKey;
        if (draftKey) {
          clearSentDraft(draftKey);
          clearDeviceCopy(draftKey);
        }
        if (ackKey && ackKey !== draftKey) {
          clearSentDraft(ackKey);
          clearDeviceCopy(ackKey);
        }
      }
      if (!clearBeforeSubmit && unchanged()) clearInput();
      return true;
    } finally {
      if (generation === submissionGenerationRef.current) {
        submissionPendingRef.current = false;
      }
      if (clearBeforeSubmit) onSubmissionPendingChange?.(false);
    }
  }, [draftKey, clearInput, sessionMentionTargetsRef, waitForSubmissionFold, onSubmissionPendingChange]);

  // An empty dock card's Send is a `Continue` prompt: with nothing in the box the arrow picks
  // the conversation's last reply back up, so the reader never hunts for a filler message to type.
  // The row's "Edit from here" card rewrites one prompt, so a blank arrow there would overwrite a
  // real prompt with "Continue"; the compact quote card asks a side chat one question. Neither
  // gets the blank send, and a live turn never does: the empty card wears the run's Stop.
  const canSendBlankPrompt = !compact && !inlinePlacement && !isStreaming && !workspaceUnavailable;

  // An armed Send Later press schedules, it never queues: the button and Enter route
  // through `handleSend` (whose Send Later branch runs before the streaming gate) instead
  // of `sendQueued`, so a prompt timed for hours later is not filed into the live turn's
  // queue. A slash command or a `!` shell line is a command to run now, never a schedule.
  const sendLaterTakesPress = sendLaterArmed && sendLaterAt !== null
    && !value.trim().startsWith("/") && !value.trim().startsWith("!");

  const handleSend = useCallback(async () => {
    const CONTINUE_PROMPT = "Continue";
    const msg = value.trim();
    const blank = !msg && !attachedImages.length && !attachedFilesRef.current.length;
    // A blank card's arrow is a `Continue` only when idle, but an armed Send Later
    // schedules that same `Continue` for its moment even while a run is live.
    if (blank && !canSendBlankPrompt && !sendLaterArmed) return;
    onAudioUnlock?.();
    const prompt = blank ? CONTINUE_PROMPT : msg;
    // Send Later: the prompt leaves the box and is stored as a scheduled task; the conversation
    // shows it as the dashed waiting card that task derives (no transcript row — the send itself
    // waits, and the delivered prompt is what lands in the transcript at the moment). It skips the streaming and slash/shell-command gates on purpose — a
    // running conversation, a completed one, a brand new one and the editing row's card all
    // schedule; a slash command or a `!` shell line is a command to run now, never a schedule.
    // The editing row's card is the one state-dependent case: its send is a rewrite, so
    // scheduling it moves the conversation's branch, and `handleSendLater` refuses that with a
    // reason while a run is live (the words stay in the row's box, the branch does not move).
    // The moment is cleared here because the press is accepted; a refused schedule leaves the
    // reader's words in the box that held them, which is the news the notice carries.
    if (sendLaterArmed && sendLaterAt !== null && !prompt.startsWith("/") && !prompt.startsWith("!")) {
      if (workspaceUnavailable) return;
      // A moment that has passed schedules nothing: the scheduler would run the prompt at once,
      // which is the opposite of what the pill promised. The press is asked of the clock itself,
      // not the pill's 5s tick, and the refusal is raised above the card in words — never a
      // silent drop of the moment and the draft, and never a disabled button that swallows it.
      if (!sendLaterTimeIsValid(sendLaterAt, Date.now())) {
        setSendLaterPastNotice(true);
        return;
      }
      const at = new Date(sendLaterAt).toISOString();
      // Creating a session for a new-session Send Later promotes the composer from its
      // temporary draft key to the new session id while this request is in flight. The
      // draft-key transition parks the old draft before the scheduler accepts the task.
      // Remember its owner so acceptance can retire that parked copy as well.
      const submittedDraftKey = draftKeyRef.current;
      // `true`: the press is taken, so the words leave the box and the card folds now -
      // the same clear-and-fold as a normal send. The armed moment folds right behind the
      // card, and only after that fold has played does the prompt pop out into the
      // send-later dock as the waiting row: card folds, pill folds, prompt flies. The send
      // callback runs at the fold's end, so the pill's close (the prepare row's own curve,
      // components/ComposerPrepareRow.tsx) lands between the two movements and nothing
      // shoves the transcript. handleSendLater restores words, pictures and the moment -
      // the pill opens again - if the schedule is refused.
      const accepted = await submitResolvedMessage(prompt, attachedImages, async (text, images) => {
        setSendLaterAt(null);
        if (!prefersReducedMotion()) {
          await new Promise<void>((resolve) => setTimeout(resolve, PREPARE_ROW_ANIM_MS));
        }
        return onSendLater?.(text, images, at);
      }, true);
      // The pill folded with the composer and the prompt is on its way to the dock. On
      // refusal the callback restored both words and moment (the pill reopened); do not
      // clear the pill after that restoration.
      if (accepted) {
        if (submittedDraftKey && draftKeyRef.current !== submittedDraftKey) {
          clearSentDraft(submittedDraftKey);
          clearDraft(submittedDraftKey);
          clearDeviceCopy(submittedDraftKey);
        }
      }
      return;
    }
    const builtinAllowed = !isStreaming || offersBuiltinSlashCommandWhileStreaming(prompt);
    if (builtinAllowed && await runBuiltinCommand(prompt)) return;
    if (isStreaming) return;
    // A run cannot start in a cwd that is gone; keep the draft until it is back or another project is picked.
    if (workspaceUnavailable) return;
    // A normal send transfers ownership of the draft to the submission handler. Clear before
    // awaiting session creation / prompt RPC so a fresh-session composer never shows the sent
    // prompt during that work. handleSend restores it if the request is definitively rejected.
    // The press mints one stable submission id: the optimistic row's entrance key, the
    // prompt RPC's idempotency key, and the identity the durable record reconciles under
    // after a reload.
    // Guarded: this callback is also transplanted into test sandboxes that carry no
    // WebCrypto, and the id need not be a UUID for the fallback to be stable per press.
    const submissionId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `sub-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    await submitResolvedMessage(
      prompt,
      attachedImages,
      (text, images) => onSend(text, images, "dock", submissionId),
      true,
      submissionId,
    );
  }, [value, attachedImages, workspaceUnavailable, isStreaming, runBuiltinCommand, onSend, onSendLater, sendLaterArmed, sendLaterAt, onAudioUnlock, submitResolvedMessage, canSendBlankPrompt]);

  // `/Users/` from the @ menu starts the draft with a slash while that menu goes on inside it.
  const slashQuery = !compact && !atQuery?.folder && value.startsWith("/") && !/\s/.test(value.slice(1))
    ? value.slice(1).toLowerCase()
    : null;

  const filteredSlashCommands = (() => {
    if (slashQuery === null) return [];
    const builtinCommands = isStreaming
      ? BUILTIN_SLASH_COMMANDS.filter((command) => command.availableWhileStreaming)
      : BUILTIN_SLASH_COMMANDS;
    const commands = [...builtinCommands, ...(slashCommands ?? [])];
    return [...commands]
      .filter((command) => {
        const name = command.name.toLowerCase();
        const description = getSlashDescription(command, t).toLowerCase();
        return name.includes(slashQuery) || description.includes(slashQuery);
      })
      .sort((a, b) => {
        const rankDelta = slashMatchRank(a, slashQuery, t) - slashMatchRank(b, slashQuery, t);
        if (rankDelta !== 0) return rankDelta;
        return SLASH_SOURCE_ORDER[a.source] - SLASH_SOURCE_ORDER[b.source]
          || TEXT_COLLATOR.compare(a.name, b.name);
      });
  })();

  const {
    commands: displayedSlashCommands,
    groups: groupedSlashCommands,
  } = buildSlashCommandLayout(filteredSlashCommands, skillDormancy);

  const slashCommandCountLabel = filteredSlashCommands.length === 1
    ? t(slashQuery ? "chat.match" : "chat.command")
    : t(slashQuery ? "chat.matches" : "chat.commands", { count: filteredSlashCommands.length });
  const hasInputText = Boolean(value.trim());
  const canQueueStreamingMessage = hasInputText || attachedImages.length > 0 || attachedFiles.length > 0;
  const canSend = !workspaceUnavailable && (canQueueStreamingMessage || canSendBlankPrompt || sendLaterTakesPress);
  // The arrow is a "Continue" only when the card is empty and the conversation idle: that is
  // the click whose tooltip must say what lands in the conversation, not a blank prompt.
  const sendIsContinue = canSendBlankPrompt && !canQueueStreamingMessage;
  // Stop covers the family's live runs, not only this session's turn: a background
  // subagent leaves the main session idle, and an idle composer answered an empty card
  // with a send arrow while a run was going. With a draft in the card the arrow keeps
  // its meaning (queue into a run, send into an idle session) — but only where it has a
  // meaning. Two shapes give a draft an arrow:
  //  - the card can queue: it was handed a steer/follow-up handler, so the draft lands in
  //    the live turn. A card with no such handler has no queue to write into, so it never
  //    wears the queue arrow: the prompt row's composer ("Edit from here", which rewrites
  //    one prompt and never the end of the conversation) and a dock holding a shell command
  //    are exactly those cards, and the disc stays the Stop it already is, in the Stop's own
  //    words, instead of a send arrow that is disabled and labelled "Send after completion".
  //  - the conversation is idle: a subagent run or a background shell task is not the main
  //    session, and an idle session takes a prompt (hooks/useAgentSession.ts handleSend only
  //    refuses a live turn). A draft then is an ordinary Send, and a disc that stayed the
  //    Stop swallowed the prompt the reader typed: no Send existed on the card at all.
  const canQueueIntoRun = Boolean(onSteer || onFollowUp);
  const conversationTakesPrompts = !isStreaming;
  const draftHasArrow = canQueueStreamingMessage && (canQueueIntoRun || conversationTakesPrompts);
  const showStop = (isStreaming || Boolean(subagentsRunning) || backgroundTasksRunning > 0)
    && !draftHasArrow;
  // While a run is live the arrow queues into it — except a Send Later press, which
  // schedules instead. The Stop disc keeps its meaning: with no arrow there is no draft
  // to schedule, and the press stops the run.
  const sendLaterPress = !showStop && sendLaterTakesPress;
  // What the Stop is stopping, in its own words: a turn, a subagent run, or the conversation's
  // background tasks. The disc is one button; the name says which work it acts on.
  const stopLabel = isStopping
    ? t("chat.stoppingAgent")
    : backgroundTasksRunning > 0 && !isStreaming && !subagentsRunning
      ? t("backgroundTasks.stopRunning", { count: backgroundTasksRunning })
      : t("chat.stopAgent");
  const stopRuns = () => {
    // The Stop is taken: the disc already reads Stopping, and a second press would only
    // pile another request behind the page's event streams.
    if (isStopping) return;
    // A running turn owns the disc and its Stop cascades to the children it waits on
    // (lib/subagent-runtime.ts aborts the wait with the parent). Only an idle session
    // needs the per-run route.
    if (isStreaming) onAbort();
    // A session idle with background tasks running stops those: they are the only work the
    // composer can act on at that moment, and the disc that appeared for them means them.
    else if (subagentsRunning) onAbortSubagents?.();
    else onAbortBackgroundTasks?.();
  };
  // Warn when images are attached but the selected model is known not to accept
  // image input (#584), including a resolved default. Unknown models stay silent.
  const showImageUnsupportedWarning = (
    attachedImages.length > 0
    && !modelSupportsImageInput(model, modelList)
    && !imageWarningDismissed
  );
  useEffect(() => {
    if (attachedImages.length === 0) setImageWarningDismissed(false);
  }, [attachedImages.length]);

  // ── @ file autocomplete ──────────────────────────────────────────────────
  // Recomputed from the text before the caret on every change/caret move.
  // Disabled entirely when there is no cwd (new session without a directory).
  const updateAtQuery = useCallback((text: string, cursor: number | null) => {
    if (chatOnly || !cwd) {
      setAtQuery(null);
      return;
    }
    const pos = cursor ?? text.length;
    const picked = pickedFileRef.current;
    if (picked && text.slice(0, pos) === `${picked.before}${picked.inserted} `) {
      setAtQuery(null);
      return;
    }
    pickedFileRef.current = undefined;
    setAtQuery((previous) => nextAtQuery(
      picked ? { start: picked.before.length, query: "", quoted: false, folder: picked } : previous, text, pos,
    ));
  }, [chatOnly, cwd]);

  const atQueryText = atQuery?.query ?? null;
  const atLocalFileMatches: FileIndexEntry[] = React.useMemo(() => (
    atQueryText !== null && fileIndex && fileIndex.cwd === cwd
      ? filterFileEntries(fileIndex.entries, atQueryText, 12)
      : []
  ), [atQueryText, fileIndex, cwd]);

  // When the client index is truncated (repo larger than the index cap),
  // local filtering cannot see deep files, so queries are also ranked
  // server-side against the full listing. Local matches render immediately
  // and are replaced when the (debounced) server result for the current
  // query arrives; stale responses are ignored via the query/cwd tag.
  const needsServerSearch = Boolean(atQueryText && fileIndex?.truncated && fileIndex.cwd === cwd);
  useEffect(() => {
    if (!needsServerSearch || !cwd || !atQueryText) return;
    const fetchCwd = cwd;
    const query = atQueryText;
    const timer = setTimeout(() => {
      fetch(`/api/file-index?cwd=${encodeURIComponent(fetchCwd)}&q=${encodeURIComponent(query)}`)
        .then((res) => {
          if (!res.ok) throw new Error(`file search failed: ${res.status}`);
          return res.json() as Promise<{ matches?: FileIndexEntry[] }>;
        })
        .then((data) => setAtServerResult({ cwd: fetchCwd, query, matches: data.matches ?? [] }))
        .catch(() => {
          // Keep showing local matches; the next keystroke retries.
        });
    }, 150);
    return () => clearTimeout(timer);
  }, [needsServerSearch, atQueryText, cwd]);

  const serverResultInUse = needsServerSearch
    && atServerResult !== null
    && atServerResult.cwd === cwd
    && atServerResult.query === atQueryText;
  const atMatches: FileIndexEntry[] = serverResultInUse ? atServerResult.matches : atLocalFileMatches;

  // Open/reset the menu whenever the @token appears or changes (mirrors the
  // slash menu: Escape closes it, the next keystroke re-opens it).
  const atTokenKey = atQuery === null ? null : `${atQuery.start}:${atQuery.quoted ? 1 : 0}:${atQuery.query}`;
  useEffect(() => {
    if (atTokenKey === null) {
      setAtMenuOpen(false);
      setAtActiveIndex(0);
      return;
    }
    setAtMenuOpen(true);
    setAtActiveIndex(0);
  }, [atTokenKey]);

  // Fetch the file index when the menu opens. The server caches per cwd for
  // ~10s, so re-opening refreshes cheaply; while typing nothing refetches.
  const atTokenActive = atQuery !== null;
  useEffect(() => {
    if (!atTokenActive || !cwd) return;
    const meta = fileIndexMetaRef.current;
    if (meta && meta.cwd === cwd && Date.now() - meta.fetchedAt < 10_000) return;
    if (fileIndexFetchingRef.current === cwd) return;
    fileIndexFetchingRef.current = cwd;
    const fetchCwd = cwd;
    setFileIndexLoading(true);
    fetch(`/api/file-index?cwd=${encodeURIComponent(fetchCwd)}`)
      .then((res) => {
        if (!res.ok) throw new Error(`file index failed: ${res.status}`);
        return res.json() as Promise<{ files?: string[]; truncated?: boolean }>;
      })
      .then((data) => {
        setFileIndex({ cwd: fetchCwd, entries: buildEntriesFromFiles(data.files ?? []), truncated: !!data.truncated });
        fileIndexMetaRef.current = { cwd: fetchCwd, fetchedAt: Date.now() };
      })
      .catch(() => {
        // Leave any previous index in place; next open retries.
        fileIndexMetaRef.current = null;
      })
      .finally(() => {
        fileIndexFetchingRef.current = null;
        setFileIndexLoading(false);
      });
  }, [atTokenActive, cwd]);

  const applyAtCompletion = useCallback((entry: FileIndexEntry) => {
    if (!atQuery) return;
    const ta = textareaRef.current;
    const cursor = ta?.selectionStart ?? value.length;
    const before = value.slice(0, atQuery.start);
    let after = value.slice(cursor);
    // Completing inside a quoted token ("my dir/… with the caret before the
    // closing quote): the replacement carries its own closing quote, so drop
    // the old one right after the caret (mirrors the TUI's applyCompletion).
    if (atQuery.quoted && after.startsWith('"')) {
      after = after.slice(1);
    }
    const insert = buildAtInsertText(entry.path, entry.isDir, atQuery.quoted);
    const newValue = before + insert.text + after;
    const newPos = before.length + insert.cursorOffset;
    setValue(newValue);
    // setValue alone does not fire onChange — re-derive the token here. Files
    // end with a space (token closes, menu hides); directories end with "/"
    // before the caret (token stays open for drill-down into the directory).
    pickedFileRef.current = entry.isDir ? undefined : { before, inserted: insert.text.trimEnd() };
    const folder = entry.isDir ? { before, inserted: insert.text.slice(0, insert.cursorOffset) } : undefined;
    setAtQuery(nextAtQuery(folder ? { ...atQuery, folder } : null, newValue, newPos));
    setHashQuery(extractHashQuery(newValue.slice(0, newPos)));
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(newPos, newPos);
      growComposerTextarea(el);
    });
  }, [atQuery, value, setHashQuery]);

  useEffect(() => {
    if (atActiveIndex >= atMatches.length) {
      setAtActiveIndex(Math.max(0, atMatches.length - 1));
    }
  }, [atMatches.length, atActiveIndex]);

  useEffect(() => {
    atItemRefs.current.length = atMatches.length;
  }, [atMatches.length]);

  useEffect(() => {
    if (!atMenuOpen) return;
    atItemRefs.current[atActiveIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [atActiveIndex, atMenuOpen]);

  useEffect(() => {
    if (historyActiveIndex >= inputHistory.length) {
      setHistoryActiveIndex(Math.max(0, inputHistory.length - 1));
    }
  }, [inputHistory.length, historyActiveIndex]);

  useEffect(() => {
    historyItemRefs.current.length = inputHistory.length;
  }, [inputHistory.length]);

  useEffect(() => {
    if (!historyMenuOpen) return;
    historyItemRefs.current[historyActiveIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [historyActiveIndex, historyMenuOpen]);

  const applyHistoryInput = useCallback((entry: ComposerHistoryEntry) => {
    // Same admission as editing history: a restored prompt must not append to
    // a draft the user is still writing. Their text stays untouched if refused.
    const ta = textareaRef.current;
    const current = ta ? ta.value : value;
    if (!canRestoreUserMessage(current, attachedImagesRef.current.length + attachedFilesRef.current.length, pendingImageCountRef.current)) return;
    const { text: restoredText, files: restoredFiles } = splitMessageForComposer(entry.text);
    const restoredImages = draftImagesToAttachedImages(entry.images);
    attachmentClearVersionRef.current += 1;
    valueRef.current = restoredText;
    attachedImagesRef.current = restoredImages;
    attachedFilesRef.current = restoredFiles;
    setAttachedFiles(restoredFiles);
    setValue(restoredText);
    setAttachedImages((previous) => {
      previous.forEach(revokeImagePreview);
      return restoredImages;
    });
    setHistoryMenuOpen(false);
    setHistoryActiveIndex(0);
    setAtQuery(null);
    setHashQuery(null);
    requestAnimationFrame(() => {
      const area = textareaRef.current;
      if (!area) return;
      area.focus();
      area.setSelectionRange(restoredText.length, restoredText.length);
      growComposerTextarea(area);
    });
  }, [setHashQuery, value]);

  const applySlashCommand = useCallback((command: SlashCommandPaletteItem) => {
    const nextValue = `/${command.name} `;
    setValue(nextValue);
    setSlashMenuOpen(false);
    setSlashActiveIndex(0);
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(nextValue.length, nextValue.length);
      growComposerTextarea(ta);
    });
  }, []);

  const sendToSideChat = useCallback(() => {
    const msg = value.trim();
    if (!msg || attachedImages.length || !onSideChat) return;
    clearInput();
    onSideChat(msg);
  }, [value, attachedImages, onSideChat, clearInput]);

  const sendQueued = useCallback(async (mode: "steer" | "followup") => {
    const msg = value.trim();
    if (!msg && !attachedImages.length && !attachedFilesRef.current.length) return;
    onAudioUnlock?.();
    const hasFiles = attachedFilesRef.current.length > 0;
    const queue = () => submitResolvedMessage(msg, attachedImages, (resolvedMessage, images) => {
      const streamingBehavior = mode === "steer" ? "steer" : "followUp";
      if (mode === "steer" && msg.startsWith("/") && !hasFiles && onPromptWithStreamingBehavior) {
        onPromptWithStreamingBehavior(resolvedMessage, streamingBehavior, images);
      } else if (mode === "steer" && onSteer) {
        onSteer(resolvedMessage, images);
      } else if (mode === "followup" && onFollowUp) {
        onFollowUp(resolvedMessage, images);
      }
    }, true);
    if (!attachedImages.length && !attachedFilesRef.current.length && onBuiltinCommand && canRunBuiltinSlashCommandWhileStreaming(msg)) {
      void runBuiltinCommand(msg);
      return;
    }
    if (!attachedImages.length && !attachedFilesRef.current.length && onBuiltinCommand && isBareMcpCommand(msg)) {
      // Settings > MCP opens when pi's built-in MCP extension owns /mcp; another
      // extension's /mcp is queued as before. The composer is disabled meanwhile.
      void runBuiltinCommand(msg).then((handled) => {
        if (!handled) void queue();
      }, () => void queue());
      return;
    }
    void queue();
  }, [value, attachedImages, onBuiltinCommand, onPromptWithStreamingBehavior, onSteer, onFollowUp, onAudioUnlock, runBuiltinCommand, submitResolvedMessage]);

  const getNextSlashIndex = useCallback((direction: "up" | "down" | "left" | "right") => {
    const lastIndex = displayedSlashCommands.length - 1;
    if (lastIndex < 0) return 0;

    if (direction === "left") return Math.max(0, slashActiveIndex - 1);
    if (direction === "right") return Math.min(lastIndex, slashActiveIndex + 1);

    const currentNode = slashItemRefs.current[slashActiveIndex];
    if (!currentNode) {
      return direction === "down"
        ? Math.min(lastIndex, slashActiveIndex + 1)
        : Math.max(0, slashActiveIndex - 1);
    }

    const currentRect = currentNode.getBoundingClientRect();
    const currentX = currentRect.left + currentRect.width / 2;
    const currentY = currentRect.top + currentRect.height / 2;
    let bestIndex = -1;
    let bestScore = Number.POSITIVE_INFINITY;

    for (let index = 0; index <= lastIndex; index += 1) {
      if (index === slashActiveIndex) continue;
      const node = slashItemRefs.current[index];
      if (!node) continue;
      const rect = node.getBoundingClientRect();
      const candidateY = rect.top + rect.height / 2;
      const verticalDelta = candidateY - currentY;
      if (direction === "down" ? verticalDelta <= 4 : verticalDelta >= -4) continue;

      const candidateX = rect.left + rect.width / 2;
      const score = Math.abs(verticalDelta) * 1000 + Math.abs(candidateX - currentX);
      if (score < bestScore) {
        bestIndex = index;
        bestScore = score;
      }
    }

    if (bestIndex >= 0) return bestIndex;
    return direction === "down"
      ? Math.min(lastIndex, slashActiveIndex + 1)
      : Math.max(0, slashActiveIndex - 1);
  }, [displayedSlashCommands.length, slashActiveIndex]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      const nativeEvent = e.nativeEvent;
      const enterKey = e.key === "Enter" && !e.shiftKey;
      const sendShortcut = isMobile || enterSendMode === "ctrlEnter"
        ? enterKey && (e.ctrlKey || e.metaKey)
        : enterKey;
      // Popup menus and the IME guard take plain Enter in either send mode on a
      // desktop keyboard. Mobile keyboards insert a line break on Enter, so they
      // keep using the send shortcut there.
      const acceptShortcut = isMobile ? sendShortcut : enterKey;
      const recentlyComposed = Date.now() - lastCompositionEndAtRef.current < COMPOSITION_END_ENTER_GRACE_MS;
      const isComposing =
        isComposingRef.current ||
        nativeEvent.isComposing ||
        nativeEvent.keyCode === 229;

      if (acceptShortcut && (isComposing || recentlyComposed)) {
        if (recentlyComposed) e.preventDefault();
        return;
      }

      if (historyMenuOpen && !isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setHistoryActiveIndex((i) => Math.min(Math.max(0, inputHistory.length - 1), i + 1));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setHistoryActiveIndex((i) => Math.max(0, i - 1));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setHistoryMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || acceptShortcut) && inputHistory[historyActiveIndex]) {
          e.preventDefault();
          applyHistoryInput(inputHistory[historyActiveIndex]);
          return;
        }
      }

      if (slashMenuOpen && slashQuery !== null && !isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("down"));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("up"));
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("right"));
          return;
        }
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("left"));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setSlashMenuOpen(false);
          return;
        }
        const selectedCommand = displayedSlashCommands[slashActiveIndex];
        if (e.key === "Tab" && selectedCommand) {
          e.preventDefault();
          applySlashCommand(selectedCommand);
          return;
        }
        if (acceptShortcut && selectedCommand) {
          e.preventDefault();
          if (sendShortcut && submitsSlashCommandOnEnter(value, selectedCommand, isStreaming)) {
            setSlashMenuOpen(false);
            void handleSend();
          } else {
            applySlashCommand(selectedCommand);
          }
          return;
        }
      }

      // @ file menu — skip while composing so IME candidate navigation
      // (arrows/Enter/Tab) is never intercepted.
      if (hashMenuOpen && hashQuery !== null && !isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setHashActiveIndex((i) => Math.min(Math.max(0, hashMatches.length - 1), i + 1));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setHashActiveIndex((i) => Math.max(0, i - 1));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setHashMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && hashMatches[hashActiveIndex]) {
          e.preventDefault();
          applyHashCompletion(hashMatches[hashActiveIndex]);
          return;
        }
      }

      if (atMenuOpen && atQuery !== null && !isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setAtActiveIndex((i) => cycleListIndex(i, atMatches.length, 1));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setAtActiveIndex((i) => cycleListIndex(i, atMatches.length, -1));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setAtMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || acceptShortcut) && atMatches[atActiveIndex]) {
          e.preventDefault();
          applyAtCompletion(atMatches[atActiveIndex]);
          return;
        }
      }

      if (e.key === "ArrowUp" && !isComposing && !isStreaming && inputHistory.length > 0 && value.trim().length === 0) {
        e.preventDefault();
        setSlashMenuOpen(false);
        setAtMenuOpen(false);
        setHashMenuOpen(false);
        setHistoryActiveIndex(inputHistory.length - 1);
        setHistoryMenuOpen(true);
        return;
      }

      // Esc stops the agent when no slash/@/history menu or IME composition is active.
      // The corner's tall editor takes Escape as its own way back — the card folds,
      // the run is left alone. The two cannot collide: the fold asks for `!isStreaming`,
      // so a running agent keeps the abort below it.
      if (e.key === "Escape" && !isComposing && expanded && !isStreaming && canExpand) {
        e.preventDefault();
        changeExpanded(false);
        return;
      }

      if (e.key === "Escape" && !isComposing && isStreaming && onAbort) {
        e.preventDefault();
        onAbort();
        return;
      }

      // Tab indents when no popup menu claimed it above (slash/@/#/history
      // completions keep their Tab): insert a tab at the caret, replacing any
      // selection, and keep the caret after the inserted character.
      if (e.key === "Tab" && !isComposing && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        const ta = e.currentTarget;
        const start = ta.selectionStart;
        const end = ta.selectionEnd;
        const nextValue = ta.value.slice(0, start) + "\t" + ta.value.slice(end);
        valueRef.current = nextValue;
        setValue(nextValue);
        requestAnimationFrame(() => {
          ta.focus();
          ta.setSelectionRange(start + 1, start + 1);
          // No `input` event comes with a programmatic insertion: without this the
          // card keeps the old height until the NEXT keystroke (same rule as paste).
          growComposerTextarea(ta);
        });
        return;
      }

      if (sendShortcut) {
        e.preventDefault();
        if (isStreaming && (onSteer || onFollowUp) && !sendLaterTakesPress) {
          sendQueued(onFollowUp ? "followup" : "steer");
        } else {
          handleSend();
        }
      }
    },
    [isMobile, enterSendMode, isStreaming, onSteer, onFollowUp, onAbort, slashMenuOpen, slashQuery, displayedSlashCommands, slashActiveIndex, applySlashCommand, sendQueued, handleSend, sendLaterTakesPress, getNextSlashIndex, hashMenuOpen, hashQuery, hashMatches, hashActiveIndex, applyHashCompletion, atMenuOpen, atQuery, atMatches, atActiveIndex, applyAtCompletion, historyMenuOpen, inputHistory, historyActiveIndex, applyHistoryInput, value, setHashActiveIndex, setHashMenuOpen, expanded, canExpand, changeExpanded]
  );

  const handleInput = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    growComposerTextarea(ta);
  }, []);

  const handlePaste = useCallback((e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const imageItems = items.filter((item) => item.type.startsWith("image/"));
    if (!compact && imageItems.length) {
      e.preventDefault();
      const files = imageItems.map((item) => item.getAsFile()).filter((f): f is File => f !== null);
      processImageFiles(files);
      return;
    }

    const html = e.clipboardData.getData("text/html");
    const text = e.clipboardData.getData("text/plain");
    if (!compact && text.length >= LONG_PASTE_MIN_CHARACTERS) {
      e.preventDefault();
      const result = createPastedTextAttachment(text, attachedFilesRef.current, t("chat.pastedTextName"));
      if (result.rejection) {
        const rejection = result.rejection;
        const limit = rejection.reason === "too-many" ? String(rejection.limit)
          : "limit" in rejection ? formatAttachmentSize(rejection.limit) : "";
        setPasteNotice({ draftKey, message: t("chat.attachRejected", {
          detail: `${rejection.name}: ${t(`chat.attachReason.${rejection.reason}`, { limit })}`,
        }) });
      } else {
        const next = [...attachedFilesRef.current, result.file];
        attachedFilesRef.current = next;
        setAttachedFiles(next);
        setHistoryMenuOpen(false);
        setSlashMenuOpen(false);
        setAtMenuOpen(false);
        setHashMenuOpen(false);
      }
      return;
    }
    if (!html || !text) return;
    const document = new DOMParser().parseFromString(html, "text/html");
    const links = Array.from(document.querySelectorAll("a[href]"), (link) => {
      const label = link.textContent ?? "";
      const range = document.createRange();
      range.setStart(document.body, 0);
      range.setEndBefore(link);
      return {
        label,
        href: link.getAttribute("href")?.trim() ?? "",
        occurrence: label ? range.toString().split(label).length - 1 : 0,
      };
    });
    const markdown = replaceLinksWithMarkdown(text, links);
    if (markdown === null) return;

    const ta = e.currentTarget;
    const start = ta.selectionStart;
    const nextValue = ta.value.slice(0, start) + markdown + ta.value.slice(ta.selectionEnd);
    e.preventDefault();
    valueRef.current = nextValue;
    setValue(nextValue);
    setHistoryMenuOpen(false);
    updateAtQuery(nextValue, start + markdown.length);
    requestAnimationFrame(() => {
      ta.focus();
      ta.setSelectionRange(start + markdown.length, start + markdown.length);
      // The insertion is ours, so no `input` event comes with it: without this the card
      // keeps the height of the text that is no longer in it, and the composer snaps to
      // the prompt's real height on the NEXT keystroke — the paste lands, then jumps.
      growComposerTextarea(ta);
    });
  }, [compact, processImageFiles, updateAtQuery, draftKey, t, setHashMenuOpen]);

  const restoreAttachmentAsText = useCallback((file: ChatTextAttachment) => {
    const ta = textareaRef.current;
    if (!ta) return;
    const start = ta.selectionStart;
    const nextValue = ta.value.slice(0, start) + file.text + ta.value.slice(ta.selectionEnd);
    valueRef.current = nextValue;
    setValue(nextValue);
    removeAttachedFile(file.id);
    setPreviewFileId(null);
    setPasteNotice(null);
    setHistoryMenuOpen(false);
    updateAtQuery(nextValue, start + file.text.length);
    requestAnimationFrame(() => {
      ta.focus();
      ta.setSelectionRange(start + file.text.length, start + file.text.length);
      handleInput();
    });
  }, [removeAttachedFile, updateAtQuery, handleInput]);

  useEffect(() => {
    if (slashQuery === null) {
      setSlashMenuOpen(false);
      setSlashActiveIndex(0);
      slashCommandsRequestedRef.current = false;
      return;
    }
    setSlashMenuOpen(true);
    setSlashActiveIndex(0);
    if (!slashCommandsRequestedRef.current && onLoadSlashCommands) {
      slashCommandsRequestedRef.current = true;
      Promise.resolve(onLoadSlashCommands()).catch(() => {
        slashCommandsRequestedRef.current = false;
      });
    }
  }, [slashQuery, onLoadSlashCommands]);

  // Lazy-load skill dormancy (disable-model-invocation) each time the slash
  // palette opens, so toggles made in the skills panel are reflected on the
  // next open. Failures degrade silently to the unannotated palette.
  useEffect(() => {
    if (!slashMenuOpen || !cwd) return;
    const requestCwd = cwd;
    let cancelled = false;
    setSkillDormancyState({ cwd: requestCwd, values: {} });
    fetch(`/api/skills?cwd=${encodeURIComponent(requestCwd)}`)
      .then((res) => {
        if (!res.ok) throw new Error(`skills fetch failed: ${res.status}`);
        return res.json() as Promise<Partial<SkillsResponse>>;
      })
      .then((data) => {
        if (cancelled) return;
        const dormancy: Record<string, boolean> = {};
        for (const skill of data.skills ?? []) dormancy[skill.name] = skill.disableModelInvocation;
        setSkillDormancyState({ cwd: requestCwd, values: dormancy });
      })
      .catch(() => {
        if (!cancelled) setSkillDormancyState({ cwd: requestCwd, values: {} });
      });
    return () => {
      cancelled = true;
    };
  }, [slashMenuOpen, cwd]);

  useEffect(() => {
    if (slashActiveIndex >= displayedSlashCommands.length) {
      setSlashActiveIndex(Math.max(0, displayedSlashCommands.length - 1));
    }
  }, [displayedSlashCommands.length, slashActiveIndex]);

  useEffect(() => {
    slashItemRefs.current.length = displayedSlashCommands.length;
  }, [displayedSlashCommands.length]);

  useEffect(() => {
    if (!slashMenuOpen) return;
    slashItemRefs.current[slashActiveIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [slashActiveIndex, slashMenuOpen]);

  // Build model options: prefer modelList (has provider info), fallback to modelNames.
  // Memoized: the composer re-renders on every streaming delta.
  const fallbackProvider = model?.provider;
  const modelOptions: ModelOption[] = useMemo(() => {
    if (modelList && modelList.length > 0) {
      return modelList.map((m) => ({ provider: m.provider, providerName: m.providerName, modelId: m.id, name: m.name })).sort(compareModelOptions);
    }
    return Object.entries(modelNames ?? {}).map(([modelId, name]) => ({
      provider: fallbackProvider ?? "unknown",
      modelId,
      name,
    })).sort(compareModelOptions);
  }, [modelList, modelNames, fallbackProvider]);
  const routedModelName = routedModel
    ? modelOptions.find((option) => option.provider === routedModel.provider && option.modelId === routedModel.id)?.name
      ?? modelNames?.[routedModel.id]
      ?? routedModel.id
    : null;

  useLayoutEffect(() => {
    if (!slashMenuOpen || slashQuery === null) {
      setSlashMenuMaxHeight(null);
      return;
    }
    const menu = slashMenuRef.current;
    if (!menu) return;
    return subscribeUpwardMenuMaxHeight(menu, (nextHeight) => {
      setSlashMenuMaxHeight((current) => current === nextHeight ? current : nextHeight);
    });
  }, [slashMenuOpen, slashQuery]);

  useLayoutEffect(() => {
    if (!atMenuOpen || atQuery === null) {
      setAtMenuMaxHeight(null);
      return;
    }
    const menu = atMenuRef.current;
    if (!menu) return;
    return subscribeUpwardMenuMaxHeight(menu, (nextHeight) => {
      setAtMenuMaxHeight((current) => current === nextHeight ? current : nextHeight);
    });
  }, [atMenuOpen, atQuery]);


  const compactSavedTokens = compactResult
    ? Math.max(0, compactResult.tokensBefore - compactResult.estimatedTokensAfter)
    : 0;
  const compactResultText = compactResult
    ? `${compactResult.reason && compactResult.reason !== "manual" ? `${compactResult.reason[0].toUpperCase()}${compactResult.reason.slice(1)} ` : t("chat.compacted")} ${formatCompactCount(compactResult.tokensBefore)} -> ${formatCompactCount(compactResult.estimatedTokensAfter)} tokens (${t("chat.tokensSaved", { saved: formatCompactCount(compactSavedTokens) })})`
    : null;
  const resolvedThinkingLevel = thinkingLevel && thinkingLevel !== "auto" ? thinkingLevel : null;
  const thinkingDisplayLabel = (() => {
    const lvl = resolvedThinkingLevel ?? "auto";
    if (lvl === "auto" || !thinkingLevelMap) return lvl;
    return thinkingLevelMap[lvl] ?? lvl;
  })();
  const rawToolPresetLabel = Object.entries(TOOL_PRESET_MAP).find(([, v]) => v === (toolPreset ?? "configured"))?.[0] ?? "configured";
  // A chat (no folder) and the "Chat only" tool preset of a project are different things.
  const chatUnlocked = chatOnly && Boolean(chatAccess?.state.unlocked);
  const toolPresetLabel = chatOnly
    ? t(chatUnlocked ? "chat.chatUnlocked" : "chat.chatWorkspace")
    : t(`chat.toolPresetName.${rawToolPresetLabel}`);
  // One chip for reasoning + tools: the level always, the preset only when it
  // departs from settings.json ("configured" is the unremarkable default).
  // The session menu (gear) holds the automation switches once a wrapper
  // reports them, and manual compaction whenever it can start.
  const automationKnown = Boolean(onSetAutomation && automation && (automation.autoCompactionEnabled !== null || automation.autoRetryEnabled !== null || automation.steeringMode !== null));
  const canCompactNow = Boolean(onCompact && !isStreaming && !isCompacting);
  // The project and the branch are picked before a run; while one is running there is
  // nothing to pick, and switching a branch under a running session is not a thing the
  // composer offers. The two pickers go away for the run and come back when it ends.
  const pickersIdle = !isStreaming && !isCompacting;

  // Close dropdowns on outside click
  useMenuNavigation(projectDropdownOpen, projectDropdownRef, () => setProjectDropdownOpen(false));
  useMenuNavigation(plusMenuOpen, plusMenuRef, () => setPlusMenuOpen(false));
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (plusMenuRef.current && !plusMenuRef.current.contains(e.target as Node)) {
        setPlusMenuOpen(false);
      }
      if (projectDropdownRef.current && !projectDropdownRef.current.contains(e.target as Node)) {
        setProjectDropdownOpen(false);
      }
      if (historyMenuRef.current && !historyMenuRef.current.contains(e.target as Node) && !textareaRef.current?.contains(e.target as Node)) {
        setHistoryMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  // The row's controls are the `+` and Send, and the `+`'s menu hosts the model, the
  // reasoning level, the tool preset and the session's switches as pages of its own list
  // (components/ComposerPlusMenu). The names they print in the hub's rows are computed here.
  const modelDisplayName = model
    ? modelOptions.find((option) => option.provider === model.provider && option.modelId === model.modelId)?.name
      ?? model.modelId
    : null;
  // A virtual model routes each request; show where the latest response went, like pi's footer.
  const routedModelHint = routedModel && routedModelName ? (
    <span
      className="routed-model-hint"
      title={t("chat.routedModelHint", { model: `${routedModel.provider}/${routedModel.id}${routedModel.thinkingLevel ? ` • ${routedModel.thinkingLevel}` : ""}` })}
    >
      → {routedModelName}{routedModel.thinkingLevel && !isNarrow ? ` • ${routedModel.thinkingLevel}` : ""}
    </span>
  ) : null;

  return (
    <fieldset
      disabled={builtinCommandPending}
      aria-busy={builtinCommandPending}
      className={compact ? undefined : `chat-input-shell${inlinePlacement ? " is-inline" : ""}`}
      style={{
        flexShrink: 0,
        minWidth: 0,
        margin: 0,
        border: 0,
        background: "transparent",
        /* The composer's shell is inset from the chat column's edges by the inset every card
         * docked above the composer takes — the band token, never a literal: the Task Progress
         * card, the live "Edited files" band and the transcript column (CHAT_COLUMN_PADDING in
         * components/ChatWindow.tsx) all name it, so the composer's card is one column with them,
         * centred, on every device. A literal here is what puts the composer's card a band's width
         * outside the conversation it belongs to. The compact and inline placements take no gutter:
         * the editing row owns its own width and side. */
        padding: compact || inlinePlacement ? 0 : "0 var(--composer-band-inline-padding, 16px) 8px",
        opacity: builtinCommandPending ? 0.5 : 1,
        transition: "opacity var(--dur-base) var(--ease-native)",
      }}
    >
      {/* Hidden file input: the shared picker (components/ComposerAttachments.tsx), the
          same one the Scheduled prompt box's `+` opens. */}
      {!compact && (
        <AttachmentFileInput
          inputRef={fileInputRef}
          imagesOnly={!onAttachFiles}
          onFiles={(files) => {
            // Name the box the picker was opened in, so ChatWindow attaches to this composer and
            // not to the dock's card that happens to sit below the row.
            if (onAttachFiles) onAttachFiles(files, placement);
            else void processImageFiles(files);
          }}
        />
      )}
      {/* The dock centres the card on the chat column's axis; the editing row has already
          chosen the width and the side, so the column stretches into it. */}
      <div
        className={inlinePlacement ? "chat-input-column is-inline" : "chat-input-column"}
        style={inlinePlacement ? undefined : { maxWidth: "var(--chat-content-max-width, 820px)", margin: "0 auto" }}
      >
        {workspaceUnavailable
          ? <WorkspaceUnavailableBanner workspace={workspaceUnavailable} onRecheck={onRecheckWorkspace} />
          : <ModelErrorBanner error={modelError} />}
        <ModelScopeWarningBanner
          warnings={modelScopeWarnings}
          onDismiss={onDismissModelScopeWarnings}
          dismissLabel={t("chat.modelScopeDismiss")}
          onOpenModelsConfig={onOpenModelsConfig}
        />
        {showImageUnsupportedWarning && (() => {
          const entry = modelList?.find((m) => m.provider === model?.provider && m.id === model?.modelId);
          return (
            <ModelNoticeBanner
              tone="warning"
              title={t("chat.imageNotSupportedTitle")}
              body={t("chat.imageNotSupportedBody", { model: entry?.name || model?.modelId || "" })}
              onClose={() => setImageWarningDismissed(true)}
            />
          );
        })()}
        {/* The press that met a moment already gone. The words the disabled Send could only carry
            as a tooltip, raised where the reader is looking: what was refused, that nothing was
            scheduled and the text stayed put, and the one gesture that fixes it. Gated on the press
            itself, not the pill's 5s tick, so the refusal is never late by a tick. */}
        {sendLaterPastNotice && sendLaterArmed && sendLaterAt !== null && (
          <ModelNoticeBanner
            tone="warning"
            bordered={false}
            title={t("chat.sendLaterExpiredTitle")}
            body={t("chat.sendLaterExpiredBody", { time: formatSendLaterTime(sendLaterAt, sendLaterLocale) })}
            action={(
              <button
                type="button"
                className="composer-notice-action"
                onClick={() => {
                  setSendLaterPastNotice(false);
                  setPlusMenuPage("send-later");
                  setPlusMenuOpen(true);
                }}
              >
                {t("chat.sendLaterExpiredPick")}
              </button>
            )}
            onClose={() => setSendLaterPastNotice(false)}
            dismissLabel={t("chat.sendLaterExpiredDismiss")}
          />
        )}
        {/* Queued steering / follow-up messages (delivered by pi on upcoming turns) */}
        <ComposerPrepareRow open={queueBandOpen} className="composer-message-band-prepare composer-queue-prepare">
          {queueBandOpen && (
            <div className="composer-queue-panel">
            <div className="composer-queue-header">
              <span className="composer-queue-count">
                {t("chat.queued", { count: (queuedMessages?.steering.length ?? 0) + (queuedMessages?.followUp.length ?? 0) })}
              </span>
              {onRecallQueue && (
                <button
                  onClick={onRecallQueue}
                  className="composer-queue-recall"
                   title={t("chat.recallTitle")}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="9 14 4 9 9 4" />
                    <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
                  </svg>
                   {t("chat.recall")}
                </button>
              )}
            </div>
            {queuedMessages?.steering.map((text, i) => (
              <QueuedMessageRow key={`steer-${i}`} kind="steer" label={t("chat.steer")} text={text} bandSettled={queueBandSettled} />
            ))}
            {queuedMessages?.followUp.map((text, i) => (
              <QueuedMessageRow key={`followup-${i}`} kind="follow-up" label={t("chat.followUp")} text={text} bandSettled={queueBandSettled} />
            ))}
            </div>
          )}
        </ComposerPrepareRow>
        {/* Retry banner */}
        {retryInfo && (
          <div style={{
            marginBottom: 8, padding: "5px 10px",
            background: "rgba(234,179,8,0.08)",
            borderRadius: "var(--radius-sm)", fontSize: "var(--fs-caption)", color: "rgba(180,130,0,0.9)",
            display: "flex", alignItems: "center", gap: 6,
          }}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
              <path d="M3 3v5h5" />
            </svg>
             {t("chat.retrying", { attempt: retryInfo.attempt, max: retryInfo.maxAttempts })}{retryInfo.errorMessage && <span style={{ opacity: 0.7, marginLeft: 4 }}>— {retryInfo.errorMessage}</span>}
             {onAbortRetry && (
               <button
                 type="button"
                 onClick={onAbortRetry}
                 style={{ marginLeft: "auto", flexShrink: 0, background: "none", border: "none", color: "inherit", cursor: "pointer", fontSize: "var(--fs-micro)", padding: 0, textDecoration: "underline", textUnderlineOffset: 2 }}
               >
                 {t("chat.cancelRetry")}
               </button>
             )}
          </div>
        )}
        {branchSummaryPending && (
          <div role="status" style={{
            marginBottom: 8, padding: "5px 10px",
            background: "var(--bg-hover)", border: "var(--hairline) solid var(--border)",
            borderRadius: "var(--radius-sm)", fontSize: "var(--fs-caption)", color: "var(--text-muted)",
            display: "flex", alignItems: "center", gap: 6,
          }}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <line x1="6" y1="3" x2="6" y2="15" />
              <circle cx="18" cy="6" r="3" />
              <circle cx="6" cy="18" r="3" />
              <path d="M18 9a9 9 0 0 1-9 9" />
            </svg>
            {t("chat.branchSummarizing")}
            {onAbortBranchSummary && (
              <button
                type="button"
                onClick={onAbortBranchSummary}
                style={{ marginLeft: "auto", flexShrink: 0, background: "none", border: "none", color: "inherit", cursor: "pointer", fontSize: "var(--fs-micro)", padding: 0, textDecoration: "underline", textUnderlineOffset: 2 }}
              >
                {t("chat.branchSummaryStop")}
              </button>
            )}
          </div>
        )}
        {compactResultText && (
          <div style={{
            marginBottom: 8, padding: "5px 10px",
            background: "rgba(16,185,129,0.08)", border: "var(--hairline) solid rgba(16,185,129,0.24)",
            borderRadius: "var(--radius-sm)", fontSize: "var(--fs-caption)", color: "rgba(5,150,105,0.95)",
            display: "flex", alignItems: "center", gap: 6,
          }}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <polyline points="20 6 9 17 4 12" />
            </svg>
            {compactResultText}
          </div>
        )}
        {compactNotice && (
          <div role="status" style={{
            marginBottom: 8, padding: "5px 10px",
            background: "var(--bg-panel)",
            borderRadius: "var(--radius-sm)", fontSize: "var(--fs-caption)", color: "var(--text-muted)",
            display: "flex", alignItems: "center", gap: 6,
          }}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="16" x2="12" y2="12" />
              <line x1="12" y1="8" x2="12.01" y2="8" />
            </svg>
            {compactNotice}
          </div>
        )}
        {compactError && (
          <div
            role="alert"
            style={{
              marginBottom: 8,
              padding: "7px 10px",
              background: "color-mix(in srgb, var(--danger) 7%, transparent)",
              borderRadius: "var(--radius-sm)",
              color: "var(--danger)",
              fontFamily: "var(--font-mono)",
              fontSize: "var(--fs-caption)",
              lineHeight: 1.5,
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
            }}
          >
            {compactError}
          </div>
        )}
        {/* Image previews: the shared strip, above the box, as the Scheduled prompt box shows them.

            The row OPENS and CLOSES, it does not land (components/ComposerPrepareRow.tsx,
            app/native-theme.css). The composer floats over the transcript and the message list ends
            with a spacer of the composer's live height pinned to the tail (the ResizeObserver in
            components/ChatWindow.tsx), so a row that appears in ONE frame moves the conversation up
            by the row in one frame — picking a picture snapped the chat body upward, and dropping
            the last preview snapped it back. The row's grid track opens and closes over the fold's
            curve, the observer follows it frame by frame, and the transcript moves with it. */}
        <ComposerPrepareRow open={attachedImages.length > 0}>
          <AttachedImageStrip images={attachedImages} onRemove={removeImage} />
        </ComposerPrepareRow>

        {/* The text files ride the same fold as the image previews above: a chip that appears in
            ONE frame moves the conversation by the chip, and the last chip leaving snaps it back
            (components/ComposerPrepareRow.tsx, app/native-theme.css). The composer floats over the
            transcript and the list ends with a spacer of the composer's live height, so the strip
            opening and closing is the band that moves the chat body — attaching a file was the
            report. The chips keep their own bottom margin INSIDE the clip, which is what lets the
            closed track reach exactly zero. */}
        <ComposerPrepareRow open={attachedFiles.length > 0}>
          <AttachedFileChips
            files={attachedFiles}
            onRemove={removeAttachedFile}
            onUseAsText={restoreAttachmentAsText}
            previewFileId={previewFileId}
            onTogglePreview={setPreviewFileId}
          />
        </ComposerPrepareRow>
        {pasteNotice?.draftKey === draftKey && pasteNotice && (
          <div className="composer-paste-notice" role="status">
            {pasteNotice.message}
            <button type="button" className="composer-file-action" onClick={() => setPasteNotice(null)} aria-label={t("i18n.close")}>
              ×
            </button>
          </div>
        )}

        {/* Main input */}
        <div style={{ position: "relative", minWidth: 0 }}>
          {historyMenuOpen && inputHistory.length > 0 && (
            <div
              ref={historyMenuRef}
              className="native-popover app-menu app-suggestion-menu"
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: "calc(100% + 8px)",
                zIndex: "var(--z-dropdown)",
                background: "var(--bg)",
                border: "var(--hairline) solid var(--border)",
                borderRadius: "var(--radius-md)",
                boxShadow: "var(--shadow-popover)",
                overflow: "hidden",
                maxHeight: "min(44vh, 360px)",
              }}
            >
              <div
                title={t("chat.inputHistory")}
                style={{
                  height: 30,
                  padding: "0 10px",
                  borderBottom: "var(--hairline) solid var(--border)",
                  display: "flex",
                  alignItems: "center",
                  color: "var(--text-dim)",
                }}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M3 12a9 9 0 1 0 3-6.7" />
                  <path d="M3 4v5h5" />
                  <path d="M12 7v5l3 2" />
                </svg>
              </div>
              <div style={{ maxHeight: "calc(min(44vh, 360px) - 31px)", overflowY: "auto", padding: 4 }}>
                {inputHistory.map((item, index) => {
                  const active = index === historyActiveIndex;
                  return (
                    <button
                      key={`${index}:${item.text}:${item.images.length}`}
                      ref={(node) => {
                        historyItemRefs.current[index] = node;
                      }}
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applyHistoryInput(item);
                      }}
                      onMouseEnter={() => setHistoryActiveIndex(index)}
                      style={{
                        width: "100%",
                        display: "flex",
                        alignItems: "flex-start",
                        gap: 8,
                        padding: "7px 8px",
                        border: "none",
                        borderRadius: "var(--radius-sm)",
                        background: active ? "var(--bg-selected)" : "none",
                        color: "var(--text)",
                        cursor: "pointer",
                        textAlign: "left",
                        fontSize: "var(--fs-body)",
                        lineHeight: 1.45,
                      }}
                    >
                      <span style={{ flexShrink: 0, fontFamily: "var(--font-mono)", fontSize: "var(--fs-micro)", color: "var(--text-dim)", paddingTop: 1 }}>
                        {index + 1}
                      </span>
                      <span style={{ minWidth: 0, display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: 2, overflow: "hidden", overflowWrap: "anywhere" }}>
                        {item.text || t("chat.historyImageOnly", { count: item.images.length })}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {slashMenuOpen && slashQuery !== null && (
            <div
              className="native-popover app-menu app-suggestion-menu"
              ref={slashMenuRef}
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: "calc(100% + 8px)",
                zIndex: "var(--z-dropdown)",
                background: "var(--bg)",
                border: "var(--hairline) solid var(--border)",
                borderRadius: "var(--radius-md)",
                boxShadow: "var(--shadow-popover)",
                overflow: "hidden",
                boxSizing: "border-box",
                display: "flex",
                flexDirection: "column",
                maxHeight: slashMenuMaxHeight === null
                  ? "min(72.8vh, 598px)"
                  : `min(72.8vh, 598px, ${slashMenuMaxHeight}px)`,
              }}
            >
              <div
                style={{
                  padding: "8px 10px",
                  borderBottom: "var(--hairline) solid var(--border)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  fontSize: "var(--fs-micro)",
                  color: "var(--text-dim)",
                  flexShrink: 0,
                }}
              >
                 <span>{slashCommandsLoading ? t("chat.loadingCommands") : t("chat.slashCommands", { label: slashCommandCountLabel })}</span>
                 <span style={{ fontFamily: "var(--font-mono)" }}>{t("chat.tabEnter")}</span>
              </div>
              <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", padding: 10 }}>
                {!slashCommandsLoading && filteredSlashCommands.length === 0 ? (
                  <div style={{ padding: "2px 2px 4px", fontSize: "var(--fs-caption)", color: "var(--text-dim)" }}>
                     {t("chat.noCommands")}
                  </div>
                ) : (
                  groupedSlashCommands.map((group) => (
                    <section key={group.source} style={{ marginBottom: 12 }}>
                      <div
                        style={{
                          position: "sticky",
                          top: -10,
                          zIndex: 1,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          padding: "4px 0 6px",
                          background: "var(--bg)",
                          color: "var(--text-dim)",
                          fontSize: "var(--fs-micro)",
                          fontWeight: "var(--fw-semibold)",
                          textTransform: "uppercase",
                        }}
                      >
                           <span>{t(SLASH_SOURCE_GROUP_LABEL_KEYS[group.source])}</span>
                        <span style={{ fontFamily: "var(--font-mono)", fontWeight: "var(--fw-medium)" }}>{group.items.length}</span>
                      </div>
                      <div
                        className="app-menu-items"
                        style={{
                          display: "grid",
                          gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
                          gap: 8,
                        }}
                      >
                        {group.items.map(({ command, index }) => {
                          const active = index === slashActiveIndex;
                          const dormant = isDormantSkillCommand(command, skillDormancy);
                          return (
                            <button
                              key={`${command.source}:${command.name}`}
                              ref={(node) => {
                                slashItemRefs.current[index] = node;
                              }}
                              type="button"
                              onMouseDown={(e) => {
                                e.preventDefault();
                                applySlashCommand(command);
                              }}
                              onMouseEnter={() => setSlashActiveIndex(index)}
                              style={{
                                width: "100%",
                                minWidth: 0,
                                minHeight: 58,
                                display: "flex",
                                flexDirection: "column",
                                gap: 4,
                                justifyContent: "center",
                                padding: "9px 10px",
                                border: `1px solid ${active ? "var(--accent)" : "var(--border)"}`,
                                borderRadius: "var(--radius-md)",
                                background: active ? "var(--bg-selected)" : "var(--bg-panel)",
                                color: "var(--text)",
                                cursor: "pointer",
                                textAlign: "left",
                                boxShadow: active ? "0 0 0 1px color-mix(in srgb, var(--accent) 28%, transparent)" : "none",
                              }}
                            >
                              <span style={{
                                fontSize: "var(--fs-body)",
                                fontFamily: "var(--font-mono)",
                                overflowWrap: "anywhere",
                                wordBreak: "break-word",
                                color: dormant ? "var(--text-dim)" : undefined,
                              }}>
                                /{command.name}
                                {dormant && (
                                  <span style={{
                                    marginLeft: 6,
                                    padding: "0 4px",
                                    border: "var(--hairline) solid var(--border)",
                                    borderRadius: "var(--radius-xs)",
                                    fontSize: "var(--fs-micro)",
                                    color: "var(--text-dim)",
                                    whiteSpace: "nowrap",
                                  }}>
                                    {t("chat.dormant")}
                                  </span>
                                )}
                              </span>
                               {command.description && (
                                <span style={{
                                  display: "-webkit-box",
                                  WebkitBoxOrient: "vertical",
                                  WebkitLineClamp: 2,
                                  overflow: "hidden",
                                  fontSize: "var(--fs-micro)",
                                  lineHeight: 1.35,
                                  color: "var(--text-dim)",
                                }}>
                                   {getSlashDescription(command, t)}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </section>
                  ))
                )}
              </div>
            </div>
          )}
          {hashMenuOpen && hashQuery !== null && (
            <SessionMentionMenu
              loaded={sessionIndex !== null}
              matches={hashMatches}
              activeIndex={hashActiveIndex}
              itemRefs={hashItemRefs}
              onPick={applyHashCompletion}
              onHover={setHashActiveIndex}
            />
          )}
          {atMenuOpen && atQuery !== null && (() => {
            const indexLoading = fileIndexLoading && (!fileIndex || fileIndex.cwd !== cwd);
             const matchCountLabel = atMatches.length === 1 ? t("chat.match") : t("chat.matches", { count: atMatches.length });
            // With a truncated index, local results are provisional — the
            // debounced server search over the full listing replaces them.
            const truncatedHint = fileIndex?.truncated && !serverResultInUse
               ? (atQuery.query ? t("chat.searchingAll") : t("chat.indexTruncated"))
              : "";
            return (
              <div
                ref={atMenuRef}
                className="native-popover app-menu app-suggestion-menu"
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  bottom: "calc(100% + 8px)",
                  zIndex: "var(--z-dropdown)",
                  background: "var(--bg)",
                  border: "var(--hairline) solid var(--border)",
                  borderRadius: "var(--radius-md)",
                  boxShadow: "var(--shadow-popover)",
                  overflow: "hidden",
                  boxSizing: "border-box",
                  display: "flex",
                  flexDirection: "column",
                  maxHeight: atMenuMaxHeight === null
                    ? "min(48vh, 400px)"
                    : `min(48vh, 400px, ${atMenuMaxHeight}px)`,
                }}
              >
                <div
                  style={{
                    padding: "8px 10px",
                    borderBottom: "var(--hairline) solid var(--border)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    fontSize: "var(--fs-micro)",
                    color: "var(--text-dim)",
                    flexShrink: 0,
                  }}
                >
                  <span>
                    {indexLoading ? t("chat.loadingFiles") : t("chat.files", { label: matchCountLabel, hint: truncatedHint })}
                  </span>
                   <span style={{ fontFamily: "var(--font-mono)" }}>{t("chat.tabEnter")}</span>
                </div>
                <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", padding: 4 }}>
                  {!indexLoading && atMatches.length === 0 ? (
                    <div style={{ padding: "6px 8px", fontSize: "var(--fs-caption)", color: "var(--text-dim)" }}>
                       {needsServerSearch && !serverResultInUse ? t("chat.searching") : t("chat.noMatchingFiles")}
                    </div>
                  ) : (
                    atMatches.map((entry, index) => {
                      const active = index === atActiveIndex;
                      const name = entry.path.split("/").pop() ?? entry.path;
                      const dirPrefix = entry.path.slice(0, entry.path.length - name.length);
                      return (
                        <button
                          key={`${entry.isDir ? "d" : "f"}:${entry.path}`}
                          ref={(node) => {
                            atItemRefs.current[index] = node;
                          }}
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            applyAtCompletion(entry);
                          }}
                          onMouseEnter={() => setAtActiveIndex(index)}
                          style={{
                            width: "100%",
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            padding: "6px 8px",
                            border: "none",
                            borderRadius: "var(--radius-sm)",
                            background: active ? "var(--bg-selected)" : "none",
                            color: "var(--text)",
                            cursor: "pointer",
                            textAlign: "left",
                            fontSize: "var(--fs-body)",
                            fontFamily: "var(--font-mono)",
                          }}
                        >
                          <span style={{ flexShrink: 0, display: "flex", alignItems: "center" }}>
                            {entry.isDir ? <FolderIcon size={14} /> : getFileIcon(name, 14)}
                          </span>
                          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {dirPrefix && <span style={{ color: "var(--text-dim)" }}>{dirPrefix}</span>}
                            {name}
                            {entry.isDir && <span style={{ color: "var(--text-dim)" }}>/</span>}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })()}
          <ComposerPrepareRow open={sendLaterArmed && sendLaterAt !== null}>
            {/* The pill above the card: the moment this prompt waits for, and the way out of it. It
                opens and closes on the previews' curve for the same reason: arming a moment, or
                clearing it, must not shove the conversation by the pill in one frame. */}
            {sendLaterArmed && sendLaterAt !== null && (
              <SendLaterPill
                at={sendLaterAt}
                locale={sendLaterLocale}
                onChange={armSendLaterAt}
                onOpen={() => { setPlusMenuPage("send-later"); setPlusMenuOpen(true); }}
                past={sendLaterExpired}
              />
            )}
          </ComposerPrepareRow>
          <ComposerPrepareRow open={deviceCopies.length > 0} className="composer-message-band-prepare composer-device-copies-prepare">
            {/* The other devices' copies dock above the card. They open and close on the
                previews' curve for the same reason as the queued tray below: the box lives in
                the band the composer floats over the transcript's tail, so a copy arriving on
                a device, arriving on one more device, and the last copy leaving must fold the
                space it takes, never shove the conversation by it in one frame. The children
                stay mounted: ComposerDeviceCopies paints its last copies for the closing
                fold, so the box closes carrying rows and not an empty box. */}
            <ComposerDeviceCopies copies={deviceCopies} onUse={applyDeviceCopy} />
          </ComposerPrepareRow>
          <ComposerPrepareRow open={(queuedMessages?.pending?.length ?? 0) > 0} className="composer-message-band-prepare composer-outbox-prepare">
            {/* The queued prompts dock above the card. They open and close on the previews' curve
                for the same reason: the tray lives in the band the composer floats over the
                transcript's tail, so queueing a prompt, pressing Send now, or deleting a row must
                fold the space it takes, never shove the conversation by it in one frame. */}
            {(queuedMessages?.pending?.length ?? 0) > 0 && (
              <ComposerOutbox items={queuedMessages?.pending ?? []} onAction={onQueuedMessageAction} bandSettled={outboxBandSettled} />
            )}
          </ComposerPrepareRow>
          <div
            ref={composerRef}
            className={`chat-composer${compact ? " is-compact" : ""}${expanded ? " is-expanded" : ""}${cornerVisible ? " has-expand" : ""}`}
            // Send Later is armed: the card wears a dashed edge (app/native-theme.css), the
            // same "written, waiting" the dashed border of a draft carries — the prompt is
            // there, the send is what is scheduled.
            data-send-later={sendLaterArmed ? "true" : undefined}
            onPointerDown={(event) => {
              // The card is the editor's box: a finger's tap anywhere in it that is not a
              // control puts the caret in the text, and the keyboard that comes with the
              // tap has a caret to show.
              if (!isTouchPointer(event.nativeEvent)) return;
              const target = event.target as HTMLElement | null;
              if (target?.closest("button, input, select, textarea, [data-no-drag]")) return;
              armComposerCaret(textareaRef.current);
            }}
            // Tints the card's hairline (native-theme.css): a shell command, or a
            // run that will take this message as a steer / follow-up.
            data-state={compact ? undefined : bashMode ? "bash" : undefined}
          >
          {/* The corner is the way into the tall editor, and the way back. It is not part
              of the resting card: a short prompt is a one-row card and needs no affordance
              above it. It arrives with the second line (`COMPOSER_CORNER_MIN_LINES = 1`), and
              on a mobile device only with the third (`COMPOSER_CORNER_MIN_LINES_MOBILE = 2`,
              both through `composerCornerMinLines`) —
              typed or wrapped, both measured (lib/composer-textarea-height.ts) — in the
              card's upper-RIGHT, on Send's vertical line and at the same distance from the
              card's top edge as from its right edge, and it leaves with the line. Only the
              FIRST line steps short of it (`padding-right` on the field), so no line is ever
              under the glyph. While the card is open as the editor, the corner is the only
              way back, so it stays. */}
          {cornerVisible && (
            <button
              type="button"
              className="chat-composer-expand"
              data-expanded={expanded ? "true" : "false"}
              aria-expanded={expanded}
              aria-label={t(expanded ? "chat.collapseComposer" : "chat.expandComposer")}
              title={t(expanded ? "chat.collapseComposer" : "chat.expandComposer")}
              onClick={() => changeExpanded(!expanded)}
            >
              <ComposerExpandIcon expanded={expanded} />
            </button>
          )}
          <div
            className="chat-composer-editor"
            // The card is one row while the prompt is one line, and the text's own row above
            // the controls once it wraps. `data-inline` is the hook app/native-theme.css lays
            // the row out on and animates the card's height with, and every non-compact tier
            // carries it; `data-stacked` arrives with the prompt's second line and is the
            // second shape of the same box. Only the quote dialog's box (`compact`) keeps a
            // column, where the text is a tall area above its own Send. The row and its two
            // shapes are the stylesheet's, not a JSX fork of them: one JSX tree is what keeps
            // Send in the card's corner in every shape.
            data-inline={compact ? undefined : "true"}
            data-stacked={stacked ? "true" : undefined}
            style={{
              minWidth: 0,
              background: "var(--bg)",
              borderRadius: compact ? 0 : 14,
              padding: compact ? 0 : isMobile ? "6px 6px 6px 12px" : "10px 10px 10px 14px",
              boxShadow: compact ? "none" : "var(--shadow-composer)",
              transition: "border-color var(--dur-base) var(--ease-native), background var(--dur-base) var(--ease-native), box-shadow var(--dur-base) var(--ease-native)",
            } as React.CSSProperties}
          >
          {/* The card's row: the `+`, the prompt, Send — one row while the prompt is one
              line, and the prompt on its own line above the `+` and Send once it wraps (the
              shapes are `app/native-theme.css`'s). The `+` opens the hub — the attach, the
              model, the reasoning level, the tool preset, the session's switches, the side
              chat, and a running compaction's Stop — so the row never runs out of width and
              the prompt starts where reading starts. */}
          {!compact && (
            <ComposerPlusMenu
              menuRef={plusMenuRef}
              open={plusMenuOpen}
              openPage={plusMenuOpen ? plusMenuPage : null}
              onOpenChange={setPlusMenuOpen}
              onAttach={() => { setPlusMenuPage(null); fileInputRef.current?.click(); }}
              attachLabel={t(!onAttachFiles ? "chat.attachImage" : "chat.attachFiles")}
              attachActive={attachedImages.length > 0 || attachedFiles.length > 0}
              sideChat={isStreaming && onSideChat ? {
                label: t("chat.sideChat"),
                disabled: !value.trim() || attachedImages.length > 0,
                onSelect: sendToSideChat,
              } : null}
              isCompacting={Boolean(isCompacting)}
              summarizationRetry={summarizationRetry}
              onAbortCompaction={onAbortCompaction}
              onCompact={canCompactNow ? onCompact : undefined}
              // The row stays even with an empty catalog: the hub's Model page then says
              // "No available models" instead of the row vanishing beside the error banner.
              model={onModelChange ? {
                options: modelOptions,
                value: model,
                onPick: (provider, modelId) => onModelChange(provider, modelId),
                label: modelDisplayName ?? (modelOptions.length > 0 ? "Select model" : "No models"),
                busy: modelSwitching,
                defaultValue: defaultModel,
                onSetDefault: onSetDefaultModel,
              } : null}
              reasoning={onThinkingLevelChange ? {
                availableLevels: availableThinkingLevels,
                resolvedLevel: resolvedThinkingLevel,
                isAuto: isAutoThinkingSelection,
                levelMap: thinkingLevelMap,
                savedDefault: savedDefaultThinkingLevel,
                onSetDefault: onSetDefaultThinkingLevel,
                label: thinkingDisplayLabel,
                onPick: (level: ThinkingLevelChoice) => {
                  if (level === "auto") {
                    if (!isAutoThinkingSelection) onThinkingLevelChange("auto");
                    return;
                  }
                  const active = !isAutoThinkingSelection && resolvedThinkingLevel === level;
                  if (!active || isAutoThinkingSelection) onThinkingLevelChange(level);
                },
                footer: chatOnly ? (
                  <>
                    <div className="composer-menu-heading" data-separated>
                      {t("chat.toolsHeading")}
                    </div>
                    <ChatAccessRows
                      access={chatAccess}
                      onToggleUnlocked={(next) => {
                        setPlusMenuOpen(false);
                        onToggleChatUnlocked?.(next);
                      }}
                    />
                  </>
                ) : undefined,
              } : null}
              tools={onToolPresetChange ? {
                current: toolPreset ?? "configured",
                label: toolPresetLabel,
                onPick: (preset) => onToolPresetChange(preset),
              } : null}
              session={automationKnown || canCompactNow ? {
                automation: automationKnown ? automation : undefined,
                onSetAutomation,
              } : null}
              sendLater={sendLaterAvailable ? {
                label: t("chat.sendLater"),
                value: sendLaterValueLabel(sendLaterAt, sendLaterLocale),
                at: sendLaterAt,
                onAtChange: armSendLaterAt,
                onOpen: () => { setPlusMenuPage("send-later"); setPlusMenuOpen(true); },
                locale: sendLaterLocale,
                // A box with no folder to run in has nothing to schedule into.
                disabled: !cwd,
              } : null}
            />
          )}
          <textarea
            ref={textareaRef}
            className="chat-input-textarea"
            onScroll={handlePromptScroll}
            onPointerDown={(event) => {
              // A finger's press on the prompt is the start of a gesture the app cannot
              // classify yet: a tap, which owes the keyboard a caret, or a press-and-drag,
              // which belongs to the browser from wherever the finger landed. Writing the
              // selection on the way down is what took the drag away — the caret moved to
              // the end of the text before the drag had a first move, so every drag on the
              // phone selected from the end of the draft (the report: "i couldn't drag to
              // select text in the chat composer, every time i drag, the cursor would go
              // to the end of the text"). On the way down the field is left entirely to
              // the browser; the caret is asked for on the way up, once the tap is known
              // to be a tap (lib/composer-caret.ts).
              if (!isTouchPointer(event.nativeEvent)) return;
              caretGesturePointerIdRef.current = event.pointerId;
            }}
            onPointerUp={(event) => {
              // The tap on a field WebKit counts as already focused is no focus event at
              // all, and the caret it paints is the selection's: set the selection to
              // itself and WebKit draws the cursor at the place the browser chose — under
              // the finger, not at the end of the draft. Releasing a pointer the press did
              // not start (a drag handed to the scroller) is not this field's news.
              if (!isTouchPointer(event.nativeEvent)) return;
              if (caretGesturePointerIdRef.current !== event.pointerId) return;
              caretGesturePointerIdRef.current = null;
              repaintComposerCaret(textareaRef.current);
            }}
            onPointerCancel={(event) => {
              if (caretGesturePointerIdRef.current === event.pointerId) caretGesturePointerIdRef.current = null;
            }}
            aria-label={compact ? t("chat.quoteQuestion") : undefined}
            value={value}
            onChange={(e) => {
              valueRef.current = e.target.value;
              setValue(e.target.value);
              setHistoryMenuOpen(false);
              updateAtQuery(e.target.value, e.target.selectionStart);
              updateHashQuery(e.target.value, e.target.selectionStart);
            }}
            onSelect={(e) => {
              const el = e.currentTarget;
              updateAtQuery(el.value, el.selectionStart);
              updateHashQuery(el.value, el.selectionStart);
            }}
            onKeyDown={handleKeyDown}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              isComposingRef.current = false;
              lastCompositionEndAtRef.current = Date.now();
              const el = e.currentTarget;
              updateAtQuery(el.value, el.selectionStart);
              updateHashQuery(el.value, el.selectionStart);
            }}
            onInput={handleInput}
            onPaste={handlePaste}
            placeholder={
              // No queue placeholder. What Enter does in a run is said twice already — the
              // Send disc's label is "Send after completion" and the outbox row above the
              // card names the queued messages — and the long sentence ate the phone's one
              // row, so the prompt kept its own placeholder while streaming. Only a run
              // that cannot take a message at all says it is running.
              isStreaming && !onSteer && !onFollowUp
                ? t("chat.agentPlaceholder")
                : isNarrow
                ? (t("chat.messagePlaceholderShort") || "Message…")
                : t("chat.messagePlaceholder")
            }
            rows={1}
            style={{
              // Only the box the autosize owns stays inline: the height it grew to the text
              // and the card's cap. No inline `flex` and no inline width: the row gives the
              // text the width the `+` and Send leave, the stacked card gives it the whole
              // line, and a stylesheet owns both (app/native-theme.css) — an inline `flex`
              // would beat the stacked rule's basis and the text would stay on the
              // controls' line. The quote box's column keeps the auto-grown height.
              minWidth: 0,
              background: "none",
              border: "none",
              outline: "none",
              resize: "none",
              color: "var(--text)",
              fontSize: "var(--chat-content-font-size, 14px)",
              lineHeight: 1.6,
              fontFamily: "inherit",
              minHeight: compact ? 96 : 24,
              maxHeight: 200,
              overflow: "auto",
            }}
          />

          {/* The / @ # triggers, kept out of the placeholder: shown faintly
              beside Send only while the card is focused and empty. */}
          {!compact && !isNarrow && !isStreaming && value.length === 0 && (
            <span className="composer-trigger-hint" aria-hidden="true">
              {t(chatOnly ? "chat.composerHintChatOnly" : "chat.composerHint")}
            </span>
          )}

          {/* The row's tail: Send. The stylesheet folds this box into the card's row
              (`display: contents`), so its children are the row's, sharing one line with
              the prompt. Everything else the row used to carry — the model, the reasoning
              level, the tools, the session's switches, the side chat, a running
              compaction's Stop — is a row of the `+`'s menu, on every tier. */}
          <div className="chat-composer-actions">
          {/* No "clear the composer" button: the text is a textarea, and selecting it and
              deleting is how a prompt is discarded. The row carries the controls that have
              no keyboard equivalent. */}
          <button
            type="button"
            className={compact ? "native-primary-button" : "native-primary-button composer-send-button"}
            data-action={showStop ? "stop" : sendLaterPress ? "send" : isStreaming ? "queue" : "send"}
            data-stopping={showStop && isStopping ? "true" : undefined}
            onClick={showStop ? stopRuns : sendLaterPress ? handleSend : isStreaming ? () => void sendQueued(onFollowUp ? "followup" : "steer") : handleSend}
            // An armed moment that has passed has nothing to schedule into. The press is taken, not
            // swallowed by a disabled control: `handleSend` refuses it in words above the card, and
            // the tooltip repeats the reason for a pointer.
            disabled={!showStop && (!canSend || (isStreaming && !sendLaterPress && !onFollowUp && !onSteer))}
            title={showStop ? stopLabel : sendLaterPress ? (sendLaterExpired ? t("chat.sendLaterPast") : t("chat.send")) : isStreaming ? t("chat.queueMessage") : sendLaterExpired ? t("chat.sendLaterPast") : sendIsContinue ? t("chat.sendContinue") : t("chat.send")}
            aria-label={showStop ? stopLabel : sendLaterPress ? t("chat.send") : isStreaming ? t("chat.queueMessage") : sendIsContinue ? t("chat.sendContinue") : t("chat.send")}
            style={{ flexShrink: 0, alignSelf: "flex-end", ...(compact ? { display: "flex", alignItems: "center", gap: 6 } : null) }}
          >
            {showStop ? (
              /* A live run wears the glyph that names it, and breathes: the header's head for a
                 subagent, the task list for the conversation's background shell work (17px on a
                 24 box, so the glyph paints ~13px inside the disc, next to the arrow's 10px).
                 The plain square stays for a turn with no run under it, so when the last task
                 stops the disc reverts to it. The button is the same Stop — the glyph names
                 what is working, not a second action. */
              subagentsRunning ? (
                <AgentRunningIcon size={17} strokeWidth={2.1} />
              ) : backgroundTasksRunning > 0 ? (
                <BackgroundTasksIcon size={17} strokeWidth={2.1} pulse />
              ) : evaluatorRunning ? (
                /* The supervisor's judge is reading this conversation: the shield the evaluator's
                   sidebar row and the header's mark after the branch name lead with, on the app's
                   one running beat. It replaces the plain square — the same Stop, named by the
                   glyph of the work the conversation is waiting on. */
                <EvaluatorIcon size={17} strokeWidth={2.1} className="agent-status-icon--pulse" />
              ) : (
                <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5" /></svg>
              )
            ) : (
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <line x1="8" y1="13" x2="8" y2="3.5" /><polyline points="3.5 7.5 8 3 12.5 7.5" />
              </svg>
            )}
            {compact && t(showStop ? "chat.stop" : "chat.send")}
          </button>
          </div>
          </div>
          {/* The card is the row: the `+`, the prompt, Send. Session controls sit below it,
              not inside it — on a phone the chips strip belongs to the wrap, under the card
              (that is what `app/native-theme.css` selects with `.chat-composer-wrap:has(> .composer-context-row)`),
              so the card is one row on a phone exactly as on a desktop. The strip's menus
              open upward from here, capped to the space between the strip and the header (#63). */}
          </div>
          {/* The row under the card, on every tier: the project a new session picks and the
              branch of it. They are not in the composer's row — the row is the `+`, the
              prompt, Send — and a running session hides them. The row also carries the
              model line on a phone, which is news, not a picker, so it stays. */}
          {!compact && ((pickersIdle && (showProjectChip || branchChipCwd)) || routedModelHint) && (
            <div className="composer-context-row">
              {pickersIdle && showProjectChip && projectLabel && (
                <ComposerProjectChip
                  menuRef={projectDropdownRef}
                  open={projectDropdownOpen}
                  onOpenChange={setProjectDropdownOpen}
                  // The row is the card's width; the folder name is what identifies a
                  // project (the owner prefix ate the whole chip on a phone).
                  label={isNarrow ? (projectLabel.split("/").pop() || projectLabel) : projectLabel}
                  projectPath={projectPath}
                  isWorktree={projectIsWorktree}
                  maxWidth={isNarrow ? 168 : 200}
                  projectOptions={projectOptions}
                  onProjectChange={onProjectChange}
                  onSelectProject={onSelectProject}
                />
              )}
              {pickersIdle && branchChipCwd && (
                <ComposerBranchChip
                  cwd={branchChipCwd}
                  maxWidth={isNarrow ? 150 : 200}
                  onBranchSwitched={onBranchSwitched}
                  onWorktreeCreated={onComposerWorktreeCreated}
                  onWorktreeSelected={onComposerWorktreeSelected}
                  onWorktreeRemoved={onComposerWorktreeRemoved}
                />
              )}
              {routedModelHint}
            </div>
          )}

        {/* Bash mode status label */}
        {bashMode && (
          <div className="text-xs px-2 py-1" style={{ color: bashExcluded ? "var(--text-muted)" : "var(--success)", marginTop: 4 }}>
             {t("chat.shell")} · {bashExcluded ? t("chat.outputLocal") : t("chat.outputModel")}
          </div>
        )}

        </div>
      </div>
    </fieldset>
  );
});

/**
 * The composer is memoized: the chat page re-renders on state the composer never shows
 * (a streamed tool event, a notice, a panel). With the streamed reply in the streaming
 * store, its props are the hook's stable callbacks and memoized values, so an unrelated
 * page render costs nothing here. The imperative handle rides the forwarded ref.
 */
export const ChatInput = memo(ChatInputBase);
