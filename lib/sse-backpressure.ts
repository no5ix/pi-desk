/**
 * Backpressure for the app's SSE routes.
 *
 * A ReadableStream queue is unbounded: `highWaterMark` only makes
 * `desiredSize` go negative, it never stops `enqueue`. So a stream that
 * publishes without looking at `desiredSize` keeps every encoded frame of a
 * client that stopped reading — a phone with its screen off, a backgrounded
 * tab, a flaky link — and each frame is its own `ArrayBuffer`, allocated by
 * `encoder.encode(...)` per subscriber.
 *
 * Measured in the field: a dev server ran ~10 h and died of `SIGABRT` with
 * 4,069,908 live `JSArrayBufferData` nodes (5.9 GB, average 1.4 KB) and
 * **zero agent event streams**, i.e. with the guarded stream not in play. The
 * guarded one (`lib/agent-event-stream.ts`, issue #923) measures its backlog in
 * bytes and closes at a limit; the routes that grew this backlog had no
 * strategy at all, so the app's own meter reported `streams.queued: 0 bytes`
 * while it grew and the pressure valve had nothing to release.
 *
 * The rule, in the words of that file: above the high-water mark drop the
 * frames a later frame repeats; above the backlog limit end the stream, so the
 * client reconnects and re-snapshots.
 */

/** Queued bytes at which rebuildable frames start being dropped. */
export const SSE_HIGH_WATER_MARK_BYTES = 512 * 1024;
/** Queued bytes at which the stream is ended rather than queued further. */
export const DEFAULT_SSE_BACKLOG_LIMIT_BYTES = 16 * 1024 * 1024;
const BACKPRESSURE_LOG_INTERVAL_MS = 60_000;

const lastLogAt = new Map<string, number>();

/** The same switch the agent event stream reads, so one setting covers every stream. */
export function resolveSseBacklogLimitBytes(): number {
  const raw = Number(process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES);
  return Number.isFinite(raw) && raw >= 64 * 1024 ? raw : DEFAULT_SSE_BACKLOG_LIMIT_BYTES;
}

function logBackpressure(label: string, queuedBytes: number, limitBytes: number, dropped: number, closing: boolean): void {
  const now = Date.now();
  const last = lastLogAt.get(label) ?? 0;
  if (now - last < BACKPRESSURE_LOG_INTERVAL_MS) return;
  lastLogAt.set(label, now);
  const queued = `${Math.round(queuedBytes / 1024)} KB`;
  console.warn(closing
    ? `[pi-web] SSE stream ${label} closed: client backlog ${queued} exceeds ${Math.round(limitBytes / 1024)} KB; it reconnects and re-snapshots.`
    : `[pi-web] SSE stream ${label} is behind (${queued} queued): dropping rebuildable frames (${dropped} so far).`);
}

/**
 * The queuing strategy that makes `controller.desiredSize` mean **bytes**.
 * Without it a stream's `desiredSize` is a frame count off a default of 1, and
 * the byte arithmetic below is meaningless — which is how a 16 MB limit became
 * a 16-million-frame limit.
 */
export function sseQueuingStrategy(highWaterMarkBytes: number = SSE_HIGH_WATER_MARK_BYTES): {
  highWaterMark: number;
  size: (chunk: Uint8Array) => number;
} {
  return {
    highWaterMark: highWaterMarkBytes,
    size: (chunk: Uint8Array) => chunk.byteLength,
  };
}

export interface SseWriterOptions {
  /** Names the stream in the log ("app-events", "file-watch", …). */
  label: string;
  /**
   * Release the stream's publishers. Runs once: when the backlog ends the
   * stream, and when the controller refuses a frame (the client is gone).
   */
  onClose: (reason: "backlog" | "closed") => void;
  highWaterMarkBytes?: number;
  backlogLimitBytes?: number;
}

export interface SseWriter {
  /** One `data:` frame. Returns false when the frame was dropped or the stream ended. */
  sendJson(data: unknown, options?: { droppable?: boolean }): boolean;
  /** Raw SSE text (a named event, a comment heartbeat). */
  send(text: string, options?: { droppable?: boolean }): boolean;
  /** Queued bytes awaiting this connection — the unit the memory meter counts. */
  queuedBytes(): number;
  droppedEvents(): number;
  isClosed(): boolean;
}

/**
 * A writer that enqueues only while the connection can take it. Pair it with
 * `sseQueuingStrategy` on the stream, or the byte arithmetic is a frame count.
 */
export function createSseWriter(
  controller: ReadableStreamDefaultController<Uint8Array>,
  options: SseWriterOptions,
): SseWriter {
  const encoder = new TextEncoder();
  const label = options.label;
  const highWaterMark = options.highWaterMarkBytes ?? SSE_HIGH_WATER_MARK_BYTES;
  const backlogLimit = options.backlogLimitBytes ?? resolveSseBacklogLimitBytes();
  let dropped = 0;
  let closed = false;

  const finish = (reason: "backlog" | "closed", error?: Error) => {
    if (closed) return;
    closed = true;
    if (error) {
      // `error`, not `close`: a graceful close is swallowed by the response
      // pipeline, which leaves the socket established and the process drain
      // waiting for a client that stopped reading (the zombie stream, #923).
      try {
        controller.error(error);
      } catch {
        // The controller is already closed.
      }
    }
    options.onClose(reason);
  };

  const send = (text: string, sendOptions?: { droppable?: boolean }): boolean => {
    if (closed) return false;
    const desiredSize = controller.desiredSize;
    if (desiredSize === null) {
      finish("closed");
      return false;
    }
    const queuedBytes = highWaterMark - desiredSize;
    if (sendOptions?.droppable && queuedBytes > highWaterMark) {
      dropped += 1;
      logBackpressure(label, queuedBytes, backlogLimit, dropped, false);
      return false;
    }
    if (queuedBytes > backlogLimit) {
      logBackpressure(label, queuedBytes, backlogLimit, dropped, true);
      finish("backlog", new Error(`pi-web SSE stream closed: client backlog exceeded ${Math.round(backlogLimit / 1024)} KB`));
      return false;
    }
    try {
      controller.enqueue(encoder.encode(text));
      return true;
    } catch {
      finish("closed");
      return false;
    }
  };

  return {
    send,
    sendJson: (data, sendOptions) => send(`data: ${JSON.stringify(data)}\n\n`, sendOptions),
    queuedBytes: () => Math.max(0, highWaterMark - (controller.desiredSize ?? highWaterMark)),
    droppedEvents: () => dropped,
    isClosed: () => closed,
  };
}
