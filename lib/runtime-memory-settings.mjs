// The runtime's memory settings: one place that reads the environment, so the process, the
// supervisor's report, the diagnostics and the documentation all describe the same numbers.
//
// Why `.mjs`, and why it imports nothing: `bin/runtime.mjs` is plain JavaScript on stock Node, and
// the supervisor's `status` / `memory` report has to print the same limits the runtime enforces. A
// `.mjs` that imports a `.ts` module cannot be loaded by stock Node, so this file is
// dependency-free and `lib/runtime-protocol.ts` imports **it**, re-exporting the defaults below as
// the wire constants. One number behind each name, on both sides of the process split. The pattern
// is the one `lib/runtime-install-stamp.mjs` set.
//
// Every setting here is a **retention bound** - bytes, counts, clocks - with a default that is safe
// on a machine being used. None of them is a process-memory ceiling, and the report says so: RSS
// includes allocator pages and native memory that no session release can hand back, so a policy
// keyed on RSS would destroy warm work in a process that had plenty of room.

const KB = 1024;
const MB = 1024 * KB;

// ---------------------------------------------------------------------------
// The defaults. `lib/runtime-protocol.ts` re-exports these as the wire constants.
// ---------------------------------------------------------------------------

/** The largest single event the replay window keeps. @see RUNTIME_REPLAY_MAX_FRAME_BYTES */
export const DEFAULT_REPLAY_MAX_FRAME_BYTES = 2 * MB;
/** The whole replay window's byte budget, for the ceiling's clamp. @see RUNTIME_REPLAY_MAX_BYTES */
export const DEFAULT_REPLAY_MAX_BYTES = 24 * MB;
/** The idempotency cache's total byte budget. @see RUNTIME_IDEMPOTENCY_MAX_BYTES */
export const DEFAULT_IDEMPOTENCY_MAX_BYTES = 16 * MB;
/** The largest answer the idempotency cache keeps. @see RUNTIME_IDEMPOTENCY_MAX_VALUE_BYTES */
export const DEFAULT_IDEMPOTENCY_MAX_VALUE_BYTES = 512 * KB;
/** The idempotency cache's key count. @see RUNTIME_IDEMPOTENCY_MAX_KEYS */
export const DEFAULT_IDEMPOTENCY_MAX_KEYS = 500;
/** The memory sample beat. @see RUNTIME_MEMORY_SAMPLE_INTERVAL_MS */
export const DEFAULT_MEMORY_SAMPLE_INTERVAL_MS = 60_000;
/** The memory sample ring's depth: 48 hours at the default one-minute interval. @see RUNTIME_MEMORY_MAX_SAMPLES */
export const DEFAULT_MEMORY_MAX_SAMPLES = 2_880;
/** The idle byte cap's clock. The byte budget itself belongs to `lib/idle-session-cap.ts`. */
export const DEFAULT_IDLE_SWEEP_INTERVAL_MS = 5 * 60_000;

function raw(env, name) {
  const value = (env?.[name] ?? process.env[name] ?? "").trim();
  return value === "" ? null : value;
}

function numberInRange(env, name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const value = raw(env, name);
  if (value === null) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    console.warn(`[pi-desk-runtime] invalid ${name} "${value}", using ${fallback}`);
    return fallback;
  }
  return parsed;
}

/**
 * `PI_RUNTIME_REPLAY_MAX_FRAME_MB`: the largest single event the replay window keeps, in MB.
 *
 * `0` removes the per-event ceiling, which leaves the window bounded only by its count and total
 * bytes - the shape that let one 40 MB tool result be the whole window. Clamped into the window's
 * own byte budget, because a ceiling above the budget enforces nothing.
 */
export function resolveReplayMaxFrameBytes(env = process.env) {
  const megabytes = numberInRange(env, "PI_RUNTIME_REPLAY_MAX_FRAME_MB", DEFAULT_REPLAY_MAX_FRAME_BYTES / MB, { min: 0, max: 1024 });
  if (megabytes === 0) return DEFAULT_REPLAY_MAX_BYTES;
  return Math.min(Math.round(megabytes * MB), DEFAULT_REPLAY_MAX_BYTES);
}

/** `PI_RUNTIME_MEMORY_SAMPLE_MS`: the sampling beat. `0` turns the trend history off. */
export function resolveMemorySampleIntervalMs(env = process.env) {
  return numberInRange(env, "PI_RUNTIME_MEMORY_SAMPLE_MS", DEFAULT_MEMORY_SAMPLE_INTERVAL_MS, { min: 0, max: 24 * 60 * 60_000 });
}

/** `PI_RUNTIME_MEMORY_SAMPLES`: how deep the ring is. Each sample is a handful of counters. */
export function resolveMemoryMaxSamples(env = process.env) {
  return Math.round(numberInRange(env, "PI_RUNTIME_MEMORY_SAMPLES", DEFAULT_MEMORY_MAX_SAMPLES, { min: 1, max: 20_000 }));
}

/**
 * `PI_RUNTIME_IDLE_SWEEP_MS`: how often the runtime re-runs its idle-session byte cap on a clock.
 *
 * The cap used to run only on events - a session registered, a session unwatched - and the web
 * process's periodic valve was left with no caller in the split, so a runtime whose sessions all
 * went idle at once never swept: every warm transcript stayed parsed until the next session event
 * happened to trigger a sweep. `0` turns the clock off and leaves the event hooks.
 */
export function resolveIdleSweepIntervalMs(env = process.env) {
  return numberInRange(env, "PI_RUNTIME_IDLE_SWEEP_MS", DEFAULT_IDLE_SWEEP_INTERVAL_MS, { min: 0, max: 24 * 60 * 60_000 });
}

/**
 * The heap-pressure policy, in bytes, plus the hysteresis that stops it oscillating.
 *
 * `PI_RUNTIME_HEAP_PRESSURE_MB` is the heapUsed trigger; `PI_RUNTIME_HEAP_RECOVER_MB` is the
 * heapUsed hysteresis-clear mark. Neither value is compared with session-file sizes. Once triggered,
 * each sweep releases at most `PI_RUNTIME_HEAP_PRESSURE_MAX_EVICT` eligible idle sessions (oldest
 * first); the runtime stays in pressure mode until measured heapUsed falls below the clear mark.
 * The default is **off** (0), because releasing a session has a cold-reopen cost.
 */
export function resolveHeapPressureSettings(env = process.env) {
  const highWaterMb = numberInRange(env, "PI_RUNTIME_HEAP_PRESSURE_MB", 0, { min: 0, max: 1_000_000 });
  const highWaterBytes = highWaterMb > 0 ? Math.max(MB, Math.round(highWaterMb * MB)) : 0;
  const recoverDefault = highWaterBytes > 0 ? Math.floor(highWaterBytes * 0.75) : 0;
  const recoverMb = numberInRange(env, "PI_RUNTIME_HEAP_RECOVER_MB", recoverDefault / MB, { min: 0, max: 1_000_000 });
  const recoverBytes = recoverMb > 0 ? Math.round(recoverMb * MB) : recoverDefault;
  return {
    enabled: highWaterBytes > 0,
    highWaterBytes,
    // Never recover above the trigger: that is the oscillation the hysteresis exists to stop.
    recoverBytes: highWaterBytes > 0
      ? Math.min(recoverBytes, Math.floor(highWaterBytes * 0.95))
      : 0,
    graceMs: numberInRange(env, "PI_RUNTIME_HEAP_PRESSURE_GRACE_MS", 60_000, { min: 0, max: 24 * 60 * 60_000 }),
    maxEvictionsPerSweep: Math.round(numberInRange(env, "PI_RUNTIME_HEAP_PRESSURE_MAX_EVICT", 4, { min: 1, max: 64 })),
  };
}

/**
 * The idempotency cache's bounds: keys, total bytes, and the largest answer it will keep.
 *
 * `PI_RUNTIME_IDEMPOTENCY_MAX_MB`, `PI_RUNTIME_IDEMPOTENCY_MAX_VALUE_MB` (`0` = no per-answer
 * ceiling), `PI_RUNTIME_IDEMPOTENCY_MAX_KEYS`.
 */
export function resolveIdempotencyLimits(env = process.env) {
  const maxMb = numberInRange(env, "PI_RUNTIME_IDEMPOTENCY_MAX_MB", DEFAULT_IDEMPOTENCY_MAX_BYTES / MB, { min: 0, max: 4096 });
  const maxValueMb = numberInRange(env, "PI_RUNTIME_IDEMPOTENCY_MAX_VALUE_MB", DEFAULT_IDEMPOTENCY_MAX_VALUE_BYTES / MB, { min: 0, max: 64 });
  return {
    maxKeys: Math.round(numberInRange(env, "PI_RUNTIME_IDEMPOTENCY_MAX_KEYS", DEFAULT_IDEMPOTENCY_MAX_KEYS, { min: 1, max: 100_000 })),
    maxBytes: Math.round(maxMb * MB),
    maxValueBytes: maxValueMb === 0 ? Number.MAX_SAFE_INTEGER : Math.round(maxValueMb * MB),
  };
}

/** The variables this module reads, resolved, as the report's `limits.env` shows them. */
export function memoryEnvSummary(env = process.env) {
  const settings = resolveHeapPressureSettings(env);
  const idempotency = resolveIdempotencyLimits(env);
  return {
    PI_RUNTIME_REPLAY_MAX_FRAME_MB: `${(resolveReplayMaxFrameBytes(env) / MB).toFixed(2)} MB`,
    PI_RUNTIME_MEMORY_SAMPLE_MS: `${resolveMemorySampleIntervalMs(env)} ms`,
    PI_RUNTIME_MEMORY_SAMPLES: `${resolveMemoryMaxSamples(env)}`,
    PI_RUNTIME_IDLE_SWEEP_MS: `${resolveIdleSweepIntervalMs(env)} ms`,
    PI_RUNTIME_HEAP_PRESSURE_MB: settings.enabled ? `${settings.highWaterBytes / MB} MB` : "off",
    PI_RUNTIME_HEAP_RECOVER_MB: settings.enabled ? `${settings.recoverBytes / MB} MB (heap clear mark)` : "off",
    PI_RUNTIME_HEAP_PRESSURE_GRACE_MS: `${settings.graceMs} ms`,
    PI_RUNTIME_HEAP_PRESSURE_MAX_EVICT: `${settings.maxEvictionsPerSweep} sessions/sweep`,
    PI_RUNTIME_IDEMPOTENCY_MAX_KEYS: `${idempotency.maxKeys}`,
    PI_RUNTIME_IDEMPOTENCY_MAX_MB: `${idempotency.maxBytes / MB} MB`,
    PI_RUNTIME_IDEMPOTENCY_MAX_VALUE_MB: idempotency.maxValueBytes === Number.MAX_SAFE_INTEGER
      ? "unbounded"
      : `${idempotency.maxValueBytes / MB} MB`,
    PI_WEB_IDLE_TIMEOUT_MS: env.PI_WEB_IDLE_TIMEOUT_MS ?? "(default)",
    PI_WEB_IDLE_CAP_BYTES: env.PI_WEB_IDLE_CAP_BYTES ?? "(default)",
    PI_WEB_IDLE_CAP_GRACE_MS: env.PI_WEB_IDLE_CAP_GRACE_MS ?? "(default)",
    PI_WEB_VIEWER_RELEASE_MS: env.PI_WEB_VIEWER_RELEASE_MS ?? "(default)",
    PI_WEB_MAX_EVENT_PAYLOAD_BYTES: env.PI_WEB_MAX_EVENT_PAYLOAD_BYTES ?? "(default)",
    NODE_OPTIONS: env.NODE_OPTIONS ?? "(not set)",
  };
}

/** Bytes as a person reads them: `1.4 GB`, `96 MB`, `412 KB`, `308 B`. */
export function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value)) return "?";
  const sign = value < 0 ? "-" : "";
  const magnitude = Math.abs(value);
  const units = ["B", "KB", "MB", "GB", "TB"];
  let unit = 0;
  let size = magnitude;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  const digits = size >= 100 || unit === 0 ? 0 : size >= 10 ? 1 : 2;
  return `${sign}${size.toFixed(digits)} ${units[unit]}`;
}

/** A duration as a person reads it: `32h 04m`, `4m 07s`, `12s`. */
export function formatDuration(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value)) return "?";
  const seconds = Math.floor(value / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}
