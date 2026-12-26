import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_IDEMPOTENCY_MAX_BYTES,
  DEFAULT_IDEMPOTENCY_MAX_KEYS,
  DEFAULT_IDEMPOTENCY_MAX_VALUE_BYTES,
  DEFAULT_MEMORY_MAX_SAMPLES,
  DEFAULT_MEMORY_SAMPLE_INTERVAL_MS,
  DEFAULT_REPLAY_MAX_FRAME_BYTES,
  formatBytes,
  formatDuration,
  memoryEnvSummary,
  resolveHeapPressureSettings,
  resolveIdempotencyLimits,
  resolveIdleSweepIntervalMs,
  resolveMemoryMaxSamples,
  resolveMemorySampleIntervalMs,
  resolveReplayMaxFrameBytes,
} from "./runtime-memory-settings.mjs";

/**
 * The runtime's memory settings, in the shape the supervisor and the report print.
 *
 * The file is `.mjs` and dependency-free for a reason: `bin/runtime.mjs` runs on stock Node and has
 * to print the same limits the runtime enforces, and `lib/runtime-protocol.ts` imports these numbers
 * as the wire constants. A test that reads the settings module with stock Node is the check that
 * the module stayed loadable, and the assertions that the defaults agree with the protocol are the
 * check that the two sides did not drift apart.
 */

test("the module is dependency-free: stock Node loads it, and it agrees with the protocol", async () => {
  const source = await import("node:fs/promises").then((fs) => fs.readFile(new URL("./runtime-memory-settings.mjs", import.meta.url), "utf8"));
  assert.ok(!/^\s*import\s/m.test(source), "a .mjs import of a .ts module would break bin/runtime.mjs on stock Node");

  const protocol = await import("./runtime-protocol.ts");
  assert.equal(protocol.RUNTIME_REPLAY_MAX_FRAME_BYTES, DEFAULT_REPLAY_MAX_FRAME_BYTES);
  assert.equal(protocol.RUNTIME_IDEMPOTENCY_MAX_BYTES, DEFAULT_IDEMPOTENCY_MAX_BYTES);
  assert.equal(protocol.RUNTIME_IDEMPOTENCY_MAX_VALUE_BYTES, DEFAULT_IDEMPOTENCY_MAX_VALUE_BYTES);
  assert.equal(protocol.RUNTIME_IDEMPOTENCY_MAX_KEYS, DEFAULT_IDEMPOTENCY_MAX_KEYS);
  assert.equal(protocol.RUNTIME_MEMORY_SAMPLE_INTERVAL_MS, DEFAULT_MEMORY_SAMPLE_INTERVAL_MS);
  assert.equal(protocol.RUNTIME_MEMORY_MAX_SAMPLES, DEFAULT_MEMORY_MAX_SAMPLES);
  assert.equal(protocol.RUNTIME_REPLAY_MAX_BYTES, DEFAULT_REPLAY_MAX_BYTES());
});

function DEFAULT_REPLAY_MAX_BYTES() {
  return 24 * 1024 * 1024;
}

test("the per-event ceiling defaults to 2 MB and is clamped into the window's own budget", () => {
  assert.equal(resolveReplayMaxFrameBytes({}), 2 * 1024 * 1024);
  assert.equal(resolveReplayMaxFrameBytes({ PI_RUNTIME_REPLAY_MAX_FRAME_MB: "4" }), 4 * 1024 * 1024);
  // A ceiling at the clamp's maximum is a ceiling larger than the whole window, and a ceiling
  // larger than the window enforces nothing: the window's own byte budget is the ceiling.
  assert.equal(resolveReplayMaxFrameBytes({ PI_RUNTIME_REPLAY_MAX_FRAME_MB: "1024" }), DEFAULT_REPLAY_MAX_BYTES());
  // `0` means "no per-event ceiling", which is the window's full budget - not zero, which would
  // retain nothing and turn every reconnect into a gap.
  assert.equal(resolveReplayMaxFrameBytes({ PI_RUNTIME_REPLAY_MAX_FRAME_MB: "0" }), DEFAULT_REPLAY_MAX_BYTES());
});

test("an invalid number is reported and the default is used, never the invalid value", () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (line) => warnings.push(String(line));
  try {
    assert.equal(resolveMemorySampleIntervalMs({ PI_RUNTIME_MEMORY_SAMPLE_MS: "abc" }), DEFAULT_MEMORY_SAMPLE_INTERVAL_MS);
    assert.equal(resolveMemoryMaxSamples({ PI_RUNTIME_MEMORY_SAMPLES: "-5" }), DEFAULT_MEMORY_MAX_SAMPLES);
    assert.equal(resolveReplayMaxFrameBytes({ PI_RUNTIME_REPLAY_MAX_FRAME_MB: "-1" }), 2 * 1024 * 1024);
  } finally {
    console.warn = originalWarn;
  }
  assert.ok(warnings.some((line) => line.includes("PI_RUNTIME_MEMORY_SAMPLE_MS")));
  assert.ok(warnings.some((line) => line.includes("PI_RUNTIME_MEMORY_SAMPLES")));
});

test("the heap-pressure policy is off by default, and its recovery mark stays below the trigger", () => {
  const off = resolveHeapPressureSettings({});
  assert.equal(off.enabled, false);
  assert.equal(off.highWaterBytes, 0);

  const on = resolveHeapPressureSettings({ PI_RUNTIME_HEAP_PRESSURE_MB: "800" });
  assert.equal(on.enabled, true);
  assert.equal(on.highWaterBytes, 800 * 1024 * 1024);
  assert.ok(on.recoverBytes < on.highWaterBytes, "a recovery mark at or above the trigger oscillates");
  assert.equal(on.maxEvictionsPerSweep, 4);

  const small = resolveHeapPressureSettings({ PI_RUNTIME_HEAP_PRESSURE_MB: "0.5" });
  assert.equal(small.highWaterBytes, 1 * 1024 * 1024, "enabled pressure has a meaningful minimum trigger");
  assert.ok(small.recoverBytes > 0 && small.recoverBytes < small.highWaterBytes,
    "even a small configured trigger has a reachable hysteresis-clear mark");

  const tuned = resolveHeapPressureSettings({
    PI_RUNTIME_HEAP_PRESSURE_MB: "800",
    PI_RUNTIME_HEAP_RECOVER_MB: "1200",
    PI_RUNTIME_HEAP_PRESSURE_GRACE_MS: "0",
    PI_RUNTIME_HEAP_PRESSURE_MAX_EVICT: "64",
  });
  assert.ok(tuned.recoverBytes < tuned.highWaterBytes, "an above-trigger recovery mark is clamped");
  assert.equal(tuned.graceMs, 0);
  assert.equal(tuned.maxEvictionsPerSweep, 64);
});

test("the idempotency cache is bounded in keys, bytes, and the size of one answer", () => {
  const limits = resolveIdempotencyLimits({});
  assert.equal(limits.maxKeys, DEFAULT_IDEMPOTENCY_MAX_KEYS);
  assert.equal(limits.maxBytes, DEFAULT_IDEMPOTENCY_MAX_BYTES);
  assert.equal(limits.maxValueBytes, DEFAULT_IDEMPOTENCY_MAX_VALUE_BYTES);

  const tight = resolveIdempotencyLimits({
    PI_RUNTIME_IDEMPOTENCY_MAX_MB: "2",
    PI_RUNTIME_IDEMPOTENCY_MAX_VALUE_MB: "0.25",
    PI_RUNTIME_IDEMPOTENCY_MAX_KEYS: "20",
  });
  assert.equal(tight.maxBytes, 2 * 1024 * 1024);
  assert.equal(tight.maxValueBytes, 256 * 1024);
  assert.equal(tight.maxKeys, 20);

  // `0` for the value ceiling means "no per-answer ceiling", which is the old count-only behaviour.
  assert.equal(resolveIdempotencyLimits({ PI_RUNTIME_IDEMPOTENCY_MAX_VALUE_MB: "0" }).maxValueBytes, Number.MAX_SAFE_INTEGER);
});

test("the idle sweep runs on a clock by default, and `0` leaves only the event hooks", () => {
  assert.equal(DEFAULT_MEMORY_MAX_SAMPLES, 2_880, "48 hours at one-minute sampling");
  assert.equal(resolveMemoryMaxSamples({}), 2_880);
  assert.equal(resolveIdleSweepIntervalMs({}), 5 * 60_000);
  assert.equal(resolveIdleSweepIntervalMs({ PI_RUNTIME_IDLE_SWEEP_MS: "0" }), 0);
  assert.equal(resolveIdleSweepIntervalMs({ PI_RUNTIME_IDLE_SWEEP_MS: "90000" }), 90_000);
});

test("the report prints bytes and durations the way a person reads them", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(900), "900 B");
  assert.equal(formatBytes(2048), "2.00 KB");
  assert.equal(formatBytes(96 * 1024 * 1024), "96.0 MB");
  assert.equal(formatBytes(1.4 * 1024 * 1024 * 1024), "1.40 GB");
  assert.equal(formatBytes(-4096), "-4.00 KB");
  assert.equal(formatDuration(12_000), "12s");
  assert.equal(formatDuration(247_000), "4m 07s");
  assert.equal(formatDuration(32 * 3600_000 + 4 * 60_000), "32h 04m");
  assert.equal(formatDuration(3 * 24 * 3600_000 + 5 * 3600_000), "3d 5h");
});

test("the environment summary names every variable the runtime reads, resolved", () => {
  const summary = memoryEnvSummary({ PI_RUNTIME_HEAP_PRESSURE_MB: "700" });
  assert.equal(summary.PI_RUNTIME_REPLAY_MAX_FRAME_MB, "2.00 MB");
  assert.equal(summary.PI_RUNTIME_IDLE_SWEEP_MS, "300000 ms");
  assert.equal(summary.PI_RUNTIME_HEAP_PRESSURE_MB, "700 MB");
  assert.equal(summary.PI_RUNTIME_HEAP_RECOVER_MB, "525 MB (heap clear mark)");
  assert.equal(summary.PI_RUNTIME_IDEMPOTENCY_MAX_KEYS, "500");
  assert.equal(summary.PI_WEB_IDLE_TIMEOUT_MS, "(default)");

  const off = memoryEnvSummary({});
  assert.equal(off.PI_RUNTIME_HEAP_PRESSURE_MB, "off");
  assert.equal(off.PI_RUNTIME_HEAP_RECOVER_MB, "off");
});
