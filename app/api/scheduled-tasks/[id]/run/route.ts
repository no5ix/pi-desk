import { NextResponse } from "next/server";
import { errorResponse, rejectUnsafeWrite, schedulerErrorResponse } from "@/lib/scheduled-tasks/api";
import { isRunRejectedError } from "@/lib/scheduled-tasks";
import { runScheduledTaskNow } from "@/lib/scheduled-tasks/runtime-bridge";

export const dynamic = "force-dynamic";

// POST /api/scheduled-tasks/[id]/run - start the task now. Answers once the run's
// session exists; the run itself continues in the background.
//
// The ask goes to the process that owns the schedule - the Pi SDK runtime when it can, the fallback
// clock here otherwise (`runtime-bridge.ts`), because a run a page started in a process that does
// not own the lease is a run nobody is counting against the task's overlap rule.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const rejected = rejectUnsafeWrite(req, { json: false });
  if (rejected) return rejected;
  const { id } = await params;
  try {
    const { run } = await runScheduledTaskNow(id);
    return NextResponse.json({ run }, { status: 202 });
  } catch (error) {
    // The same two refusals, from across the socket (`data.code`) or in-process (the fallback).
    const crossed = schedulerErrorResponse(error);
    if (crossed) return crossed;
    if (isRunRejectedError(error)) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.code === "not_found" ? 404 : 409 },
      );
    }
    return errorResponse(error);
  }
}
