import fs from "node:fs";
import path from "node:path";

/**
 * The writes this server made itself, so a file watcher can say so in its own frame.
 *
 * The watcher is a `fs.watch` on the file's folder: every write lands there, including
 * the editor's own save. A frame that arrives for the editor's save is read as "the
 * file changed on disk", and the viewer answers its own typing with the bar's Reload
 * offer — the second half of the false-conflict report (the first is a save base moved
 * by the read that frame asks for).
 *
 * The registry is a hint, not a decision. The frame carries `self: true` for a write
 * this process performed, and the client decides: the viewer knows the exact version it
 * wrote, so a frame naming that version is its own. A second window of the same app is
 * a real outside writer to the first, and its save base is a different version, so
 * dropping the frame on the server would leave that viewer with stale bytes and a save
 * base the next write correctly refuses. Only the viewer can tell the two apart.
 */

/** How long a write stays "our own": the frame fires within milliseconds of it. */
const SELF_WRITE_TTL_MS = 5_000;
/** The registry's size cap: a watcher for every file in a large project is not a leak. */
const SELF_WRITE_CAP = 512;

interface SelfWrite {
  version: string;
  writeId?: string;
  at: number;
}

interface SelfWriteStore {
  writes: Map<string, SelfWrite>;
}

// `globalThis` survives the module re-instantiation Next's dev reload performs; a plain
// module Map would forget the last write mid-request and re-open the false frame.
const store: SelfWriteStore = (() => {
  const scope = globalThis as typeof globalThis & { __piSelfWrites?: SelfWriteStore };
  if (!scope.__piSelfWrites) scope.__piSelfWrites = { writes: new Map<string, SelfWrite>() };
  return scope.__piSelfWrites;
})();

function keyFor(filePath: string): string {
  return path.resolve(filePath);
}

/**
 * The names one file is known under: the path as given, and the real location behind it.
 *
 * The write records the path it resolved (a linked project root resolves to the folder
 * it points at) and the watcher asks about the path the client named. Both names describe
 * one file, and a self-write that is missed is a false "changed on disk" — the exact news
 * this registry exists to quiet.
 */
function keysFor(filePath: string): string[] {
  const resolved = keyFor(filePath);
  try {
    const real = fs.realpathSync(resolved);
    return real === resolved ? [resolved] : [resolved, real];
  } catch {
    return [resolved];
  }
}

/** The server wrote these bytes at this path. Called by every writer of a project file. */
export function noteSelfWrite(filePath: string, version: string, writeId?: string): void {
  const key = keyFor(filePath);
  store.writes.set(key, { version, ...(writeId ? { writeId } : {}), at: Date.now() });
  // Insertion order is the age order: the oldest entry leaves when the cap is reached.
  if (store.writes.size > SELF_WRITE_CAP) {
    const oldest = store.writes.keys().next();
    if (!oldest.done) store.writes.delete(oldest.value);
  }
}

/** The exact originating editor request, when a recent server write matches this version. */
export function selfWriteIdFor(filePath: string, version: string | null | undefined): string | null {
  if (!version) return null;
  const now = Date.now();
  for (const key of keysFor(filePath)) {
    const entry = store.writes.get(key);
    if (!entry) continue;
    if (now - entry.at > SELF_WRITE_TTL_MS) {
      store.writes.delete(key);
      continue;
    }
    if (entry.version === version) return entry.writeId ?? null;
  }
  return null;
}

/** Whether `version` at `filePath` is a write this server performed moments ago. */
export function isSelfWrite(filePath: string, version: string | null | undefined): boolean {
  if (!version) return false;
  const now = Date.now();
  for (const key of keysFor(filePath)) {
    const entry = store.writes.get(key);
    if (!entry) continue;
    if (now - entry.at > SELF_WRITE_TTL_MS) {
      store.writes.delete(key);
      continue;
    }
    if (entry.version === version) return true;
  }
  return false;
}

/** The registry, for the debug panel and the tests. */
export function selfWriteEntries(): { path: string; version: string; at: number }[] {
  return [...store.writes.entries()].map(([key, entry]) => ({ path: key, ...entry }));
}

export function clearSelfWrites(): void {
  store.writes.clear();
}
