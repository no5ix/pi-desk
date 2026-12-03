import { openSharedEventStream } from "./scheduled-tasks/shared-stream";

/**
 * One file-watch stream for every file a browser has open, shared by its tabs.
 *
 * A browser allows about six open connections to one host over HTTP/1.1. Each open file
 * tab used to take one for its own `?type=watch` stream, on top of the open session, the
 * running-session stream and any terminal: four files and a terminal left nothing for a
 * refresh's document request, and the service worker answered the starved navigation with
 * a fallback page on a healthy server (e2e/offline-navigation.mjs).
 *
 * So: one stream carries every watched file (`?type=watch-all`, lib/file-watch-stream.ts),
 * and the tabs of a browser elect a leader with the Web Locks API through
 * lib/scheduled-tasks/shared-stream.ts, which forwards the frames to the other tabs over a
 * BroadcastChannel. Two file tabs of the same file share one subscription, as do ten.
 *
 * The URL carries the whole watched set, so opening a file tab reopens the stream. The
 * frames carry each file's signature (the watcher's own `mtime`/`ctime`/inode/size), and a
 * tab compares them with what it last saw: a reconnect of the shared stream is a reconnect,
 * not a modification of every open file, so a tab re-reads only a file that actually moved —
 * which is also how a change lost during a disconnection is caught. A short debounce keeps a
 * burst of opens, closes and re-renders to one reopen.
 */

export const FILE_WATCH_STREAM_NAME = "pi-web:file-watch";

/**
 * The most files one stream will watch: the server's fan-in answers a list of at most this
 * many (`lib/file-watch-stream.ts`), and a URL it refuses would leave the shared stream
 * retrying every few seconds, taking the watchers of every tab down with it.
 */
export const MAX_WATCHED_FILES = 64;

export interface FileWatchTarget {
  filePath: string;
  sourceSessionId?: string | null;
}

export interface FileWatchHandlers {
  /**
   * The stream is open (this tab leads, or the leader of the browser reconnected).
   *
   * `changed` says whether the file itself moved. A reconnect of a stream that
   * watches forty files is not forty modifications: the viewers of the files that
   * did not move get `changed: false` and stay put, and only a file whose
   * signature differs from what this tab last saw re-reads.
   */
  onConnected?: (info: { changed: boolean }) => void;
  /**
   * The disk moved. `version` is the exact version the file has now, in the string the
   * read reported, and `self` is the server saying that it wrote those bytes.
   *
   * A viewer that is saving the file knows the version it wrote, so a frame naming that
   * version is its own save: no Reload offer, no re-read, no save base moved. A frame
   * naming any other version is a real outside change, from any writer, the app's own
   * second window included.
   */
  onChange?: (info: { mtime?: string; size?: number; version?: string; self?: boolean; selfWriteId?: string }) => void;
  /** The file is gone. */
  onRemoved?: () => void;
  /** The stream dropped: show the disconnected state, the shared stream reconnects. */
  onDisconnect?: () => void;
}

type FileWatchFrame =
  | {
      type: "connected";
      paths: string[];
      files?: Array<{
        filePath: string;
        sessionId: string | null;
        exists: boolean;
        mtimeMs: number;
        ctimeMs: number;
        ino: number;
        size: number;
      }>;
    }
  | { type: "change"; filePath: string; sessionId: string | null; mtime: string; size: number; version?: string; self?: boolean; selfWriteId?: string; mtimeMs?: number; ctimeMs?: number; ino?: number }
  | { type: "removed"; filePath: string; sessionId: string | null }
  | { type: "error"; message: string };

/** What a watched file looked like the last time this tab was told about it. */
interface Signature {
  exists: boolean;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  size: number;
}

const ABSENT: Signature = { exists: false, mtimeMs: 0, ctimeMs: 0, ino: 0, size: 0 };

const sameSignature = (left: Signature, right: Signature): boolean =>
  left.exists === right.exists
  && left.mtimeMs === right.mtimeMs
  && left.ctimeMs === right.ctimeMs
  && left.ino === right.ino
  && left.size === right.size;

export interface FileWatchChannelEnv {
  openStream?: typeof openSharedEventStream;
  /** Coalesces a burst of opens and closes into one reopen of the shared stream. */
  debounceMs?: number;
}

export interface FileWatchChannel {
  subscribe(target: FileWatchTarget, handlers: FileWatchHandlers): () => void;
  /** The URL of the live shared stream, null when nothing is watched. A label, for tests and the debug view. */
  streamUrl(): string | null;
  watchedFiles(): string[];
  stop(): void;
}

function keyOf(target: FileWatchTarget): string {
  return `${target.sourceSessionId ?? ""}\u0000${target.filePath}`;
}

export function createFileWatchChannel(env: FileWatchChannelEnv = {}): FileWatchChannel {
  const openStream = env.openStream ?? openSharedEventStream;
  const debounceMs = env.debounceMs ?? 300;
  const subscribers = new Map<string, Set<FileWatchHandlers>>();
  const targets = new Map<string, FileWatchTarget>();
  /**
   * What each watched file looked like the last time this tab was told about it.
   * A reconnect is compared against this: same signature, nothing to re-read.
   */
  const signatures = new Map<string, Signature>();
  let stopShared: (() => void) | null = null;
  let liveUrl: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const handlersOf = (key: string) => subscribers.get(key) ?? new Set<FileWatchHandlers>();

  const notify = (key: string, apply: (handlers: FileWatchHandlers) => void) => {
    for (const handlers of [...handlersOf(key)]) {
      try {
        apply(handlers);
      } catch {
        // One view's handler must not stop the others.
      }
    }
  };

  const notifyEverywhere = (apply: (handlers: FileWatchHandlers) => void) => {
    for (const key of [...subscribers.keys()]) notify(key, apply);
  };

  const buildUrl = (): string => {
    const entries = [...targets.values()].slice(0, MAX_WATCHED_FILES).map((target) => ({
      filePath: target.filePath,
      sessionId: target.sourceSessionId ?? null,
    }));
    const params = new URLSearchParams({ type: "watch-all", paths: JSON.stringify(entries) });
    return `/api/files/watch-all?${params.toString()}`;
  };

  const dispatch = (frame: FileWatchFrame) => {
    if (frame.type === "connected") {
      // The watchers now exist and the frame carries the signature each one is
      // comparing against. A viewer re-reads only a file whose signature is not
      // what it last saw — which is also what a change lost during a
      // disconnection looks like, so nothing is dropped by the reconnect.
      if (!Array.isArray(frame.files)) {
        // An answer with no signatures (a server of the older shape): the old
        // rule, snapshot everything.
        notifyEverywhere((handlers) => handlers.onConnected?.({ changed: true }));
        return;
      }
      const named = new Set<string>();
      for (const file of frame.files) {
        const key = keyOf({ filePath: file.filePath, sourceSessionId: file.sessionId });
        if (!subscribers.has(key)) continue;
        named.add(key);
        const now: Signature = {
          exists: file.exists,
          mtimeMs: file.mtimeMs,
          ctimeMs: file.ctimeMs,
          ino: file.ino,
          size: file.size,
        };
        const known = signatures.get(key);
        const changed = known === undefined || !sameSignature(known, now);
        signatures.set(key, now);
        notify(key, (handlers) => handlers.onConnected?.({ changed }));
      }
      // A file this tab asked for that the answer does not name (the stream was
      // built before it was watched) has never been signed: its viewer snapshots.
      for (const key of subscribers.keys()) {
        if (named.has(key) || signatures.has(key)) continue;
        signatures.set(key, ABSENT);
        notify(key, (handlers) => handlers.onConnected?.({ changed: true }));
      }
      return;
    }
    if (frame.type === "change") {
      const key = keyOf({ filePath: frame.filePath, sourceSessionId: frame.sessionId });
      // Keep the signature current, so the next reconnect is measured from here.
      signatures.set(key, {
        exists: true,
        mtimeMs: frame.mtimeMs ?? (frame.mtime ? Date.parse(frame.mtime) : 0),
        ctimeMs: frame.ctimeMs ?? 0,
        ino: frame.ino ?? 0,
        size: frame.size ?? 0,
      });
      notify(key, (handlers) => handlers.onChange?.({
        mtime: frame.mtime,
        size: frame.size,
        // The stamp fields are added when the frame carries them. A server that has no
        // version (an older build, the reconnect frame) answers with the shape the
        // watcher has always sent, so a viewer's "is this the change I made?" test is
        // asked a question the answer can be given, and not met by two `undefined`s.
        ...(frame.version !== undefined ? { version: frame.version } : {}),
        ...(frame.self !== undefined ? { self: frame.self } : {}),
        ...(frame.selfWriteId !== undefined ? { selfWriteId: frame.selfWriteId } : {}),
      }));
      return;
    }
    if (frame.type === "removed") {
      const key = keyOf({ filePath: frame.filePath, sourceSessionId: frame.sessionId });
      signatures.set(key, ABSENT);
      notify(key, (handlers) => handlers.onRemoved?.());
      return;
    }
    if (frame.type === "error") {
      notifyEverywhere((handlers) => handlers.onDisconnect?.());
    }
  };

  const open = () => {
    if (subscribers.size === 0) {
      const previous = stopShared;
      stopShared = null;
      liveUrl = null;
      previous?.();
      return;
    }
    const url = buildUrl();
    if (url === liveUrl) return;
    const previous = stopShared;
    liveUrl = url;
    // Stop the old stream only after the new one is open: the leader's lock is released
    // and retaken in the same tick, and a gap would let another tab take the lead and open
    // a second stream for the same files.
    stopShared = openStream<FileWatchFrame>({
      url,
      name: FILE_WATCH_STREAM_NAME,
      onEvent: (event) => dispatch(event as FileWatchFrame),
      onError: () => notifyEverywhere((handlers) => handlers.onDisconnect?.()),
    });
    previous?.();
  };

  const refresh = (immediate: boolean) => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (immediate || subscribers.size <= 1) {
      open();
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      open();
    }, debounceMs);
  };

  return {
    subscribe(target, handlers) {
      const key = keyOf(target);
      const set = subscribers.get(key) ?? new Set<FileWatchHandlers>();
      subscribers.set(key, set);
      targets.set(key, { filePath: target.filePath, sourceSessionId: target.sourceSessionId ?? null });
      set.add(handlers);
      // The first file of a page opens the stream at once; every file after it coalesces.
      // A burst of opens, closes and re-renders is then one reopen of one URL, and a
      // burst of reconnects is exactly what the browser's connection pool cannot afford.
      refresh(false);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const current = subscribers.get(key);
        if (!current) return;
        current.delete(handlers);
        if (current.size === 0) {
          subscribers.delete(key);
          targets.delete(key);
          // The tab's memory of that file goes with its last viewer: the next
          // mount reads the file on its own and starts a fresh baseline.
          signatures.delete(key);
        }
        refresh(false);
      };
    },
    streamUrl() {
      return liveUrl;
    },
    watchedFiles() {
      return [...targets.values()].map((target) => target.filePath);
    },
    stop() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      subscribers.clear();
      targets.clear();
      signatures.clear();
      const previous = stopShared;
      stopShared = null;
      liveUrl = null;
      previous?.();
    },
  };
}

const pageChannel = createFileWatchChannel();

/** Watch one file. The returned function releases the subscription; the stream closes with the last one. */
export function subscribeFileWatch(target: FileWatchTarget, handlers: FileWatchHandlers): () => void {
  return pageChannel.subscribe(target, handlers);
}
