import { Scheduler } from "./scheduler";
import { liveRunnerDeps } from "./runtime";
import { subscribeScheduledTaskEvents } from "./events";
import { claimScheduledNotice, deliverScheduledNotice } from "./announce";
import type { ScheduledTaskEvent } from "./types";

export * from "./types";
export {
  RunRejectedError,
  Scheduler,
  SchedulerTakeoverError,
  isRunRejectedError,
  isSchedulerTakeoverError,
} from "./scheduler";
export { subscribeScheduledTaskEvents, emitScheduledTaskEvent } from "./events";
export {
  SCHEDULER_OWNER_ENV,
  SCHEDULER_DISABLED_ENV,
  readSchedulerOwnerMode,
  schedulerDisabled,
  runtimeShouldSchedule,
  webSchedulerRule,
  isUnknownMethodError,
  RUNTIME_OWNER_NOTICE,
  type SchedulerOwnerMode,
  type WebFallbackReason,
} from "./ownership";

const SCHEDULER_KEY = Symbol.for("pi-web:scheduler");
const WEB_ANNOUNCER_KEY = Symbol.for("pi-web:scheduled-task-web-announcer");

/**
 * The web process's own scheduler: the **fallback** clock.
 *
 * The Pi SDK runtime owns the schedule whenever it can (`lib/scheduled-tasks/service-runtime.ts`
 * starts it there, and `lib/scheduled-tasks/ownership.ts` is the one rule both processes read),
 * because a task due at 09:00 must fire at 09:00 with the Next server closed. This instance is
 * what runs when the runtime cannot: it is not running, it is an older build with no scheduler
 * methods, the environment put the web in charge, or the runtime is shutting down.
 *
 * It is held on `globalThis` because instrumentation (which starts it) and the route handlers
 * (which use it) are separate module graphs.
 */
export function getScheduler(): Scheduler {
  const holder = globalThis as unknown as Record<symbol, Scheduler | undefined>;
  return (holder[SCHEDULER_KEY] ??= new Scheduler({ runnerDeps: liveRunnerDeps }));
}

export function startScheduler(): Scheduler {
  const scheduler = getScheduler();
  ensureWebSchedulerAnnouncements();
  scheduler.start();
  return scheduler;
}

/** Stop ticking and release the lease, so the runtime's scheduler takes the schedule over cleanly. */
export async function stopScheduler(): Promise<void> {
  await getScheduler().stop();
}

/** True while this process is the one firing tasks. */
export function webSchedulerIsOwner(): boolean {
  const holder = globalThis as unknown as Record<symbol, Scheduler | undefined>;
  return holder[SCHEDULER_KEY]?.isOwner() ?? false;
}

/**
 * The web-side announcer, installed once, as the **first** listener of the scheduler's bus.
 *
 * Two halves, and the order is the whole design:
 *
 *  - `claimScheduledNotice` is synchronous, so this listener stamps `announced: true` on the event
 *    before the page's SSE listener serialises it. The page then skips both the banner and the
 *    completion tone, because a notice it did not deliver is not its news to sound.
 *  - The claim is the exclusive marker in the shared store, so a run the **runtime** announced
 *    (frames forwarded to this process, the same run, the same marker) is denied here, and a web
 *    server that comes back up does not announce yesterday's run again.
 */
function ensureWebSchedulerAnnouncements(): void {
  const holder = globalThis as unknown as Record<symbol, boolean | undefined>;
  if (holder[WEB_ANNOUNCER_KEY]) return;
  holder[WEB_ANNOUNCER_KEY] = true;
  subscribeScheduledTaskEvents((event: ScheduledTaskEvent) => {
    if (!("runId" in event)) return;
    if (!claimScheduledNotice(event)) return;
    (event as { announced?: true }).announced = true;
    void deliverScheduledNotice(event).catch((error: unknown) => {
      console.warn("[pi-web] a scheduled run could not be announced:", error instanceof Error ? error.message : String(error));
    });
  });
}
