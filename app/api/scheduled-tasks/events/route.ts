import { getScheduler, subscribeScheduledTaskEvents } from "@/lib/scheduled-tasks";
import { createSseWriter, sseQueuingStrategy } from "@/lib/sse-backpressure";
import { pageStreamLabel, registerPageStream } from "@/lib/page-stream-registry";

export const dynamic = "force-dynamic";

// GET /api/scheduled-tasks/events - SSE stream of run and task changes, so the
// Scheduled view and the sidebar badge never poll.
export async function GET(req: Request) {
  let dispose = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const writer = createSseWriter(controller, { label: "scheduled-tasks/events", onClose: () => cleanup() });
      // Registered and metered: the shared app-events stream took over from this one for
      // the browser, and a stream the registry cannot name is a stream whose backlog the
      // memory meter reports as 0 bytes (lib/page-stream-registry.ts).
      const releasePage = registerPageStream(pageStreamLabel("scheduled-tasks", req), () => writer.queuedBytes());
      let closed = false;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      let unsubscribe = () => {};
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        releasePage();
        unsubscribe();
        req.signal?.removeEventListener("abort", cleanup);
        try { controller.close(); } catch { /* already closed */ }
      };
      dispose = cleanup;
      req.signal?.addEventListener("abort", cleanup);
      // Not droppable: a run's frame is the notice, and nothing later repeats it.
      const send = (data: unknown) => {
        if (closed) return;
        writer.sendJson(data);
      };
      unsubscribe = subscribeScheduledTaskEvents(send);
      send({ type: "scheduler_owner", owner: getScheduler().isOwner() });
      heartbeat = setInterval(() => {
        if (closed) return;
        writer.send(":\n\n", { droppable: true });
      }, 30_000);
      // A signal that is **already** aborted fires no event. Arming the subscription and
      // the 30 s heartbeat and then registering the listener that can never fire keeps both
      // alive, with the global listeners they hold, for the life of the process - the check
      // every long-lived stream in the app makes (`lib/file-watch-stream.ts`,
      // `app/api/terminal/[id]/events/route.ts`). Cheap to state, and the leak it closes
      // grows with every open and close that races a disconnect.
      if (req.signal?.aborted) {
        dispose();
        return;
      }
    },
    cancel() { dispose(); },
  }, sseQueuingStrategy());
  return new Response(stream, {
    // `no-transform`: Next 16.4.6's route-handler compression would buffer
    // this stream (see the agent-events route).
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" },
  });
}
