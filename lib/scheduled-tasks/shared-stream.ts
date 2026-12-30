/**
 * One server-sent event stream for every tab of a browser.
 *
 * A browser allows only about six open connections to one host over HTTP/1.1, and a
 * tab here already holds several long-lived ones (running sessions, the open session,
 * file watchers). One more per tab would leave a few tabs unable to load anything. So
 * the tabs elect a leader through the Web Locks API: only it opens the stream, and it
 * passes each event on to the others over a BroadcastChannel. When the leader goes
 * away its lock is released and the next tab in line takes over.
 *
 * Without Web Locks or BroadcastChannel every tab opens its own stream.
 */

interface SourceLike {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  /** Only for a stream that names its events (the Git watcher's); see `eventNames`. */
  addEventListener?(name: string, listener: (event: { data: string }) => void): void;
  readonly readyState: number;
  close(): void;
}

interface ChannelLike {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage(message: unknown): void;
  close(): void;
}

interface LockManagerLike {
  request(
    name: string,
    options: { signal?: AbortSignal },
    callback: () => Promise<void>,
  ): Promise<unknown>;
}

export interface SharedStreamEnv {
  locks?: LockManagerLike;
  createChannel?: (name: string) => ChannelLike;
  createSource: (url: string) => SourceLike;
  /** EventSource.CLOSED */
  closedState?: number;
  retryMs?: number;
  /** A CONNECTING source with no new error for this long is considered stuck. */
  staleConnectingMs?: number;
}

export interface SharedStreamOptions<T> {
  url: string;
  /** Names both the lock and the channel. */
  name: string;
  onEvent: (event: T) => void;
  /** The stream (re)connected, so anything missed meanwhile should be reloaded. Leader only. */
  onOpen?: () => void;
  /**
   * The stream reported an error, so a viewer may show a disconnected state. Leader only:
   * a follower hears nothing until the leader reconnects and forwards what it missed.
   */
  onError?: (event: unknown) => void;
  /** Event names to listen for, instead of the unnamed `message` events.
   *
   * A stream that names its events (`event: gitStateChanged`) reaches an `EventSource`
   * through `addEventListener`, not through `onmessage`, so a shared stream that wants
   * one has to say which names it listens for. Each frame is forwarded to the other tabs
   * on the channel exactly as an unnamed one is. */
  eventNames?: readonly string[];
  env?: SharedStreamEnv;
  /**
   * A message a peer tab posted on the shared BroadcastChannel, offered before
   * frame delivery: return true to consume it (a tab-to-tab protocol message) so
   * it never reaches `onEvent` as if it were a stream frame.
   */
  onChannelMessage?: (data: unknown) => boolean;
  /**
   * This tab's leadership changed: true when it takes the lock and owns the
   * connection, false when it releases it. A stream whose URL must cover every
   * tab's needs (the file watcher's) learns here when it owns the connection.
   */
  onLeadership?: (leading: boolean) => void;
}

function browserEnv(): SharedStreamEnv | null {
  if (typeof EventSource === "undefined") return null;
  return {
    locks: typeof navigator !== "undefined" ? (navigator as { locks?: LockManagerLike }).locks : undefined,
    createChannel: typeof BroadcastChannel !== "undefined"
      ? (name) => new BroadcastChannel(name) as unknown as ChannelLike
      : undefined,
    createSource: (url) => new EventSource(url) as unknown as SourceLike,
    closedState: EventSource.CLOSED,
  };
}

/** What the viewer of a shared stream can do with it. */
export interface SharedStreamHandle {
  /** Stop receiving, and release leadership if this tab holds it. */
  stop(): void;
  /**
   * Open the stream again. A browser's `EventSource` can sit in `CONNECTING` forever after
   * the local server restarts, so a page that learns the server came back (it becomes
   * visible, the network comes back) asks for a new connection. A tab that does not lead
   * asks for nothing: its leader owns the connection and reconnects on its own.
   * A URL reopens the leader's lock-held connection at new coordinates (the file
   * watcher's watched set moved); the lock is never released, so leadership never churns.
   */
  reconnect(url?: string): void;
  /** Reopen only when the browser has permanently closed this source. */
  reconnectIfUnhealthy(): void;
  /**
   * Send a message to the other tabs of this browser over the shared channel
   * (the leader forwards stream frames the same way). The no-BroadcastChannel
   * fallback has no peers: a no-op.
   */
  post(message: unknown): void;
}

/** Start receiving events; the returned function stops, and releases leadership if held. */
export function openSharedEventStream<T>(options: SharedStreamOptions<T>): () => void {
  return openSharedEventStreamHandle(options).stop;
}

/** The same, with the handle a viewer needs to force a fresh connection. */
export function openSharedEventStreamHandle<T>(options: SharedStreamOptions<T>): SharedStreamHandle {
  const env = options.env ?? browserEnv();
  if (!env) return { stop: () => undefined, reconnect: () => undefined, reconnectIfUnhealthy: () => undefined, post: () => undefined };
  const retryMs = env.retryMs ?? 3000;

  let closed = false;
  let source: SourceLike | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let lastErrorAt = 0;
  let activeUrl = options.url;
  let channel: ChannelLike | null = null;

  const openSource = (sourceUrl: string = activeUrl) => {
    if (closed) return;
    activeUrl = sourceUrl;
    const stream = env.createSource(sourceUrl);
    source = stream;
    lastErrorAt = 0;
    stream.onopen = () => {
      if (closed || source !== stream) return;
      lastErrorAt = 0;
      options.onOpen?.();
    };
    const deliver = (message: { data: string }) => {
      if (closed || source !== stream) return;
      let event: T;
      try { event = JSON.parse(message.data) as T; } catch { return; /* a malformed frame */ }
      options.onEvent(event);
      channel?.postMessage(event);
    };
    if (options.eventNames?.length) {
      for (const name of options.eventNames) stream.addEventListener?.(name, deliver);
    } else {
      stream.onmessage = deliver;
    }
    stream.onerror = (event) => {
      if (closed || source !== stream) return;
      // A hiccup is a hiccup for the viewer of this stream: the browser reconnects, and
      // the onOpen that follows tells the page to reload what it missed.
      if (!closed) {
        lastErrorAt = Date.now();
        options.onError?.(event);
      }
      // EventSource retries by itself unless the browser gave up on it for good.
      if (stream.readyState !== (env.closedState ?? 2) || closed) return;
      stream.close();
      source = null;
      retryTimer ??= setTimeout(() => { retryTimer = null; openSource(activeUrl); }, retryMs);
    };
  };

  const closeSource = () => {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    source?.close();
    source = null;
  };

  if (!env.locks || !env.createChannel) {
    openSource();
    // No locks: this tab owns its stream, and so it is the one to reopen it. It is
    // always the leader, and it has no peers to run a protocol with.
    options.onLeadership?.(true);
    return {
      stop: () => {
        if (closed) return;
        closed = true;
        closeSource();
        options.onLeadership?.(false);
      },
      reconnect: (url?: string) => { if (!closed) { closeSource(); openSource(url ?? activeUrl); } },
      reconnectIfUnhealthy: () => {
        const staleConnecting = source?.readyState === 0 && lastErrorAt > 0
          && Date.now() - lastErrorAt >= (env.staleConnectingMs ?? 30_000);
        if (closed || retryTimer || !source
          || (source.readyState !== (env.closedState ?? 2) && !staleConnecting)) return;
        closeSource();
        openSource();
      },
      post: () => undefined,
    };
  }

  channel = env.createChannel(options.name);
  let leading = false;
  channel.onmessage = (message) => {
    if (closed) return;
    // A protocol message from a peer tab is consumed here, before it can be
    // mistaken for a stream frame; a frame the leader forwarded goes on to the
    // viewer exactly as before.
    if (options.onChannelMessage?.(message.data) === true) return;
    options.onEvent(message.data as T);
  };
  const abort = new AbortController();
  let releaseLeadership: (() => void) | null = null;

  // Queued behind whichever tab leads now; granted when that tab closes or stops.
  env.locks
    .request(options.name, { signal: abort.signal }, () => new Promise<void>((resolve) => {
      if (closed) { resolve(); return; }
      releaseLeadership = resolve;
      leading = true;
      openSource();
      options.onLeadership?.(true);
    }))
    .catch(() => undefined); // an AbortError when we stopped while still waiting

  return {
    stop: () => {
      closed = true;
      abort.abort();
      closeSource();
      if (leading) {
        leading = false;
        // Say so before releasing, while the channel still lives: a stream that
        // coordinates tabs (the file watcher) posts its goodbye on the channel.
        options.onLeadership?.(false);
      }
      releaseLeadership?.();
      channel?.close();
      channel = null;
    },
    reconnect: (url?: string) => {
      // Only the leader has a connection to reopen; a follower's frames come from the
      // leader over the channel, and the leader reconnects on its own.
      if (closed || !releaseLeadership) return;
      closeSource();
      openSource(url ?? activeUrl);
    },
    reconnectIfUnhealthy: () => {
      const staleConnecting = source?.readyState === 0 && lastErrorAt > 0
        && Date.now() - lastErrorAt >= (env.staleConnectingMs ?? 30_000);
      if (closed || retryTimer || !releaseLeadership || !source
        || (source.readyState !== (env.closedState ?? 2) && !staleConnecting)) return;
      closeSource();
      openSource(activeUrl);
    },
    post: (message: unknown) => {
      if (!closed && channel) channel.postMessage(message);
    },
  };
}
