import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
  const history = getResourceHistory();
  // The read merges the web sampler's own ring with the points the snapshot pushed (the read is
  // capped at the count too), so the assertions below are scoped to this test's own series.
  const pushed = history.points.filter((point) => point.web?.rss === 1000);
  assert.ok(pushed.length > 0 && history.points.length <= RESOURCE_HISTORY_MAX_SAMPLES, "the read is capped by the same bound");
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
  const spanned = getResourceHistory();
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
