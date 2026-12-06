import { NextResponse } from "next/server";
import { getResourceSnapshot } from "@/lib/resource-monitor/store";

export const dynamic = "force-dynamic";
// The meters it reads (process counters, the SSE registries, the runtime's socket) live here.
export const runtime = "nodejs";

/**
 * GET /api/resources — one resource snapshot of this web process, the Pi runtime process, the
 * machine, and the app's connections, caches and buffers.
 *
 * The Resource Management Dashboard's only server read. It is **read-only**: it starts no sampler,
 * opens no stream, releases nothing. `lib/resource-monitor/store.ts` serves a sample fresher than
 * the cadence from its cache, so five tabs on the page cost one read of the meters, and the
 * runtime's report — the only call that crosses a process boundary — runs at most once per
 * `RESOURCE_SAMPLE_INTERVAL_MS`.
 *
 * A section whose source cannot answer comes back `state: "unavailable"` with `value: null`. That
 * is the contract, not an error: a zero for a metric nobody collects is the misleading answer this
 * app's dashboard must never print.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const headers = { "Cache-Control": "no-store" };
  try {
    const snapshot = await getResourceSnapshot({ force: url.searchParams.get("fresh") === "1" });
    return NextResponse.json(snapshot, { headers });
  } catch (error) {
    // The page keeps its last snapshot and marks it stale; a monitor that cannot answer is news,
    // not a broken page.
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500, headers });
  }
}
