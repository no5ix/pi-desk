import { NextResponse } from "next/server";
import { getResourceHistory } from "@/lib/resource-monitor/store";
import { RESOURCE_HISTORY_MAX_SAMPLES, RESOURCE_RANGES, type ResourceRangeId } from "@/lib/resource-monitor/protocol.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RANGE_MS: Record<string, number> = Object.fromEntries(RESOURCE_RANGES.map((range) => [range.id, range.ms]));

function parseRange(raw: string | null): { range: ResourceRangeId; ms: number } {
  const id = raw && (raw in RANGE_MS) ? raw as ResourceRangeId : "1h";
  return { range: id, ms: RANGE_MS[id] ?? RANGE_MS["1h"] };
}

/**
 * GET /api/resources/history?range=15m|1h|6h — the bounded sample history for the dashboard's
 * charts, oldest first.
 *
 * Read-only and cheap: the history is a ring in `lib/resource-monitor/store.ts`, filled by the
 * samples `/api/resources` takes, so this route never touches a meter and never asks the runtime
 * for anything. A range asks for a **window** of that ring; the ring itself never exceeds
 * `RESOURCE_HISTORY_MAX_SAMPLES` / `RESOURCE_HISTORY_MAX_SPAN_MS`, whatever the page asks for, so
 * the server's memory is the same with a chart open for a week as for a minute.
 *
 * A point whose source did not answer carries nulls, and the client draws a gap. That is how a
 * runtime restart and a page that was closed read differently from a metric that is genuinely zero.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const headers = { "Cache-Control": "no-store" };
  const { range, ms } = parseRange(url.searchParams.get("range"));
  const limit = Math.min(RESOURCE_HISTORY_MAX_SAMPLES, Math.max(2, Math.round(ms / 15_000)));
  try {
    const history = getResourceHistory({ limit, sinceAt: Date.now() - ms });
    return NextResponse.json({ ...history, range }, { headers });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500, headers });
  }
}
