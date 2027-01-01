/**
 * The web process's side of a scheduler that runs in the Pi SDK runtime.
 *
 * Three jobs, and one rule behind all of them: **the runtime decides, this process mirrors.**
 *
 *  1. **Forward the runtime's scheduled-task frames into this process's event bus**
 *     (`emitScheduledTaskEvent`), so every consumer the feature already had - the Scheduled page's
 *     SSE, the sidebar's badge, `run-index.ts`, the Tasks calendar, the Send Later waiting card -
 *     reads the runtime's scheduler as if it were the page's own. The frames are the scheduler's
 *     own `ScheduledTaskEvent` objects, published on the runtime's replay-sequenced stream, so a
 *     web process that reconnects replays the runs it missed.
 *  2. **Decide whether this process must run the clock itself** (`webSchedulerRule` in
 *     `ownership.ts`): a runtime that is absent, an older build with no scheduler methods, a
 *     runtime whose environment switched the schedule off, and `PI_SCHEDULER_OWNER=web` all leave
 *     the web process as the only clock. The reason is kept, because "the runtime owns the
 *     schedule" and "the runtime is not running" are different sentences to show a user.
 *  3. **Answer the three asks** a page makes of a scheduler: status, run now, takeover. A page that
 *     acted on a mirror could start a run the owner does not know about, so those never touch the
 *     mirror.
 *
 * A scheduled run also *creates sessions*, and the web process caches the session list. The runtime
 * publishes a `sessions_changed` frame for every run whose session appeared; this file invalidates
 * on it. Without that, a task that ran at 03:00 made a conversation the sidebar kept not showing.
 */
import {
  RuntimeClientError,
  getRuntimeSchedulerStatus,
  runtimeSchedulerRunNow,
  runtimeSchedulerTakeover,
  subscribeGlobalEvents,
  subscribeRuntimeStatus,
} from "../runtime-client";
import { emitScheduledTaskEvent } from "./events";
import { getScheduler, startScheduler, stopScheduler, webSchedulerIsOwner } from "./index";
import {
  isUnknownMethodError,
  readSchedulerOwnerMode,
  schedulerDisabled,
  webSchedulerRule,
  type WebFallbackReason,
} from "./ownership";
import type { RuntimeSchedulerStatus } from "./service-runtime";
import type { ScheduledTaskEvent } from "./types";

const BRIDGE_KEY = Symbol.for("pi-web:scheduled-task-runtime-bridge");

export interface SchedulerBridgeSnapshot {
  /** Which process fires this store's tasks right now. */
  ownerKind: "runtime" | "web";
  /** True when the owner process currently holds the lease. */
  owner: boolean;
  /** Why the web process owns it, when it does; why the runtime does not, when it cannot. */
  reason: WebFallbackReason;
  /** The runtime's own report, or null when it answered nothing usable. */
  runtimeStatus: RuntimeSchedulerStatus | null;
  /** True while this process is ticking. */
  webSchedulerRunning: boolean;
}

interface BridgeState {
  release: () => void;
  runtimeStatus: RuntimeSchedulerStatus | null;
  /** null = never answered; true = owns the schedule; false = cannot (absent, old build, switched off). */
  runtimeSupportsScheduler: boolean | null;
  /** True when a live runtime answered a scheduler status at all - refusal included. */
  runtimeAnswered: boolean;
  reason: WebFallbackReason;
  webSchedulerRunning: boolean;
  probeSeq: number;
}

function holder(): { [BRIDGE_KEY]?: BridgeState } {
  return globalThis as unknown as { [BRIDGE_KEY]?: BridgeState };
}

function state(): BridgeState {
  const host = holder();
  host[BRIDGE_KEY] ??= {
    // The not-started marker `startScheduledTaskBridge` compares against. Any fresh stub
    // function would pass that `!== noopRelease` guard on the process's first call, so the
    // bridge - the frame forwarder, the owner probe, the fallback rule - has never started at
    // boot: the runtime fires a Send Later run, publishes its `run_started`/`run_finished`
    // frames on its stream, nothing forwards them into this process, and the sidebar's
    // synthetic Send Later row sits beside the conversation's running row forever.
    release: noopRelease,
    runtimeStatus: null,
    runtimeSupportsScheduler: null,
    runtimeAnswered: false,
    reason: "runtime-absent",
    webSchedulerRunning: false,
    probeSeq: 0,
  };
  return host[BRIDGE_KEY];
}

/** The status of the runtime's scheduler, in the shape the fallback rule can use. */
async function probeRuntime(): Promise<void> {
  const current = state();
  const seq = ++current.probeSeq;
  try {
    const status = await getRuntimeSchedulerStatus();
    if (current.probeSeq !== seq) return;
    current.runtimeStatus = status;
    current.runtimeAnswered = true;
    // A runtime that answers "I am not running a scheduler" (its environment said so) is a runtime
    // that will not fire the tasks: the web process has to, and the page has to say which.
    current.runtimeSupportsScheduler = status.enabled && status.kind === "runtime";
  } catch (error) {
    if (current.probeSeq !== seq) return;
    current.runtimeStatus = null;
    // The call reached the runtime and was refused: that is an answer, and a runtime that answers is
    // a runtime that exists - the client's self-reported `state` is a weaker fact than this.
    current.runtimeAnswered = !(error instanceof RuntimeClientError
      && (error.code === "runtime_unavailable" || error.code === "runtime_disconnecting" || error.code === "timeout"));
    const unavailable = error instanceof RuntimeClientError
      && (error.code === "runtime_unavailable" || error.code === "runtime_disconnecting" || error.code === "timeout");
    if (isUnknownMethodError(error) || (error instanceof RuntimeClientError && error.code === "bad_request")) {
      current.runtimeSupportsScheduler = false;
    } else if (unavailable) {
      current.runtimeSupportsScheduler = null;
    } else {
      // A refusal we cannot classify is a runtime that is answering: do not start a second clock
      // on the strength of a call that failed for a reason nobody can name.
      current.runtimeSupportsScheduler = true;
    }
  }
  await applyRule();
}

/**
 * Ask the runtime who owns the clock, apply the fallback rule, and answer - awaitably.
 *
 * The probe is fire-and-forget on a connect and on a 5 s poll; a caller that is about to answer a
 * question the owner decides ("run this now", "who is firing my tasks") needs the answer, not a
 * promise it cannot wait for.
 */
export async function refreshSchedulerOwner(): Promise<SchedulerBridgeSnapshot> {
  await probeRuntime();
  return schedulerOwnerSnapshot();
}

/** Start or stop this process's clock, and record why. */
async function applyRule(): Promise<void> {
  const current = state();
  // "The runtime answered my status call" is the fact the rule wants. The client's own state is
  // derived from a socket and lags the truth in both directions.
  const connected = current.runtimeAnswered;
  const decision = webSchedulerRule({
    mode: readSchedulerOwnerMode(),
    disabled: schedulerDisabled(),
    runtimeConnected: connected,
    runtimeSupportsScheduler: current.runtimeSupportsScheduler,
  });
  current.reason = decision.reason;
  if (decision.run && !current.webSchedulerRunning) {
    current.webSchedulerRunning = true;
    startScheduler();
  } else if (!decision.run && current.webSchedulerRunning) {
    current.webSchedulerRunning = false;
    // Release the lease, do not keep it: the runtime takes over on its next tick, and a web process
    // that stops ticking while still holding the lease strands the schedule for the lease's whole
    // takeover window (90 s), which is the pause a user reads as "the task did not fire".
    await stopScheduler().catch(() => undefined);
  }
}

/**
 * Start the bridge (idempotent).
 *
 * The runtime's frames arrive on the stream this process already holds for every session, so
 * forwarding them costs no new connection - the browser's six per origin are already spoken for
 * (`lib/app-events/topics.ts` is why).
 */
export function startScheduledTaskBridge(): () => void {
  const current = state();
  if (current.release !== noopRelease) {
    return () => releaseScheduledTaskBridge();
  }
  const releases: (() => void)[] = [];

  // The scheduler's events, forwarded into the bus the routes and the pages already subscribe to.
  releases.push(subscribeGlobalEvents(["scheduled_task_event"], (frame) => {
    const event = frame.payload as ScheduledTaskEvent | null;
    if (!event || typeof event !== "object" || typeof (event as { type?: unknown }).type !== "string") return;
    emitScheduledTaskEvent(event);
  }));

  // A run that opened a session changed the session list; the list cache must go cold.
  releases.push(subscribeGlobalEvents(["sessions_changed"], () => {
    void import("../session-reader")
      .then((module) => module.invalidateSessionListCache())
      .catch(() => undefined);
  }));

  // Connect/disconnect is the trigger for the fallback rule; a runtime that comes back owns the
  // schedule again, and this process must stop ticking the moment that is true.
  // Gate the probe on an actual transition. `setState` fires every status listener on any
  // field change (`pid`, `connectedAt`, `lastError`), and `probeRuntime`'s own request drives
  // the connect machinery - probe, transition, probe - so an ungated listener is a self-
  // amplifying loop: measured ~134 scheduler probes per second, the app-events queue at its
  // 512 KB cap dropping frames, and the sidebar going stale exactly when a task fires.
  releases.push(subscribeRuntimeStatus((status) => {
    const bs = state();
    const last = bs.runtimeStatus;
    const nowConnected = status.state === "connected";
    const wasConnected = last?.kind === "runtime";
    if (nowConnected === wasConnected && status.pid === (last?.pid ?? null)) return;
    void probeRuntime();
  }));

  current.release = () => {
    for (const release of releases) {
      try { release(); } catch { /* a stream that already ended */ }
    }
    current.release = noopRelease;
  };

  void probeRuntime();
  return () => releaseScheduledTaskBridge();
}

function noopRelease(): void {}

export function releaseScheduledTaskBridge(): void {
  const current = state();
  current.release();
}

/** The page's answer to "who is firing my tasks, and is it running?". */
export function schedulerOwnerSnapshot(): SchedulerBridgeSnapshot {
  const current = state();
  const runtimeOwns = Boolean(current.runtimeStatus?.owner);
  const webOwns = webSchedulerIsOwner();
  // Capability is not ownership. When the runtime supports scheduling but the lease is held by
  // this web process, route manual execution to the actual lease holder rather than the runtime.
  const ownerKind: "runtime" | "web" = runtimeOwns
    ? "runtime"
    : webOwns
      ? "web"
      : current.runtimeSupportsScheduler === true ? "runtime" : "web";
  const owner = runtimeOwns || webOwns;
  return {
    ownerKind,
    owner,
    reason: current.reason,
    runtimeStatus: current.runtimeStatus,
    webSchedulerRunning: current.webSchedulerRunning,
  };
}

/** Ask the owner to start a task now. A page never starts a run the owner does not know about. */
export async function runScheduledTaskNow(taskId: string): Promise<{ run: unknown }> {
  const snapshot = schedulerOwnerSnapshot();
  if (snapshot.ownerKind === "runtime") {
    try {
      return await runtimeSchedulerRunNow(taskId);
    } catch (error) {
      // The runtime went away between the probe and the ask. Run it here: the task was asked for,
      // and a refused run because a daemon restarted mid-click is the worse answer.
      if (error instanceof RuntimeClientError
        && (error.code === "runtime_unavailable" || error.code === "runtime_disconnecting")) {
        const { run, done } = await getScheduler().runNow(taskId);
        done.catch(() => undefined);
        return { run };
      }
      throw error;
    }
  }
  const { run, done } = await getScheduler().runNow(taskId);
  done.catch(() => undefined);
  return { run };
}

/** Take the schedule. Routed to the owner, because the lease is the owner's to give up. */
export async function takeoverScheduledTaskScheduler(): Promise<boolean> {
  const snapshot = schedulerOwnerSnapshot();
  if (snapshot.ownerKind === "runtime") {
    try {
      return await runtimeSchedulerTakeover();
    } catch (error) {
      if (error instanceof RuntimeClientError && (error.code === "runtime_unavailable" || error.code === "runtime_disconnecting")) {
        await applyRule();
        return getScheduler().takeover();
      }
      throw error;
    }
  }
  return getScheduler().takeover();
}

