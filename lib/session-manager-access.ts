/**
 * Reading a session the runtime has loaded.
 *
 * The web process asks; the runtime answers. A live session's `SessionManager` holds entries the
 * disk file has not flushed, so a page loading a session that is running (or was just active) must
 * read the live manager or lose its newest messages - which is why this is a runtime read and not
 * a file read. The snapshot is taken at one instant and read synchronously from that instant.
 *
 * A live read that *fails* is not answered with a disk read: the runtime is the only process that
 * knows what the session appended, so a caller that falls back to the file would show a session
 * with its tail missing and call it current.
 *
 * This module used to reach into `lib/rpc-manager.ts` for the in-process wrapper. It is the seam
 * the routes know, and only its body moved.
 */
import {
  getLiveRpcSession,
  getLiveSessionView,
  getLoadedRpcSessionIds,
  liveSessionHasEntry,
  readLiveSessionEntries as fetchLiveSessionEntries,
  readLiveSessionEntry as fetchLiveSessionEntry,
} from "./runtime-client";

export type { LiveSessionManagerView } from "./runtime-client";
export {
  evictSessionWrapperIfDiskAhead,
  getLiveSessionView,
  readLiveSessionEntries,
  readLiveSessionEntry,
} from "./runtime-client";

import { openSessionManager } from "./session-reader";

/**
 * Open a session's file for one read.
 *
 * The routes that read a session ask the runtime when it holds the session and the file when it
 * does not; this is the file side of that choice, named so a route says which source it picked.
 */
export function openSessionManagerForRead(_sessionId: string, filePath: string) {
  return openSessionManager(filePath);
}

/** The live manager's view, or null when the runtime does not hold this session. */
export async function getLiveSessionManager(sessionId: string) {
  if (!getLiveRpcSession(sessionId)) return null;
  return getLiveSessionView(sessionId);
}

/** Whether the runtime holds this entry (its manager's own `getEntry` is the answer). */
export async function hasLiveSessionEntry(sessionId: string, entryId: string): Promise<boolean> {
  if (!getLiveRpcSession(sessionId)) return false;
  // `session.hasEntry` asks the one question. This used to fetch the *whole live view* - every
  // entry and the tree - to test one id, which on a large running session is a multi-megabyte
  // answer per existence check.
  return liveSessionHasEntry(sessionId, entryId);
}

/** The live manager's entries, leaf and file path, as JSON. Null when the runtime has no wrapper. */
export async function readLiveSessionEntriesSnapshot(sessionId: string): Promise<{
  entries: unknown[];
  leafId: string | null;
  sessionFile: string | null;
} | null> {
  if (!getLiveRpcSession(sessionId)) return null;
  return fetchLiveSessionEntries(sessionId);
}

export async function readLiveSessionEntryById(sessionId: string, entryId: string): Promise<{ entry: unknown | undefined } | null> {
  if (!getLiveRpcSession(sessionId)) return null;
  return fetchLiveSessionEntry(sessionId, entryId);
}

/** Session ids the runtime holds right now - the live read's gate, so a cold read never asks. */
export function getSessionIdsWithLiveSession(): string[] {
  return getLoadedRpcSessionIds();
}
