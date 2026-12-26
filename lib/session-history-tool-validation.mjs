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
    || !Object.prototype.hasOwnProperty.call(payload.next_cursor, "after_entry_id")
    || (payload.next_cursor.after_entry_id !== null && typeof payload.next_cursor.after_entry_id !== "string")
    || typeof payload.reset !== "boolean"
    || typeof payload.truncated !== "boolean"
    || !Array.isArray(payload.messages)
    || !payload.messages.every((item) => isRecord(item)
      && typeof item.id === "string" && item.id.length > 0
      && typeof item.text === "string" && item.text.trim().length > 0)
    || !Array.isArray(payload.summaries)
    || !payload.summaries.every((item) => isRecord(item)
      && typeof item.id === "string" && item.id.length > 0
      && (item.kind === "compaction" || item.kind === "branch_summary")
      && typeof item.text === "string" && item.text.trim().length > 0)) return null;
  const hasPendingId = Object.prototype.hasOwnProperty.call(payload.next_cursor, "pending_entry_id");
  const hasPendingOffset = Object.prototype.hasOwnProperty.call(payload.next_cursor, "pending_entry_offset");
  if (hasPendingId !== hasPendingOffset
    || hasPendingId !== payload.truncated
    || (hasPendingId && (typeof payload.next_cursor.pending_entry_id !== "string"
      || !Number.isInteger(payload.next_cursor.pending_entry_offset)
      || payload.next_cursor.pending_entry_offset < 0))) return null;
  return payload;
}

function assistantText(message) {
  if (!isRecord(message) || message.role !== "assistant") return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((part) => isRecord(part) && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\\n");
}

function isAssistantDecisionMessage(message) {
  // A persistent reviewer can emit standalone progress/commentary messages
  // before it calls get_session_history. Those are not verdicts and must not
  // make a later, successful history result look as if it arrived too late.
  // Only the exact JSON decision envelope defines the authorization boundary.
  const text = assistantText(message).trim();
  if (!text) return false;
  try {
    const value = JSON.parse(text);
    return isRecord(value)
      && Object.keys(value).length === 2
      && Object.prototype.hasOwnProperty.call(value, "decision")
      && Object.prototype.hasOwnProperty.call(value, "reason")
      && (value.decision === "approve" || value.decision === "deny")
      && typeof value.reason === "string"
      && value.reason.trim().length > 0;
  } catch {
    return false;
  }
}

const CURSOR_FIELDS = [
  "known_branch_version",
  "after_entry_id",
  "pending_entry_id",
  "pending_entry_offset",
];

function matchesRequestedCursor(input, expectedSessionId, expectedCursor) {
  if (!isRecord(input)
    || (input.session_id !== undefined && input.session_id !== expectedSessionId)) return false;
  for (const key of CURSOR_FIELDS) {
    const expectedHas = Object.prototype.hasOwnProperty.call(expectedCursor, key);
    const inputHas = Object.prototype.hasOwnProperty.call(input, key);
    if (expectedHas !== inputHas) return false;
    if (expectedHas && input[key] !== expectedCursor[key]) return false;
  }
  return true;
}

function startsWithFullSnapshotRequest(input, expectedSessionId) {
  return isRecord(input)
    && (input.session_id === undefined || input.session_id === expectedSessionId)
    && CURSOR_FIELDS.every((key) => !Object.prototype.hasOwnProperty.call(input, key));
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
  let finalAssistantTextIndex = -1;
  for (let index = turnStartIndex; index < entries.length; index += 1) {
    const row = entries[index];
    if (isRecord(row) && row.type === "message" && isAssistantDecisionMessage(row.message)) {
      finalAssistantTextIndex = index;
    }
  }
  let expectedCursor = null;
  let currentTurnRead = false;
  let currentTurnTruncated = false;
  let currentTurnLatestCallId = null;
  let currentTurnLatestCallSucceeded = false;
  let contextAvailable = false;

  for (let index = 0; index < entries.length; index += 1) {
    const row = entries[index];
    const message = isRecord(row) && row.type === "message" && isRecord(row.message)
      ? row.message
      : null;
    if (!message) continue;

    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (isRecord(block) && block.type === "toolCall") {
          // Pi's persisted ToolCall shape is { id, name, arguments }. Accept the
          // older normalized aliases too, but do not assume input/toolName/
          // toolCallId: those fields are not present in native Pi transcripts.
          const toolCallId = typeof block.id === "string" ? block.id : block.toolCallId;
          const toolName = typeof block.name === "string" ? block.name : block.toolName;
          if (toolName !== HISTORY_TOOL_NAME || typeof toolCallId !== "string") continue;
          const input = isRecord(block.arguments) ? block.arguments : block.input;
          callIds.set(toolCallId, { index, input });
          if (index >= turnStartIndex) {
            currentTurnLatestCallId = toolCallId;
            currentTurnLatestCallSucceeded = false;
          }
        }
      }
      continue;
    }

    if (message.role !== "toolResult"
      || typeof message.toolCallId !== "string"
      || !callIds.has(message.toolCallId)) continue;

    const call = callIds.get(message.toolCallId);
    if (call.index >= turnStartIndex && message.toolCallId === currentTurnLatestCallId) {
      // The most recent history request must itself complete successfully. A
      // previous successful page cannot mask a later failed or malformed call.
      currentTurnLatestCallSucceeded = false;
      currentTurnRead = false;
      currentTurnTruncated = false;
    }
    if (message.toolName !== undefined && message.toolName !== HISTORY_TOOL_NAME) continue;
    const payload = historyPayloadFromToolResult(message, expectedSessionId);
    if (!payload) continue;
    // A fresh full-snapshot request answered with reset=true re-anchors the cursor
    // chain at any point in a persistent reviewer's transcript. Each new review
    // turn is told to retrieve the worker history afresh, so a later review that
    // starts with `{}` after an earlier review's read is the tool's own strongest
    // freshness signal - a payload the reviewer cannot forge. Refusing it left a
    // Sentinel that had just read the history denied with "did not successfully
    // retrieve the owning worker's task history".
    const freshSnapshot = startsWithFullSnapshotRequest(call.input, expectedSessionId) && payload.reset === true;
    const requestMatches = expectedCursor === null
      ? freshSnapshot
      : freshSnapshot
        || (matchesRequestedCursor(call.input, expectedSessionId, expectedCursor)
          && (payload.reset === true || payload.branch_version === expectedCursor.known_branch_version));
    if (!requestMatches) continue;

    expectedCursor = payload.next_cursor;
    if (call.index >= turnStartIndex && index >= turnStartIndex
      && (finalAssistantTextIndex < 0 || index < finalAssistantTextIndex)
      && message.toolCallId === currentTurnLatestCallId) {
      currentTurnRead = true;
      currentTurnLatestCallSucceeded = true;
      currentTurnTruncated = payload.truncated;
    }
    const hasContext = payload.messages.length > 0 || payload.summaries.length > 0;
    if (payload.reset === true) contextAvailable = hasContext;
    else if (hasContext) contextAvailable = true;
  }

  return currentTurnRead && currentTurnLatestCallSucceeded && contextAvailable && !currentTurnTruncated;
}
