import { listBackgroundTasksRunning, subscribeBackgroundTasksRunning } from "@/lib/background-tasks/client";
import { createSseWriter, sseQueuingStrategy } from "@/lib/sse-backpressure";
import { pageStreamLabel, registerPageStream } from "@/lib/page-stream-registry";

export const dynamic = "force-dynamic";

/**
 * GET /api/background-tasks/running/events — SSE of the running-task index.
 *
 * One frame per change: `{ type: "running", sessions }`, the whole map, so a client that
 * reconnects mid-stream cannot miss a conversation. The frames are pushed by the extensions
 * themselves (each live conversation's activation publishes its counts), so the composer's stop
 * control and the sidebar's running mark move when the work moves, without a poll.
 */
export async function GET(request: Request) {
  let dispose = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const writer = createSseWriter(controller, { label: "background-tasks/running", onClose: () => cleanup() });
      // Registered and metered: the shared app-events stream took over from this one for
      // the browser, and a stream the registry cannot name is a stream whose backlog the
      // memory meter reports as 0 bytes (lib/page-stream-registry.ts).
      const releasePage = registerPageStream(pageStreamLabel("background-tasks-running", request), () => writer.queuedBytes());
      let closed = false;
      let unsubscribe = () => {};
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        unsubscribe();
        releasePage();
        request.signal?.removeEventListener("abort", cleanup);
        try { controller.close(); } catch { /* already closed or cancelled */ }
      };
      dispose = cleanup;
      request.signal?.addEventListener("abort", cleanup);
      const encode = (data: unknown) => {
        if (closed) return false;
        // Not droppable: a slow reader that is simply behind, not gone, must
        // still see the counts move. The queue is bounded by
        // lib/sse-backpressure.ts (512 KB, closed at the backlog limit).
        return writer.sendJson(data);
      };

      // Subscribe before the snapshot, so a change in the gap is not lost. A duplicate frame is
      // harmless: the client sets the same map.
      const nextUnsubscribe = subscribeBackgroundTasksRunning((sessions) => {
        encode({ type: "running", sessions });
      });
      if (closed) nextUnsubscribe();
      else unsubscribe = nextUnsubscribe;

      encode({ type: "running", sessions: listBackgroundTasksRunning() });

      // Heartbeat, so a proxy with an idle timeout does not close the stream.
      if (!closed) heartbeat = setInterval(() => {
        if (closed) return;
        writer.send(":\n\n", { droppable: true });
      }, 30_000);
      // A signal that is **already** aborted fires no event. Arming the subscription and
      // the 30 s heartbeat and then registering the listener that can never fire keeps both
      // alive, with the global listeners they hold, for the life of the process - the check
      // every long-lived stream in the app makes (`lib/file-watch-stream.ts`,
      // `app/api/terminal/[id]/events/route.ts`). Cheap to state, and the leak it closes
      // grows with every open and close that races a disconnect.
      if (request.signal?.aborted) {
        dispose();
        return;
      }
    },
    cancel() {
      dispose();
    },
  }, sseQueuingStrategy());

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      // Next compresses route-handler responses; `no-transform` keeps that middleware off this
      // stream, whose events a gzipper would hold in its buffer. Same pair as the other streams.
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
