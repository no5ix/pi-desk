/**
 * A scheduled run announces itself, from the process that ran it.
 *
 * The sentence a finished run is worth saying used to be a page's job: the run ended, the
 * browser's Scheduled stream heard `run_finished`, and `hooks/useScheduledRunNotifications.ts`
 * turned it into a notification. That is exactly the moment the user may not have a page - a task
 * that fires at 03:00 with the web server closed, a Send Later prompt that lands in a chat while
 * the laptop is shut and the runtime ticks on. A notice that needs a page is a notice that
 * quietly never happens.
 *
 * So the scheduler's own process announces: the same sentences (`describeRunNotification`), the
 * same three channels the conversation announcer uses (`lib/task-completion-server.ts`), and the
 * same rule that every channel names its task. It stamps the run record (`notifiedAt`) and the
 * event is published with `announced: true`, so the page that *is* open does not raise the same
 * notice twice - and plays no completion tone for a notice it did not deliver, the page's
 * standing rule (`components/SessionSidebar.test.mjs` pins the sibling of that rule).
 */
import { getLocalePlugin } from "../i18n/registry";
import { interpolateMessage } from "../i18n/format";
import type { TranslationParams } from "../i18n/types";
import { publishNtfyMessage, type NtfyPublishResult } from "../ntfy-publish";
import {
  raiseMacNotification,
  readLocalNotificationSettings,
  type LocalNotificationSettings,
} from "../local-notification";
import { notifyScheduledRun, type RunPushPayload, type PushDelivery } from "../web-push";
import { describeRunNotification, type RunNotification } from "./notification-text";
import { claimRunNotice, getRun, releaseRunNotice, updateRun } from "./store";
import type { ScheduledTaskEvent } from "./types";

/** How the finished run's sentence reached each channel. A channel that answered nothing is `null`. */
export interface AnnounceOutcome {
  /** True when this call acquired the in-flight claim for the run. */
  claimed: boolean;
  /** True only when all enabled channels completed; false means the runtime should retry. */
  complete?: boolean;
  push: PushDelivery | null;
  ntfy: NtfyPublishResult | null;
  local: boolean;
  /** Why nothing went out: the event wants no notice, or another owner already announced this run. */
  skipped?: "no-notice" | "already-announced";
}

export interface AnnounceEnv {
  push?: (payloadFor: (locale: string) => RunPushPayload | null) => Promise<PushDelivery>;
  ntfy?: (message: { title: string; body: string; priority: number }) => Promise<NtfyPublishResult>;
  local?: (options: { title: string; body: string; silent: boolean }) => Promise<boolean>;
  localSettings?: () => LocalNotificationSettings;
  now?: () => Date;
  log?: (line: string) => void;
  agentDir?: string;
}

/** The ntfy priority of a finished task: it is the message the user is waiting for. */
const NTFY_PRIORITY = 4;
const DELIVERY_RETRY_DELAYS_MS = [250, 1_000] as const;

const TERMINAL_STORE_WRITE_CODES = new Set(["EPERM", "EACCES", "EROFS"]);

/**
 * True when the push store itself cannot be written. The field case is the strict sandbox
 * refusing the atomic temp sibling of `web-push.json` from a container the process inherited:
 * the same write fails on every replay, so the 60-second notice retry would re-announce one
 * finished run forever. A blocked channel is settled and named, once; transient sends (a
 * network refusal, a timeout) stay retryable.
 */
export function isTerminalStoreWrite(error: unknown): boolean {
  const code = (error as (Partial<NodeJS.ErrnoException> | null | undefined))?.code;
  return typeof code === "string" && TERMINAL_STORE_WRITE_CODES.has(code);
}

async function retryDelivery<T>(channel: string, send: () => Promise<T>, log: (line: string) => void): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try { return await send(); }
    catch (error) {
      if (attempt >= DELIVERY_RETRY_DELAYS_MS.length) throw error;
      log(`[pi-web] scheduled ${channel} delivery failed (attempt ${attempt + 1}); retrying: ${error instanceof Error ? error.message : String(error)}`);
      await new Promise((resolve) => setTimeout(resolve, DELIVERY_RETRY_DELAYS_MS[attempt]));
    }
  }
}

/**
 * A server-side `t()` for one locale: the app's own message plugins, English as the fallback,
 * `{param}` interpolation - the rules `hooks/useI18n.tsx` applies in the page, minus React.
 */
export function serverTranslate(locale: string): (key: string, params?: TranslationParams) => string {
  const plugin = getLocalePlugin(locale);
  const fallback = getLocalePlugin("en");
  return (key, params) => {
    const message = plugin?.messages[key] ?? fallback?.messages[key];
    return message === undefined ? key : interpolateMessage(message, params ?? {});
  };
}

/** Where a scheduled notice points: its run's conversation, else the Scheduled page. */
function noticeUrl(notification: RunNotification): string {
  return notification.sessionId
    ? `/?session=${encodeURIComponent(notification.sessionId)}`
    : "/?view=scheduled";
}

/**
 * The push payload builder. The sentence is rebuilt per subscriber locale - a phone set to
 * Chinese reads Chinese, whatever the installation's own setting says - exactly as the
 * conversation announcer's `sessionPushPayload` does.
 */
function pushPayloadFor(event: ScheduledTaskEvent): (locale: string) => RunPushPayload | null {
  return (locale) => {
    const notification = describeRunNotification(event, serverTranslate(locale));
    if (!notification) return null;
    return {
      title: notification.title,
      body: notification.body,
      url: noticeUrl(notification),
      // One notification per run and kind, so a repeat replaces the first instead of stacking -
      // and the tag is the same string the page's own banner uses (`lib/notification-tags.ts`).
      tag: notification.tag,
    };
  };
}

/**
 * Take this run's notice, synchronously, and say whether the caller owns it.
 *
 * Sync on purpose. In the web process the claim runs as the *first* listener of the scheduler's
 * own event bus, so it can stamp `announced: true` on the event before the page's SSE listener
 * serialises it: the page then knows not to raise a notice the server is on its way to raising.
 * A claim that awaited would let the page notify first, which is the duplicate this file exists to
 * prevent.
 */
export function claimScheduledNotice(
  event: ScheduledTaskEvent,
  env: { agentDir?: string } = {},
): boolean {
  const runId = "runId" in event ? event.runId : null;
  if (!runId) return false;
  if (!describeRunNotification(event, serverTranslate("en"))) return false;
  const taskId = "taskId" in event ? event.taskId : null;
  if (!taskId || getRun(taskId, runId, env.agentDir)?.notifiedAt) return false;
  return claimRunNotice(runId, env.agentDir);
}

/**
 * Send the notice the caller claimed. Push, ntfy and the Mac's Notification Center - the three
 * channels that need no page - each in its own try, each named in the log.
 */
export async function deliverScheduledNotice(
  event: ScheduledTaskEvent,
  env: AnnounceEnv = {},
): Promise<AnnounceOutcome> {
  const log = env.log ?? ((line: string) => console.warn(line));
  const taskId = "taskId" in event ? event.taskId : null;
  const runId = "runId" in event ? event.runId : null;
  const settings = (env.localSettings ?? readLocalNotificationSettings)();
  const notification = describeRunNotification(event, serverTranslate(settings.locale));
  if (!notification || !taskId || !runId) {
    return { claimed: false, push: null, ntfy: null, local: false, skipped: "no-notice" };
  }

  let deliveryFailed = false;
  let pushBlocked: string | null = null;
  const outcome: AnnounceOutcome = { claimed: true, push: null, ntfy: null, local: false };
  const silent = !("status" in event) || event.status !== "succeeded";
  const priorChannels = getRun(taskId, runId, env.agentDir)?.notifiedChannels ?? {};
  const markChannel = (channel: "push" | "ntfy" | "local") => {
    const updated = updateRun(taskId, runId, (run) => ({
      ...run,
      notifiedChannels: { ...run.notifiedChannels, [channel]: true },
    }), env.agentDir);
    if (!updated) throw new Error(`Could not persist the ${channel} notification delivery state`);
  };

  if (!priorChannels.push) {
    try {
      const push = env.push ?? notifyScheduledRun;
      outcome.push = await retryDelivery("push", () => push(pushPayloadFor(event)), log);
      markChannel("push");
    } catch (error) {
      if (isTerminalStoreWrite(error)) {
        pushBlocked = error instanceof Error ? error.message : String(error);
        // Settle the channel so the 60-second replay does not re-announce one run forever;
        // the audit line below is what says the push never went out.
        try { markChannel("push"); } catch { /* an unwritable store settles by the log line only */ }
        log(`[pi-web] the scheduled push is blocked (the push store cannot be written): ${pushBlocked}; not retried`);
      } else {
        deliveryFailed = true;
        log(`[pi-web] the scheduled push failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  if (!priorChannels.ntfy) {
    try {
      const ntfy = env.ntfy ?? ((message) => publishNtfyMessage(message));
      outcome.ntfy = await retryDelivery("ntfy", () => ntfy({ title: notification.title, body: notification.body, priority: NTFY_PRIORITY }), log);
      markChannel("ntfy");
    } catch (error) {
      deliveryFailed = true;
      log(`[pi-web] the scheduled ntfy message failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (settings.enabled && !priorChannels.local) {
    try {
      const raise = env.local ?? ((options) => raiseMacNotification(options));
      outcome.local = await retryDelivery("macOS notification", () => raise({ title: notification.title, body: notification.body, silent }), log);
      // `false` is a deliberate skip (for example, onlyWhenUnfocused while the app is focused),
      // not a transport failure. A rejected call, unlike a false result, is retryable.
      markChannel("local");
    } catch (error) {
      deliveryFailed = true;
      log(`[pi-web] the scheduled macOS notification failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // The audit line. Three silently swallowed channels is how "no notification" became
  // unauditable for the conversation announcer, and a scheduled run has the same failure mode.
  const pushLine = outcome.push
    ? `push ${String(outcome.push.sent)}/${String(outcome.push.attempted)}`
      + (outcome.push.pruned ? ` pruned ${String(outcome.push.pruned)}` : "")
      + (outcome.push.skipped ? ` · ${String(outcome.push.skipped)} not asked (send budget)` : "")
    : pushBlocked
      ? `push blocked · ${pushBlocked}`
      : priorChannels.push ? "push already delivered" : "push not attempted";
  const ntfyLine = outcome.ntfy ? `ntfy ${outcome.ntfy.status}` : priorChannels.ntfy ? "ntfy already delivered" : "ntfy not attempted";
  const macLine = outcome.local ? "mac raised" : priorChannels.local ? "mac already delivered" : settings.enabled ? "mac not raised" : "mac off";
  log(`[pi-web] scheduled notice · ${notification.title} · ${notification.body} · ${pushLine} · ${ntfyLine} · ${macLine}`);
  // Stamp only after every enabled channel completed. Per-channel state is persisted immediately
  // after each success, so a retry skips completed channels and resumes only the failed delivery.
  if (!deliveryFailed) {
    try {
      const stamp = (env.now ?? (() => new Date()))().toISOString();
      updateRun(taskId, runId, (run) => ({ ...run, notifiedAt: stamp }), env.agentDir);
    } catch (error) {
      deliveryFailed = true;
      log(`[pi-web] the scheduled notice stamp could not be written: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  releaseRunNotice(runId, env.agentDir);
  outcome.complete = !deliveryFailed;
  return outcome;
}

/**
 * Announce one scheduled-task event on every channel, once.
 *
 * The claim is an exclusive file (`store.claimRunNotice`), so exactly one process - across a
 * runtime restart, across two checkouts, across the web's fallback - owns one run's notice. A run
 * stamped and not sent is a missed notice the run's own row still explains; two banners for one
 * finished task is a number the user stops trusting.
 */
export async function announceScheduledTaskEvent(
  event: ScheduledTaskEvent,
  env: AnnounceEnv = {},
): Promise<AnnounceOutcome> {
  if (!claimScheduledNotice(event, env)) {
    return { claimed: false, push: null, ntfy: null, local: false, skipped: "already-announced" };
  }
  return deliverScheduledNotice(event, env);
}
