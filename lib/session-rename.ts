// Renaming a session whose runtime is not alive, in one place.
//
// The name a user gives a conversation is a `session_info` entry in the session file. While the
// session is live, its own `SessionManager` must record it - a second manager appending behind
// the live one leaves the live session on the old name and hangs the entry off a leaf the live
// tree has moved past. When nothing holds the session, the file is the only place the name can
// go, and it goes through a freshly-opened mutable manager.
//
// Both processes need the file path, so both call this: the Pi SDK runtime process answers
// `session.rename`, and a web route that found no live session falls back to the same write.

import { existsSync } from "fs";

import {
  invalidateSessionListCache,
  invalidateSessionManagerCache,
  openSessionManager,
  resolveSessionPath,
} from "./session-reader.ts";

/**
 * Write the name into the session file. False when there is no file to write: a session that
 * never flushed has no file, and its name belongs to a runtime that is not running.
 */
export async function appendSessionInfoToPath(sessionId: string, name: string): Promise<boolean> {
  const filePath = await resolveSessionPath(sessionId);
  if (!filePath || !existsSync(filePath)) return false;
  const trimmed = name.trim();
  // `mutable: true` bypasses the read cache: this is a write, and a cached read-only manager
  // would append to a stale index.
  const manager = openSessionManager(filePath, { mutable: true });
  manager.appendSessionInfo(trimmed);
  invalidateSessionManagerCache(filePath);
  invalidateSessionListCache();
  return true;
}
