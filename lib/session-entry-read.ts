import { readLiveSessionEntry, requestRuntime } from "./runtime-client";
import { projectSessionEntryContent, type SessionEntryContentProjection } from "./session-entry-content";
import { readSessionEntry, resolveSessionPath } from "./session-reader";
import type { SessionEntry } from "./types";

/**
 * One entry of a session by id, as the deferred thinking and tool-result image routes read it.
 *
 * A session the runtime has loaded answers from its in-memory `SessionManager` - the same source
 * the session and context routes read, and the only one that holds entries the file has not
 * flushed. An entry the runtime does not hold (another pi process appended it) falls back to the
 * file. Null when there is no such session.
 */
export async function readSessionEntryById(
  sessionId: string,
  entryId: string,
): Promise<{ entry: SessionEntry | undefined } | null> {
  // Ask the runtime for its live entry. It owns the wrappers, and a session the runtime has loaded
  // is the only place an entry the file has not flushed exists (#1812) - so the live read comes
  // first, and it is asked, not inferred from a cache the web process keeps.
  const fromRuntime = await readLiveSessionEntry(sessionId, entryId).catch(() => null);
  if (fromRuntime && fromRuntime.entry !== undefined) return { entry: fromRuntime.entry as unknown as SessionEntry };

  // The runtime holds nothing: another pi process appended the entry, the session was released, or
  // there is no runtime at all. The file is the source, and a session the runtime *is* holding
  // answers "no such entry" rather than "no such session".
  // The runtime's own path for the session it holds: a not-yet-flushed session has a file the
  // session-dir scan does not list yet, and a wrapper's path is the only way to find it.
  const held = await requestRuntime<{ sessionFile: string | null }>("session.exists", { sessionId }, { timeoutMs: 3_000 }).catch(() => null);
  const filePath = held?.sessionFile || await resolveSessionPath(sessionId);
  if (!filePath) return fromRuntime ? { entry: undefined } : null;
  return { entry: await readSessionEntry(filePath, entryId) };
}


/**
 * Read one deferred block. Live sessions project inside the runtime before IPC serialization;
 * the disk fallback projects locally after reading the authoritative JSONL entry.
 */
export async function readSessionEntryContentById(
  sessionId: string,
  entryId: string,
  blockIndex: number,
  projection: SessionEntryContentProjection,
): Promise<{ found: boolean; role: string | null; content: string | { data: string; mime: string } | null } | null> {
  const fromRuntime = await requestRuntime<{ found: boolean; role: string | null; content: string | { data: string; mime: string } | null }>(
    "session.entry",
    { sessionId, entryId, blockIndex, projection },
    { timeoutMs: 30_000 },
  ).catch(() => null);
  // A live wrapper can be behind a second process that appended to the JSONL. A missing
  // in-memory entry is not authoritative in that case: fall back to the file. Do not call
  // readSessionEntryById here: it repeats the same live-entry RPC and then asks session.exists,
  // turning one deferred-image read into as many as three runtime round trips.
  if (fromRuntime?.found) return fromRuntime;

  let filePath = await resolveSessionPath(sessionId);
  if (!filePath) {
    // A not-yet-flushed live session may not be discoverable from the session-directory scan.
    // Ask for its path only after the runtime's entry projection has already missed.
    const held = await requestRuntime<{ sessionFile: string | null }>(
      "session.exists",
      { sessionId },
      { timeoutMs: 3_000 },
    ).catch(() => null);
    filePath = held?.sessionFile ?? null;
  }
  if (!filePath) return fromRuntime ? projectSessionEntryContent(undefined, blockIndex, projection) : null;
  const entry = await readSessionEntry(filePath, entryId);
  return projectSessionEntryContent(entry, blockIndex, projection);
}
