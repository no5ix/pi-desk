import { pageStreamLabel, registerPageStream } from "@/lib/page-stream-registry";
import { hasTerminal, subscribeTerminal, type TerminalEvent } from "@/lib/terminal-manager";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const MAX_TERMINALS_PER_STREAM = 64;
type CursorMap = Record<string, number>;

function decodeCursors(value: string | null, ids: readonly string[]): CursorMap {
  if (!value) return {};
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown;
    const result: CursorMap = {};
    if (Array.isArray(parsed)) {
      // Terminal IDs are already sent separately, so new connections carry only offsets.
      // Null preserves the distinction between an unknown cursor and a real offset of zero.
      for (let index = 0; index < Math.min(parsed.length, ids.length); index += 1) {
        const offset = parsed[index];
        if (typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0) result[ids[index]] = offset;
      }
      return result;
    }
    // Existing EventSource connections send the original object format in Last-Event-ID.
    if (!parsed || typeof parsed !== "object") return {};
    for (const [id, offset] of Object.entries(parsed)) {
      if (typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0) result[id] = offset;
    }
    return result;
  } catch { return {}; }
}
function encodeCursors(cursors: CursorMap, ids: readonly string[]): string {
  // Keep Last-Event-ID compact too: browsers replay it as a request header on
  // automatic reconnect, so repeating every terminal UUID there wastes header space.
  return Buffer.from(JSON.stringify(ids.map((id) => cursors[id] ?? null))).toString("base64url");
}

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  let requested: unknown;
  try { requested = JSON.parse(url.searchParams.get("ids") ?? "[]"); } catch { requested = null; }
  if (!Array.isArray(requested) || requested.length === 0) {
    return new Response("Invalid terminal subscription set", { status: 400 });
  }
  const ids = [...new Set(requested.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 128))];
  if (ids.length === 0 || ids.length > MAX_TERMINALS_PER_STREAM) {
    return new Response("Invalid terminal subscription set", { status: 400 });
  }
  const headerCursor = req.headers.get("last-event-id");
  const cursors = decodeCursors(headerCursor || url.searchParams.get("cursors"), ids);
  let closeStream: (closeController: boolean) => void = () => {};
  let flushPending: () => void = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      let closed = false;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      const subscriptions = new Map<string, () => void>();
      const pending: Uint8Array[] = [];
      let pendingBytes = 0;
      const MAX_PENDING_BYTES = 4 * 1024 * 1024;
      const releasePage = registerPageStream(pageStreamLabel("terminal", req));
      const cleanup = (closeController: boolean) => {
        if (closed) return;
        closed = true;
        releasePage();
        if (heartbeat) clearInterval(heartbeat);
        for (const unsubscribe of subscriptions.values()) unsubscribe();
        subscriptions.clear();
        pending.length = 0;
        pendingBytes = 0;
        req.signal.removeEventListener("abort", abort);
        if (closeController) { try { controller.close(); } catch { /* already closed */ } }
      };
      const abort = () => cleanup(true);
      flushPending = () => {
        while (!closed && pending.length > 0 && (controller.desiredSize ?? 0) > 0) {
          const chunk = pending.shift()!;
          pendingBytes -= chunk.byteLength;
          try { controller.enqueue(chunk); } catch { cleanup(false); return; }
        }
      };
      const send = (terminalId: string, event: TerminalEvent) => {
        if (closed) return;
        try {
          if (event.type === "output") cursors[terminalId] = event.offset;
          const id = encodeCursors(cursors, ids);
          const chunk = encoder.encode(`id: ${id}\ndata: ${JSON.stringify({ terminalId, event })}\n\n`);
          // Preserve frame order while the reader is backpressured. If a client cannot
          // drain the bounded queue, close cleanly so EventSource resumes from the
          // last delivered composite cursor and each terminal replays its own tail.
          if (pending.length > 0 || (controller.desiredSize ?? 0) <= 0) {
            pending.push(chunk);
            pendingBytes += chunk.byteLength;
            if (pendingBytes > MAX_PENDING_BYTES) { cleanup(true); return; }
          } else {
            controller.enqueue(chunk);
          }
          if (event.type === "exit" || event.type === "closed") {
            subscriptions.get(terminalId)?.();
            subscriptions.delete(terminalId);
          }
        } catch { cleanup(false); }
      };
      closeStream = cleanup;
      controller.enqueue(encoder.encode(":\n\n"));
      for (const id of ids) {
        // A shell can expire while the browser is offline. Report that terminal as
        // closed on this stream instead of returning 404 and disconnecting every
        // other terminal that shares the page connection.
        if (!hasTerminal(id)) {
          send(id, { type: "closed" });
          continue;
        }
        const subscription = subscribeTerminal(id, (event) => send(id, event), cursors[id]);
        if (!subscription) {
          send(id, { type: "closed" });
          continue;
        }
        subscriptions.set(id, subscription.unsubscribe);
        send(id, subscription.output);
        if (subscription.exited) send(id, { type: "exit", exitCode: subscription.exitCode ?? 0 });
        if (closed) return;
      }
      req.signal.addEventListener("abort", abort, { once: true });
      if (req.signal.aborted) { abort(); return; }
      heartbeat = setInterval(() => {
        try {
          if (pending.length > 0) flushPending();
          else if ((controller.desiredSize ?? 0) <= 0) cleanup(true);
          else if (!closed) controller.enqueue(encoder.encode(":\n\n"));
        } catch { cleanup(false); }
      }, 30_000);
    },
    pull() { flushPending(); },
    cancel() { closeStream(false); },
  }, { highWaterMark: 256 * 1024, size: (chunk) => chunk.byteLength });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
