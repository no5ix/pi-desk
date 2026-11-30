import { createAgentEventStream } from "@/lib/agent-event-stream";
import { readSessionHeader, resolveSessionPath } from "@/lib/session-reader";
import { isSessionCwdAvailable } from "@/lib/session-runtime-availability";
import { getRpcSession, startRpcSession } from "@/lib/rpc-manager";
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
  if (session?.isAlive()) {
    sessionPromise = Promise.resolve(session);
  } else {
    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return new Response("Session not found", { status: 404 });
    }
    if (req.signal.aborted) return new Response(null, { status: 204 });
    // Reading a persisted conversation is independent of its original cwd. Starting
    // the Pi runtime here would initialize SettingsManager/extensions in that cwd;
    // if a worktree was deleted, those SDK initializers can recreate it (including
    // .pi/tasks) and turn a readable historical session into a phantom project.
    // Keep an already-live wrapper above, but do not start a new runtime for a
    // missing/non-directory cwd. A terminal startup_error tells AgentEventConnection not to retry.
    const sessionCwd = readSessionHeader(filePath)?.cwd;
    if (!isSessionCwdAvailable(sessionCwd)) {
      // A one-shot startup_error is understood by AgentEventConnection and stops
      // its own retry loop. A bare 204 can still reach its onerror handler, which
      // would schedule another manual attempt even though EventSource itself stops.
      const unavailable = {
        type: "startup_error",
        errorMessage: `The original project folder is unavailable: ${sessionCwd}. Conversation history is still readable, but this session cannot start a runtime until the folder is restored.`,
      };
      return new Response(`data: ${JSON.stringify(unavailable)}\n\n`, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          "X-Accel-Buffering": "no",
        },
      });
    }
    sessionPromise = startRpcSession(id, filePath, undefined).then((result) => result.session);
  }

  const stream = createAgentEventStream(req, id, sessionPromise, { holder, ...describeStreamClient(req.headers) }, {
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
