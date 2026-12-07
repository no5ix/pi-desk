/**
 * Who runs the schedule, and how that is decided.
 *
 * Two processes can tick the same store: the Pi SDK runtime (the durable one - it outlives a web
 * restart, a Ctrl-C and an `npm ci`) and the web process (the disposable one, which is where the
 * schedule lived when there was no separate runtime at all). The lease file already makes that
 * safe, so this file only has to answer one question honestly: **which one should be trying**.
 *
 * The runtime is preferred, because a task that fires while the web server is down is the whole
 * point: a Send Later prompt scheduled for 09:00 must arrive at 09:00, and the server the user
 * pressed the button in may not exist then. The web process is the fallback, and it has to exist:
 * a runtime that is not running, a runtime from an older build that has no scheduler methods, and
 * `PI_SCHEDULER_OWNER=web` all leave the web process as the only clock, and a schedule that never
 * fires is worse than a schedule that needs the server.
 */
export type SchedulerOwnerMode = "auto" | "runtime" | "web";

export const SCHEDULER_OWNER_ENV = "PI_SCHEDULER_OWNER";
/** Kept from the first shape of this feature: one switch that stops the schedule entirely. */
export const SCHEDULER_DISABLED_ENV = "PI_WEB_DISABLE_SCHEDULER";

export function readSchedulerOwnerMode(env: NodeJS.ProcessEnv = process.env): SchedulerOwnerMode {
  const raw = (env[SCHEDULER_OWNER_ENV] ?? "").trim().toLowerCase();
  if (raw === "web" || raw === "runtime" || raw === "auto") return raw;
  return "auto";
}

/** True when this process must not tick at all (`PI_WEB_DISABLE_SCHEDULER=1`). */
export function schedulerDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[SCHEDULER_DISABLED_ENV] === "1";
}

/** Should the runtime process start a scheduler? */
export function runtimeShouldSchedule(env: NodeJS.ProcessEnv = process.env): boolean {
  if (schedulerDisabled(env)) return false;
  return readSchedulerOwnerMode(env) !== "web";
}

/**
 * Why the web process owns the schedule, when it does.
 *
 * The reason is what the page shows: "the runtime is not running", "this runtime is from an older
 * build", "you asked for the web process to own it" are three different sentences, and a user who
 * sees "another window owns the schedule" while no window is running the schedule is being lied to.
 */
export type WebFallbackReason =
  | "runtime-supported"
  | "runtime-absent"
  | "runtime-unsupported"
  | "runtime-refused"
  | "owner-mode-web"
  | "disabled";

/** The rule, with no I/O in it: what the web process should do, given what the runtime answered. */
export function webSchedulerRule(
  facts: { mode: SchedulerOwnerMode; disabled: boolean; runtimeConnected: boolean; runtimeSupportsScheduler: boolean | null },
): { run: boolean; reason: WebFallbackReason } {
  if (facts.disabled) return { run: false, reason: "disabled" };
  if (facts.mode === "runtime") return { run: false, reason: "runtime-supported" };
  if (facts.mode === "web") return { run: true, reason: "owner-mode-web" };
  if (!facts.runtimeConnected) return { run: true, reason: "runtime-absent" };
  if (facts.runtimeSupportsScheduler === false) return { run: true, reason: "runtime-unsupported" };
  if (facts.runtimeSupportsScheduler === null) return { run: true, reason: "runtime-absent" };
  return { run: false, reason: "runtime-supported" };
}

/** A runtime that answers `unknown_method` has no scheduler: an older build, not a broken one. */
export function isUnknownMethodError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "unknown_method") return true;
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === "string" && /unknown[_ ]method/i.test(message);
}

/**
 * The sentence a page shows when the runtime owns the schedule. The runtime is a separate process
 * with its own pid and log, so the row names it the way the lease row names a pid.
 */
export const RUNTIME_OWNER_NOTICE = "The Pi runtime is running the schedule, so tasks fire with the web server closed. You can still edit tasks and run them here.";
