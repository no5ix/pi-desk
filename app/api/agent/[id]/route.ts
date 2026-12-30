import { NextResponse } from "next/server";
import { resolveSessionPath } from "@/lib/session-reader";
import { getQueuedComposerMessages, getRpcSession, getRuntimeSessionState, getRuntimeStatus, setRpcSessionTools, startRpcSession } from "@/lib/runtime-client";
import { runtimeFailureResponse } from "@/lib/runtime-http";
import { cwdMissingBody, missingCwdFromBody } from "@/lib/missing-cwd";
import { errorMessage } from "@/lib/errors";

// POST /api/agent/[id] - Send a command to an existing session
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  let commandType: string | undefined;
  let promptAccepted = false;

  try {
    const body = await req.json() as { type: string; [key: string]: unknown };
    commandType = typeof body.type === "string" ? body.type : undefined;
    const requestedToolNames = body.toolNames;
    if (
      requestedToolNames !== undefined
      && (!Array.isArray(requestedToolNames) || requestedToolNames.some((name) => typeof name !== "string"))
    ) {
      throw new Error("toolNames must be an array of strings");
    }
    const toolNames = requestedToolNames as string[] | undefined;

    // Fast path: already-running session
    const existing = getRpcSession(id);
    if (body.type === "set_tools") {
      const filePath = existing?.sessionFile || await resolveSessionPath(id) || undefined;
      if (!existing?.isAlive() && !filePath) {
        return NextResponse.json({ error: "Session not found" }, { status: 404 });
      }
      const changed = await setRpcSessionTools(id, filePath, toolNames);
      return NextResponse.json({
        success: true,
        data: { sessionId: changed.sessionId, recreated: changed.recreated },
      });
    }
    // Stop is not gated by a session's birth. A new session spends seconds being created
    // (extensions binding, MCP warm-up) while its first prompt is admitted the moment the
    // session exists; awaiting startRpcSession here made a Stop clicked in that window answer
    // only after the birth - the report "click Stop within three seconds of the first prompt
    // and nothing happens". The runtime applies the Stop the moment the session answers: pi
    // aborts a run requested before it exists (AgentSession.abort keeps the request-abort flag
    // through the run's birth), and the composer already shows the stopping state, so this
    // request answers with the accepted news and the real Stop goes out in the background.
    if (body.type === "abort" && !existing?.isAlive()) {
      const stopPath = await resolveSessionPath(id);
      if (!stopPath) {
        return NextResponse.json({ error: "Session not found" }, { status: 404 });
      }
      void startRpcSession(id, stopPath, undefined, {})
        .then(({ session }) => session.send({ ...body }))
        .catch((error: unknown) => {
          console.error(`[pi-web] the queued Stop for session ${id} failed:`, errorMessage(error));
        });
      return NextResponse.json({ success: true, data: { stopping: true } });
    }

    if (existing?.isAlive()) {
      const result = await existing.send(body);
      promptAccepted = body.type === "prompt";
      return NextResponse.json({ success: true, data: result });
    }

    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return NextResponse.json({
        error: "Session not found",
        ...(body.type === "prompt"
          ? { code: "prompt_rejected", accepted: false }
          : {}),
      }, { status: 404 });
    }

    const { session } = await startRpcSession(id, filePath, undefined, {
      ...(toolNames !== undefined ? { toolNames } : {}),
    });
    const result = await session.send(body);
    promptAccepted = body.type === "prompt";

    return NextResponse.json({ success: true, data: result });
  } catch (error) {
    // Read by its fields: the wrapper that threw may come from another route's bundle.
    const missingCwd = missingCwdFromBody(error);
    return NextResponse.json({
      error: errorMessage(error),
      ...(missingCwd ? cwdMissingBody(missingCwd) : {}),
      ...(commandType === "prompt" && !promptAccepted
        ? { code: "prompt_rejected", accepted: false }
        : {}),
    }, { status: 500 });
  }
}

// GET /api/agent/[id] - Get current agent state
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    const session = getRpcSession(id);
    if (!session || !session.isAlive()) {
      // The queue lives with the session's wrapper, in the runtime process. Reading the web
      // process's own (always-empty) registry made queued prompts vanish from the composer on
      // every reload of a not-currently-running session - the user lost sight of what they had
      // queued; the runtime has been holding them the whole time.
      const queued = await getQueuedComposerMessages(id);
      return NextResponse.json({ running: false, ...(queued.pending.length ? { state: { queuedMessages: { pending: queued.pending, pendingVersion: queued.pendingVersion } } } : {}) });
    }

    // The non-mutating `session.state`. The reconcile loop and the recovery polls ride this
    // route every 15 seconds; as a `session.command` each poll carried a mutating call's
    // idempotency key and retry, and an outage answered a bare 500 the recovery net ignores.
    const state = await getRuntimeSessionState(id);
    // Status reads leave out the system prompt, most of the reply (agentStatusUrl()).
    if (new URL(req.url).searchParams.get("systemPrompt") === "0") delete state.systemPrompt;
    return NextResponse.json({ running: true, state });
  } catch (error) {
    const failure = runtimeFailureResponse(error, "the session state could not be read");
    if (failure) {
      // The web process's own connection state rides along: a 503 during a transport that is
      // actively re-probing is transient news, while 503 over `unavailable`/`incompatible` is the
      // definitive "no runtime owns this session any more". The recovery poll reads the
      // difference and settles the UI only on the second.
      return NextResponse.json({ ...failure.body, runtimeState: getRuntimeStatus().state }, { status: failure.status });
    }
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
