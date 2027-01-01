/**
 * The scheduled-task scheduler, running in the Pi SDK runtime process.
 *
 * `instrumentation-node.ts` used to be the only place a scheduler was started, which made the
 * schedule as durable as the web server: close the server and every cron task and every Send Later
 * prompt stopped being real until the next `npm run dev`. The runtime is the process that survives
 * that - it is the user's daemon, it owns the session registry a run needs, and it keeps ticking
 * while no page and no server exists. So the clock moved here, next to the sessions it prompts
 * (`lib/scheduled-tasks/in-process.ts` is the seam), and the web process became a client of it.
 *
 * What stays in the scheduler's own hands, unchanged: the lease (`~/.pi/agent/scheduled-tasks/scheduler.lock`,
 * pid plus heartbeat), the store, catch-up, overlap, auto-pause, the run index. Nothing here
 * re-implements them; this file starts one `Scheduler`, publishes what it says, and answers the
 * page's three asks (status, run now, takeover).
 *
 * Events leave through `publish`, and the finished run is announced **before** its frame is
 * published, so the page that receives the frame is told in the same breath that the notice already
 * went out on push, ntfy and the Mac's Notification Center (`announced: true`).
 */
import { Scheduler, type StartedRun } from "./scheduler";
import { inProcessRunnerDeps } from "./in-process";
import { subscribeScheduledTaskEvents } from "./events";
import { listRuns, listTasks } from "./store";
import { announceScheduledTaskEvent } from "./announce";
import { readSchedulerOwnerMode, runtimeShouldSchedule, type SchedulerOwnerMode } from "./ownership";
import type { LeaseInfo } from "./lease";
import type { RunnerDeps } from "./runner";
import type { ScheduledTaskEvent } from "./types";

const SERVICE_KEY = Symbol.for("pi-web:scheduled-task-runtime-service");

export interface RuntimeSchedulerStatus {
  /** Names the process the page is talking to, so the owner row never reads like a window. */
  kind: "runtime";
  pid: number;
  owner: boolean;
  ownerInfo: LeaseInfo | null;
  activeRuns: number;
  tickMs: number;
  enabled: boolean;
  ownerMode: SchedulerOwnerMode;
}

export interface RuntimeSchedulerServiceOptions {
  /** Test seam: a scheduler that runs a fake session. */
  runnerDeps?: RunnerDeps;
  agentDir?: string;
  tickMs?: number;
  /** Every event the scheduler emits, after the announcement has been attempted. */
  publish?: (event: ScheduledTaskEvent) => void;
  /** False for a service that schedules and says nothing to the channels. Default true. */
  announce?: boolean;
  /** The lease's owner pid and the scheduler's clock, injectable for tests. */
  pid?: number;
  now?: () => Date;
  log?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
}

export interface RuntimeSchedulerService {
  readonly scheduler: Scheduler;
  status(): RuntimeSchedulerStatus;
  runNow(taskId: string): Promise<StartedRun>;
  takeover(): Promise<boolean>;
  tick(): Promise<void>;
  stop(): Promise<void>;
}

function hasRun(event: ScheduledTaskEvent): boolean {
  // Preparation is a UI handshake, not an announcable run. Its runId only pairs the
  // presentation row with the later run_started/run_finished frames.
  return event.type !== "run_preparing"
    && "runId" in event
    && typeof (event as { runId?: unknown }).runId === "string";
}

/** Retry finished runs whose notification did not complete before a crash or channel failure. */
function retryPendingNotices(agentDir: string | undefined, log: (line: string) => void, publish: (event: ScheduledTaskEvent) => void): void {
  try {
    for (const task of listTasks(agentDir)) {
      for (const run of listRuns(task.id, agentDir)) {
        if (run.status === "running" || run.status === "skipped" || run.notifiedAt) continue;
        const event: ScheduledTaskEvent = {
          type: "run_finished", taskId: task.id, taskName: task.name, runId: run.runId,
          trigger: run.trigger, status: run.status,
          ...(run.sessionId ? { sessionId: run.sessionId } : {}),
          ...(run.error ? { error: run.error } : {}),
          ...(run.errorCode ? { errorCode: run.errorCode } : {}),
          ...(run.errorParams ? { errorParams: run.errorParams } : {}),
        };
        void announceScheduledTaskEvent(event, { ...(agentDir ? { agentDir } : {}), log }).then((outcome) => {
          if (outcome.claimed && outcome.complete) publish(markAnnounced(event));
        }, (error: unknown) => log(`[pi-web] a pending scheduled notice could not be retried: ${error instanceof Error ? error.message : String(error)}`));
      }
    }
  } catch (error) {
    log(`[pi-web] pending scheduled notices could not be scanned: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The same event, marked as announced, for the page that must not raise the notice a second time. */
function markAnnounced(event: ScheduledTaskEvent): ScheduledTaskEvent {
  return { ...event, announced: true } as ScheduledTaskEvent;
}

function holder(): Record<symbol, RuntimeSchedulerService | undefined> {
  return globalThis as unknown as Record<symbol, RuntimeSchedulerService | undefined>;
}

/**
 * Start (or return the running) scheduler.
 *
 * `runtimeShouldSchedule` is the switch: `PI_SCHEDULER_OWNER=web` and `PI_WEB_DISABLE_SCHEDULER=1`
 * both leave this process with no clock, and the web process takes the lease in that case
 * (`lib/scheduled-tasks/ownership.ts` is the one rule both sides read).
 */
export function startRuntimeSchedulerService(options: RuntimeSchedulerServiceOptions = {}): RuntimeSchedulerService | null {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => console.warn(line));
  const existing = holder()[SERVICE_KEY];
  if (existing) return existing;
  if (!runtimeShouldSchedule(env)) {
    log(`[pi-web] the scheduled-task scheduler is off for this runtime (PI_SCHEDULER_OWNER=${readSchedulerOwnerMode(env)}, PI_WEB_DISABLE_SCHEDULER=${env.PI_WEB_DISABLE_SCHEDULER ?? ""}).`);
    return null;
  }

  const scheduler = new Scheduler({
    runnerDeps: options.runnerDeps ?? inProcessRunnerDeps,
    ...(options.agentDir ? { agentDir: options.agentDir } : {}),
    ...(options.tickMs ? { tickMs: options.tickMs } : {}),
    ...(options.pid ? { pid: options.pid } : {}),
    ...(options.now ? { now: options.now } : {}),
  });

  // The announcement is the half of this service that talks to the world outside the process. It is
  // on by default - a run nobody is told about is the bug the feature exists to fix - and
  // `PI_RUNTIME_SCHEDULER_ANNOUNCE=0` is the switch a test and a staging machine need, because a
  // scheduler that announces in a test sends real pushes to the user's real devices.
  const announceWanted = options.announce !== false && env.PI_RUNTIME_SCHEDULER_ANNOUNCE !== "0";
  const publish = (event: ScheduledTaskEvent): void => {
    try {
      options.publish?.(event);
    } catch (error) {
      // A page's stream ending is not a reason to stop scheduling.
      log(`[pi-web] a scheduled-task event could not be published: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const unsubscribeEvents = subscribeScheduledTaskEvents((event) => {
    if (!announceWanted || !hasRun(event)) {
      publish(event);
      return;
    }
    // Announce first, publish second: the frame carries the fact that the notice went out, and a
    // page that opens the Scheduled stream a second later reads the same truth.
    void announceScheduledTaskEvent(event, {
      ...(options.agentDir ? { agentDir: options.agentDir } : {}),
      log,
    }).then((outcome) => {
      publish((outcome.complete || outcome.skipped === "already-announced") ? markAnnounced(event) : event);
    }, (error: unknown) => {
      log(`[pi-web] a scheduled run could not be announced: ${error instanceof Error ? error.message : String(error)}`);
      publish(event);
    });
  });

  scheduler.start();
  const retryNotices = () => retryPendingNotices(options.agentDir, log, publish);
  retryNotices();
  const noticeRetryTimer = setInterval(retryNotices, 60_000);
  noticeRetryTimer.unref?.();
  const service: RuntimeSchedulerService = {
    scheduler,
    status(): RuntimeSchedulerStatus {
      return {
        kind: "runtime",
        pid: process.pid,
        owner: scheduler.isOwner(),
        ownerInfo: scheduler.ownerInfo(),
        activeRuns: scheduler.activeRunCount(),
        tickMs: options.tickMs ?? 30_000,
        enabled: true,
        ownerMode: readSchedulerOwnerMode(env),
      };
    },
    runNow(taskId: string): Promise<StartedRun> {
      return scheduler.runNow(taskId);
    },
    async takeover(): Promise<boolean> {
      // The lease is per process, and this process is the scheduler: `takeover()` runs a tick, so
      // it takes the lease when nobody alive holds it and refuses when another process does.
      return scheduler.takeover();
    },
    tick(): Promise<void> {
      return scheduler.tick();
    },
    async stop(): Promise<void> {
      clearInterval(noticeRetryTimer);
      unsubscribeEvents();
      await scheduler.stop();
      if (holder()[SERVICE_KEY] === service) delete holder()[SERVICE_KEY];
    },
  };
  holder()[SERVICE_KEY] = service;
  log(`[pi-web] the scheduled-task scheduler is running in the runtime (pid ${String(process.pid)}).`);
  return service;
}

/** The running service, or null when this runtime has no scheduler (disabled by the environment). */
export function getRuntimeSchedulerService(): RuntimeSchedulerService | null {
  return holder()[SERVICE_KEY] ?? null;
}

/** Stop the scheduler and release the lease, so the web process's fallback can take it over. */
export async function stopRuntimeSchedulerService(): Promise<void> {
  const service = holder()[SERVICE_KEY];
  if (!service) return;
  await service.stop();
}
