import fs from "fs";
import path from "path";
import { registerFileWatch } from "./file-watch-registry";
import { fileVersion } from "./file-version-stamp";
import { isSelfWrite, selfWriteIdFor } from "./file-self-writes";
import { pageStreamLabel, registerPageStream } from "./page-stream-registry";
import { createSseWriter, sseQueuingStrategy } from "./sse-backpressure";

/**
 * One file-watch stream for many files.
 *
 * A browser allows about six open connections to one host over HTTP/1.1, and every open
 * file tab used to take one of them for its own `?type=watch` stream (the reason
 * lib/scheduled-tasks/shared-stream.ts exists). Four open files and a terminal left the
 * browser's pool empty: a refresh's document request queued behind them, the service
 * worker's navigation budget ran out, and a healthy local server was shown as offline
 * (e2e/offline-navigation.mjs). The client opens one stream for every file it watches, and
 * this fan-in keeps one `fs.watch` per file behind it.
 *
 * The frames are unnamed (`data:` only) on purpose: the client shares the stream between
 * tabs through lib/scheduled-tasks/shared-stream.ts, which forwards `onmessage`, and named
 * events never reach it.
 *
 * Every path is authorized by the caller (app/api/files/[...path]/route.ts) before it gets
 * here; nothing in this file decides access.
 */

export interface FileWatchEntry {
  filePath: string;
  sessionId: string | null;
}

/** More files than anyone has open in tabs; a longer list is a client bug, not a use case. */
export const MAX_WATCHED_FILES_PER_STREAM = 64;

export type FileWatchFrame =
  | { type: "connected"; paths: string[]; files?: FileWatchSignatureEntry[] }
  | { type: "change"; filePath: string; sessionId: string | null; mtime: string; size: number; version?: string; self?: boolean; selfWriteId?: string; mtimeMs?: number; ctimeMs?: number; ino?: number }
  | { type: "removed"; filePath: string; sessionId: string | null }
  | { type: "error"; message: string };

/**
 * What one watched file looked like when the watcher was installed.
 *
 * The `connected` frame used to name the paths and nothing else, so the client
 * answered a reconnect by re-reading every open file — its content, its git
 * diff, its session diff — on a page that also holds the session's stream, the
 * app's live set, the terminals and the git watchers, all queued behind the six
 * HTTP/1.1 connections. The signature is the same one the watcher compares
 * against, so a reconnect can say "nothing moved" and a tab can stay put.
 */
export interface FileWatchSignatureEntry {
  filePath: string;
  sessionId: string | null;
  exists: boolean;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  size: number;
}

const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
};

/** The fields the per-file `?type=watch` stream compares before it reports a change. */
interface FileSignature {
  exists: boolean;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  size: number;
}

const ABSENT: FileSignature = { exists: false, mtimeMs: 0, ctimeMs: 0, ino: 0, size: 0 };

function signatureOf(filePath: string): FileSignature {
  try {
    const stat = fs.statSync(filePath);
    return { exists: true, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino, size: stat.size };
  } catch {
    return ABSENT;
  }
}

/** Two entries may watch the same file for two sessions; the map keys keep them apart. */
function watchKey(entry: FileWatchEntry): string {
  return `${entry.sessionId ?? ""}\u0000${entry.filePath}`;
}

/**
 * The directory watchers are shared across streams, keyed by the directory.
 *
 * Each stream used to open its own `fs.watch` per watched entry: the same file open in
 * two viewers (two entries, one leader stream) took two kernel watchers on one
 * directory, and every stream on a machine paid one watcher per file it watched. The
 * kernel fd limit and the per-platform watcher backends (kqueue, inotify, FSEvents)
 * make that the first thing to run out under many tabs. One shared watcher per
 * directory fans out to the streams' per-entry checks; a stream releases its handler
 * when it closes, and the last release closes the watcher.
 *
 * The signatures, the `seen` baselines and the frames stay per stream: a stream's
 * answer is built from what *that* stream last reported, and the shared watcher only
 * says "look at this file now".
 */
interface SharedDirectoryHandler {
  filePath: string;
  /** The watcher says this file may have moved: the stream compares signatures and sends. */
  fire: () => void;
  /** The watcher died (the directory moved away, the backend failed): the stream ends and reconnects. */
  fail: () => void;
}
interface SharedDirectoryWatch {
  watcher: fs.FSWatcher;
  handlers: Map<string, SharedDirectoryHandler>;
}
const SHARED_DIRECTORY_WATCHERS: symbol = Symbol.for("pi-desk:file-watch-directory-watchers");
function sharedDirectoryWatches(): Map<string, SharedDirectoryWatch> {
  const existing = (globalThis as Record<symbol, unknown>)[SHARED_DIRECTORY_WATCHERS];
  if (existing instanceof Map) return existing as Map<string, SharedDirectoryWatch>;
  const created = new Map<string, SharedDirectoryWatch>();
  (globalThis as Record<symbol, unknown>)[SHARED_DIRECTORY_WATCHERS] = created;
  return created;
}
function acquireDirectoryWatch(dir: string, key: string, handler: SharedDirectoryHandler): () => void {
  const registry = sharedDirectoryWatches();
  let shared = registry.get(dir);
  if (!shared) {
    const created: SharedDirectoryWatch = { watcher: null as unknown as fs.FSWatcher, handlers: new Map() };
    const watcher = fs.watch(dir, (_eventType, changedName) => {
      for (const entryHandler of created.handlers.values()) {
        if (
          changedName != null
          && !isSameFile(path.join(dir, changedName.toString()), entryHandler.filePath)
        ) {
          continue;
        }
        entryHandler.fire();
      }
    });
    watcher.on("error", () => {
      try {
        watcher.close();
      } catch {
        // Already closed.
      }
      registry.delete(dir);
      for (const entryHandler of created.handlers.values()) entryHandler.fail();
      created.handlers.clear();
    });
    created.watcher = watcher;
    registry.set(dir, created);
    shared = created;
  }
  shared.handlers.set(key, handler);
  return () => {
    const current = registry.get(dir);
    if (!current) return;
    current.handlers.delete(key);
    if (current.handlers.size === 0) {
      registry.delete(dir);
      try {
        current.watcher.close();
      } catch {
        // Already closed.
      }
    }
  };
}

// The route bundle and this module are separate graphs, so this mirrors the route's
// samePath rather than importing it.
function isSameFile(left: string, right: string): boolean {
  const normalize = (value: string) =>
    path.resolve(value).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return normalize(left) === normalize(right);
}

export interface FileWatchStreamOptions {
  /** Periodic signature reconciliation recovers filesystem notifications lost by the OS. */
  reconcileIntervalMs?: number;
}

const DEFAULT_RECONCILE_INTERVAL_MS = 2_000;

export function createFileWatchStream(
  entries: FileWatchEntry[],
  request: Request,
  options: FileWatchStreamOptions = {},
): Response {
  const releases: Array<() => void> = [];
  // Handlers of one stream must not collide in the shared registry with the same
  // file watched by another stream: the key carries this stream's identity.
  const streamId = Math.random().toString(36).slice(2);
  let closed = false;
  let reconcileTimer: ReturnType<typeof setInterval> | null = null;

  const closeWatchers = () => {
    for (const releaseHandler of releases.splice(0)) {
      try {
        releaseHandler();
      } catch {
        // Already released.
      }
    }
  };

  // One connection, one entry in the debug panel's count of open streams: what the
  // browser's pool spends is the connection, not the watchers behind it. Counted from the
  // call, before the stream's start runs, so a request that never streams is still counted
  // and released like every other.
  const releaseWatch = registerFileWatch();
  // The queue is metered through this once the stream exists (lib/server-memory.ts).
  let queuedBytes: (() => number) | null = null;
  const releasePage = registerPageStream(pageStreamLabel("file-watch", request), () => queuedBytes?.() ?? 0);
  const release = () => {
    if (closed) return;
    closed = true;
    if (reconcileTimer) clearInterval(reconcileTimer);
    reconcileTimer = null;
    closeWatchers();
    releaseWatch();
    releasePage();
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const writer = createSseWriter(controller, { label: "file-watch", onClose: () => release() });
      queuedBytes = writer.queuedBytes;
      let connectedSent = false;
      const deferredFrames: FileWatchFrame[] = [];
      const send = (frame: FileWatchFrame) => {
        // Consumers must establish the server's baseline before receiving any
        // change/error frame. Native callbacks can run while later entries are
        // still being registered, so hold those frames until connected is sent.
        if (!connectedSent && frame.type !== "connected") {
          deferredFrames.push(frame);
          return;
        }
        // Not droppable: the frame is the only notice that the file moved; a lost
        // one leaves a viewer showing a stale buffer until the next change.
        writer.sendJson(frame);
        if (frame.type === "connected") {
          connectedSent = true;
          for (const deferred of deferredFrames.splice(0)) writer.sendJson(deferred);
        }
      };

      /**
       * The signature each watcher is comparing against, keyed like the watchers.
       * The `connected` frame answers with these, so the client compares what it
       * last saw against exactly the baseline the watcher will report changes from.
       */
      const seen = new Map<string, FileSignature>();
      const reconcileEntries: Array<() => void> = [];

      for (const entry of entries) {
        const watchedDirectory = path.dirname(entry.filePath);
        const key = watchKey(entry);
        let last: FileSignature = ABSENT;
        const fire = () => {
          // Do not process native events until every entry's baseline has been sent
          // in the connected frame. The post-connected reconciliation below compares
          // current signatures, recovering events that arrive during setup.
          if (!connectedSent) return;
          const current = signatureOf(entry.filePath);
          if (!current.exists) {
            if (!last.exists) return;
            last = ABSENT;
            seen.set(key, ABSENT);
            send({ type: "removed", filePath: entry.filePath, sessionId: entry.sessionId });
            return;
          }
          // Some platforms report a change for reads and attribute access. The per-file
          // stream ignores those so a client's own refresh read cannot loop.
          if (
            last.exists
            && current.mtimeMs === last.mtimeMs
            && current.ctimeMs === last.ctimeMs
            && current.ino === last.ino
            && current.size === last.size
          ) {
            return;
          }
          last = current;
          seen.set(key, current);
          const version = fileVersion(current.mtimeMs, current.size);
          const selfWriteId = selfWriteIdFor(entry.filePath, version);
          send({
            type: "change",
            filePath: entry.filePath,
            sessionId: entry.sessionId,
            mtime: new Date(current.mtimeMs).toISOString(),
            size: current.size,
            version,
            self: isSelfWrite(entry.filePath, version),
            ...(selfWriteId ? { selfWriteId } : {}),
            mtimeMs: current.mtimeMs,
            ctimeMs: current.ctimeMs,
            ino: current.ino,
          });
        };
        reconcileEntries.push(fire);

        try {
          // Install the directory watcher before reading the baseline. The previous
          // order (stat, then fs.watch) left a real lost-event window between them.
          releases.push(acquireDirectoryWatch(watchedDirectory, `${streamId}\u0000${key}`, {
            filePath: entry.filePath,
            fire,
            fail: () => {
              // The periodic reconciliation below remains active even if the native
              // watcher fails, so ending the whole stream is unnecessary.
              try {
                send({ type: "error", message: `Filesystem watcher failed for ${path.basename(entry.filePath)}; periodic reconciliation remains active.` });
              } catch {
                // The stream is already closing.
              }
            },
          }));
        } catch (error) {
          // A native watcher can fail for a path that remains readable. Keep it in
          // the reconciliation set rather than leaving the editor permanently stale.
          send({ type: "error", message: `Failed to watch ${path.basename(entry.filePath)}: ${String(error)}` });
        }

        last = signatureOf(entry.filePath);
        seen.set(key, last);
      }
      // After the watchers exist, as the per-file stream does: the client snapshots
      // between the two steps, and a change in that gap must not be dropped. The
      // signatures ride along so a client can tell a reconnect from a modification.
      send({
        type: "connected",
        paths: entries.map((entry) => entry.filePath),
        files: entries.map((entry) => {
          const signature = seen.get(watchKey(entry)) ?? ABSENT;
          return {
            filePath: entry.filePath,
            sessionId: entry.sessionId,
            exists: signature.exists,
            mtimeMs: signature.mtimeMs,
            ctimeMs: signature.ctimeMs,
            ino: signature.ino,
            size: signature.size,
          };
        }),
      });

      // Reconcile once after the connected frame. This catches a write between
      // baseline capture and delivery even if the native notification arrived early.
      for (const reconcile of reconcileEntries) {
        reconcile();
      }

      const reconcileIntervalMs = options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS;
      if (reconcileEntries.length > 0 && Number.isFinite(reconcileIntervalMs) && reconcileIntervalMs > 0) {
        reconcileTimer = setInterval(() => {
          if (closed) return;
          for (const reconcile of reconcileEntries) reconcile();
        }, reconcileIntervalMs);
        // The active SSE request owns the stream lifetime; this timer must not keep
        // a shutting-down server process alive on its own.
        if (typeof reconcileTimer === "object" && "unref" in reconcileTimer) reconcileTimer.unref();
      }

      if (request.signal.aborted) {
        release();
        try {
          controller.close();
        } catch {
          // Already closed.
        }
        return;
      }
      request.signal.addEventListener("abort", () => {
        release();
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      }, { once: true });
    },
    cancel() {
      release();
    },
  }, sseQueuingStrategy());

  return new Response(stream, { headers: SSE_HEADERS });
}
