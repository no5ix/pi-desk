import { NextResponse } from "next/server";
import { errorResponse, rejectUnsafeWrite, schedulerErrorResponse } from "@/lib/scheduled-tasks/api";
import { isSchedulerTakeoverError } from "@/lib/scheduled-tasks";
import { takeoverScheduledTaskScheduler } from "@/lib/scheduled-tasks/runtime-bridge";

export const dynamic = "force-dynamic";

// POST /api/scheduled-tasks/scheduler/takeover - acquire the lease if it is
// stale or its owner has exited. A fresh, live owner is never overridden: two
// owners could otherwise fire the same task independently.
//
// The ask is routed to the process that owns the schedule, because the lease is the owner's to
// give up: a web process cannot hand itself a lease the Pi SDK runtime is heartbeating on, and the
// button that says "run the schedule here" must not look like it worked when it did not.
export async function POST(req: Request) {
  const rejected = rejectUnsafeWrite(req, { json: false });
  if (rejected) return rejected;
  try {
    const owner = await takeoverScheduledTaskScheduler();
    return NextResponse.json({ owner });
  } catch (error) {
    const crossed = schedulerErrorResponse(error);
    if (crossed) return crossed;
    if (isSchedulerTakeoverError(error)) {
      return NextResponse.json(
        { error: error.message, code: "owner_live", ownerInfo: error.info },
        { status: 409 },
      );
    }
    return errorResponse(error);
  }
}
