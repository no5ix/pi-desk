/**
 * Project one deferred content block from a session entry.
 *
 * The runtime projects before IPC serialization; the disk fallback uses the same
 * projection locally. Large sibling blocks therefore never cross the process boundary
 * just because one smaller block was requested.
 */
export type SessionEntryContentProjection = "thinking" | "tool-result-content" | "tool-result-image";

export interface SessionEntryContentProjectionResult {
  /** False only when the live SessionManager does not contain this entry; callers may try disk. */
  found: boolean;
  role: string | null;
  content: string | { data: string; mime: string } | null;
}

export function projectSessionEntryContent(
  entry: unknown,
  blockIndex: number,
  projection: SessionEntryContentProjection,
): SessionEntryContentProjectionResult {
  if (!entry || typeof entry !== "object") return { found: false, role: null, content: null };
  const row = entry as { type?: unknown; message?: { role?: unknown; content?: unknown } };
  if (row.type !== "message" || !row.message || typeof row.message !== "object") {
    return { found: true, role: null, content: null };
  }
  const role = typeof row.message.role === "string" ? row.message.role : null;
  const blocks = row.message.content;
  const block = Array.isArray(blocks) ? blocks[blockIndex] : undefined;
  if (!block || typeof block !== "object") return { found: true, role, content: null };
  const value = block as Record<string, unknown>;

  if (projection === "thinking") {
    return { found: true, role, content: role === "assistant" && value.type === "thinking" && typeof value.thinking === "string"
        ? value.thinking
        : null,
    };
  }
  if (projection === "tool-result-content") {
    if (role !== "toolResult") return { found: true, role, content: null };
    if (value.type === "text" && typeof value.text === "string") return { found: true, role, content: value.text };
    try {
      return { found: true, role, content: JSON.stringify(block, null, 2) ?? null };
    } catch {
      return { found: true, role, content: null };
    }
  }

  if (role !== "toolResult" && role !== "user") return { found: true, role, content: null };
  if (value.type !== "image") return { found: true, role, content: null };
  if (typeof value.data === "string" && typeof value.mimeType === "string") {
    return { found: true, role, content: { data: value.data, mime: value.mimeType } };
  }
  const source = value.source;
  if (source && typeof source === "object") {
    const encoded = source as Record<string, unknown>;
    if (encoded.type === "base64" && typeof encoded.data === "string" && typeof encoded.media_type === "string") {
      return { found: true, role, content: { data: encoded.data, mime: encoded.media_type } };
    }
  }
  return { found: true, role, content: null };
}
