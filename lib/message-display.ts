import type { AgentMessage, AssistantContentBlock, AssistantMessage, ThinkingContent, ToolCallContent } from "./types";
import { TASK_TRACKER_SESSION_ENTRY_TYPE } from "./task-tracker/plan.ts";
import { UNPARSED_TOOL_CALL_CUSTOM_TYPE } from "./unparsed-tool-call.ts";
import { BACKGROUND_TASK_NOTIFICATION_CUSTOM_TYPE } from "./background-tasks/notification.ts";
import { SUPERVISOR_NOTICE_CUSTOM_TYPE } from "./supervisor-notice.ts";

interface DisplayOptions {
  isStreaming?: boolean;
}

export function getThinkingPreview(thinking: string): string {
  return thinking.trimStart().match(/^[^\r\n]{0,240}/u)?.[0].trimEnd() ?? "";
}

export const THINKING_PIECE_CHARS = 8_000;

/** A piece of a thinking text; `lineBreak`: a "\n" follows it there, left out of the pieces. */
export interface ThinkingPiece {
  text: string;
  lineBreak: boolean;
}

/**
 * Cuts a long thinking text at the first line break past each
 * THINKING_PIECE_CHARS characters, so the expanded block lays it out piece
 * by piece (#1196). The line break at a cut is left out: the block boundary
 * stands in for it. One that ends an empty line is never a cut. A piece with
 * no line break by twice THINKING_PIECE_CHARS is cut there, losing nothing
 * and never splitting a surrogate pair. A cut depends only on the text
 * before it, so while thinking streams only the last piece changes. Text that
 * fits one piece stays one.
 */
export function splitThinkingPieces(thinking: string): ThinkingPiece[] {
  const pieces: ThinkingPiece[] = [];
  let start = 0;
  while (thinking.length - start > THINKING_PIECE_CHARS) {
    const from = start + THINKING_PIECE_CHARS;
    const hardCut = from + THINKING_PIECE_CHARS;
    // Searched up to the hard cut only: an unbroken line is not scanned to
    // its end again for every piece.
    const window = thinking.slice(from, hardCut + 1);
    let found = window.indexOf("\n");
    // Never at a "\n" that ends an empty line: the piece would end in a line
    // break, and a block draws no line for a trailing one, so that empty line
    // would be lost.
    while (found >= 0 && /\n\r?$/.test(thinking.slice(from + found - 2, from + found))) {
      found = window.indexOf("\n", found + 1);
    }
    if (found >= 0) {
      const lineBreak = from + found;
      if (lineBreak === thinking.length - 1) break;
      pieces.push({ text: thinking.slice(start, lineBreak), lineBreak: true });
      start = lineBreak + 1;
    } else if (thinking.length > hardCut) {
      const last = thinking.charCodeAt(hardCut - 1);
      const cut = last >= 0xd800 && last <= 0xdbff ? hardCut - 1 : hardCut;
      pieces.push({ text: thinking.slice(start, cut), lineBreak: false });
      start = cut;
    } else {
      break;
    }
  }
  pieces.push({ text: thinking.slice(start), lineBreak: false });
  return pieces;
}

/**
 * pi's TUI renders a custom message only when `display` is set; `display: false`
 * is how an extension keeps a message for the model alone. The chat skips it too.
 */
export function isHiddenCustomMessage(message: { role?: AgentMessage["role"]; display?: boolean }): boolean {
  return message.role === "custom" && !message.display;
}

export function isMessageGroupAnchor(message: { role?: AgentMessage["role"]; customType?: string; display?: boolean }): boolean {
  // A background subagent completion starts a new displayed turn, same as a
  // user message or compaction summary: pi-web's own, and @tintinweb/pi-subagents'
  // (a follow-up that triggers a turn). Other custom messages stay inside the turn.
  //
  // A finished background task is the same mechanism: the task manager appends its notice and
  // wakes a run of its own, whose short reply is not the conversation's report. Without the
  // anchor the woken reply became the turn's answer and the report the user was reading folded
  // into Process details. The notice renders nothing (the Background Tasks card reports it), and
  // an anchor that renders nothing opens a turn exactly as a hidden row: it stays out of sight.
  return message.role === "user"
    || (message.role === "custom" && !isHiddenCustomMessage(message) && (
      message.customType === "compaction"
      || message.customType === "branch_summary"
      || message.customType === "pi-web:subagent-notification"
      || message.customType === "subagent-notification"
      || message.customType === BACKGROUND_TASK_NOTIFICATION_CUSTOM_TYPE
      // Pi Web's own "your tool call was printed as text" note opens the turn it starts.
      || message.customType === UNPARSED_TOOL_CALL_CUSTOM_TYPE
      // The coordinator's verdict opens a row of its own. It is appended **after** a blocked reply with no
      // run behind it, so without the anchor it joins that reply's turn and becomes the turn's displayed
      // report — the worker's own "I need X from you" folds into Process details, the exact regression the
      // background-task anchor pins. With it, the blocked reply stays the report and the notice reads as
      // what it is: the supervisor speaking to the reader, in the conversation it is about.
      || message.customType === SUPERVISOR_NOTICE_CUSTOM_TYPE
    ));
}

export function isEmptyThinkingBlock(block: AssistantContentBlock, options: DisplayOptions = {}): block is ThinkingContent {
  return block.type === "thinking" && !block.deferred && !options.isStreaming && block.thinking.trim() === "";
}

export function getDisplayableAssistantBlocks(
  message: AssistantMessage,
  options: DisplayOptions = {},
): AssistantContentBlock[] {
  return (message.content ?? []).filter((block) => !isEmptyThinkingBlock(block, options));
}

export function getAssistantErrorMessage(
  message: AssistantMessage,
  options: DisplayOptions = {},
): string | null {
  if (options.isStreaming || message.stopReason !== "error") return null;
  return message.errorMessage?.trim() || "Unknown provider error";
}

/**
 * A turn that ended on `stopReason: "length"` spent its whole output budget
 * (often on reasoning alone) and produced no final answer; without a notice it
 * looks like a hung session. The copy lives in i18n (`chat.truncatedByOutputLimit`).
 */
export function isAssistantTruncated(
  message: AssistantMessage,
  options: DisplayOptions = {},
): boolean {
  return !options.isStreaming && message.stopReason === "length";
}

/** Text, an image, or a tool call is an answer. Thinking alone is not. */
export function hasAssistantAnswer(message: AssistantMessage): boolean {
  return (message.content ?? []).some((block) => {
    if (block.type === "text") return block.text.trim().length > 0;
    return block.type === "image" || block.type === "toolCall";
  });
}

/**
 * A reply that ended with its answer inside the reasoning: the model spent the turn on
 * thinking, ended with `stopReason: "stop"`, and wrote no text and no image at all (measured in a
 * real session: content `[{thinking}]`, the whole report inside it). Tool calls it made along the
 * way stay steps.
 *
 * Read literally, `hasAssistantAnswer` says such a reply has no answer, and the app then
 * hides the report twice over: the text the user came to read sits in a folded monospace
 * reasoning card, and the turn is filed as process with nothing as its final answer. So a
 * reasoning-only reply gets an answer — its last thinking block — and that block is shown
 * as prose. The earlier reasoning of the same reply stays a card.
 *
 * Never true while the reply streams: the text can still land, and a report that flips
 * between prose and a card mid-stream is worse than the card.
 */
export function isReasoningOnlyReply(message: AssistantMessage, options: DisplayOptions = {}): boolean {
  if (options.isStreaming) return false;
  // Only a reply that ENDED the turn is a report. A step of a turn (`stopReason: "toolUse"`) that
  // carries reasoning and no text is normal — its reasoning is reasoning — and an error reply shows
  // the error, while a reply cut off by the output limit shows the truncation notice with its steps
  // left open (the text written before the last tool call has to stay visible, #906).
  if (message.stopReason !== "stop") return false;
  const blocks = getDisplayableAssistantBlocks(message, options);
  let thinking = 0;
  for (const block of blocks) {
    if (block.type === "text") return false;
    if (block.type === "image") return false;
    if (block.type === "thinking") thinking += 1;
  }
  // The tool calls it made along the way stay steps: what makes this a report is that the turn ended
  // with no text of its own, and the writing it did do is inside the reasoning.
  return thinking > 0;
}

/** The block that carries a reasoning-only reply's answer: its last thinking block. -1 when
 *  the reply is not reasoning-only (the caller passes the displayable blocks). */
export function reasoningAnswerIndex(
  blocks: AssistantContentBlock[],
  message: AssistantMessage,
  options: DisplayOptions = {},
): number {
  if (!isReasoningOnlyReply(message, options)) return -1;
  return blocks.findLastIndex((block) => block.type === "thinking");
}

function isFinalAnswerBlock(block: AssistantContentBlock): boolean {
  return block.type === "text" || block.type === "image";
}

export function splitFinalAssistantBlocks(
  message: AssistantMessage,
  options: DisplayOptions = {},
): { answerBlocks: AssistantContentBlock[]; processBlocks: AssistantContentBlock[] } {
  const blocks = getDisplayableAssistantBlocks(message, options);
  // A reasoning-only reply's last thinking block is its answer: the turn ends on it, and the
  // Process details group sits above it, the way the group sits above a text report.
  const answerAt = reasoningAnswerIndex(blocks, message, options);
  const lastProcessIndex = blocks.findLastIndex((block, index) => index !== answerAt && !isFinalAnswerBlock(block));
  if (lastProcessIndex === -1) {
    return { answerBlocks: blocks, processBlocks: [] };
  }
  return {
    answerBlocks: blocks.slice(lastProcessIndex + 1),
    processBlocks: blocks.slice(0, lastProcessIndex + 1),
  };
}

export function countToolCallBlocks(blocks: AssistantContentBlock[]): number {
  return blocks.filter((block): block is ToolCallContent => block.type === "toolCall").length;
}

/**
 * Task Progress's own tools: plan bookkeeping the host shows on the Task Progress
 * card. A plan round-trip is not the turn's work, and its rows are display chrome,
 * so they must never split the answer a turn shows.
 */
export const TASK_PLAN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "update_plan",
  "advance_task",
  "clear_plan",
]);

/** True when an assistant reply carries a real answer: text, an image, and no
 *  tool call other than the host's plan bookkeeping. */
function isAnswerChainReply(message: AssistantMessage): boolean {
  let hasAnswer = false;
  for (const block of message.content ?? []) {
    if (block.type === "text") {
      if (block.text.trim().length > 0) hasAnswer = true;
    } else if (block.type === "image") {
      hasAnswer = true;
    } else if (block.type === "toolCall" && !TASK_PLAN_TOOL_NAMES.has(block.toolName)) {
      return false;
    }
  }
  return hasAnswer;
}

/**
 * The first row of the answer a turn shows.
 *
 * A turn's answer is not always one reply: an agent can write its report, tick its
 * Task Progress plan (the `update_plan`/`advance_task` call, the `pi-desk-task-plan`
 * row, the tool result), and end with a one-line "I'll continue once it reports".
 * Those plan rows are host chrome — they render nothing in the transcript — and the
 * report and the closer are one answer. Without the chain the card kept only the
 * newest reply as the answer and the report the reader came back for sat folded
 * inside a 66-message Process details card.
 *
 * Walks back from the turn's final assistant reply across plan rows only: a plan
 * tool round-trip (a reply whose tool calls are all plan calls, its plan row, its
 * result) and a text/image reply with no real tool call. Any real step — a shell
 * call, its result, a reasoning-only step — ends the chain.
 */
export function findAnswerChainStart(
  messages: AgentMessage[],
  userIdx: number,
  finalAssistantIdx: number,
): number {
  const planCallIds = new Set<string>();
  for (let i = userIdx + 1; i <= finalAssistantIdx; i++) {
    const message = messages[i];
    if (message.role !== "assistant") continue;
    for (const block of message.content ?? []) {
      if (block.type === "toolCall" && TASK_PLAN_TOOL_NAMES.has(block.toolName)) {
        planCallIds.add(block.toolCallId);
      }
    }
  }
  let start = finalAssistantIdx;
  for (let i = finalAssistantIdx - 1; i > userIdx; i--) {
    const message = messages[i];
    if (message.role === "custom" && message.customType === TASK_TRACKER_SESSION_ENTRY_TYPE) {
      start = i;
      continue;
    }
    if (message.role === "toolResult") {
      if (planCallIds.has(message.toolCallId)) {
        start = i;
        continue;
      }
      break;
    }
    if (message.role === "assistant" && isAnswerChainReply(message)) {
      start = i;
      continue;
    }
    break;
  }
  return start;
}

/**
 * Process details start collapsed only above a real answer: text or an image in
 * the answer the turn shows (null when it shows none). Under an error or
 * truncation notice alone they stay open, since text the turn wrote before its
 * last tool call sits in them and would be hidden (#906).
 */
export function collapsesProcessDetails(answer: AssistantMessage | null): boolean {
  // A reasoning-only reply is a report: the answer is its reasoning, shown as prose, so the
  // turn's steps collapse above it like they do above a written answer.
  if (answer && isReasoningOnlyReply(answer)) return true;
  return (answer?.content ?? []).some((block) => (
    block.type === "image" || (block.type === "text" && block.text.trim().length > 0)
  ));
}
