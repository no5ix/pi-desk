import { getLiveSessionEpoch, getRunningRpcSessionIds, subscribeLiveSessionChange, subscribeRunningSessions } from "@/lib/runtime-client";
import { getSessionListVersion } from "@/lib/session-reader";
import { getSessionUiStateRevision, subscribeSessionUiStateChange } from "@/lib/session-ui-state";
import { createSseWriter, sseQueuingStrategy } from "@/lib/sse-backpressure";

export const dynamic = "force-dynamic";

// GET /api/agent/running/events - SSE stream of the set of currently-running
// session ids. Pushes an update whenever any session starts or stops working,
// so the sidebar never has to poll.
export async function GET(req: Request) {
  let dispose = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const writer = createSseWriter(controller, { label: "agent/running", onClose: () => cleanup() });
      let closed = false;
      let unsubscribe = () => {};
      let unsubscribeUiState = () => {};
      let unsubscribeLive = () => {};
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        unsubscribe();
        unsubscribeUiState();
        unsubscribeLive();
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

      // A session the runtime created (the supervisor's evaluator, a subagent child, a
      // conversation started elsewhere) is no one's disk scan and bumps no list version, so a
      // sidebar that only watched the frames above would show its row after a page reload.
      const nextLiveUnsubscribe = subscribeLiveSessionChange(() => {
        encode({ type: "live-sessions", liveSessionEpoch: getLiveSessionEpoch(), sessionUiStateRevision: getSessionUiStateRevision() });
      });
      if (closed) nextLiveUnsubscribe();
      else unsubscribeLive = nextLiveUnsubscribe;

      // Initial snapshot so the client renders the correct state immediately.
      // (A duplicate frame here is harmless: the client just sets the same set.)
      encode({ type: "running", runningSessionIds: getRunningRpcSessionIds(), sessionListVersion: getSessionListVersion(), sessionUiStateRevision: getSessionUiStateRevision(), liveSessionEpoch: getLiveSessionEpoch() });

      // Heartbeat to keep the connection alive through proxies/timeouts.
      if (!closed) heartbeat = setInterval(() => {
        if (closed) return;
        writer.send(":\n\n", { droppable: true });
      }, 30_000);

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
