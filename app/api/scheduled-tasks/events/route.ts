import { subscribeScheduledTaskEvents } from "@/lib/scheduled-tasks";
import { schedulerOwnerSnapshot } from "@/lib/scheduled-tasks/runtime-bridge";
import { createSseWriter, sseQueuingStrategy } from "@/lib/sse-backpressure";

export const dynamic = "force-dynamic";

// GET /api/scheduled-tasks/events - SSE stream of run and task changes, so the
// Scheduled view and the sidebar badge never poll.
export async function GET(req: Request) {
  let dispose = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const writer = createSseWriter(controller, { label: "scheduled-tasks/events", onClose: () => cleanup() });
      let closed = false;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      let unsubscribe = () => {};
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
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
      // Whichever process owns the lease - the runtime, this one, a window that died.
      send({ type: "scheduler_owner", owner: schedulerOwnerSnapshot().owner });
      heartbeat = setInterval(() => {
        if (closed) return;
        writer.send(":\n\n", { droppable: true });
      }, 30_000);
    },
    cancel() { dispose(); },
  }, sseQueuingStrategy());
  return new Response(stream, {
    // `no-transform`: Next 16.4.6's route-handler compression would buffer
    // this stream (see the agent-events route).
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" },
  });
}
