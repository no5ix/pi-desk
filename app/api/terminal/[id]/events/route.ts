import { pageStreamLabel, registerPageStream } from "@/lib/page-stream-registry";
import { hasTerminal, subscribeTerminal, type TerminalEvent } from "@/lib/terminal-manager";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * The stream's queue bound, byte-sized by the strategy below: a chatty shell in front of a
 * slow phone holds at most this much, and `desiredSize` says how much of it is free. Named
 * here because the meter has to report the same number the strategy enforces.
 */
const TERMINAL_QUEUE_BYTES = 256 * 1024;

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  if (!hasTerminal(id)) return new Response("Terminal not found", { status: 404 });
  const cursor = req.headers.get("last-event-id") ?? new URL(req.url).searchParams.get("after");
  const after = cursor !== null && /^\d+$/.test(cursor) && Number.isSafeInteger(Number(cursor))
    ? Number(cursor) : undefined;

  let closeStream: (closeController: boolean) => void = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      let closed = false;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      let unsubscribe: (() => void) | null = null;
      // The Debug panel's connected pages: which page holds this stream (`?holder=`).
      // Metered, not only counted: `streams.queued` sums what the registry can name, and a
      // stream registered without a meter reports 0 bytes. This one is the per-tab,
      // per-terminal stream - the multiplication vector the shared streams were fixed for.
      const releasePage = registerPageStream(pageStreamLabel("terminal", req), () =>
        Math.max(0, TERMINAL_QUEUE_BYTES - (controller.desiredSize ?? TERMINAL_QUEUE_BYTES)));
      const cleanup = (closeController: boolean) => {
        if (closed) return;
        closed = true;
        releasePage();
        if (heartbeat) clearInterval(heartbeat);
        unsubscribe?.();
        req.signal.removeEventListener("abort", abort);
        if (closeController) {
          try { controller.close(); } catch { /* already closed */ }
        }
      };
      const abort = () => cleanup(true);
      const send = (event: TerminalEvent) => {
        if (closed) return;
        try {
          if ((controller.desiredSize ?? 0) <= 0) {
            cleanup(true);
            return;
          }
          const eventId = event.type === "output" ? `id: ${event.offset}\n` : "";
          controller.enqueue(encoder.encode(`${eventId}data: ${JSON.stringify(event)}\n\n`));
          if (event.type === "exit" || event.type === "closed") cleanup(true);
        } catch {
          cleanup(false);
        }
      };
      closeStream = cleanup;
      const subscription = subscribeTerminal(id, send, after);
      if (!subscription) {
        cleanup(true);
        return;
      }
      unsubscribe = subscription.unsubscribe;
      controller.enqueue(encoder.encode(":\n\n"));
      send(subscription.output);
      if (subscription.exited) send({ type: "exit", exitCode: subscription.exitCode ?? 0 });
      if (closed) return;
      req.signal.addEventListener("abort", abort, { once: true });
      if (req.signal.aborted) {
        abort();
        return;
      }
      heartbeat = setInterval(() => {
        try {
          if ((controller.desiredSize ?? 0) <= 0) cleanup(true);
          else if (!closed) controller.enqueue(encoder.encode(":\n\n"));
        } catch { cleanup(false); }
      }, 30_000);
    },
    cancel() {
      closeStream(false);
    },
  }, { highWaterMark: TERMINAL_QUEUE_BYTES, size: (chunk) => chunk.byteLength });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
