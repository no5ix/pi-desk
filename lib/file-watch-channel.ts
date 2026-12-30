import { openSharedEventStreamHandle, type SharedStreamHandle } from "./scheduled-tasks/shared-stream";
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
 *
 * The leader's URL has to cover **every** tab, not only the leader's. Only the leader's
 * `openStream` URL reaches the server — a follower's request only queues for the lock — so
 * a file open in no leader tab used to sit outside the watched list: its `change` frames
 * never reached the stream, and that viewer kept showing a stale buffer while the disk
 * moved under it (a `git stash` from the Git view, a `git pull`, a terminal write said
 * nothing to the second window of a browser — the leader tab updated, the other window did
 * not, which is the report "sometimes the file content won't automatically update"). So
 * the tabs run a small set protocol on the shared channel (see the protocol section):
 * every tab announces the files it watches, the leader folds those sets into the URL it
 * opens, and a periodic query round keeps a closed tab's files from growing the URL.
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
   * The disk moved. `version` names the bytes now on disk; `self` says this server
   * performed the write, and `selfWriteId` identifies the exact editor request when
   * the write supplied one.
   *
   * A viewer ignores only a frame whose request ID matches its own in-flight write.
   * Another browser window shares this server process but has a different ID, so its
   * write remains a real outside change.
   */
  onChange?: (info: { mtime?: string; size?: number; mtimeMs?: number; ctimeMs?: number; ino?: number; version?: string; self?: boolean; selfWriteId?: string }) => void;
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
/**
 * The tab-to-tab protocol carried on the shared stream's BroadcastChannel.
 *
 * A message with this `kind` is consumed by `onChannelMessage` before the channel's
 * frames reach a viewer, so protocol traffic never reaches `onEvent`:
 * - `sets`: "these are the files this tab watches" — posted when the set changes,
 *   and as the answer to a `query`;
 * - `query`: the leader asks every tab for its set. An answer's `round` marks that
 *   tab present; a tab that stays silent (it closed) loses its files from the union,
 *   so the URL cannot grow forever;
 * - `gone`: a tab's last words — the leader drops its files without waiting a round.
 */
const SETS_KIND = "pi-web:file-watch-sets";
/** How often the leader runs a set-query round while it leads. */
const LEADER_ROUND_MS = 15_000;
/** How long the leader waits for a round's answers before it drops the silent tabs. */
const ANSWER_SETTLE_MS = 250;
interface SetsEntry {
  filePath: string;
  sessionId: string | null;
}
interface SetsMessage {
  kind: typeof SETS_KIND;
  t: "sets" | "query" | "gone";
  tabId: string;
  /** The leader round a `sets` answer belongs to. */
  round?: number;
  entries?: SetsEntry[];
}
function asSetsMessage(data: unknown): SetsMessage | null {
  if (typeof data !== "object" || data === null) return null;
  const message = data as Partial<SetsMessage>;
  if (message.kind !== SETS_KIND || typeof message.tabId !== "string") return null;
  if (message.t !== "sets" && message.t !== "query" && message.t !== "gone") return null;
  return message as SetsMessage;
}
/** The leader never trusts a peer's list: entries are kept in the shape the server parses. */
function sanitizeEntries(entries: unknown): SetsEntry[] {
  if (!Array.isArray(entries)) return [];
  const out: SetsEntry[] = [];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const filePath = (entry as Partial<SetsEntry>).filePath;
    if (typeof filePath !== "string" || filePath.length === 0) continue;
    const sessionId = (entry as Partial<SetsEntry>).sessionId;
    out.push({ filePath, sessionId: typeof sessionId === "string" && sessionId.length > 0 ? sessionId : null });
  }
  return out;
}
function randomTabId(): string {
  const cryptoObject = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof cryptoObject?.randomUUID === "function") return cryptoObject.randomUUID();
  return Math.random().toString(36).slice(2);
}
export interface FileWatchChannelEnv {
  openStream?: typeof openSharedEventStreamHandle;
  /** Coalesces a burst of opens and closes into one reopen of the shared stream. */
  debounceMs?: number;
  /** How often the leader asks the other tabs for their watched sets. 0 switches the rounds off. */
  roundMs?: number;
  /** How long a round waits for answers before silent tabs drop out. Tests shorten it. */
  settleMs?: number;
  /** This tab's id on the set protocol. Tests give each fake tab one. */
  tabId?: string;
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
  const openStream = env.openStream ?? openSharedEventStreamHandle;
  const debounceMs = env.debounceMs ?? 300;
  const roundMs = env.roundMs ?? LEADER_ROUND_MS;
  const settleMs = env.settleMs ?? ANSWER_SETTLE_MS;
  const tabId = env.tabId ?? randomTabId();
  const subscribers = new Map<string, Set<FileWatchHandlers>>();
  const targets = new Map<string, FileWatchTarget>();
  /**
   * What each watched file looked like the last time this tab was told about it.
   * A reconnect is compared against this: same signature, nothing to re-read.
   */
  const signatures = new Map<string, Signature>();
  /**
   * The leader's view of every other tab's watched set, keyed by tab id. It means
   * nothing while this tab follows: a new leader builds the union from the answers
   * of its first round, and a tab that misses a round loses its files from the URL
   * (the stream is not watched for a closed tab, forever).
   */
  const announced = new Map<string, SetsEntry[]>();
  let leading = false;
  let handle: SharedStreamHandle | null = null;
  let stopShared: (() => void) | null = null;
  let liveUrl: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** The leader's current set-query round: its number, who answered, the settle timer. */
  let roundId = 0;
  const answered = new Set<string>();
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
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
  const serializeTargets = (): SetsEntry[] =>
    [...targets.values()].map((target) => ({
      filePath: target.filePath,
      sessionId: target.sourceSessionId ?? null,
    }));
  /**
   * The whole watched set of this browser: this tab's files first (the cap always
   * favors the files of the tab that asks), then every set the leader has been
   * told about. The stream's URL must cover every tab, because only the leader's
   * URL reaches the server.
   */
  const unionEntries = (): SetsEntry[] => {
    const entries: SetsEntry[] = [];
    const keys = new Set<string>();
    const push = (entry: SetsEntry) => {
      const key = `${entry.sessionId ?? ""}\u0000${entry.filePath}`;
      if (keys.has(key) || entries.length >= MAX_WATCHED_FILES) return;
      keys.add(key);
      entries.push(entry);
    };
    for (const target of targets.values()) push({ filePath: target.filePath, sessionId: target.sourceSessionId ?? null });
    if (leading) {
      for (const set of announced.values()) {
        for (const entry of set) push(entry);
      }
    }
    return entries;
  };
  const buildUrl = (): string => {
    const params = new URLSearchParams({ type: "watch-all", paths: JSON.stringify(unionEntries()) });
    return `/api/files/watch-all?${params.toString()}`;
  };
  const post = (message: SetsMessage) => {
    handle?.post(message);
  };
  const postSets = (round?: number) => {
    // The current set is announced as it is, empty included: a follower that
    // releases its last watched file must shrink the leader's union, and the
    // answer to a round is a fact about this tab, not a favor.
    post({
      kind: SETS_KIND,
      t: "sets",
      tabId,
      ...(round !== undefined ? { round } : {}),
      entries: serializeTargets(),
    });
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
        // Preserve the full watcher signature as well as the save-version stamp.
        // The latter is based on mtime+size and can collide for a same-size rewrite
        // within one millisecond; ctime/inode still identify that disk replacement.
        ...(frame.mtimeMs !== undefined ? { mtimeMs: frame.mtimeMs } : {}),
        ...(frame.ctimeMs !== undefined ? { ctimeMs: frame.ctimeMs } : {}),
        ...(frame.ino !== undefined ? { ino: frame.ino } : {}),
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
      // Let the leader shrink the union before the channel goes: the tab watches
      // nothing now, and its files must leave the URL.
      postSets();
      const previous = stopShared;
      stopShared = null;
      handle = null;
      liveUrl = null;
      previous?.();
      return;
    }
    const url = buildUrl();
    if (url === liveUrl) return;
    if (leading && handle) {
      // The leader owns the lock: reopen the stream at the new URL without
      // releasing it. Releasing hands leadership to whichever follower queued
      // first, and the watched sets then churn through leadership swaps (the
      // union is rebuilt, lost, rebuilt again); a reopen keeps the one
      // connection, the lock, and this tab's announced sets and rounds.
      liveUrl = url;
      handle.reconnect(url);
      return;
    }
    const previous = stopShared;
    liveUrl = url;
    // A follower's request only queues for the lock: retiring the old queued
    // request and registering the new one run in the same tick, so this tab's
    // place in the queue moves without a gap a third tab could slip into.
    const next = openStream({
      url,
      name: FILE_WATCH_STREAM_NAME,
      onEvent: (event) => dispatch(event as FileWatchFrame),
      onError: () => notifyEverywhere((handlers) => handlers.onDisconnect?.()),
      onChannelMessage: handleProtocol,
      onLeadership: noteLeadership,
    });
    handle = next;
    stopShared = () => next.stop();
    previous?.();
    // A follower's watched set travels on the channel, not in a URL it will
    // never open: the leader folds it into the union.
    if (!leading) postSets();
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
  const clearRoundTimers = () => {
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  };
  /**
   * The leader's liveness round: ask every tab for its watched set. A `sets`
   * answer marked with this round marks its tab present; at the settle, a tab
   * that stayed silent is gone and its files leave the union.
   */
  const startRound = () => {
    roundId += 1;
    answered.clear();
    post({ kind: SETS_KIND, t: "query", tabId, round: roundId });
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = null;
      if (!leading) return;
      let changed = false;
      for (const id of [...announced.keys()]) {
        if (!answered.has(id)) {
          announced.delete(id);
          changed = true;
        }
      }
      if (changed) open();
    }, settleMs);
  };
  const handleProtocol = (data: unknown): boolean => {
    const message = asSetsMessage(data);
    if (!message) return false;
    if (message.tabId === tabId) return true;
    if (message.t === "query") {
      // The leader asks what this tab watches: answer for its round.
      postSets(typeof message.round === "number" ? message.round : undefined);
      return true;
    }
    if (message.t === "gone") {
      if (leading && announced.delete(message.tabId)) open();
      return true;
    }
    // "sets": the answer marks its tab present in the leader's round, and the
    // leader folds the set into the union (a follower has no stream to feed).
    if (typeof message.round === "number" && message.round === roundId) answered.add(message.tabId);
    if (leading) {
      const entries = sanitizeEntries(message.entries);
      const previous = announced.get(message.tabId);
      const same = previous !== undefined
        && previous.length === entries.length
        && previous.every((entry, index) => entry.filePath === entries[index]!.filePath
          && entry.sessionId === entries[index]!.sessionId);
      if (!same) {
        announced.set(message.tabId, entries);
        refresh(false);
      }
    }
    return true;
  };
  const noteLeadership = (next: boolean) => {
    if (next) {
      leading = true;
      // The sets of a previous leadership are not a fact about the tabs that live
      // now: rebuild the union from the answers of a fresh round.
      announced.clear();
      answered.clear();
      startRound();
      if (roundMs > 0) {
        heartbeat = setInterval(startRound, roundMs);
        // The heartbeat is a browser affordance; a Node test process must not be
        // held open by a leader that leads nobody. `unref` exists only on Node.
        (heartbeat as unknown as { unref?: () => void }).unref?.();
      }
      // The granted connection was requested at this tab's own URL; as the leader
      // the union is this tab's set plus the announced sets, so reconcile now -
      // the answers of the round reopen the stream (on the lock) as they fold in.
      open();
      return;
    }
    leading = false;
    clearRoundTimers();
    announced.clear();
    answered.clear();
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
      // Say goodbye while the channel still lives, so the leader drops this tab's
      // files from the union now, not at the next round.
      post({ kind: SETS_KIND, t: "gone", tabId });
      subscribers.clear();
      targets.clear();
      signatures.clear();
      clearRoundTimers();
      const previous = stopShared;
      stopShared = null;
      handle = null;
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

