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

