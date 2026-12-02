import { NextResponse } from "next/server";
import { getQueuedComposerMessages, getRpcSession, getRuntimeSessionState } from "@/lib/runtime-client";
import { runtimeFailureResponse } from "@/lib/runtime-http";
import { resolveSessionPath } from "@/lib/session-reader";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const rpc = getRpcSession(id);
    if (rpc?.isAlive()) {
      // The non-mutating `session.state`: a poll must not carry a mutating call's idempotency
      // key and retry, and an outage answers 503 in the runtime's words, not a bare 500.
      const state = await getRuntimeSessionState(id);
      return NextResponse.json({ running: true, state });
    }

    if (!await resolveSessionPath(id)) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    // The queue is the runtime's (it lives with the wrapper); the web process's own registry is
    // always empty, and reading it here is what made queued prompts disappear on reload.
    const queued = await getQueuedComposerMessages(id);
    return NextResponse.json({ running: false, ...(queued.pending.length ? { state: { queuedMessages: { pending: queued.pending, pendingVersion: queued.pendingVersion } } } : {}) });
  } catch (error) {
    const failure = runtimeFailureResponse(error, "the session state could not be read");
    if (failure) return NextResponse.json(failure.body, { status: failure.status });
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
