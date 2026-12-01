import { getLiveRpcSession, readLiveSessionEntry } from "./runtime-client";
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
  const live = getLiveRpcSession(sessionId);
  if (live) {
    const fromRuntime = await readLiveSessionEntry(sessionId, entryId);
    if (fromRuntime?.entry) return { entry: fromRuntime.entry as unknown as SessionEntry };
  }

  const filePath = live?.sessionFile || await resolveSessionPath(sessionId);
  if (!filePath) return live ? { entry: undefined } : null;
  return { entry: await readSessionEntry(filePath, entryId) };
}
