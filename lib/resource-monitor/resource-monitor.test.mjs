import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// The Resource Management Dashboard's monitoring layer: the numbers, the bands, and the ring.
//
// The suite's job is the honesty of the contract, because that is the thing a dashboard gets
// wrong on its own:
//
//  - a metric nobody collects must be `unavailable` with a null value, never a zero;
//  - the bands come from `thresholds.ts` and from the thresholds the app already enforces
//    (`PI_WEB_MEMORY_BUDGET_MB`, the SSE high-water mark and backlog limit, the runtime's own
//    heap-pressure water mark), never from a component;
//  - the history is bounded by count and span both, so a page left open for a week costs the same
//    bytes as a page opened for a minute;
//  - a runtime that is not answering leaves a section of nulls with a reason, not a process at zero.
//
// The runtime env is redirected to a temp directory: with no endpoint record there is no runtime to
// ask, which is the case the dashboard must survive, and the suite never touches the user's runtime.

const agentDir = mkdtempSync(join(tmpdir(), "pi-resource-monitor-"));
process.env.PI_CODING_AGENT_DIR = join(agentDir, "agent");
process.env.PI_RUNTIME_ENDPOINT_FILE = join(agentDir, "endpoint.json");
process.env.PI_RUNTIME_CWD = agentDir;
process.env.PI_RUNTIME_PROJECT_ROOT = agentDir;

const jiti = createJiti(import.meta.url, { moduleCache: false });
const thresholds = () => jiti.import("./thresholds.ts");
const systemMemory = () => jiti.import("./system-memory.ts");
const sample = () => jiti.import("./sample.ts");
const store = () => jiti.import("./store.ts");
const protocol = () => jiti.import("./protocol.ts");
const serverMemory = () => jiti.import("../server-memory.ts");

test.after(() => {
  rmSync(agentDir, { recursive: true, force: true });
});

function webInput(overrides = {}) {
  return {
    budgetMb: 1024,
    managedBytes: 100 * 1024 * 1024,
    heapLimit: 4 * 1024 * 1024 * 1024,
    heapUsed: 200 * 1024 * 1024,
    overBudget: false,
    ...overrides,
  };
}

function sseInput(overrides = {}) {
  return {
    highWaterMarkBytes: 512 * 1024,
    backlogLimitBytes: 16 * 1024 * 1024,
    nearThreshold: 0,
    overBacklogLimit: 0,
    ...overrides,
  };
}

test("a healthy snapshot is normal, and nothing is called elevated on a reading that is merely large", async () => {
  const { classifyPressure } = await thresholds();
  const state = classifyPressure({
    web: webInput(),
    system: { percentUsed: 40 },
    sse: sseInput(),
    runtime: null,
  });
  assert.equal(state.level, "normal");
  assert.deepEqual(state.reasons, []);
});

test("over the app's own memory budget is critical, and the band names the resource", async () => {
  const { classifyPressure } = await thresholds();
  const over = classifyPressure({
    web: webInput({ managedBytes: 1200 * 1024 * 1024, overBudget: true }),
    system: { percentUsed: null },
    sse: sseInput(),
    runtime: null,
  });
  assert.equal(over.level, "critical");
  assert.equal(over.reasons.length, 1);
  assert.equal(over.reasons[0].metric, "web.managedBytes");
  assert.match(over.reasons[0].detail, /pressure valve is running/, "the page says what the app is already doing");

  const near = classifyPressure({
    web: webInput({ managedBytes: 900 * 1024 * 1024 }),
    system: { percentUsed: null },
    sse: sseInput(),
    runtime: null,
  });
  assert.equal(near.level, "elevated", "a fraction of the app's own budget, before the valve runs");
  assert.equal(near.reasons[0].level, "elevated");
});

test("a system reading that is unavailable never raises a band", async () => {
  const { classifyPressure, SYSTEM_WARN_PERCENT, SYSTEM_CRITICAL_PERCENT } = await thresholds();
  const missing = classifyPressure({
    web: webInput(),
    system: { percentUsed: null },
    sse: sseInput(),
    runtime: null,
  });
  assert.equal(missing.level, "normal", "no figure, no band: macOS reports no system memory, and that is not news");
  const warn = classifyPressure({ web: webInput(), system: { percentUsed: SYSTEM_WARN_PERCENT }, sse: sseInput(), runtime: null });
  assert.equal(warn.level, "elevated");
  const crit = classifyPressure({ web: webInput(), system: { percentUsed: SYSTEM_CRITICAL_PERCENT }, sse: sseInput(), runtime: null });
  assert.equal(crit.level, "critical");
});

test("the stream bands are the app's existing backpressure thresholds, by name", async () => {
  const { classifyPressure } = await thresholds();
  const { SSE_HIGH_WATER_MARK_BYTES, resolveSseBacklogLimitBytes } = await jiti.import("../sse-backpressure.ts");
  const near = classifyPressure({
    web: webInput(),
    system: { percentUsed: null },
    sse: sseInput({ highWaterMarkBytes: SSE_HIGH_WATER_MARK_BYTES, nearThreshold: 2 }),
    runtime: null,
  });
  assert.equal(near.level, "elevated");
  assert.equal(near.reasons[0].metric, "sse.nearThreshold");
  const closing = classifyPressure({
    web: webInput(),
    system: { percentUsed: null },
    sse: sseInput({
      highWaterMarkBytes: SSE_HIGH_WATER_MARK_BYTES,
      backlogLimitBytes: resolveSseBacklogLimitBytes(),
      overBacklogLimit: 1,
    }),
    runtime: null,
  });
  assert.equal(closing.level, "critical", "past the backlog limit the app is closing streams, which is not a prediction");
  assert.deepEqual(closing.thresholds.sseBacklogLimitBytes, resolveSseBacklogLimitBytes(), "the UI renders the threshold the writer enforces");
});

test("the runtime's band is its own heap-pressure policy, and a silent runtime raises nothing", async () => {
  const { classifyPressure } = await thresholds();
  const runtime = {
    pressureEnabled: true,
    pressureHighWaterBytes: 1024 * 1024 * 1024,
    pressureActive: false,
    heapUsed: 1200 * 1024 * 1024,
    heapUtilization: 40,
    replayBytes: 0,
    replayMaxBytes: 64 * 1024 * 1024,
    idempotencyBytes: 0,
    idempotencyMaxBytes: 16 * 1024 * 1024,
  };
  const over = classifyPressure({ web: webInput(), system: { percentUsed: null }, sse: sseInput(), runtime });
  assert.equal(over.level, "elevated");
  assert.equal(over.reasons[0].metric, "runtime.heapUsed");

  const active = classifyPressure({ web: webInput(), system: { percentUsed: null }, sse: sseInput(), runtime: { ...runtime, pressureActive: true } });
  assert.equal(active.level, "critical");

  const silent = classifyPressure({ web: webInput(), system: { percentUsed: null }, sse: sseInput(), runtime: null });
  assert.equal(silent.level, "normal", "a runtime that is not answering is reported as unavailable, not as pressure");
  assert.equal(silent.thresholds.runtimePressureEnabled, false);

  const replay = classifyPressure({ web: webInput(), system: { percentUsed: null }, sse: sseInput(), runtime: { ...runtime, heapUsed: 10 * 1024 * 1024, replayBytes: 60 * 1024 * 1024 } });
  assert.equal(replay.level, "elevated", "a store at 90 % of its declared bound is about to evict");
});

test("the machine reading is total-only where the platform reports nothing, and the pair is null, never zero", async () => {
  const { parseMemInfo, readSystemMemory, toSystemMemoryMetric } = await systemMemory();
  assert.deepEqual(parseMemInfo("MemTotal:       32731424 kB\nMemAvailable:    8234112 kB\n"), {
    totalKb: 32731424,
    availableKb: 8234112,
  });
  assert.deepEqual(parseMemInfo("MemTotal: 100 kB\n"), { totalKb: 100, availableKb: null }, "a kernel with no MemAvailable is a real case");
  assert.deepEqual(parseMemInfo("nothing here"), { totalKb: null, availableKb: null });

  const reading = await readSystemMemory();
  assert.ok(reading.totalBytes > 0, "os.totalmem() is always a number");
  const metrics = toSystemMemoryMetric(reading);
  assert.equal(metrics.total.state, "measured");
  if (process.platform !== "linux") {
    assert.equal(metrics.used.value, null, "a process's own bytes are never printed as the machine's used bytes");
    assert.equal(metrics.free.value, null);
    assert.equal(metrics.percentUsed.value, null);
    assert.equal(metrics.used.state, "unavailable");
    assert.match(metrics.used.note ?? "", /macOS|no system memory source/, "the reason is printed, not left to the reader");
  } else {
    assert.equal(metrics.used.state, "measured");
    assert.ok(reading.usedBytes + (reading.availableBytes ?? 0) <= reading.totalBytes);
  }
});

test("a runtime that is not answering leaves nulls and a reason, never a process at zero", async () => {
  const { buildRuntimeSection } = await sample();
  const section = buildRuntimeSection(null);
  assert.equal(section.pid, null);
  assert.equal(section.at, null);
  assert.ok(section.unavailableReason);
  for (const metric of [
    section.uptimeMs,
    section.process?.rss,
    section.sessions?.total,
    section.resources?.toolCalls,
    section.replay?.bytes,
    section.idempotency?.bytes,
  ]) {
    assert.equal(metric, null, "a section whose source is silent carries nulls; the card prints the reason");
  }
  assert.equal(section.samples.length, 0);
  assert.equal(section.retentionCovered, 0);
});

test("the web process's counters stay apart, and a meter that threw yields no numbers at all", async () => {
  const { webProcessMemory } = await sample();
  const missing = webProcessMemory(null, Date.now());
  for (const metric of [missing.rss, missing.heapUsed, missing.heapTotal, missing.external, missing.arrayBuffers, missing.heapUtilization, missing.peakRss, missing.samples]) {
    assert.equal(metric.value, null);
    assert.equal(metric.state, "unavailable");
  }
  assert.equal(missing.overBudget, false);

  const at = Date.now();
  const read = webProcessMemory({
    at,
    rss: 2_900 * 1024 * 1024,
    heapTotal: 512 * 1024 * 1024,
    heapUsed: 300 * 1024 * 1024,
    external: 90 * 1024 * 1024,
    arrayBuffers: 40 * 1024 * 1024,
    managedBytes: 602 * 1024 * 1024,
    heapLimit: 4096 * 1024 * 1024,
    budgetMb: 1024,
    overBudget: false,
    gcAvailable: false,
    lastGcAt: null,
    peakRss: 3_000 * 1024 * 1024,
    samples: 7,
    buckets: [],
    pages: [],
    pressure: null,
  }, at);
  assert.equal(read.heapUtilization.value, 59);
  assert.match(read.external.note ?? "", /includes arrayBuffers/, "external already contains the arrayBuffers counter");
  assert.match(read.arrayBuffers.note ?? "", /subset of external/, "so the two are never summed");
  assert.match(read.rss.note ?? "", /native mappings/);
  assert.equal(read.samples.value, 7);
  // The budget travels in the unit the setting is written in. Tagged "bytes", it made the card
  // print a 1024 MB budget as "1.0 KB": a figure a million times wrong on the row that names what
  // the pressure valve acts on.
  assert.equal(read.budgetMb.unit, "count");
  assert.equal(read.budgetMb.value, 1024);
  assert.match(read.budgetMb.note ?? "", /MB/);
});

test("a cache row says what its bytes are, and whether the valve may release it", async () => {
  const { cachesSection } = await sample();
  const { registerCachePruner } = await jiti.import("../cache-registry.ts");
  const unregister = registerCachePruner({ name: "caches.sessionManager", bytes: () => 1024, prune: () => 0 });
  try {
    const section = cachesSection([
      { name: "caches.sessionManager", count: 3, bytes: 4096 },
      { name: "caches.fileIndex", count: 2, bytes: 128, note: "2048 paths, bytes estimated at 64 B each" },
      { name: "sessions.live", count: 9, bytes: 500, partial: true },
      { name: "streams.queued", count: 4, bytes: 2048, note: "SSE backlogs awaiting a slow client" },
    ], { at: Date.now(), reason: "over-budget", actions: [{ name: "caches.fileIndex", bytesFreed: 128 }], freedBytes: 128, collected: false });

    const byName = new Map(section.caches.map((row) => [row.name, row]));
    assert.equal(byName.get("caches.sessionManager").prunable, true, "a pruner registered under the bucket's name");
    assert.equal(byName.get("caches.fileIndex").prunable, false);
    assert.equal(byName.get("caches.fileIndex").bytes.state, "estimate", "a path count times 64 B is bytes the app can name, not a measurement");
    assert.equal(byName.get("sessions.live").bytes.state, "partial", "a bounded walk is a floor, and the row says so");
    assert.equal(byName.get("streams.queued").bytes.state, "measured", "a writer's own queue meter is a measurement");
    assert.equal(section.pruners.value >= 1, true);
    assert.equal(section.pressure?.freedBytes, 128);
    assert.notEqual(section.totalBytes.state, "measured", "a sum over estimated rows is not itself a measurement");
  } finally {
    unregister();
  }
});

// ---------------------------------------------------------------------------
// A source that throws is a failed read, never a measured zero.
// ---------------------------------------------------------------------------

/** A registry set in which every source answers, so a test changes exactly one of them. */
function healthySources() {
  return {
    agentStreams: () => [{ queuedBytes: 1024, droppedEvents: 0 }, { queuedBytes: 2048, droppedEvents: 3 }],
    agentStreamCount: () => 2,
    pageStreams: () => [{ kind: "app-events" }, { kind: "git" }, { kind: "terminal" }],
    pageStreamQueues: () => [{ kind: "app-events", queuedBytes: 512 }],
    fileWatches: () => 4,
    terminalStats: () => ({ count: 2, listeners: 3, detached: 1, exited: 0 }),
    backlogLimit: () => 16 * 1024 * 1024,
  };
}

function boom(message) {
  return () => { throw new Error(message); };
}

/** Every `Metric` of a section, by key, so a test can sweep the whole section. */
function metricsOf(section) {
  const rows = [];
  for (const [key, value] of Object.entries(section)) {
    if (value && typeof value === "object" && "state" in value && "value" in value) rows.push([key, value]);
  }
  return rows;
}

test("a registry that reads zero is a measured zero: the dashboard's honest nil", async () => {
  const { connectionsSection } = await sample();
  const section = connectionsSection(Date.now(), {
    ...healthySources(),
    fileWatches: () => 0,
    agentStreams: () => [],
    agentStreamCount: () => 0,
    pageStreams: () => [],
    pageStreamQueues: () => [],
    terminalStats: () => ({ count: 0, listeners: 0, detached: 0, exited: 0 }),
  });
  assert.equal(section.fileWatchers.value, 0);
  assert.equal(section.fileWatchers.state, "measured", "an empty registry measured empty is a real zero");
  assert.equal(section.agentEventStreams.value, 0);
  assert.equal(section.sseQueuedBytes.value, 0);
  assert.equal(section.sseConnections.value, 0);
  assert.equal(section.terminals.value, 0);
});

test("a registry that throws is unavailable, and the section around it stays measured", async () => {
  const { connectionsSection } = await sample();
  const section = connectionsSection(Date.now(), { ...healthySources(), fileWatches: boom("watch registry exploded") });
  assert.equal(section.fileWatchers.value, null, "a broken watcher registry is never 0 watchers");
  assert.equal(section.fileWatchers.state, "unavailable");
  assert.match(section.fileWatchers.note ?? "", /watch registry exploded/, "the source's own reason is printed");
  assert.match(section.fileWatchers.source, /file-watch-registry/, "the reader is told which source failed");
  // The failure stays where it happened: the sources that answered are still measurements.
  assert.equal(section.agentEventStreams.value, 2);
  assert.equal(section.agentEventStreams.state, "measured");
  assert.equal(section.terminals.value, 2);
  assert.equal(section.sseQueuedBytes.value, 3584);
  // The one figure the failed read is part of is unknown, not the sum of the parts that answered.
  assert.equal(section.sseConnections.value, null);
  assert.equal(section.sseConnections.state, "unavailable");
  assert.match(section.sseConnections.note ?? "", /file-watch-registry/);
});

test("every queue source failing makes every derived figure unknown, and no metric fakes a zero", async () => {
  const { connectionsSection } = await sample();
  const section = connectionsSection(Date.now(), {
    ...healthySources(),
    agentStreams: boom("agent stream registry exploded"),
    pageStreamQueues: boom("page stream registry exploded"),
  });
  assert.equal(section.sseQueuedBytes.value, null, "bytes the streams hold are unknown when a registry threw, not the sum of the other");
  assert.match(section.sseQueuedBytes.note ?? "", /agent stream registry exploded/);
  assert.match(section.sseQueuedBytes.note ?? "", /page stream registry exploded/);
  assert.equal(section.streamsNearThreshold.value, null);
  assert.equal(section.streamsOverBacklogLimit.value, null);
  assert.equal(section.droppedEvents.value, null);
  assert.equal(section.streamsDroppingFrames.value, null);
  // The connection total is fed by the *counting* registries (stream count, terminals, watches, page
  // streams), and those answered. Failing the queue lists must not fail a total they do not read —
  // that would be the same over-reporting in the other direction.
  assert.equal(section.sseConnections.value, 11, "the parts this total sums all answered, so the total is a measurement");
  assert.equal(section.sseConnections.state, "measured");
  // Nothing in the section is a measurement of zero built out of a failure.
  for (const [key, metric] of metricsOf(section)) {
    if (metric.state === "measured") {
      assert.notEqual(metric.value, 0, `${key} is measured 0, which is the shape a fallback used to print`);
    } else {
      assert.equal(metric.value, null, `${key} is ${metric.state} and must carry no number`);
    }
  }
});

test("every source throwing leaves the section a wall of unavailables with reasons", async () => {
  const { connectionsSection } = await sample();
  const section = connectionsSection(Date.now(), {
    agentStreams: boom("a"),
    agentStreamCount: boom("b"),
    pageStreams: boom("c"),
    pageStreamQueues: boom("d"),
    fileWatches: boom("e"),
    terminalStats: boom("f"),
    backlogLimit: boom("g"),
  });
  const rows = metricsOf(section).filter(([key]) => key !== "sseHighWaterMarkBytes");
  // `sseHighWaterMarkBytes` is excluded on purpose: it is a constant this module imports from
  // `lib/sse-backpressure.ts`, not a read, so it is measured whatever the registries do.
  assert.ok(rows.length >= 10, "the sweep covers the section, not a sample of it");
  for (const [key, metric] of rows) {
    assert.equal(metric.state, "unavailable", `${key} reads unavailable when its source threw`);
    assert.equal(metric.value, null, `${key} carries no number`);
    assert.match(metric.note ?? "", /the source threw/, `${key} prints the reason`);
  }
  assert.equal(section.terminals.listeners, null, "the terminal extras fail with the terminal read");
  assert.equal(section.terminals.detached, null);
  assert.equal(section.terminals.exited, null);
});

test("the cache section: a pruner registry that throws marks nothing prunable, and a meter that threw sums nothing", async () => {
  const { cachesSection } = await sample();
  const buckets = [
    { name: "caches.sessionManager", count: 3, bytes: 4096 },
    { name: "sessions.live", count: 9, bytes: 500, partial: true },
  ];
  const brokenRegistry = cachesSection(buckets, null, { pruners: boom("pruner registry exploded") });
  assert.equal(brokenRegistry.pruners.value, null, "the pruner count is unknown, not 0 stores the valve may release");
  assert.match(brokenRegistry.pruners.note ?? "", /pruner registry exploded/);
  assert.equal(brokenRegistry.prunersUnknown, true, "the section says the pruner list is unknown, so the card claims nothing");
  assert.ok(brokenRegistry.caches.every((row) => row.prunable === false), "no row is claimed prunable on a read that failed");
  assert.equal(brokenRegistry.caches.length, 2, "the rows the meter did answer are still rows");

  const meterThrew = cachesSection([], null, { meterCollected: false });
  assert.equal(meterThrew.totalBytes.value, null, "an empty bucket list from a meter that threw is not \"this app caches nothing\"");
  assert.equal(meterThrew.totalBytes.state, "unavailable");
  assert.match(meterThrew.totalBytes.note ?? "", /meter did not answer/);

  const genuinelyEmpty = cachesSection([], null);
  assert.equal(genuinelyEmpty.totalBytes.value, 0);
  assert.equal(genuinelyEmpty.totalBytes.state, "measured", "a meter that answered with no buckets is a real zero");
});

test("the history point is nulls where a source failed, and never a negative sentinel", async () => {
  const { buildHistoryPoint, connectionsSection } = await sample();
  const at = Date.now();
  const failed = connectionsSection(at, {
    ...healthySources(),
    agentStreams: boom("agent registry"),
    pageStreamQueues: boom("page registry"),
  });
  const point = buildHistoryPoint({ at, report: null, runtimeReport: null, system: null, connections: failed });
  assert.equal(point.web, null, "a meter that threw leaves the web series absent; the chart draws a gap");
  assert.equal(point.runtime, null);
  assert.equal(point.system, null);
  assert.equal(point.sseQueuedBytes, null, "an unknown queue total is not zero bytes");
  assert.equal(point.sseConnections, 11, "the connection count is fed by registries that answered; it stays a number");
  assert.ok(JSON.stringify(point).includes(String(at)), "the beat is still recorded, so the series keeps its cadence");
  assert.doesNotMatch(JSON.stringify(point), /-\d/, "no negative number stands in for a missing metric");

  const real = buildHistoryPoint({
    at,
    report: {
      at, rss: 10 * 1024 * 1024, heapTotal: 8 * 1024 * 1024, heapUsed: 4 * 1024 * 1024, external: 1024, arrayBuffers: 512,
      managedBytes: 9 * 1024 * 1024, heapLimit: 4096 * 1024 * 1024, budgetMb: 0, overBudget: false, gcAvailable: false,
      lastGcAt: null, peakRss: 11 * 1024 * 1024, samples: 3, buckets: [], pages: [], pressure: null,
    },
    runtimeReport: null,
    system: { platform: "linux", totalBytes: 32 * 1024 * 1024 * 1024, usedBytes: 8 * 1024 * 1024 * 1024, availableBytes: 24 * 1024 * 1024 * 1024, source: "/proc/meminfo" },
    connections: connectionsSection(at, { ...healthySources(), agentStreams: () => [], pageStreamQueues: () => [] }),
  });
  assert.equal(real.web.rss, 10 * 1024 * 1024, "a real measurement is kept as a number");
  assert.equal(real.sseQueuedBytes, 0, "a registry that answered zero keeps its zero: the gap is for a read that failed");
  assert.equal(real.system.used, 8 * 1024 * 1024 * 1024);
  assert.equal(real.system.percentUsed, 25, "the percentage is computed in one place, from the reading");
  assert.equal(real.runtime, null, "a runtime that did not answer is a gap in its own series only");
});

test("a real sample of a machine with no meter answer and no runtime records nulls, never -1 sentinels", async () => {
  const { sampleResources } = await sample();
  const { snapshot, point } = await sampleResources(Date.now(), { system: null });
  const negatives = [];
  const walk = (value, path) => {
    if (typeof value === "number") {
      if (Number.isFinite(value) && value < 0) negatives.push(`${path}=${value}`);
      return;
    }
    if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) walk(child, `${path}.${key}`);
    }
  };
  walk(point, "point");
  assert.deepEqual(negatives, [], "a history point carries no negative sentinel");
  assert.ok(point.at > 0);
  assert.equal(point.runtime, null, "this temp agent dir has no runtime to ask");
  assert.equal(point.system, null, "a machine read that failed is a gap, not a zero");
  assert.equal(snapshot.system.percentUsed.value, null, "and the card prints the reason");
  assert.match(snapshot.system.percentUsed.note ?? "", /the source threw|machine read failed/);
});

test("macOS system memory stays unavailable: os.freemem() is the free-page count, not availability", async () => {
  const { readSystemMemory } = await systemMemory();
  const reading = await readSystemMemory();
  assert.ok(reading.totalBytes > 0, "os.totalmem() is a real number on every platform");
  if (process.platform === "linux") {
    assert.ok(reading.usedBytes !== null || /MemAvailable/.test(reading.unavailableReason ?? ""), "Linux answers from procfs");
    return;
  }
  // The measured trap: on a 128 GB Apple Silicon machine under load `os.freemem()` answered 450 MB,
  // so `total - freemem` prints 100 % used and the pressure banner fires on every Mac. That number
  // is not in this file, and it is not in the card.
  assert.equal(reading.usedBytes, null, "used is unavailable where the platform has no available-memory figure");
  assert.equal(reading.availableBytes, null);
  assert.doesNotMatch(
    readFileSync(new URL("./system-memory.ts", import.meta.url), "utf8"),
    /import\s*\{[^}]*\bfreemem\b[^}]*\}\s*from\s*"node:os"/,
    "os.freemem() is not imported: the free-page count must not come back as an availability figure",
  );
  if (process.platform === "darwin") {
    assert.match(reading.unavailableReason ?? "", /os\.freemem/, "the reason names the source considered and why it is not used");
  }
});

test("every advertised chart range is a window the rings can actually answer", async () => {
  const {
    RESOURCE_RANGES, RESOURCE_HISTORY_MAX_SAMPLES, RESOURCE_HISTORY_MAX_SPAN_MS,
    RESOURCE_HISTORY_MAX_POINTS, RESOURCE_SAMPLE_INTERVAL_MS,
  } = await protocol();
  const { MEMORY_HISTORY_LIMIT, MEMORY_SAMPLE_INTERVAL_MS } = await serverMemory();
  const widest = Math.max(...RESOURCE_RANGES.map((range) => range.ms));
  assert.equal(widest, 6 * 60 * 60 * 1000, "the widest range the page offers");
  assert.ok(widest <= RESOURCE_HISTORY_MAX_SPAN_MS, "no range asks for a window wider than the store's ring");
  assert.ok(
    RESOURCE_HISTORY_MAX_SAMPLES * RESOURCE_SAMPLE_INTERVAL_MS >= RESOURCE_HISTORY_MAX_SPAN_MS,
    "the store's ring reaches the span it claims: count times cadence is at least the window",
  );
  assert.ok(
    MEMORY_HISTORY_LIMIT * MEMORY_SAMPLE_INTERVAL_MS >= RESOURCE_HISTORY_MAX_SPAN_MS,
    "and the web series' own sampler ring reaches it too, so a 6-hour chart is not a 1-hour curve on a 6-hour axis",
  );
  assert.ok(
    RESOURCE_HISTORY_MAX_POINTS * 4 <= RESOURCE_HISTORY_MAX_SAMPLES,
    "the response bound is well under the ring: a wide window is downsampled, not the ring shipped whole",
  );
});

test("a six-hour window answers with six hours of history, downsampled, ordered, and with its gaps", async () => {
  const { pushResourceHistoryPoint, getResourceHistory, resetResourceMonitor } = await store();
  const { RESOURCE_HISTORY_MAX_SAMPLES, RESOURCE_HISTORY_MAX_SPAN_MS, RESOURCE_SAMPLE_INTERVAL_MS, RESOURCE_HISTORY_MAX_POINTS } = await protocol();
  const mark = (point) => point.web?.rss === 4242;
  const pointAt = (at) => ({
    at,
    web: { rss: 4242, heapUsed: 500, heapTotal: 600, external: 10 },
    runtime: { rss: 900, heapUsed: 500 },
    system: null,
    sseQueuedBytes: 100,
    sseConnections: 3,
  });
  resetResourceMonitor();
  const now = Date.now();
  for (let i = 0; i < RESOURCE_HISTORY_MAX_SAMPLES; i += 1) {
    pushResourceHistoryPoint(pointAt(now - (RESOURCE_HISTORY_MAX_SAMPLES - i) * RESOURCE_SAMPLE_INTERVAL_MS), now);
  }

  const six = getResourceHistory({ windowMs: RESOURCE_HISTORY_MAX_SPAN_MS, sinceAt: now - RESOURCE_HISTORY_MAX_SPAN_MS, limit: RESOURCE_HISTORY_MAX_POINTS });
  assert.equal(six.windowMs, RESOURCE_HISTORY_MAX_SPAN_MS, "the window the request asked for is echoed");
  assert.ok(six.points.length > 300 && six.points.length <= RESOURCE_HISTORY_MAX_POINTS, `a six-hour window is answered with about one point a minute, got ${six.points.length}`);
  assert.ok(six.points.every((point, index) => index === 0 || point.at > six.points[index - 1].at), "oldest first, no ties");
  const covered = six.points[six.points.length - 1].at - six.points[0].at;
  assert.ok(covered >= RESOURCE_HISTORY_MAX_SPAN_MS - 5 * RESOURCE_SAMPLE_INTERVAL_MS, "the points span the window the reader chose, not an hour of it");
  assert.ok(mark(six.points[six.points.length - 1]), "the newest sample survives downsampling: a live chart never ends on an old point");
  assert.ok(Math.abs(six.resolutionMs - 60_000) <= 5_000, `the response says what step it answered with (${six.resolutionMs})`);
  assert.equal(six.oldestAt, six.points[0].at, "the page learns where the answered history begins");

  const quarter = getResourceHistory({ windowMs: 15 * 60 * 1000, sinceAt: now - 15 * 60 * 1000, limit: 60 });
  assert.ok(quarter.points.length <= 60 && quarter.points.length > 50, `a 15-minute window keeps the cadence, got ${quarter.points.length}`);
  assert.equal(quarter.resolutionMs, RESOURCE_SAMPLE_INTERVAL_MS, "a window narrower than the cadence is not downsampled");

  // A window that reaches back further than the data answers with the data, and says where it is.
  resetResourceMonitor();
  for (let i = 0; i < 40; i += 1) pushResourceHistoryPoint(pointAt(now - (40 - i) * RESOURCE_SAMPLE_INTERVAL_MS), now);
  const short = getResourceHistory({ windowMs: RESOURCE_HISTORY_MAX_SPAN_MS, sinceAt: now - RESOURCE_HISTORY_MAX_SPAN_MS, limit: RESOURCE_HISTORY_MAX_POINTS });
  assert.ok(short.points.every(mark), "only the samples that exist are returned; nothing is invented to fill the window");
  assert.equal(short.points.length, 40);
  assert.equal(short.windowMs, RESOURCE_HISTORY_MAX_SPAN_MS, "the window stays six hours, so the page can name the missing interval");
  assert.ok(short.points[0].at >= now - 10 * 60 * 1000, "and the history began ten minutes ago");

  // Downsampling never fills a hole: two clusters five hours apart stay two clusters.
  resetResourceMonitor();
  for (let i = 0; i < 40; i += 1) pushResourceHistoryPoint(pointAt(now - 6 * 60 * 60 * 1000 + i * RESOURCE_SAMPLE_INTERVAL_MS), now);
  for (let i = 0; i < 40; i += 1) pushResourceHistoryPoint(pointAt(now - (40 - i) * RESOURCE_SAMPLE_INTERVAL_MS), now);
  const holed = getResourceHistory({ windowMs: RESOURCE_HISTORY_MAX_SPAN_MS, sinceAt: now - RESOURCE_HISTORY_MAX_SPAN_MS, limit: 60 });
  const biggestGap = holed.points.reduce((best, point, index) => (index === 0 ? best : Math.max(best, point.at - holed.points[index - 1].at)), 0);
  assert.ok(biggestGap > 4 * 60 * 60 * 1000, `the five-hour hole is still a hole (${Math.round(biggestGap / 60000)} min)`);
  assert.ok(holed.points.every(mark));
  resetResourceMonitor();
});

test("a coarse bucket merges the two rings instead of letting the web sampler blank the runtime series", async () => {
  const { downsampleResourceHistory } = await store();
  const { MEMORY_SAMPLE_INTERVAL_MS } = await serverMemory();
  const { RESOURCE_HISTORY_MAX_POINTS, RESOURCE_SAMPLE_INTERVAL_MS, RESOURCE_HISTORY_MAX_SPAN_MS } = await protocol();
  const now = 1_760_000_000_000;
  const webOnly = (at) => ({ at, web: { rss: 111_000_000, heapUsed: 1, heapTotal: 1, external: 1 }, runtime: null, system: null, sseQueuedBytes: null, sseConnections: null });
  const dashboard = (at) => ({ at, web: { rss: 500_000_000, heapUsed: 2, heapTotal: 3, external: 4 }, runtime: { rss: 700_000_000, heapUsed: 5 }, system: null, sseQueuedBytes: 10, sseConnections: 2 });
  // Six hours of the web sampler's ring at its 30 s beat; the dashboard was only open for the last
  // hour, at 15 s. The sampler rings twice for every dashboard sample, so it would win most buckets.
  const sampler = [];
  for (let at = now - RESOURCE_HISTORY_MAX_SPAN_MS; at <= now; at += MEMORY_SAMPLE_INTERVAL_MS) sampler.push(webOnly(at));
  const own = [];
  for (let at = now - 60 * 60 * 1000; at <= now; at += RESOURCE_SAMPLE_INTERVAL_MS) own.push(dashboard(at));
  const merged = [...sampler, ...own].sort((a, b) => a.at - b.at);
  const ownTimes = new Set(own.map((point) => point.at));
  const out = downsampleResourceHistory(merged, RESOURCE_HISTORY_MAX_POINTS, ownTimes);

  assert.ok(out.length > 300 && out.length <= RESOURCE_HISTORY_MAX_POINTS, `the window is answered at the response bound (${out.length})`);
  assert.ok(out.every((point) => point.web !== null && point.web.rss > 0), "the web series covers all six hours: a bucket takes the sampler's counters where the dashboard's own point has none");
  const withRuntime = out.filter((point) => point.runtime !== null);
  assert.ok(withRuntime.length > 30, `the runtime series keeps its samples where the page was open (${withRuntime.length}): a bucket never lets a web-only sample blank it`);
  assert.ok(withRuntime.every((point) => now - point.at <= 60 * 60 * 1000 + RESOURCE_SAMPLE_INTERVAL_MS), "and only where the page was open");
  assert.ok(out.some((point) => point.runtime !== null && point.web.rss === 500_000_000), "a bucket with both rings answers with both, at the dashboard's own figures");
  for (let index = 1; index < out.length; index += 1) assert.ok(out[index].at > out[index - 1].at, "one point per bucket, oldest first");
});

test("the widest range is answered from the store's own six hours, downsampled to the response bound", async () => {
  const { pushResourceHistoryPoint, getResourceHistory, resetResourceMonitor } = await store();
  const { RESOURCE_HISTORY_MAX_SPAN_MS, RESOURCE_HISTORY_MAX_POINTS, RESOURCE_SAMPLE_INTERVAL_MS, RESOURCE_HISTORY_MAX_SAMPLES } = await protocol();
  resetResourceMonitor();
  const now = Date.now();
  // A page open for the whole six hours, at the cadence: the ring holds 1,440 points and the widest
  // range is asked of it. (The web sampler's ring is filled by that module's own beat — the test
  // loader hands this file a separate instance of it — so how the two rings merge is asked of
  // `downsampleResourceHistory` in the test above.)
  for (let i = 0; i < RESOURCE_HISTORY_MAX_SAMPLES; i += 1) {
    // A ten-minute blackout in the middle of the window (the page was closed, the process restarted
    // into the same pid): downsampling must keep the hole, not draw a slope through it.
    if (i >= 700 && i < 740) continue;
    pushResourceHistoryPoint({
      at: now - (RESOURCE_HISTORY_MAX_SAMPLES - i) * RESOURCE_SAMPLE_INTERVAL_MS,
      web: { rss: 1000 + i, heapUsed: 500, heapTotal: 600, external: 10 },
      runtime: { rss: 2000 + i, heapUsed: 100 },
      system: null,
      sseQueuedBytes: i,
      sseConnections: 1,
    }, now);
  }
  const six = getResourceHistory({ windowMs: RESOURCE_HISTORY_MAX_SPAN_MS, sinceAt: now - RESOURCE_HISTORY_MAX_SPAN_MS, limit: RESOURCE_HISTORY_MAX_POINTS });
  assert.ok(six.points.length <= RESOURCE_HISTORY_MAX_POINTS, `the response is bounded (${six.points.length})`);
  assert.ok(six.points.length > RESOURCE_HISTORY_MAX_POINTS - 20, `the whole window is answered, not only the newest hour (${six.points.length})`);
  assert.equal(six.windowMs, RESOURCE_HISTORY_MAX_SPAN_MS, "the response names the window it was asked for");
  assert.ok(six.resolutionMs > 15_000, `the step is the bucket, named (${six.resolutionMs})`);
  assert.ok(six.oldestAt >= now - RESOURCE_HISTORY_MAX_SPAN_MS, "nothing reaches past the window");
  assert.ok(now - six.oldestAt < RESOURCE_HISTORY_MAX_SPAN_MS, "and the oldest sample in it is answered");
  const widestGap = six.points.reduce((widest, point, index) => (index === 0 ? widest : Math.max(widest, point.at - six.points[index - 1].at)), 0);
  assert.ok(widestGap >= 10 * 60 * 1000 - six.resolutionMs, `the blackout survives as a gap, not a slope (${widestGap} ms between two kept samples)`);
  assert.ok(six.points.every((point) => point.runtime !== null && point.web !== null), "every kept sample is a real one: bucketing keeps samples, it never writes a point");
  for (let index = 1; index < six.points.length; index += 1) assert.ok(six.points[index].at > six.points[index - 1].at, "oldest first");
  const negative = six.points.flatMap((point) => [point.web?.rss, point.web?.heapUsed, point.web?.heapTotal, point.web?.external, point.runtime?.rss, point.runtime?.heapUsed, point.system?.usedBytes, point.system?.freeBytes, point.sseQueuedBytes, point.sseConnections]);
  assert.deepEqual(negative.filter((value) => typeof value === "number" && value < 0), [], "downsampling invents no sentinel");
  // The narrow window over the same ring keeps the cadence and needs no bucketing.
  const narrow = getResourceHistory({ windowMs: 15 * 60 * 1000, sinceAt: now - 15 * 60 * 1000 });
  assert.ok(narrow.points.length <= (15 * 60 * 1000) / RESOURCE_SAMPLE_INTERVAL_MS + 1, "a narrow window is not padded with buckets");
  assert.equal(narrow.resolutionMs, RESOURCE_SAMPLE_INTERVAL_MS, "at the cadence");
  resetResourceMonitor();
});

test("a long-running dashboard never grows the ring past its bounds", async () => {
  const { pushResourceHistoryPoint, getResourceMonitorLimits, getResourceHistory, resetResourceMonitor } = await store();
  const { RESOURCE_HISTORY_MAX_SAMPLES, RESOURCE_HISTORY_MAX_SPAN_MS, RESOURCE_SAMPLE_INTERVAL_MS } = await protocol();
  resetResourceMonitor();
  const now = Date.now();
  // Twelve hours of samples at the cadence: twice what the ring promises to keep.
  for (let i = 0; i < (12 * 60 * 60 * 1000) / RESOURCE_SAMPLE_INTERVAL_MS; i += 1) {
    pushResourceHistoryPoint({
      at: now - (12 * 60 * 60 * 1000 - i * RESOURCE_SAMPLE_INTERVAL_MS),
      web: { rss: 1000, heapUsed: 500, heapTotal: 600, external: 10 },
      runtime: null,
      system: null,
      sseQueuedBytes: null,
      sseConnections: null,
    }, now);
  }
  assert.ok(getResourceMonitorLimits().points <= RESOURCE_HISTORY_MAX_SAMPLES, "the count bound holds after a day of polling");
  const history = getResourceHistory({ windowMs: RESOURCE_HISTORY_MAX_SPAN_MS, sinceAt: now - RESOURCE_HISTORY_MAX_SPAN_MS });
  const marked = history.points.filter((point) => point.web?.rss === 1000);
  assert.ok(marked.length > 0);
  assert.ok(marked.every((point) => now - point.at <= RESOURCE_HISTORY_MAX_SPAN_MS + RESOURCE_SAMPLE_INTERVAL_MS), "the span bound holds too");
  resetResourceMonitor();
});

test("the history ring is bounded by count and by span, and a drop is reported", async () => {
  const { pushResourceHistoryPoint, getResourceHistory, resetResourceMonitor, getResourceMonitorLimits } = await store();
  const { RESOURCE_HISTORY_MAX_SAMPLES, RESOURCE_HISTORY_MAX_SPAN_MS } = await protocol();
  resetResourceMonitor();
  const now = Date.now();
  for (let i = 0; i < RESOURCE_HISTORY_MAX_SAMPLES + 120; i += 1) {
    pushResourceHistoryPoint({
      at: now - (RESOURCE_HISTORY_MAX_SAMPLES + 120 - i) * 15_000,
      web: { rss: 1000, heapUsed: 500, heapTotal: 600, external: 10 },
      runtime: null,
      system: null,
      sseQueuedBytes: 0,
      sseConnections: 0,
    }, now);
  }
  const afterCount = getResourceMonitorLimits();
  assert.equal(afterCount.points, RESOURCE_HISTORY_MAX_SAMPLES, "the ring never grows past its count, whatever the page does");
  const history = getResourceHistory({ windowMs: RESOURCE_HISTORY_MAX_SPAN_MS, sinceAt: now - RESOURCE_HISTORY_MAX_SPAN_MS });
  // The read merges the web sampler's own ring with the points the snapshot pushed (the read is
  // capped at the count too), so the assertions below are scoped to this test's own series.
  const pushed = history.points.filter((point) => point.web?.rss === 1000);
  assert.ok(pushed.length > 0 && history.points.length <= history.maxSamples, "a response is capped by its own bound, not by the ring's depth");
  assert.ok(history.truncatedBefore, "samples dropped for the bound are reported, so the page can say where the history begins");
  assert.ok(pushed.every((point) => point.runtime === null), "a source that did not answer stays null in the ring");

  resetResourceMonitor();
  const wide = RESOURCE_HISTORY_MAX_SPAN_MS * 3;
  for (let i = 0; i < 40; i += 1) {
    pushResourceHistoryPoint({
      at: now - wide + i * (wide / 40),
      web: { rss: 1, heapUsed: 1, heapTotal: 1, external: 1 },
      runtime: null,
      system: null,
      sseQueuedBytes: 0,
      sseConnections: 0,
    }, now);
  }
  const spanned = getResourceHistory({ windowMs: RESOURCE_HISTORY_MAX_SPAN_MS, sinceAt: now - RESOURCE_HISTORY_MAX_SPAN_MS });
  const widePoints = spanned.points.filter((point) => point.web?.rss === 1);
  assert.ok(widePoints.length > 0);
  assert.ok(
    widePoints.every((point) => now - point.at <= RESOURCE_HISTORY_MAX_SPAN_MS),
    "a point older than the window leaves the ring: the history cannot grow with uptime",
  );
  assert.ok(getResourceMonitorLimits().points <= RESOURCE_HISTORY_MAX_SAMPLES, "and the span bound never lifts the count bound");
  resetResourceMonitor();
});

test("the web process's own sampler ring is bounded, and a read copies it", async () => {
  const { sampleServerMemory, getMemoryHistory, clearMemoryHistory, MEMORY_HISTORY_LIMIT } = await serverMemory();
  clearMemoryHistory();
  for (let i = 0; i < MEMORY_HISTORY_LIMIT + 30; i += 1) sampleServerMemory(Date.now() + i);
  const history = getMemoryHistory();
  assert.equal(history.length, MEMORY_HISTORY_LIMIT);
  assert.ok(history.every((sample) => sample.rss > 0), "a real sample of this process");
  history[0].rss = 1;
  assert.notEqual(getMemoryHistory()[0].rss, 1, "a caller cannot write into the sampler's ring");
  assert.equal(getMemoryHistory(3).length, 3, "a narrower read takes the newest samples");
  clearMemoryHistory();
  assert.equal(getMemoryHistory().length, 0);
});

test("the runtime's memory report is asked over the method the runtime already answers, and silence is null", async () => {
  const { requestRuntimeMemoryReport } = await jiti.import("../runtime-client.ts");
  const { RUNTIME_METHODS } = await jiti.import("../runtime-protocol.ts");
  assert.ok(RUNTIME_METHODS.includes("runtime.memory"), "the dashboard asks an existing method; no new protocol verb");
  assert.equal(await requestRuntimeMemoryReport({ limit: 4, samples: 4 }), null, "with no runtime to ask, the answer is null — the page renders it as unavailable");
});

test("a snapshot of a machine with no runtime is well-formed and answers from its cache", async () => {
  const { getResourceSnapshot, resetResourceMonitor, getCachedResourceSnapshot } = await store();
  resetResourceMonitor();
  const snapshot = await getResourceSnapshot({ force: true });
  assert.equal(snapshot.server.pid, process.pid);
  assert.ok(snapshot.server.uptimeMs > 0);
  assert.ok(snapshot.web.rss.value > 0, "this process's own RSS is a measurement, in a test process included");
  assert.equal(snapshot.runtime.at, null, "no runtime is running for this temp agent dir");
  assert.ok(snapshot.runtime.unavailableReason);
  assert.equal(snapshot.pressure.level === "critical" && snapshot.runtime.at === null ? snapshot.pressure.reasons.some((reason) => reason.metric.startsWith("runtime.")) : false, false);
  assert.ok(snapshot.connections.sseConnections.value >= 0);
  assert.ok(snapshot.client.editors, "the editor models are the page's to read; the server never reports a number for them");
  const cached = getCachedResourceSnapshot();
  assert.equal(cached, snapshot, "the store hands the same snapshot to every tab inside the interval");
  const second = await getResourceSnapshot();
  assert.equal(second, snapshot, "a second read in the interval costs no second sample of the meters");
  resetResourceMonitor();
  assert.equal(getCachedResourceSnapshot(), null);
});
