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
//
// Two responsibilities are kept separate here, and conflating them is what made the window
// unbounded in practice:
//
//   * **Delivering** an event to the subscribers that are connected right now. Never bounded: a
//     connected page gets every event, at any size, in order.
//   * **Retaining** an event for the clients that reconnect later. Bounded three ways - the count,
//     the byte budget, and a per-event ceiling (`RUNTIME_REPLAY_MAX_FRAME_BYTES`). A single event
//     over the ceiling is delivered and then dropped from retention, because one 40 MB tool result
//     is not allowed to be the reason 4 000 pages of history are gone, and a window that cannot
//     hold it must say so rather than hold it.
//
// Trimming is strict: when the count or the byte budget is exceeded, frames go from the front until
// both are satisfied, **including the last one**. The old `frames.length > 1` guard left one frame
// free to exceed the whole byte budget, and the 16 MiB measure ceiling made a large frame look
// smaller than it was, so "24 MiB of replay" was a nominal number, not a retained one.

import {
  RUNTIME_REPLAY_MAX_BYTES,
  RUNTIME_REPLAY_MAX_EVENTS,
  RUNTIME_REPLAY_MAX_FRAME_BYTES,
  type RuntimeEventFrame,
  type RuntimeEventType,
} from "../lib/runtime-protocol.ts";
import { estimateEntryBytes, stringBytes } from "../lib/byte-estimate.ts";

export interface ReplayWindow {
  oldestSeq: number;
  newestSeq: number;
  events: number;
  bytes: number;
  /** Events this log delivered but cannot replay, because one event was over the per-event ceiling. */
  unretained: number;
  /** Estimated bytes of those unretained events: what the ceiling kept out of the process. */
  unretainedBytes: number;
  /** The newest sequence that was not retained, or 0 when every event was. */
  lastUnretainedSeq: number;
}

export type EventListener = (frame: RuntimeEventFrame) => void;

/** Who is listening, narrowed to the sessions it wants. */
export interface SubscribeOptions {
  sessionIds?: string[];
}

export class RuntimeEventLog {
  // Declared as fields, not constructor parameter properties: the runtime runs on Node's stable,
  // warning-free type stripping (no `--experimental-transform-types`), which - like the test command
  // `node --experimental-strip-types` - refuses parameter properties. A test of this file loads it
  // the way the runtime loads it, with no build step, so this class must stay strip-only compatible.
  private readonly runtimeId: string;
  private readonly maxEvents: number;
  private readonly maxBytes: number;
  private readonly maxFrameBytes: number;
  private seq = 0;
  private frames: RuntimeEventFrame[] = [];
  /**
   * The byte estimate of each retained frame, index-parallel to `frames`.
   *
   * It is stored because trimming runs on every publish: re-measuring the frame being dropped is a
   * full walk of a 12 MB payload on the event loop that is also running every agent, once per
   * publish, for as long as the window is full.
   */
  private frameBytes: number[] = [];
  private bytes = 0;
  private evicted = 0;
  private unretained = 0;
  private unretainedBytes = 0;
  private lastUnretainedSeq = 0;
  private listeners = new Map<EventListener, SubscribeOptions | null>();
  private published = 0;
  private dropped = 0;

  constructor(
    runtimeId: string,
    maxEvents = RUNTIME_REPLAY_MAX_EVENTS,
    maxBytes = RUNTIME_REPLAY_MAX_BYTES,
    maxFrameBytes = RUNTIME_REPLAY_MAX_FRAME_BYTES,
  ) {
    this.runtimeId = runtimeId;
    this.maxEvents = maxEvents;
    this.maxBytes = maxBytes;
    // A per-event ceiling above the whole budget enforces nothing, so it is clamped into the budget:
    // a single retained frame can never be the frame that puts the window over its own limit.
    // A ceiling of 0 (or a negative one) means **no per-event ceiling** - the documented "0 removes
    // it" - and resolves to the window's own budget, not to "retain nothing". Read literally as a
    // size, 0 refuses every frame and the window is always empty: every reconnect is a gap.
    this.maxFrameBytes = maxFrameBytes > 0 ? Math.min(maxFrameBytes, maxBytes) : maxBytes;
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
   *
   * Two ways to have a hole: the front of the window moved past `since` (the byte and count budgets
   * evicted it), or an event inside `(since, newest]` was never retained at all (the per-event
   * ceiling rejected it). The second is the one a count-only design misses: a client sitting exactly
   * behind an oversized event is told "you are current" and never learns the event existed.
   */
  hasGap(since: number): boolean {
    return since + 1 < this.oldestSeq
      || (this.lastUnretainedSeq > 0 && since < this.lastUnretainedSeq);
  }

  get counters(): {
    published: number;
    dropped: number;
    unretained: number;
    unretainedBytes: number;
    retained: number;
    retainedBytes: number;
  } {
    return {
      published: this.published,
      dropped: this.dropped,
      unretained: this.unretained,
      unretainedBytes: this.unretainedBytes,
      retained: this.frames.length,
      retainedBytes: this.bytes,
    };
  }

  /**
   * Append an event and hand it to the live subscribers. The frame is stored before listeners
   * run, so a listener that reads the log sees its own event: an event published while a stream
   * is being opened cannot slip between the snapshot and the subscription.
   *
   * An event over the per-event ceiling is the one exception: it is not stored, so a listener that
   * reads the log during that callback will not find it. It is still delivered - a connected page
   * is not the client the retention bound is protecting - and its sequence is accounted for in the
   * gap the next reconnect is told about.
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
    this.published += 1;
    const size = estimateFrameBytes(frame);
    if (size <= this.maxFrameBytes) {
      this.frames.push(frame);
      this.frameBytes.push(size);
      this.bytes += size;
    } else {
      // Delivered, not retained. `evicted` grows because the fact this log must admit to a
      // reconnecting client is "events are missing from me", whatever took them.
      this.unretained += 1;
      this.unretainedBytes += size;
      this.lastUnretainedSeq = this.seq;
      this.evicted += 1;
    }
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
    return {
      oldestSeq: this.frames[0]?.seq ?? this.seq,
      newestSeq: this.seq,
      events: this.frames.length,
      bytes: this.bytes,
      unretained: this.unretained,
      unretainedBytes: this.unretainedBytes,
      lastUnretainedSeq: this.lastUnretainedSeq,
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
   * when this log **lost** frames the client is asking for: a runtime that has published nothing
   * has no history to be missing, and calling that a gap makes every fresh runtime look broken.
   *
   * "Lost" covers both ways: trimmed out of the window, and rejected from the window by the
   * per-event ceiling. The client's repair is the same for both (re-snapshot the session), and
   * silently answering "nothing happened after your cursor" is the failure mode - the page sits at
   * an old sequence, its spinner frozen, believing it is current.
   */
  replay(since: number, sessionIds: string[] = []): RuntimeEventFrame[] {
    const matches = (frame: RuntimeEventFrame) => sessionIds.length === 0 || sessionIds.includes(frame.sessionId);
    const frames = this.frames.filter((frame) => frame.seq > since && matches(frame));
    const oldest = this.frames[0]?.seq ?? null;
    const trimmedGap = this.evicted > 0 && oldest !== null && since + 1 < oldest;
    const ceilingGap = this.lastUnretainedSeq > 0 && since < this.lastUnretainedSeq;
    if (trimmedGap || ceilingGap) {
      const missingTo = Math.min(
        this.seq,
        Math.max(oldest !== null ? oldest - 1 : 0, this.lastUnretainedSeq),
      );
      const gap: RuntimeEventFrame = {
        seq: Math.max(0, Math.min(missingTo, oldest !== null ? oldest - 1 : this.seq)),
        runtimeId: this.runtimeId,
        sessionId: "*",
        type: "replay_gap",
        at: Date.now(),
        payload: {
          from: since + 1,
          to: missingTo,
          oldestSeq: oldest ?? this.seq,
          newestSeq: this.seq,
          evicted: this.evicted,
          unretained: this.unretained,
        },
      };
      return [gap, ...frames];
    }
    return frames;
  }

  /**
   * Enforce the count and the byte budget, front-first, all the way down.
   *
   * The loop is allowed to empty the window. It cannot go past that, and it does not need a
   * one-frame exception: the per-event ceiling is clamped to the byte budget, so a single retained
   * frame is always inside the budget and the loop stops with it.
   */
  private trim(): void {
    let removed = 0;
    while (this.frames.length > this.maxEvents || this.bytes > this.maxBytes) {
      const dropped = this.frames.shift();
      const size = this.frameBytes.shift();
      if (dropped === undefined) break;
      this.evicted += 1;
      this.bytes -= size ?? 0;
      removed += 1;
    }
    if (this.frames.length === 0) this.bytes = 0;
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
    this.frameBytes = [];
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
 * for everything else. The estimate is UTF-8-aware, so a CJK transcript is not counted at a
 * third of what it costs, and V8-aware, so a two-byte string is counted at two bytes per char.
 */
export function estimateFrameBytes(frame: RuntimeEventFrame): number {
  const payload = frame.payload;
  if (typeof payload === "string") return stringBytes(payload) + 64;
  if (payload && typeof payload === "object") {
    return estimateEntryBytes(payload as Record<string, unknown>);
  }
  return 64;
}
