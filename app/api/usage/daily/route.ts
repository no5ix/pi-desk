import { NextResponse } from "next/server";
import { errorMessage } from "@/lib/errors";
import { getDailyUsage } from "@/lib/usage-daily/store";

export const dynamic = "force-dynamic";

// GET /api/usage/daily?from=<ms>&to=<ms>&refresh=1
//
// Daily input/output token totals for the Tasks page token chart, for one exact
// period. `from` and `to` are ms and the period is [from, to), the same shape
// `/api/calendar` takes, so the chart asks with the calendar's own range and a
// bar and a grid cell name the same local day.
//
// Every day in the period is answered, including the days nothing ran: a chart
// that omitted them would draw a week with four bars in it. The numbers come
// from the persisted daily aggregation (`lib/usage-daily/store.ts`), which
// reads each transcript's new bytes and nothing else, so navigating to an older
// month does not re-scan the machine's history.
//
// Usage is `input` and `output` as pi recorded them per request. Cache read and
// cache write are excluded: they are the same tokens sent again, and adding them
// would inflate a bar for a conversation that did nothing new.
const MAX_RANGE_MS = 400 * 24 * 60 * 60 * 1000;

export async function GET(req: Request) {
  const headers = { "Cache-Control": "no-store" };
  const params = new URL(req.url).searchParams;
  const from = Number(params.get("from"));
  const to = Number(params.get("to"));
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to <= from) {
    return NextResponse.json({ error: "from and to must be ms with to after from" }, { status: 400, headers });
  }
  if (to - from > MAX_RANGE_MS) {
    return NextResponse.json({ error: "the period must span at most 400 days" }, { status: 400, headers });
  }
  // `refresh=1` asks for the transcripts to be re-read now. The store coalesces
  // concurrent sweeps and reuses one younger than its TTL, so this is a nudge,
  // not a rescan of everything.
  const force = params.get("refresh") === "1";
  try {
    const data = await getDailyUsage(from, to, { force });
    return NextResponse.json(data, { headers });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500, headers });
  }
}
