import { NextResponse } from "next/server";
import { errorResponse, rejectUnsafeWrite, toTaskView } from "@/lib/scheduled-tasks/api";
import { emitScheduledTaskEvent } from "@/lib/scheduled-tasks";
import { applyTaskPatch } from "@/lib/scheduled-tasks/task-input";
import { isSendLaterTask } from "@/lib/send-later";
import { deleteTask, getTask, updateTaskIfIdle, isTaskRunActiveError } from "@/lib/scheduled-tasks/store";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export async function GET(_req: Request, { params }: Params) {
  const { id } = await params;
  try {
    const task = getTask(id);
    if (!task) return NextResponse.json({ error: "Task not found" }, { status: 404 });
    return NextResponse.json({ task: toTaskView(task) });
  } catch (error) {
    return errorResponse(error);
  }
}

// PATCH /api/scheduled-tasks/[id] - edit fields, pause (enabled:false) or resume (enabled:true).
export async function PATCH(req: Request, { params }: Params) {
  const rejected = rejectUnsafeWrite(req);
  if (rejected) return rejected;
  const { id } = await params;
  try {
    const body: unknown = await req.json();
    const bodyRecord = typeof body === "object" && body !== null && !Array.isArray(body)
      ? { ...(body as Record<string, unknown>) }
      : null;
    const expectedUpdatedAt = bodyRecord?.expectedUpdatedAt;
    if (bodyRecord) delete bodyRecord.expectedUpdatedAt;
    const patch = bodyRecord ?? body;
    const now = new Date();
    const updated = updateTaskIfIdle(id, (task, tasks) => {
      if (typeof expectedUpdatedAt === "string" && task.updatedAt !== expectedUpdatedAt) {
        const error = new Error("The task changed before its background update could be applied");
        error.name = "StaleScheduledTaskUpdateError";
        throw error;
      }
      const others = tasks.filter((other) => other.id !== id).map((other) => other.name);
      return applyTaskPatch(task, patch, { now, otherNames: others });
    });
    if (!updated) return NextResponse.json({ error: "Task not found" }, { status: 404 });
    emitScheduledTaskEvent({ type: "task_changed", taskId: id, targetSessionId: updated.targetSessionId ?? null, isSendLater: isSendLaterTask(updated) });
    return NextResponse.json({ task: toTaskView(updated, now) });
  } catch (error) {
    if (error instanceof Error && error.name === "StaleScheduledTaskUpdateError") {
      return NextResponse.json({ error: error.message, code: "stale_update" }, { status: 409 });
    }
    if (isTaskRunActiveError(error)) {
      return NextResponse.json({ error: error.message, code: "already_running" }, { status: 409 });
    }
    return errorResponse(error);
  }
}

// DELETE /api/scheduled-tasks/[id] - remove the task and its run history. The sessions
// it produced stay, as ordinary sessions: with the history gone nothing marks them as
// scheduled runs any more, so they reappear in the project list instead of being left
// hidden with no page that lists them.
export async function DELETE(req: Request, { params }: Params) {
  const rejected = rejectUnsafeWrite(req, { json: false });
  if (rejected) return rejected;
  const { id } = await params;
  try {
    if (!deleteTask(id, { removeRuns: true })) {
      return NextResponse.json({ error: "Task not found" }, { status: 404 });
    }
    emitScheduledTaskEvent({ type: "task_changed", taskId: id });
    return NextResponse.json({ success: true });
  } catch (error) {
    if (isTaskRunActiveError(error)) {
      return NextResponse.json({ error: error.message, code: "already_running" }, { status: 409 });
    }
    return errorResponse(error);
  }
}
