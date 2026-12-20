// Remove only stale per-session Git broker sockets left by a launcher that
// terminated without running its exit cleanup. A successful connect proves a
// listener still owns the pathname; only repeated ECONNREFUSED is treated as
// stale. The inode is rechecked before unlinking to avoid deleting a replacement.
import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { createConnection } from 'node:net';
import path from 'node:path';
import { isSafeSessionId } from './session-protocol.mjs';

function probeSocket(socketPath, timeoutMs) {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath);
    let settled = false;
    const finish = (state) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(state);
    };
    socket.once('connect', () => finish('live'));
    socket.once('error', (error) => finish(error?.code === 'ECONNREFUSED' ? 'stale' : 'unknown'));
    socket.setTimeout(timeoutMs, () => finish('unknown'));
  });
}

/**
 * Remove dead git-<generation>.sock filesystem entries under the private
 * sessions root. Active listeners, non-sockets, foreign-owned entries,
 * symlinks, and uncertain probe results are deliberately left untouched.
 */
export async function cleanupStaleSessionGitSockets(root, { timeoutMs = 500 } = {}) {
  let rootStat;
  try { rootStat = lstatSync(root); } catch (error) {
    if (error?.code === 'ENOENT') return 0;
    throw error;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()
    || (uid !== null && rootStat.uid !== uid)) return 0;

  let removed = 0;
  // Do not trust Dirent type hints here: some macOS filesystems/providers report
  // DT_UNKNOWN for entries, which makes Dirent.isDirectory()/isSocket() false
  // even when lstat can verify the actual inode type.
  for (const sessionName of readdirSync(root)) {
    if (!isSafeSessionId(sessionName)) continue;
    const sessionDir = path.join(root, sessionName);
    let dirStat;
    try { dirStat = lstatSync(sessionDir); } catch { continue; }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()
      || (uid !== null && dirStat.uid !== uid) || (dirStat.mode & 0o077) !== 0) continue;

    for (const childName of readdirSync(sessionDir)) {
      if (!/^git-[a-f0-9]{16}\.sock$/.test(childName)) continue;
      const socketPath = path.join(sessionDir, childName);
      let before;
      try { before = lstatSync(socketPath); } catch { continue; }
      if (!before.isSocket() || (uid !== null && before.uid !== uid) || (before.mode & 0o077) !== 0) continue;
      if (await probeSocket(socketPath, timeoutMs) !== 'stale') continue;
      await new Promise((resolve) => setTimeout(resolve, 25));
      if (await probeSocket(socketPath, timeoutMs) !== 'stale') continue;
      let after;
      try { after = lstatSync(socketPath); } catch { continue; }
      if (!after.isSocket() || after.dev !== before.dev || after.ino !== before.ino
        || (uid !== null && after.uid !== uid)) continue;
      try {
        unlinkSync(socketPath);
        removed += 1;
      } catch {}
    }
  }
  return removed;
}
