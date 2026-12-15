import { NextResponse } from "next/server";
import { errorResponse, rejectUnsafeWrite, toTaskView } from "@/lib/scheduled-tasks/api";
import { emitScheduledTaskEvent, getScheduler } from "@/lib/scheduled-tasks";
import { schedulerOwnerSnapshot } from "@/lib/scheduled-tasks/runtime-bridge";
import { buildTask } from "@/lib/scheduled-tasks/task-input";
import { resolveTargetSessionFile } from "@/lib/scheduled-tasks/target-file";
import { ScheduledTaskValidationError } from "@/lib/scheduled-tasks/types";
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
    // A prompt can only be scheduled into a conversation the future run can open, and a
    // conversation is opened by its **file**. pi writes a chat's file with its first message, so
    // the brand-new chat a Send Later prompt was just created for has none, and the wrapper that
    // holds it is released long before a moment hours out arrives (a page's release on switch,
    // the idle timeout). A task stored over such a conversation was a doomed run record: at the
    // moment it answered "The conversation this prompt was scheduled for no longer exists" — the
    // scheduled row Failed while the reader's fresh chat sat there untouched. So the target is
    // flushed to disk **now**, while a writer exists (`resolveTargetSessionFile`, the run seam's
    // own passes, `session.persistFile` included), and a conversation that can neither be found
    // nor written is refused at the gesture: the composer's error path puts the words back in the
    // box, hours before the run that could never have delivered them.
    await flushSendLaterTarget(body);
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

/**
 * Write the conversation a targeted task is about to schedule into, before the task is stored.
 * Lenient by design: shape violations belong to `buildTask` (one validator, its own sentences),
 * so only a string target within the id cap is resolved here. A no-file-no-wrapper answer is
 * the honest refusal; a live-wrapper write is the flush that makes the future run open this chat.
 */
async function flushSendLaterTarget(body: unknown): Promise<void> {
  const raw = (body as { targetSessionId?: unknown } | null)?.targetSessionId;
  if (typeof raw !== "string") return;
  const targetSessionId = raw.trim();
  if (!targetSessionId || targetSessionId.length > 200) return;
  const sessionFile = await resolveTargetSessionFile(targetSessionId);
  if (!sessionFile) {
    throw new ScheduledTaskValidationError(
      `The conversation this prompt was scheduled for no longer exists (${targetSessionId})`,
    );
  }
}
