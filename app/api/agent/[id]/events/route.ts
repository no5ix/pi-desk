import { createAgentEventStream, type AgentEventStreamSession } from "@/lib/agent-event-stream";
import { resolveSessionPath } from "@/lib/session-reader";
import { getRpcSession, startRpcSession, type RuntimeSessionProxy } from "@/lib/runtime-client";
import { isValidLivenessHolder } from "@/lib/session-liveness";
import { describeStreamClient } from "@/lib/stream-client";

export const dynamic = "force-dynamic";

// GET /api/agent/[id]/events?holder=<page id> - SSE stream of agent events. The holder, the
// request's reported address and its browser label only label the stream for the debug panel: the
// page's lease renewals keep the session alive, never the stream (#1283).
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  if (req.signal.aborted) return new Response(null, { status: 204 });
  const query = new URL(req.url).searchParams;
  const holderParam = query.get("holder");
  const holder = isValidLivenessHolder(holderParam) ? holderParam : null;

  // Fast path: already-running session
  const session = getRpcSession(id);
  let sessionPromise;
  // The subscribe round trip is part of opening the stream. The runtime starts publishing this
  // session and answers with the state the live feed continues from - whether a reply is
  // in flight, the partial message, the leaf, the extension dialogs waiting on the page. The
  // browser's `connected` frame is built from that answer, and the idle-release rule below counts
  // this stream as a listener, exactly as the in-process listener count did.
  const subscribe = (proxy: RuntimeSessionProxy) =>
    proxy.subscribe().then(() => proxy, () => undefined);
  if (session?.isAlive()) {
    sessionPromise = subscribe(session);
  } else {
    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return new Response("Session not found", { status: 404 });
    }
    if (req.signal.aborted) return new Response(null, { status: 204 });
    sessionPromise = startRpcSession(id, filePath, undefined).then((result) => subscribe(result.session));
  }

  // The proxy is the stream's session: `isStreaming`, the in-flight message, `onEvent` and
  // `leafEntry` are answered from the mirror the subscribe call made true, and closing the
  // browser's stream releases this process's listener (the idle-release rule, counted the way the
  // in-process listener count counted it).
  const streamSession = sessionPromise as Promise<AgentEventStreamSession>;
  const stream = createAgentEventStream(req, id, streamSession, { holder, ...describeStreamClient(req.headers) }, {
    // Phase 7: the page asks for tool updates as deltas; a client that did not
    // ask keeps the whole-partial-result events it already understands.
    deltaToolUpdates: query.get("toolUpdates") === "delta",
    // Phase 5: the live deferred projection is on unless a client opts out.
    deferLiveContent: query.get("liveDefer") !== "off",
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
