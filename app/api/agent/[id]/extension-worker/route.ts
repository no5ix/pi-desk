import { NextResponse } from "next/server";
import { requestRuntime } from "@/lib/runtime-client";

// GET /api/agent/[id]/extension-worker: per-session sandboxed-plugin worker
// diagnostics (pid, generation, loaded plugins, unsupported capabilities, restart
// count). Never includes tokens or socket paths.
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const diagnostics = await requestRuntime("extensionWorker.diagnostics", { sessionId: id }, { timeoutMs: 5_000 });
    return NextResponse.json(diagnostics, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error), state: "unavailable" }, { status: 503 });
  }
}
