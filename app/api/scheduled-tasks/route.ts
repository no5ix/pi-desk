import { NextResponse } from "next/server";
import { errorResponse, rejectUnsafeWrite, toTaskView } from "@/lib/scheduled-tasks/api";
import { emitScheduledTaskEvent, getScheduler } from "@/lib/scheduled-tasks";
import { schedulerOwnerSnapshot } from "@/lib/scheduled-tasks/runtime-bridge";
import { buildTask } from "@/lib/scheduled-tasks/task-input";
import { listTasks, mutateTasks } from "@/lib/scheduled-tasks/store";

export const dynamic = "force-dynamic";

// GET /api/scheduled-tasks - every task with its next run, last run and unread count.
export async function GET() {
  try {
    const now = new Date();
    // The lease file is shared, so its owner is a fact about whichever process holds it - the
    // runtime, this one, or a window that died. The page is told which kind of process owns the
    // schedule and why, because "the runtime owns it, so tasks fire with the server closed" and
    // "the runtime is not running, so this window does" are different sentences.
    const snapshot = schedulerOwnerSnapshot();
    return NextResponse.json({
      tasks: listTasks().map((task) => toTaskView(task, now)),
      scheduler: {
        owner: snapshot.owner,
        ownerInfo: getScheduler().ownerInfo(),
        ownerKind: snapshot.ownerKind,
        reason: snapshot.reason,
        runtimePid: snapshot.runtimeStatus?.pid ?? null,
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

// POST /api/scheduled-tasks - create a task. Validation is entirely server-side.
export async function POST(req: Request) {
  const rejected = rejectUnsafeWrite(req);
  if (rejected) return rejected;
  try {
    const body: unknown = await req.json();
    const now = new Date();
    const task = mutateTasks((tasks) => {
      const created = buildTask(body, { now, otherNames: tasks.map((existing) => existing.name) });
      return { tasks: [...tasks, created], result: created };
    });
    emitScheduledTaskEvent({ type: "task_changed", taskId: task.id });
    return NextResponse.json({ task: toTaskView(task, now) }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}
