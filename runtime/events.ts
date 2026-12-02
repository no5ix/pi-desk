// The runtime's event sequence: one monotonic number per event, and a bounded replay window.
//
// A disconnect is normal here: Next restarts, a phone backgrounds a tab, a browser tab closes.
// The runs keep going (the runtime owns them), and the events they produce must not be lost,
// because the page rebuilds its state from them. So every event the runtime emits carries a
// sequence number that is monotonic for the runtime's whole life - across every session, which
// is what makes one ordered replay possible - and the last `RUNTIME_REPLAY_MAX_EVENTS` events
// (within `RUNTIME_REPLAY_MAX_BYTES`) stay in memory for a client that asks `?since=`.
//
// The window is bounded on purpose, and a client that asks for a sequence the window no longer
// holds is told so with a `replay_gap` frame rather than being fed a partial stream: the page
// then re-snapshots the session, which is the honest repair. The two mechanisms together mean
// events are either delivered in order, or the gap is named.

import {
  RUNTIME_REPLAY_MAX_BYTES,
  RUNTIME_REPLAY_MAX_EVENTS,
  type RuntimeEventFrame,
  type RuntimeEventType,
} from "../lib/runtime-protocol.ts";

export interface ReplayWindow {
  oldestSeq: number;
  newestSeq: number;
  events: number;
  bytes: number;
}

export type EventListener = (frame: RuntimeEventFrame) => void;

/** Who is listening, narrowed to the sessions it wants. */
export interface SubscribeOptions {
  sessionIds?: string[];
}

export class RuntimeEventLog {
  // Declared as fields, not constructor parameter properties: `node --experimental-strip-types`
  // refuses parameter properties, and a test of this file must be able to load it the way the web
  // process loads the protocol - with no build step. The runtime itself runs on
  // `--experimental-transform-types`, which handles both.
  private readonly runtimeId: string;
  private readonly maxEvents: number;
  private readonly maxBytes: number;
  private seq = 0;
  private frames: RuntimeEventFrame[] = [];
  private bytes = 0;
  private evicted = 0;
  private listeners = new Map<EventListener, SubscribeOptions | null>();
  private published = 0;
  private dropped = 0;

  constructor(runtimeId: string, maxEvents = RUNTIME_REPLAY_MAX_EVENTS, maxBytes = RUNTIME_REPLAY_MAX_BYTES) {
    this.runtimeId = runtimeId;
    this.maxEvents = maxEvents;
    this.maxBytes = maxBytes;
  }

  get sequence(): number {
    return this.seq;
  }

  /** The oldest event the window can still replay, or the current sequence when the window is empty. */
  get oldestSeq(): number {
    return this.frames[0]?.seq ?? this.seq;
  }

  /**
   * Whether a client asking from `since` can be caught up from the window. The answer goes out as a
   * `replay_gap` frame, and the web process treats it as an order to re-snapshot: a page must never
   * be handed a timeline with holes in it and no notice of the holes.
   */
  hasGap(since: number): boolean {
    return since + 1 < this.oldestSeq;
  }

  get counters(): { published: number; dropped: number } {
    return { published: this.published, dropped: this.dropped };
  }

  /**
   * Append an event and hand it to the live subscribers. The frame is stored before listeners
   * run, so a listener that reads the log sees its own event: an event published while a stream
   * is being opened cannot slip between the snapshot and the subscription.
   */
  publish(sessionId: string, type: RuntimeEventType, payload: unknown): RuntimeEventFrame {
    this.seq += 1;
    const frame: RuntimeEventFrame = {
      seq: this.seq,
      runtimeId: this.runtimeId,
      sessionId,
      type,
      at: Date.now(),
      payload,
    };
    this.frames.push(frame);
    this.bytes += estimateFrameBytes(frame);
    this.published += 1;
    this.trim();
    for (const [listener, options] of this.listeners) {
      // A session-scoped subscriber receives the app-wide frames too: the running set,
      // background-task counts and the shutdown notice are published under "*", and a per-session
      // stream that silently never sees them is a client with frozen spinners and no notice that
      // the runtime ended. The replay path already prepends the `"*"` replay_gap to per-session
      // answers; the live path must agree with it.
      if (options?.sessionIds && options.sessionIds.length > 0
        && sessionId !== "*"
        && !options.sessionIds.includes(sessionId)) continue;
      try {
        listener(frame);
      } catch {
        // A stream whose socket just died is a listener that throws. It is released by its own
        // teardown; a listener must never stop an agent's event.
      }
    }
    return frame;
  }

  /**
   * Subscribe to live events. `sessionIds` narrows the feed; an empty list means every session.
   * Returns the release function; calling it twice is fine.
   */
  subscribe(listener: EventListener, options?: SubscribeOptions): () => void {
    const key = options?.sessionIds?.length
      ? ((frame: RuntimeEventFrame) => listener(frame)) as EventListener
      : listener;
    // The listener is the map key, so the same function cannot subscribe twice with different
    // filters: each open stream gets its own closure.
    this.listeners.set(key, options?.sessionIds?.length ? { sessionIds: [...options.sessionIds] } : null);
    return () => { this.listeners.delete(key); };
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  get window(): ReplayWindow {
    if (this.frames.length === 0) return { oldestSeq: this.seq, newestSeq: this.seq, events: 0, bytes: 0 };
    return {
      oldestSeq: this.frames[0].seq,
      newestSeq: this.frames[this.frames.length - 1].seq,
      events: this.frames.length,
      bytes: this.bytes,
    };
  }

  /**
   * The frames after `since`, oldest first, plus a `replay_gap` frame when the window no longer
   * reaches `since`. The caller sends the gap first and then the frames: a client that asked for
   * more than is kept is told exactly what it missed and how far back it can still be caught up.
   */
  /**
   * Replay the frames after `since`, and say honestly when the window cannot answer.
   *
   * A gap is reported as a `replay_gap` frame at the front of the answer, because that is the
   * contract the web client reads: it closes the affected browser streams and re-snapshots the
   * session, rather than rendering a partial timeline as a conversation. The frame is emitted only
   * when this log **dropped** the frames being asked for: a runtime that has published nothing has
   * no history to be missing, and calling that a gap makes every fresh runtime look broken.
   */
  replay(since: number, sessionIds: string[] = []): RuntimeEventFrame[] {
    const matches = (frame: RuntimeEventFrame) => sessionIds.length === 0 || sessionIds.includes(frame.sessionId);
    const frames = this.frames.filter((frame) => frame.seq > since && matches(frame));
    const oldest = this.frames[0]?.seq ?? null;
    if (this.evicted > 0 && oldest !== null && since + 1 < oldest) {
      const gap: RuntimeEventFrame = {
        seq: oldest - 1,
        runtimeId: this.runtimeId,
        sessionId: "*",
        type: "replay_gap",
        at: Date.now(),
        payload: { from: since + 1, to: oldest - 1, oldestSeq: oldest, newestSeq: this.seq, evicted: this.evicted },
      };
      return [gap, ...frames];
    }
    return frames;
  }

  private trim(): void {
    let removed = 0;
    while (this.frames.length > this.maxEvents || (this.bytes > this.maxBytes && this.frames.length > 1)) {
      const dropped = this.frames.shift();
      if (dropped) this.evicted += 1;
      if (!dropped) break;
      this.bytes -= estimateFrameBytes(dropped);
      removed += 1;
    }
    if (removed > 0) this.dropped += removed;
  }

  /**
   * Drop every retained frame (a test seam and the shutdown path).
   *
   * `evicted` deliberately survives: it is the fact that this log *lost* events, and a replay
   * that starts below the sequence they left must still be told the honest gap. A test that
   * wants "a log with no history" constructs a new one.
   */
  clear(): void {
    this.frames = [];
    this.bytes = 0;
  }
}

/**
 * A cheap byte measure, not a serialization: the replay window is a memory budget, and the
 * point is to stop a 24 MB tool result from keeping 4000 events alive.
 *
 * It runs on the publish hot path for every event of every session, so it must not allocate
 * the thing it measures: `JSON.stringify(payload)` built a full second copy of every forwarded
 * message - tens of MB per large tool result, on the single event loop that is also running
 * every agent. This walks the payload with a node budget and sums string lengths, which is
 * exact for the fields that carry bytes (message content, thinking, tool output) and bounded
 * for everything else.
 */
function estimateFrameBytes(frame: RuntimeEventFrame): number {
  const payload = frame.payload;
  if (typeof payload === "string") return payload.length + 64;
  if (payload && typeof payload === "object") {
    return 64 + measureJsonBytes(payload as Record<string, unknown>);
  }
  return 64;
}

const MEASURE_NODE_BUDGET = 20_000;
const MEASURE_BYTE_CAP = 1 << 24;

function measureJsonBytes(root: object): number {
  let bytes = 0;
  let nodes = 0;
  const stack: unknown[] = [root];
  while (stack.length > 0 && nodes < MEASURE_NODE_BUDGET && bytes < MEASURE_BYTE_CAP) {
    const value = stack.pop();
    nodes += 1;
    if (typeof value === "string") {
      bytes += value.length;
    } else if (typeof value === "number" || typeof value === "boolean") {
      bytes += 8;
    } else if (Array.isArray(value)) {
      for (const item of value) stack.push(item);
    } else if (value && typeof value === "object") {
      for (const key in value) {
        bytes += key.length + 2;
        stack.push((value as Record<string, unknown>)[key]);
      }
    }
  }
  return Math.min(bytes, MEASURE_BYTE_CAP);
}
