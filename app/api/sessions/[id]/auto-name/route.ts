import { NextResponse } from "next/server";
import { autoNameRuntimeSession, RuntimeClientError } from "@/lib/runtime-client";
import { invalidateSessionListCache, resolveSessionPath } from "@/lib/session-reader";
import { errorMessage } from "@/lib/errors";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * `POST /api/sessions/[id]/auto-name` - name a session from its own content.
 *
 * The work is the runtime's: the title is produced by a model call made with the session's own
 * model runtime, and only the process that owns the `AgentSession` has that. This route resolves
 * the id, asks, and refreshes the sidebar's cache. The runtime starts the session if it is not
 * loaded, which is what "name a session I opened once" has always meant here.
 */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  try {
    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    const result = await autoNameRuntimeSession(id);
    if (!result?.title) {
      return NextResponse.json(
        { error: result?.reason === "running"
          ? "The session is answering; stop it and name it again."
          : "The session has no usable text to name." },
        { status: 409 },
      );
    }

    invalidateSessionListCache();
    return NextResponse.json({ title: result.title, usage: result.usage ?? null });
  } catch (error) {
    // The runtime's "there is nothing to name here" is a 409, not a 500: the page shows the
    // sentence, and a 500 would read as a broken app.
    if (error instanceof RuntimeClientError && /no usable text/i.test(error.message)) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
