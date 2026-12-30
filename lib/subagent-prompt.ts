import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { CODE_NAVIGATION_SYSTEM_PROMPT } from "./code-navigation-guidance.ts";
import { SANDBOX_FIRST_EXECUTION_GUIDANCE } from "./sandbox/execution-guidance.ts";

export interface SubagentPromptPlan {
  chatOnly: boolean;
  appendSystemPrompt: string[];
  delegatedTask: string;
  exactSystemPrompt?: string;
}

export function buildSubagentPromptPlan(options: {
  profileSystemPrompt: string;
  tools: readonly string[];
  loadSkills?: boolean;
  loadExtensions?: boolean;
  promptMode?: "replace" | "append";
  task: string;
  inheritedParentContext?: string;
}): SubagentPromptPlan {
  const chatOnly = options.tools.length === 0 && !options.loadSkills && !options.loadExtensions;
  const exactPrompt = chatOnly || options.promptMode === "replace";
  const appendSystemPrompt = [options.profileSystemPrompt, CODE_NAVIGATION_SYSTEM_PROMPT, SANDBOX_FIRST_EXECUTION_GUIDANCE];
  // Exact-prompt children bypass the loader append, so global navigation and
  // execution guidance is included in the exact prompt itself. Inherited context still travels with the task (#2005).
  if (options.inheritedParentContext && !exactPrompt) {
    appendSystemPrompt.push(options.inheritedParentContext);
  }
  return {
    chatOnly,
    appendSystemPrompt,
    delegatedTask: options.inheritedParentContext && exactPrompt
      ? `${options.task}\n\n${options.inheritedParentContext}`
      : options.task,
    ...(exactPrompt
      ? { exactSystemPrompt: `${options.profileSystemPrompt}\n\n${CODE_NAVIGATION_SYSTEM_PROMPT}\n\n${SANDBOX_FIRST_EXECUTION_GUIDANCE}` }
      : {}),
  };
}

type ParentMessages = Parameters<typeof convertToLlm>[0];
type VisibleBlock = { type: "text"; text: string } | { type: "toolCall"; id: string; name: string; arguments: unknown };

/**
 * A tool's text (a read file, a written one, command output) is kept to its start and end: the
 * child can read the file again, while one such text could otherwise fill the whole budget and
 * push out the request that led to it (#2005).
 */
export const PARENT_TOOL_TEXT_LIMIT = 4_000;

/** `text` cut to `PARENT_TOOL_TEXT_LIMIT` around a note, keeping every surrogate pair whole. */
function clipToolText(text: string): string {
  if (text.length <= PARENT_TOOL_TEXT_LIMIT) return text;
  const keep = PARENT_TOOL_TEXT_LIMIT / 2;
  let head = keep;
  let tail = text.length - keep;
  const code = (index: number) => text.charCodeAt(index);
  if (code(head - 1) >= 0xd800 && code(head - 1) <= 0xdbff) head -= 1;
  if (code(tail) >= 0xdc00 && code(tail) <= 0xdfff) tail += 1;
  return `${text.slice(0, head)}[… ${tail - head} characters omitted …]${text.slice(tail)}`;
}

/** Tool-call arguments with every long string clipped (`clipToolText()`). */
function clipToolArguments(value: unknown): unknown {
  if (typeof value === "string") return clipToolText(value);
  if (Array.isArray(value)) return value.map(clipToolArguments);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, clipToolArguments(field)]));
  }
  return value;
}

function visibleContent(
  content: string | readonly (TextContent | ImageContent)[],
  clip: (text: string) => string = (text) => text,
): string | VisibleBlock[] {
  if (typeof content === "string") return clip(content);
  return content.flatMap((block): VisibleBlock[] => {
    if (block.type === "text") return [{ type: "text", text: clip(block.text) }];
    if (block.type === "image") return [{ type: "text", text: `[${block.mimeType} image omitted]` }];
    return [];
  });
}

/**
 * The conversation the parent's model sees, as pi's `convertToLlm()` renders it (`!` output,
 * custom messages and summaries as user text, `!!` output left out), keeping only what a child
 * reads: text, tool calls and tool result text. System messages (the parent's prompt sections,
 * its context files and tool schemas), thinking, signatures, `details`, usage and model fields
 * are dropped and images become a placeholder, so none of them crowds out the latest turns.
 */
export function parentContextMessages(messages: ParentMessages): object[] {
  return convertToLlm(messages).flatMap((message): object[] => {
    switch (message.role) {
      case "user":
        return [{ role: "user", content: visibleContent(message.content) }];
      case "assistant": {
        const content = message.content.flatMap((block): VisibleBlock[] => {
          if (block.type === "text") return [{ type: "text", text: block.text }];
          if (block.type === "toolCall") {
            return [{ type: "toolCall", id: block.id, name: block.name, arguments: clipToolArguments(block.arguments) }];
          }
          return [];
        });
        return content.length > 0 ? [{ role: "assistant", content }] : [];
      }
      case "toolResult":
        return [{
          role: "toolResult",
          toolCallId: message.toolCallId,
          toolName: message.toolName,
          ...(message.isError ? { isError: true } : {}),
          content: visibleContent(message.content, clipToolText),
        }];
      default:
        return [];
    }
  });
}

/**
 * `parentContextMessages()` over an entry it could not read (a null row, a shape from a newer
 * SDK) degrades to the raw messages instead of losing the parent's conversation, and never ends
 * a child's creation: the copy is background for the delegated task, not its input schema.
 */
function visibleParentMessages(parentMessages: ParentMessages): object[] {
  try {
    return parentContextMessages(parentMessages);
  } catch {
    return (Array.isArray(parentMessages) ? parentMessages : [parentMessages]) as object[];
  }
}

/** True for a message the parent's model answers a tool call with. */
function isToolResult(message: object): boolean {
  return (message as { role?: unknown }).role === "toolResult";
}

/**
 * The parent's visible conversation (`parentContextMessages()`) as JSON within `limit`
 * characters. Over it, the newest whole messages are kept and a line says how many older ones
 * were cut: the latest turns are the ones a delegated task follows from (#2005). A newest
 * message larger than the limit keeps its end, and a window never starts on a tool result whose
 * call sits in the cut region — the child's model would be answered for a call it never made.
 */
export function serializeParentContext(parentMessages: ParentMessages, limit: number): string {
  const messages = visibleParentMessages(parentMessages);
  const whole = JSON.stringify(messages);
  if (whole.length <= limit) return whole;
  const kept: object[] = [];
  let size = 2;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = JSON.stringify(messages[index]) ?? "null";
    const next = size + item.length + (kept.length > 0 ? 1 : 0);
    if (next > limit) break;
    kept.push(messages[index]);
    size = next;
  }
  // A result's call can only sit before it, so every leading result in the window is an orphan.
  while (kept.length > 0 && isToolResult(kept[kept.length - 1])) kept.pop();
  const older = (count: number) => `${count} older ${count === 1 ? "message" : "messages"}`;
  if (kept.length > 0) {
    kept.reverse();
    return `[Parent context truncated: ${older(messages.length - kept.length)} omitted]\n${JSON.stringify(kept)}`;
  }
  const newest = JSON.stringify(messages[messages.length - 1]) ?? "null";
  // Never start on the second half of a surrogate pair (an emoji cut in two).
  let start = newest.length - limit;
  if (/[\uDC00-\uDFFF]/.test(newest[start] ?? "")) start += 1;
  return `[Parent context truncated: ${older(messages.length - 1)} omitted, and the start of the latest one]\n…${newest.slice(start)}`;
}

/**
 * Prompt resource-loader options for a child, shared by spawn and reopen so the two can never
 * disagree about what the child was built with. Append-mode children assemble Pi's prompt and
 * discover the project's context files (AGENTS.md / CLAUDE.md, global, ancestor and cwd) from their
 * own cwd — a child told to work on a task needs the repository's rules, and a worktree-isolated
 * child discovers the rules of *its* checkout, the folder its tools run in.
 *
 * Chat-only and `prompt_mode: replace` children carry an `exactSystemPrompt` and load no context
 * files (ADR 0002): their prompt is the whole prompt, and a replace-mode profile that pulled in the
 * project's instructions would no longer be the prompt its author wrote.
 *
 * `appendSystemPrompt` is passed to the loader, so the loader's own discovery of `APPEND_SYSTEM.md`
 * stays suppressed — the explicit profile and pi-desk guidance are the append, not whatever file the folder happens to hold.
 */
export function subagentPromptLoaderOptions(options: {
  appendSystemPrompt: readonly string[];
  exactSystemPrompt?: string;
}) {
  const exact = options.exactSystemPrompt !== undefined;
  return {
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: exact,
    ...(exact
      ? {
          systemPrompt: " ",
          systemPromptOverride: () => undefined,
        }
      : {}),
    appendSystemPrompt: [...options.appendSystemPrompt],
  };
}
