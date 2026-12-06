import { NextResponse } from "next/server";
import { getResourceHistory } from "@/lib/resource-monitor/store";
import { RESOURCE_HISTORY_MAX_POINTS, RESOURCE_RANGES, type ResourceRangeId } from "@/lib/resource-monitor/protocol.ts";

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
 * for anything. A range asks for a **window** of that ring, and for the number of points a chart can
 * draw (`RESOURCE_HISTORY_MAX_POINTS`: one a minute over the widest range). A window wider than the
 * store's 15 s cadence is answered by bucketed downsampling, so a 6-hour chart is 360 points and not
 * 1,440 — and the ring itself never exceeds `RESOURCE_HISTORY_MAX_SAMPLES` /
 * `RESOURCE_HISTORY_MAX_SPAN_MS` whatever the page asks for, so the server's memory is the same with
 * a chart open for a week as for a minute.
 *
 * Six hours is what the rings hold: the store keeps 15 s samples for six hours and the web process's
 * own sampler keeps 30 s samples for six hours, so an advertised range is a range the server can
 * answer. A window that reaches back further than the data (the process restarted, the page had never
 * been open) answers with what exists and says where it begins: `windowMs`, `oldestAt` and
 * `truncatedBefore` are how the page prints that, and the chart gaps over the rest.
 *
 * A point whose source did not answer carries nulls, and the client draws a gap. That is how a
 * runtime restart and a page that was closed read differently from a metric that is genuinely zero.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const headers = { "Cache-Control": "no-store" };
  const { range, ms } = parseRange(url.searchParams.get("range"));
  const limit = Math.min(RESOURCE_HISTORY_MAX_POINTS, Math.max(2, Math.round(ms / 15_000)));
  try {
    const history = getResourceHistory({ limit, sinceAt: Date.now() - ms, windowMs: ms });
    return NextResponse.json({ ...history, range }, { headers });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500, headers });
  }
}
