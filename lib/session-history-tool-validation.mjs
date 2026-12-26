const HISTORY_TOOL_NAME = "get_session_history";

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function historyPayloadFromToolResult(message, expectedSessionId) {
  if (!isRecord(message) || message.role !== "toolResult" || message.isError === true) return null;
  let payload = isRecord(message.details) ? message.details : null;
  if (!payload && Array.isArray(message.content)) {
    const text = message.content
      .filter((part) => isRecord(part) && part.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n");
    try {
      const parsed = JSON.parse(text);
      if (isRecord(parsed)) payload = parsed;
    } catch {
      return null;
    }
  }
  if (!payload
    || payload.session_id !== expectedSessionId
    || typeof payload.branch_version !== "string"
    || !isRecord(payload.next_cursor)
    || payload.next_cursor.known_branch_version !== payload.branch_version
    || typeof payload.reset !== "boolean"
    || !Array.isArray(payload.messages)
    || !Array.isArray(payload.summaries)) return null;
  return payload;
}

/**
 * Require a successful get_session_history call in the current review turn and
 * verify that the reviewer has usable task context. A fresh empty delta is valid
 * only when an earlier successful result in the same persistent transcript
 * already established context. A reset to an empty branch clears that context.
 */
export function hasSuccessfulSessionHistoryRead(entries, expectedSessionId, turnStartIndex = 0) {
  if (!Array.isArray(entries) || typeof expectedSessionId !== "string" || !expectedSessionId) return false;
  const callIds = new Map();
  let currentTurnRead = false;
  let contextAvailable = false;

  for (let index = 0; index < entries.length; index += 1) {
    const row = entries[index];
    const message = isRecord(row) && row.type === "message" && isRecord(row.message)
      ? row.message
      : null;
    if (!message) continue;

    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (isRecord(block) && block.type === "toolCall"
          && block.toolName === HISTORY_TOOL_NAME
          && typeof block.toolCallId === "string") {
          callIds.set(block.toolCallId, index);
        }
      }
      continue;
    }

    if (message.role !== "toolResult"
      || typeof message.toolCallId !== "string"
      || !callIds.has(message.toolCallId)
      || (message.toolName !== undefined && message.toolName !== HISTORY_TOOL_NAME)
      || message.isError === true) continue;

    const callIndex = callIds.get(message.toolCallId);
    const payload = historyPayloadFromToolResult(message, expectedSessionId);
    if (!payload) continue;

    if (callIndex >= turnStartIndex && index >= turnStartIndex) currentTurnRead = true;
    const hasContext = payload.messages.length > 0 || payload.summaries.length > 0;
    if (payload.reset === true) contextAvailable = hasContext;
    else if (hasContext) contextAvailable = true;
  }

  return currentTurnRead && contextAvailable;
}
