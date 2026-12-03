/**
 * Remembers which tool-call cards the user has expanded, keyed by toolCallId.
 *
 * A streaming assistant message is rendered from the streaming store, then re-rendered
 * from `messages` after `message_end`, and moves into Process details when the run
 * ends. Each of those hops remounts `ToolCallBlock`, and so does the session file's
 * read when the message's key cannot pass to its entry (lib/message-keys.ts), as in
 * a run longer than the first page; otherwise the read keeps the card mounted. Plain
 * component state would collapse a card the user just opened. Keeping the set
 * outside React lets the remounted card start expanded without threading state
 * through every message component.
 */
/** A bounded history of expanded cards; expansion state is cheap, but must not grow forever. */
export const MAX_REMEMBERED_EXPANDED_TOOL_CALLS = 4_096;
const expandedToolCalls = new Map<string, true>();

function touchExpandedToolCall(toolCallId: string): void {
  expandedToolCalls.delete(toolCallId);
  expandedToolCalls.set(toolCallId, true);
}

function evictOldExpandedToolCalls(): void {
  while (expandedToolCalls.size > MAX_REMEMBERED_EXPANDED_TOOL_CALLS) {
    const oldest = expandedToolCalls.keys().next();
    if (oldest.done) return;
    expandedToolCalls.delete(oldest.value);
  }
}

export function isToolCallExpanded(toolCallId: string | undefined): boolean {
  if (toolCallId === undefined || !expandedToolCalls.has(toolCallId)) return false;
  touchExpandedToolCall(toolCallId);
  return true;
}

export function setToolCallExpanded(toolCallId: string | undefined, expanded: boolean): void {
  if (!toolCallId) return;
  if (!expanded) {
    expandedToolCalls.delete(toolCallId);
    return;
  }
  touchExpandedToolCall(toolCallId);
  evictOldExpandedToolCalls();
}

export function clearExpandedToolCalls(): void {
  expandedToolCalls.clear();
}
