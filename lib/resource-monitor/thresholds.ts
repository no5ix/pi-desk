/**
 * The dashboard's pressure bands, in the one place they exist.
 *
 * The rule that made this a module: a threshold written in a card is a threshold the monitor does
 * not know about, and the page then states a band the app does not apply. So the dashboard renders
 * what {@link classifyPressure} says, and every band here is either **an existing trigger the app
 * already acts on**, named by the code that owns it, or a band this file declares once and the UI
 * never restates.
 *
 * What is already an existing trigger:
 *
 *  - the web valve's own budget — `PI_WEB_MEMORY_BUDGET_MB` against managed memory
 *    (`lib/server-memory.ts`); over it, the app is *already releasing*. That is the critical band,
 *    because it is not a prediction, it is a running valve.
 *  - the runtime's heap-pressure policy — `PI_RUNTIME_HEAP_PRESSURE_MB` is a **byte** mark and is
 *    **off** by default, and `pressureActive` says when it is releasing (`runtime/host.ts`,
 *    `lib/runtime-memory-settings.mjs`). Its high-water byte figure is in the memory report, so the
 *    dashboard reads the number the runtime acts on rather than inventing a ratio.
 *  - SSE backpressure — `SSE_HIGH_WATER_MARK_BYTES` (the queue a droppable frame is dropped past)
 *    and `resolveSseBacklogLimitBytes()` (the backlog at which the app **closes** the stream), both
 *    from `lib/sse-backpressure.ts`.
 *  - the runtime's replay and idempotency bounds — `RUNTIME_REPLAY_MAX_BYTES`,
 *    `RUNTIME_IDEMPOTENCY_MAX_BYTES`. Approaching a bound is the store telling you it is about to
 *    evict, which is a fact worth a band.
 *
 * What this file declares, and says so in the label:
 *
 *  - `WEB_APPROACH_RATIO` (0.8): a band *below* the existing budget, so the page has something to
 *    say before the valve runs. It is a fraction of the app's own number, not a new byte figure.
 *  - `SYSTEM_WARN_PERCENT` / `SYSTEM_CRITICAL_PERCENT`: no OS pressure object is readable from a
 *    Node process (see system-memory.ts), so these are this app's bands, stated once, on the only
 *    system figure that is measured — and they apply to no metric that is unavailable.
 *  - `CACHE_APPROACH_RATIO` (0.9): a cache at 90 % of its own bound, which the registry names.
 */

import type { PressureLevel, PressureReason, PressureState } from "./protocol.ts";

/** A fraction of the app's own managed-memory budget at which the page starts calling it elevated. */
export const WEB_APPROACH_RATIO = 0.8;
/**
 * The heap-utilization band this dashboard declares, for a process whose only ceiling is the heap it
 * was given: `heapUsed / heapTotal` for the runtime, `heapUsed / heap_size_limit` for the web process
 * (its budget is off). It is **not** a trigger the app acts on — the runtime's release policy is the
 * byte mark `PI_RUNTIME_HEAP_PRESSURE_MB`, off by default — so every reason raised at it says so.
 */
export const RUNTIME_HEAP_PRESSURE_RATIO = 0.72;
/** A store at this fraction of its declared bound. */
export const CACHE_APPROACH_RATIO = 0.9;
/** Machine memory. Declared here, applied only to a measured `percentUsed`. */
export const SYSTEM_WARN_PERCENT = 80;
export const SYSTEM_CRITICAL_PERCENT = 92;

export interface PressureInput {
  web: {
    /** `PI_WEB_MEMORY_BUDGET_MB`; 0 means the valve is off and the budget says nothing. */
    budgetMb: number;
    /** `heapTotal + max(external, arrayBuffers)` — the bytes the valve can act on. */
    managedBytes: number;
    heapLimit: number;
    heapUsed: number;
    overBudget: boolean;
  };
  system: {
    percentUsed: number | null;
  };
  sse: {
    highWaterMarkBytes: number;
    backlogLimitBytes: number;
    /**
     * Streams whose queue is past the high-water mark. Null when the stream registries did not
     * answer: an unknown count raises no band, because "the monitor cannot see the streams" is not
     * news about pressure.
     */
    nearThreshold: number | null;
    /** Streams past the backlog limit — the app is closing them. Null when the read failed. */
    overBacklogLimit: number | null;
  };
  runtime: {
    /** Null when the runtime is not answering: no runtime band, and the card says unavailable. */
    pressureEnabled: boolean;
    pressureHighWaterBytes: number;
    pressureActive: boolean;
    heapUsed: number | null;
    heapUtilization: number | null;
    replayBytes: number | null;
    replayMaxBytes: number | null;
    idempotencyBytes: number | null;
    idempotencyMaxBytes: number | null;
  } | null;
}

const LEVELS: Record<PressureLevel, number> = { normal: 0, elevated: 1, critical: 2 };

function maxLevel(levels: PressureLevel[]): PressureLevel {
  return levels.reduce((top, level) => (LEVELS[level] > LEVELS[top] ? level : top), "normal" as PressureLevel);
}

function bytes(n: number): string {
  if (!Number.isFinite(n)) return "—";
  const mb = n / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  if (mb >= 1) return `${Math.round(mb)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

/**
 * Classify one snapshot. Pure: the store hands it plain numbers, the test feeds it plain numbers,
 * and the UI never compares a number to a threshold of its own.
 */
export function classifyPressure(input: PressureInput): PressureState {
  const reasons: PressureReason[] = [];
  const { web, system, sse, runtime } = input;

  // The web process. Over budget is the valve running, which is the app saying "I am releasing".
  const budgetBytes = web.budgetMb > 0 ? web.budgetMb * 1024 * 1024 : 0;
  if (web.overBudget && budgetBytes > 0) {
    reasons.push({
      label: `Web process over its memory budget (${bytes(web.managedBytes)} of ${bytes(budgetBytes)})`,
      level: "critical",
      metric: "web.managedBytes",
      detail: "The pressure valve is running: sessions and caches are being released.",
    });
  } else if (budgetBytes > 0 && web.managedBytes >= WEB_APPROACH_RATIO * budgetBytes) {
    reasons.push({
      label: `Web process near its memory budget (${bytes(web.managedBytes)} of ${bytes(budgetBytes)})`,
      level: "elevated",
      metric: "web.managedBytes",
      detail: `Elevated at ${Math.round(WEB_APPROACH_RATIO * 100)} % of PI_WEB_MEMORY_BUDGET_MB, before the valve runs.`,
    });
  }
  if (budgetBytes === 0 && web.heapLimit > 0 && web.heapUsed >= RUNTIME_HEAP_PRESSURE_RATIO * web.heapLimit) {
    // The budget is off, so the only ceiling left is the one the process was started with.
    reasons.push({
      label: `Web heap at ${Math.round((web.heapUsed / web.heapLimit) * 100)} % of V8's limit (${bytes(web.heapUsed)} of ${bytes(web.heapLimit)})`,
      level: web.heapUsed >= 0.9 * web.heapLimit ? "critical" : "elevated",
      metric: "web.heapUsed",
      detail: "PI_WEB_MEMORY_BUDGET_MB is off, so this band is the heap the process was given; the 72 % mark is this dashboard's own early warning (thresholds.ts).",
    });
  }

  // The machine, on the only system figure that exists on this platform.
  if (system.percentUsed !== null) {
    if (system.percentUsed >= SYSTEM_CRITICAL_PERCENT) {
      reasons.push({
        label: `Machine memory at ${system.percentUsed} %`,
        level: "critical",
        metric: "system.percentUsed",
        detail: `Above this app's ${SYSTEM_CRITICAL_PERCENT} % band (declared in lib/resource-monitor/thresholds.ts).`,
      });
    } else if (system.percentUsed >= SYSTEM_WARN_PERCENT) {
      reasons.push({
        label: `Machine memory at ${system.percentUsed} %`,
        level: "elevated",
        metric: "system.percentUsed",
        detail: `Above this app's ${SYSTEM_WARN_PERCENT} % band (declared in lib/resource-monitor/thresholds.ts).`,
      });
    }
  }

  // Streams: the app's own backpressure thresholds, read from the module that enforces them.
  if (sse.overBacklogLimit !== null && sse.overBacklogLimit > 0) {
    reasons.push({
      label: `${sse.overBacklogLimit} SSE ${sse.overBacklogLimit === 1 ? "stream is" : "streams are"} over the backlog limit (${bytes(sse.backlogLimitBytes)})`,
      level: "critical",
      metric: "sse.overBacklogLimit",
      detail: "Past this limit the app closes the stream: a client that cannot read is not allowed to keep the queue.",
    });
  } else if (sse.nearThreshold !== null && sse.nearThreshold > 0) {
    reasons.push({
      label: `${sse.nearThreshold} SSE ${sse.nearThreshold === 1 ? "stream is" : "streams are"} past the high-water mark (${bytes(sse.highWaterMarkBytes)})`,
      level: "elevated",
      metric: "sse.nearThreshold",
      detail: "Droppable frames are being dropped; the queue is ahead of a slow client.",
    });
  }

  // The runtime, on the policy it already runs.
  if (runtime) {
    if (runtime.pressureActive) {
      reasons.push({
        label: "Pi runtime is under heap pressure",
        level: "critical",
        metric: "runtime.pressureActive",
        detail: "The runtime's idle-session release is active.",
      });
    } else if (runtime.pressureEnabled && runtime.heapUsed !== null && runtime.pressureHighWaterBytes > 0 && runtime.heapUsed >= runtime.pressureHighWaterBytes) {
      reasons.push({
        label: `Pi runtime heap at ${bytes(runtime.heapUsed)}, past its ${bytes(runtime.pressureHighWaterBytes)} water mark`,
        level: "elevated",
        metric: "runtime.heapUsed",
        detail: "PI_RUNTIME_HEAP_PRESSURE in force; the runtime releases idle sessions at this point.",
      });
    } else if (runtime.heapUtilization !== null && runtime.heapUtilization >= RUNTIME_HEAP_PRESSURE_RATIO * 100) {
      // `heapUtilization` is `heapUsed / heapTotal` — the share of the heap the runtime has actually
      // reserved — and the release policy triggers on a byte mark (`PI_RUNTIME_HEAP_PRESSURE_MB`),
      // off by default. So the reason names whose band this is: the dashboard's early warning, with
      // the policy's real state beside it. A sentence claiming the app releases at this percentage is
      // the failure this module exists to prevent, and the reader is left waiting for an action that
      // is never coming ("the runtime's heap-pressure policy acts at 72 % of V8's limit").
      const policy = runtime.pressureEnabled && runtime.pressureHighWaterBytes > 0
        ? `The runtime's release policy is armed at ${bytes(runtime.pressureHighWaterBytes)} of heap, not at this reading.`
        : "The runtime's release policy is off (PI_RUNTIME_HEAP_PRESSURE_MB), so nothing is released at this reading.";
      reasons.push({
        label: `Pi runtime heap at ${runtime.heapUtilization} % of its reservation`,
        level: "elevated",
        metric: "runtime.heapUtilization",
        detail: `${policy} The ${Math.round(RUNTIME_HEAP_PRESSURE_RATIO * 100)} % band is this dashboard's own early warning (lib/resource-monitor/thresholds.ts).`,
      });
    }
    for (const [name, value, max, metric] of [
      ["replay window", runtime.replayBytes, runtime.replayMaxBytes, "runtime.replayBytes"],
      ["idempotency cache", runtime.idempotencyBytes, runtime.idempotencyMaxBytes, "runtime.idempotencyBytes"],
    ] as const) {
      if (value === null || max === null || max <= 0) continue;
      if (value >= CACHE_APPROACH_RATIO * max) {
        reasons.push({
          label: `Pi runtime ${name} at ${Math.round((value / max) * 100)} % of its bound (${bytes(value)} of ${bytes(max)})`,
          level: "elevated",
          metric,
          detail: "Approaching a bound: the store is about to start evicting.",
        });
      }
    }
  }

  return {
    level: maxLevel(reasons.map((reason) => reason.level)),
    reasons,
    thresholds: {
      webBudgetMb: web.budgetMb,
      webHeapUtilizationWarn: Math.round(RUNTIME_HEAP_PRESSURE_RATIO * 100),
      webHeapUtilizationCritical: 90,
      systemPercentWarn: SYSTEM_WARN_PERCENT,
      systemPercentCritical: SYSTEM_CRITICAL_PERCENT,
      sseHighWaterMarkBytes: sse.highWaterMarkBytes,
      sseBacklogLimitBytes: sse.backlogLimitBytes,
      runtimePressureEnabled: runtime?.pressureEnabled ?? false,
      runtimePressureHighWaterBytes: runtime?.pressureHighWaterBytes ?? 0,
      runtimePressureActive: runtime?.pressureActive ?? false,
    },
  };
}
