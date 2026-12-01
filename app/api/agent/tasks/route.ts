import { NextResponse } from "next/server";
import { getRpcTaskSnapshots } from "@/lib/runtime-client";
import { runtimeFailureResponse } from "@/lib/runtime-http";

export const dynamic = "force-dynamic";

// GET /api/agent/tasks - what each live session is doing, for the Tasks page:
// running and its current step, dialogs waiting for the user, how the last run ended.
//
// `getRpcTaskSnapshots` is async and its answer is a list. Answering with the promise put `{}` in
// the payload (`JSON.stringify` of a promise sees no own properties), and the page read
// `tasks.map` on it: "snapshots.map is not a function" took the whole Tasks page down. So the read
// is awaited, the list is checked, and a runtime outage answers its own status with its own words
// and an empty list, which is a page that can say what is wrong.
export async function GET() {
  const headers = { "Cache-Control": "no-store" };
  try {
    const tasks = await getRpcTaskSnapshots();
    return NextResponse.json(
      { tasks: Array.isArray(tasks) ? tasks : [], now: Date.now() },
      { headers },
    );
  } catch (error) {
    const outage = runtimeFailureResponse(error, "the runtime did not answer the task read", { tasks: [], now: Date.now() });
    if (outage) return outage;
    return NextResponse.json(
      {
        tasks: [],
        now: Date.now(),
        error: error instanceof Error ? error.message : String(error),
      },
      { status: 500, headers },
    );
  }
}
