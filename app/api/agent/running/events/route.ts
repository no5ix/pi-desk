import { getRunningRpcSessionIds, subscribeRunningSessions } from "@/lib/runtime-client";
import { getSessionListVersion } from "@/lib/session-reader";
import { getSessionUiStateRevision, subscribeSessionUiStateChange } from "@/lib/session-ui-state";
import { createSseWriter, sseQueuingStrategy } from "@/lib/sse-backpressure";
import { pageStreamLabel, registerPageStream } from "@/lib/page-stream-registry";

export const dynamic = "force-dynamic";

// GET /api/agent/running/events - SSE stream of the set of currently-running
// session ids. Pushes an update whenever any session starts or stops working,
// so the sidebar never has to poll.
export async function GET(req: Request) {
  let dispose = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const writer = createSseWriter(controller, { label: "agent/running", onClose: () => cleanup() });
      // Registered and metered: the shared app-events stream took over from this one for
      // the browser, and a stream the registry cannot name is a stream whose backlog the
      // memory meter reports as 0 bytes (lib/page-stream-registry.ts).
      const releasePage = registerPageStream(pageStreamLabel("agent-running", req), () => writer.queuedBytes());
      let closed = false;
      let unsubscribe = () => {};
      let unsubscribeUiState = () => {};
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        releasePage();
        unsubscribe();
        unsubscribeUiState();
        req.signal?.removeEventListener("abort", cleanup);
        try { controller.close(); } catch { /* already closed/cancelled */ }
      };
      dispose = cleanup;
      req.signal?.addEventListener("abort", cleanup);
      const encode = (data: unknown) => {
        if (closed) return false;
        // Every frame carries the running set plus the sidebar's own revision, so
        // a drop is repaired: the next frame bumps the revision the sidebar is
        // showing and it refetches. The queue itself is bounded here.
        return writer.sendJson(data, { droppable: true });
      };

      // Subscribe BEFORE taking the initial snapshot so no state change can slip
      // through the gap between snapshot and subscription. Every frame carries
      // the session-list version: renames/deletes/creates in other windows bump
      // it, letting connected sidebars refetch without waiting for focus.
      const nextUnsubscribe = subscribeRunningSessions((ids) => {
        encode({ type: "running", runningSessionIds: ids, sessionListVersion: getSessionListVersion(), sessionUiStateRevision: getSessionUiStateRevision() });
      });
      if (closed) nextUnsubscribe();
      else unsubscribe = nextUnsubscribe;

      // A pin, an archive, a project move or rename is a write to the sidebar's
      // own state file, and it starts no run: nothing in the frames above would
      // move. Every connected sidebar re-reads when the revision it is showing
      // differs, so a pin made in one browser shows in the others at once
      // (hooks/useSidebarPins, components/SessionSidebar.tsx).
      const nextUiStateUnsubscribe = subscribeSessionUiStateChange(() => {
        encode({ type: "ui-state", sessionUiStateRevision: getSessionUiStateRevision() });
      });
      if (closed) nextUiStateUnsubscribe();
      else unsubscribeUiState = nextUiStateUnsubscribe;

      // Initial snapshot so the client renders the correct state immediately.
      // (A duplicate frame here is harmless: the client just sets the same set.)
      encode({ type: "running", runningSessionIds: getRunningRpcSessionIds(), sessionListVersion: getSessionListVersion(), sessionUiStateRevision: getSessionUiStateRevision() });

      // Heartbeat to keep the connection alive through proxies/timeouts.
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
      if (req.signal?.aborted) {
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
      // Next 16.4.6 compresses route-handler responses. `no-transform` keeps
      // that middleware off this stream: a gzipper with no per-chunk flush
      // holds every event, including the 30s heartbeat, in its buffer.
      // Same pair as the agent-events and terminal streams above.
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
