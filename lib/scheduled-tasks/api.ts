import { NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed } from "../request-security";
import { nextCronRun } from "./cron";
import { listRuns } from "./store";
import {
  isValidationError,
  type ScheduledRun,
  type ScheduledTask,
  type ScheduledTaskView,
} from "./types";
import { errorMessage } from "../errors.ts";

/** How far back a task's arrival list is read: a conversation the prompt reached is one entry, and a Send Later prompt goes to one conversation. */
const MAX_DELIVERED_SESSIONS = 12;

/**
 * The sessions this task's runs reached, newest first.
 *
 * A prompt is *in* a conversation once any run put it there, and that fact must outlive the
 * records that follow it: the `skipped` slot written when the app wakes late, and a re-run that
 * failed before opening anything, both land on top of the run that delivered. Reading only
 * `lastRun` turns those into "nothing arrived", and the conversation's waiting card reappears
 * under a prompt the reader already has.
 */
export function deliveredSessions(runs: readonly ScheduledRun[]): string[] {
  const ids: string[] = [];
  for (let index = runs.length - 1; index >= 0 && ids.length < MAX_DELIVERED_SESSIONS; index -= 1) {
    const run = runs[index];
    // Legacy runs have no flag; new runs explicitly mark rejected prompt submissions false.
    if (run.promptAccepted === false) continue;
    const sessionId = run.sessionId;
    if (sessionId && !ids.includes(sessionId)) ids.push(sessionId);
    // A target session can be reminted when Pi opens a file that had not been flushed at
    // scheduling time. Once the prompt was accepted, both IDs identify the same delivery:
    // the opened ID links to the live session, while the target ID lets its original chat
    // retire the waiting card without waiting for an unrelated session-list refresh.
    if (run.promptAccepted === true && run.targetSessionId && !ids.includes(run.targetSessionId)) {
      ids.push(run.targetSessionId);
    }
  }
  return ids;
}

export function toTaskView(task: ScheduledTask, now = new Date()): ScheduledTaskView {
  const runs = listRuns(task.id);
  let nextRunAt: string | null = null;
  if (task.enabled) {
    if (task.schedule.kind === "cron") {
      try {
        nextRunAt = nextCronRun(task.schedule.expr, task.schedule.timezone, now)?.toISOString() ?? null;
      } catch {
        nextRunAt = null;
      }
    } else if (task.schedule.kind === "once") {
      nextRunAt = task.schedule.at;
    }
  }
  const finished = runs.filter((run) => run.status !== "running" && run.status !== "skipped");
  return {
    ...task,
    nextRunAt,
    lastRun: runs.length ? runs[runs.length - 1] : null,
    deliveredSessionIds: deliveredSessions(runs),
    unreadRuns: finished.filter((run) => run.sessionId && !run.seenAt).length,
  };
}

/** Shared guard for routes that change anything. Returns a response to send, or null to go on. */
export function rejectUnsafeWrite(req: Request, options: { json?: boolean } = {}): NextResponse | null {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (options.json !== false && !hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  return null;
}

export function errorResponse(error: unknown): NextResponse {
  if (isValidationError(error)) {
    return NextResponse.json({
      error: error.message,
      code: "validation",
      ...(error.key ? { key: error.key, ...(error.params ? { params: error.params } : {}) } : {}),
    }, { status: 400 });
  }
  return NextResponse.json(
    { error: errorMessage(error) },
    { status: 500 },
  );
}

/**
 * A scheduler refusal that crossed the runtime socket keeps its code in the error's `data`: the
 * scheduler's `not_found` / `already_running` and the lease's `owner_live` are three different
 * HTTP answers, and no sentence can be re-mapped into them safely. Returns null when the error is
 * not one of those, so the caller's local mapping (the same refusals raised in-process by the
 * fallback scheduler) still applies.
 */
export function schedulerErrorResponse(error: unknown): NextResponse | null {
  const data = (error as { data?: Record<string, unknown> } | null)?.data;
  const code = typeof data?.code === "string" ? data.code : null;
  if (!code) return null;
  if (code === "not_found") {
    return NextResponse.json({ error: errorMessage(error), code }, { status: 404 });
  }
  if (code === "already_running" || code === "owner_live") {
    return NextResponse.json(
      { error: errorMessage(error), code, ...(data?.ownerInfo ? { ownerInfo: data.ownerInfo } : {}) },
      { status: 409 },
    );
  }
  return null;
}
