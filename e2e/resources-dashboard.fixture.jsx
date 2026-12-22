/* eslint-disable */
/**
 * The fixture for `e2e/resources-dashboard.mjs`.
 *
 * It renders the real `ResourceDashboard` over the app's real stylesheets and answers
 * `/api/resources` and `/api/resources/history` with one fixed snapshot. The snapshot is built to
 * contain the shapes the dashboard is judged on:
 *
 *   - a machine that reports total memory and **no** used/free (the macOS shape), so those figures
 *     must render as the unavailable mark;
 *   - watched paths, which the app does not collect at all;
 *   - estimates (the loaded transcript bytes) that must carry a mark;
 *   - a history with holes in the runtime series and in the web series, so the chart must break;
 *   - SSE bytes over the app's backlog limit, which the monitor classifies as critical.
 *
 * The page's Stop switch is exercised through its own control (it stops the polling and keeps the
 * page on screen), and `window.__unmount` is how the harness takes the page off the tree, which is
 * what exercises the polling cleanup.
 */
import { createRoot } from "react-dom/client";
import { I18nProvider } from "@/hooks/useI18n";
import { ResourceDashboard } from "@/components/resources/ResourceDashboard";

const beats = (window.__beats = []);
const requests = (window.__requests = []);
const params = new URLSearchParams(window.location.search);
if (params.get("theme") === "dark") document.documentElement.classList.add("dark");

const MB = 1024 * 1024;
const GB = 1024 * MB;
const NOW = Date.parse("2026-03-04T10:00:00.000Z");

const metric = (value, unit, source, state = "measured", note) => {
  const out = { value, state, unit, source };
  if (note) out.note = note;
  return out;
};
const missing = (source, unit = "bytes", note = "not collected by this application") => ({
  value: null,
  state: "unavailable",
  unit,
  source,
  note,
});

const snapshot = {
  at: NOW,
  server: { pid: 4242, startedAt: NOW - 3 * 3600_000, nodeVersion: "v24.22.1", uptimeMs: 3 * 3600_000 },
  system: {
    total: metric(32 * GB, "bytes", "os.totalmem()"),
    used: missing("/proc/meminfo is Linux-only; Node reports no system used/free on macOS", "bytes"),
    free: missing("/proc/meminfo is Linux-only; Node reports no system used/free on macOS", "bytes"),
    percentUsed: missing("no used/free reading on this platform", "percent"),
    source: "os.totalmem() · /proc/meminfo where present",
  },
  web: {
    rss: metric(312 * MB, "bytes", "process.memoryUsage().rss"),
    heapUsed: metric(96 * MB, "bytes", "v8 heap"),
    heapTotal: metric(128 * MB, "bytes", "v8 heap"),
    external: metric(40 * MB, "bytes", "process.memoryUsage().external"),
    arrayBuffers: metric(12 * MB, "bytes", "process.memoryUsage().arrayBuffers, a subset of external"),
    heapUtilization: metric(75, "percent", "heapUsed / heapTotal"),
    heapLimit: metric(4 * GB, "bytes", "bin/server-flags.js"),
    budgetMb: metric(1024, "count", "PI_WEB_MEMORY_BUDGET_MB"),
    overBudget: false,
    peakRss: metric(380 * MB, "bytes", "peak RSS since start"),
    samples: metric(240, "count", "the sampler's own ring"),
    gcAvailable: true,
    uptimeMs: metric(3 * 3600_000, "ms", "this process"),
  },
  processes: {
    at: NOW,
    platform: "darwin",
    strict: true,
    nodes: [
      {
        key: "web", role: "web", pid: 4242, ppid: 4100, status: "running", sandbox: "host",
        sessionId: null, generation: null,
        cpu: metric(1.5, "percent", "process.cpuUsage() delta · self-measured"),
        rss: metric(312 * MB, "bytes", "lib/server-memory.ts"),
        heapUsed: metric(96 * MB, "bytes", "lib/server-memory.ts"),
        uptimeMs: metric(3 * 3600_000, "ms", "process.uptime()"),
        work: { bashRuns: null, toolRuns: null, pending: null }, comm: null, startedAt: null,
        source: "self", note: null,
      },
      {
        key: "web-launcher-4100", role: "web-launcher", pid: 4100, ppid: 1, status: "running", sandbox: "host",
        sessionId: null, generation: null,
        cpu: metric(0.2, "percent", "ps -o pcpu · average over the process lifetime"),
        rss: metric(30 * MB, "bytes", "ps -o pcpu · average over the process lifetime"),
        heapUsed: null, uptimeMs: null,
        work: { bashRuns: null, toolRuns: null, pending: null }, comm: "node", startedAt: null,
        source: "ps", note: null,
      },
      {
        key: "runtime", role: "runtime", pid: 9911, ppid: 1, status: "running", sandbox: "seatbelt-worker",
        sessionId: null, generation: null,
        cpu: metric(2.5, "percent", "process.cpuUsage() delta · self-measured"),
        rss: metric(512 * MB, "bytes", "runtime.processes"),
        heapUsed: metric(180 * MB, "bytes", "runtime.processes"),
        uptimeMs: metric(2 * 3600_000, "ms", "runtime.processes"),
        work: { bashRuns: null, toolRuns: null, pending: null }, comm: null, startedAt: NOW - 2 * 3600_000,
        source: "runtime-report", note: null,
      },
      {
        key: "launcher", role: "launcher", pid: 777, ppid: 9911, status: "running", sandbox: "host",
        sessionId: null, generation: null,
        cpu: metric(0.5, "percent", "process.cpuUsage() delta · self-measured"),
        rss: metric(40 * MB, "bytes", "launcher status"),
        heapUsed: metric(10 * MB, "bytes", "launcher status"),
        uptimeMs: metric(2 * 3600_000 - 60_000, "ms", "launcher status"),
        work: { bashRuns: null, toolRuns: null, pending: 2 }, comm: null, startedAt: NOW - 2 * 3600_000 + 60_000,
        source: "launcher+ps", note: null,
      },
      {
        key: "executor-sess-a", role: "executor", pid: 8801, ppid: 777, status: "running", sandbox: "seatbelt-session",
        sessionId: "aaaaaaaa-1111-2222-3333-444444444444", generation: "9f2c1a44-5555-6666-7777-888888888888",
        cpu: metric(4, "percent", "process.cpuUsage() delta · self-measured"),
        rss: metric(50 * MB, "bytes", "executor status"),
        heapUsed: metric(12 * MB, "bytes", "executor status"),
        uptimeMs: metric(45 * 60_000, "ms", "executor status"),
        work: { bashRuns: 1, toolRuns: 2, pending: 1 }, comm: "node", startedAt: NOW - 45 * 60_000,
        source: "executor", note: null,
      },
      {
        key: "executor-sess-idle", role: "executor", pid: null, ppid: null, status: "idle", sandbox: "seatbelt-session",
        sessionId: "bbbbbbbb-1111-2222-3333-444444444444", generation: null,
        cpu: missing("cpu", "percent", "no process runs for this session yet: its executor launches on its first sandboxed operation"),
        rss: missing("executor status", "bytes", "no process runs for this session yet: its executor launches on its first sandboxed operation"),
        heapUsed: null, uptimeMs: null,
        work: { bashRuns: null, toolRuns: null, pending: null }, comm: null, startedAt: null,
        source: "registry", note: null,
      },
      {
        key: "child-8811", role: "git-command", pid: 8811, ppid: 777, status: "running", sandbox: "seatbelt-task",
        sessionId: "aaaaaaaa-1111-2222-3333-444444444444", generation: null,
        cpu: metric(3, "percent", "ps -o pcpu · average over the process lifetime"),
        rss: metric(12 * MB, "bytes", "ps -o pcpu · average over the process lifetime"),
        heapUsed: null, uptimeMs: metric(90_000, "ms", "launcher status", "from the launch moment"),
        work: { bashRuns: null, toolRuns: null, pending: null }, comm: "git", startedAt: NOW - 90_000,
        source: "launcher+ps", note: null,
      },
      {
        key: "child-8812", role: "task", pid: 8812, ppid: 777, status: "running", sandbox: "seatbelt-task",
        sessionId: null, generation: null,
        cpu: metric(1, "percent", "ps -o pcpu · average over the process lifetime"),
        rss: metric(8 * MB, "bytes", "ps -o pcpu · average over the process lifetime"),
        heapUsed: null, uptimeMs: metric(30_000, "ms", "launcher status", "from the launch moment"),
        work: { bashRuns: null, toolRuns: null, pending: null }, comm: "node", startedAt: NOW - 30_000,
        source: "launcher+ps", note: null,
      },
    ],
    services: [
      { host: "web", key: "api-routes", count: null },
      { host: "web", key: "sse-streams", count: metric(3, "count", "lib/agent-event-stream.ts") },
      { host: "web", key: "file-watches", count: metric(1, "count", "lib/file-watch-registry.ts") },
      { host: "web", key: "terminals", count: metric(1, "count", "lib/terminal-manager.ts") },
      { host: "runtime", key: "agent-sessions", count: metric(2, "count", "runtime") },
      { host: "runtime", key: "session-registry", count: null },
      { host: "runtime", key: "mcp-host", count: metric(1, "count", "runtime") },
      { host: "runtime", key: "scheduler", count: metric(1, "count", "runtime") },
      { host: "runtime", key: "supervisor", count: null },
      { host: "launcher", key: "git-broker", count: metric(1, "count", "launcher status", "measured", "brokered Git commands running right now") },
      { host: "launcher", key: "task-launcher", count: metric(2, "count", "launcher status", "measured", "tracked children running right now") },
      { host: "launcher", key: "credential-broker", count: null },
      { host: "executor-sess-a", key: "fs-tools", count: metric(2, "count", "executor status") },
      { host: "executor-sess-a", key: "bash", count: metric(1, "count", "executor status") },
    ],
    totals: {
      webCpu: metric(1.5, "percent", "process.cpuUsage() delta · self-measured"),
      webRss: metric(312 * MB, "bytes", "lib/server-memory.ts"),
      runtimeCpu: metric(2.5, "percent", "process.cpuUsage() delta · self-measured"),
      runtimeRss: metric(512 * MB, "bytes", "runtime.processes"),
      treeCpu: metric(8.5, "percent", "launcher status · ps", "measured", "self-measured deltas where the process reports them; ps lifetime averages for the launcher children"),
      treeRss: metric(110 * MB, "bytes", "launcher status · ps", "measured", "sum of per-process resident memory; shared pages counted once per process"),
      appCpu: metric(12.5, "percent", "sum of per-process CPU", "measured", "sum of per-process CPU: web and runtime self-measured deltas, launcher tree from ps averages; a process idle is 0"),
      appRss: metric(610 * MB, "bytes", "sum of per-process RSS", "measured", "sum of per-process resident memory (web + runtime + sandbox tree); shared pages counted once per process"),
    },
    launcherAvailable: true,
    launcherUnavailableReason: null,
    processInfoUnavailable: null,
    executorCount: 2,
    childCount: 2,
    truncated: false,
  },

  runtime: {
    state: "connected",
    pid: 9911,
    uptimeMs: metric(2 * 3600_000, "ms", "the runtime's own clock"),
    process: {
      rss: metric(512 * MB, "bytes", "the runtime's own report"),
      heapUsed: metric(180 * MB, "bytes", "the runtime's own report"),
      heapTotal: metric(224 * MB, "bytes", "the runtime's own report"),
      external: metric(28 * MB, "bytes", "the runtime's own report"),
      arrayBuffers: metric(9 * MB, "bytes", "the runtime's own report"),
      heapUtilization: metric(80, "percent", "the runtime's own report"),
    },
    sessions: {
      total: metric(24, "count", "the runtime's registry"),
      loaded: metric(6, "count", "the runtime's registry"),
      running: metric(2, "count", "the runtime's registry"),
      idle: metric(4, "count", "the runtime's registry"),
      evictable: metric(1, "count", "the runtime's idle valve"),
      viewerOnly: metric(2, "count", "opened to be read"),
      loadedBytes: metric(41 * MB, "bytes", "the loaded session files' bytes on disk", "estimate",
        "the proxy the runtime's idle cap spends — not a heap measurement"),
      retainedBy: { browser_listener: 3, grace: 2, pending_extension_request: 1 },
    },
    resources: {
      streams: metric(5, "count", "the runtime's streams"),
      pendingRpc: metric(0, "count", "the runtime's RPC queue"),
      toolCalls: metric(3, "count", "tools running in the runtime right now"),
      mcpProcesses: metric(2, "count", "children of the runtime, not of this web process"),
      eventListeners: metric(40, "count", "the runtime's listeners"),
      watchedSessions: metric(6, "count", "the runtime's file watchers"),
      backgroundTaskFeeds: metric(2, "count", "the extension's feeds"),
      subagentRuns: metric(1, "count", "the runtime's subagents"),
    },
    replay: {
      events: metric(120, "count", "the runtime's replay window"),
      bytes: metric(3 * MB, "bytes", "the runtime's replay window"),
      dropped: metric(4, "count", "events a reconnect could not be given"),
      maxBytes: metric(8 * MB, "bytes", "the runtime's bound"),
    },
    idempotency: {
      entries: metric(30, "count", "the runtime's idempotency cache"),
      bytes: metric(60 * 1024, "bytes", "the runtime's idempotency cache"),
      maxBytes: metric(2 * MB, "bytes", "the runtime's bound"),
    },
    valve: {
      idleTimeoutMs: 600_000,
      capBytes: 512 * MB,
      lastSweepAt: NOW - 90_000,
      lastSweepReleased: 2,
      totalReleased: 11,
      pressureEnabled: true,
      pressureHighWaterBytes: 300 * MB,
      pressureActive: false,
      pressureReleased: 5,
    },
    sampleIntervalMs: 60_000,
    sampleCount: 40,
    samples: Array.from({ length: 20 }, (_, i) => ({
      at: NOW - (20 - i) * 60_000,
      rss: 500 * MB + i * MB,
      heapUsed: 170 * MB + i * MB,
      heapTotal: 224 * MB,
      external: 28 * MB,
      arrayBuffers: 9 * MB,
      sessions: 24,
      loaded: 6,
      running: i % 3 === 0 ? 2 : 1,
      listeners: 40,
      streams: 5,
      replayBytes: 3 * MB,
    })),
    retentionRows: [
      { sessionLabel: "resource-dashboard", state: "idle", viewer: false, bytes: 18 * MB, listeners: 2, retentionReason: "browser_listener", idleForMs: 120_000, eligibleForIdleEviction: false },
      { sessionLabel: "reading a transcript", state: "idle", viewer: true, bytes: 12 * MB, listeners: 0, retentionReason: "grace", idleForMs: 40_000, eligibleForIdleEviction: true },
      { sessionLabel: "a queued composer", state: "idle", viewer: false, bytes: 11 * MB, listeners: 1, retentionReason: "queued_composer", idleForMs: 5_000, eligibleForIdleEviction: false },
    ],
    retentionCovered: 6,
    at: NOW,
  },
  connections: {
    sseConnections: metric(7, "count", "the page stream registry"),
    agentEventStreams: metric(3, "count", "lib/agent-event-stream.ts"),
    pageStreams: { ...metric(4, "count", "lib/page-stream-registry.ts"), kinds: { "app-events": 1, "file-watch": 2, git: 1 } },
    sseQueuedBytes: metric(3 * MB, "bytes", "each writer meters its own queue"),
    sseHighWaterMarkBytes: metric(256 * 1024, "bytes", "lib/sse-backpressure.ts"),
    sseBacklogLimitBytes: metric(1 * MB, "bytes", "lib/sse-backpressure.ts"),
    streamsNearThreshold: metric(2, "count", "streams over the high-water mark", "measured"),
    streamsOverBacklogLimit: metric(1, "count", "streams the app closes to protect the process"),
    streamsDroppingFrames: metric(1, "count", "streams that dropped a droppable frame"),
    droppedEvents: metric(12, "count", "frames no client read in time"),
    fileWatchers: metric(2, "count", "lib/file-watch-registry.ts"),
    terminals: { ...metric(1, "count", "lib/terminal-manager.ts"), listeners: 3, detached: 0, exited: 1 },
  },
  caches: {
    caches: [
      { name: "session-view", count: 4, bytes: metric(24 * MB, "bytes", "the view cache's own byte meter", "estimate"), prunable: true },
      { name: "directory-listing", count: 31, bytes: metric(4 * MB, "bytes", "the listing cache's own byte meter", "estimate"), prunable: true },
      { name: "editor-models", count: 9, bytes: metric(2 * MB, "bytes", "the model registry's parked text", "partial"), partial: true, prunable: false, note: "a bounded walk, so a floor" },
    ],
    totalBytes: metric(30 * MB, "bytes", "the sum of the rows", "estimate"),
    pruners: metric(2, "count", "lib/cache-registry.ts"),
    pressure: {
      at: NOW - 5 * 60_000,
      reason: "over the managed-memory budget",
      actions: [{ name: "session-view", bytesFreed: 12 * MB }, { name: "directory-listing", bytesFreed: 2 * MB }],
      freedBytes: 14 * MB,
      collected: true,
    },
  },
  pressure: {
    level: "critical",
    reasons: [
      {
        label: "buffered in SSE",
        level: "critical",
        metric: "connections.sseQueuedBytes",
        detail: "3 MB queued, over the 1 MB backlog limit the app closes streams at",
      },
    ],
    thresholds: {
      webBudgetMb: 1024,
      webHeapUtilizationWarn: 85,
      webHeapUtilizationCritical: 95,
      systemPercentWarn: 80,
      systemPercentCritical: 92,
      sseHighWaterMarkBytes: 256 * 1024,
      sseBacklogLimitBytes: 1 * MB,
      runtimePressureEnabled: true,
      runtimePressureHighWaterBytes: 300 * MB,
      runtimePressureActive: false,
    },
  },
  client: { editors: true },
};

const history = {
  at: NOW,
  intervalMs: 15_000,
  maxSamples: 360,
  maxSpanMs: 6 * 3600_000,
  pid: 4242,
  startedAt: NOW - 3 * 3600_000,
  range: "1h",
  truncatedBefore: null,
  windowMs: 3600_000,
  resolutionMs: 15_000,
  oldestAt: NOW - 40 * 15_000,
  points: Array.from({ length: 40 }, (_, i) => {
    const at = NOW - (40 - i) * 15_000;
    // A hole in the runtime series (it was not answering) and one in the web series (the meter
    // threw): the chart must break there, not draw a slope through the missing samples.
    const runtimeDown = i >= 12 && i < 17;
    const webDown = i >= 26 && i < 30;
    return {
      at,
      web: webDown ? null : { rss: 300 * MB + i * MB, heapUsed: 90 * MB + i * MB, heapTotal: 128 * MB, external: 40 * MB },
      runtime: runtimeDown ? null : { rss: 500 * MB + i * MB, heapUsed: 170 * MB + i * MB },
      system: { used: null, free: null, total: 32 * GB, percentUsed: null },
      sseQueuedBytes: 300 * 1024 + i * 40 * 1024,
      sseConnections: 6 + (i % 3),
    };
  }),
};

/**
 * The window a range asks for, answered the way the store answers it: a wider window is served by
 * more points at a coarser step, and `windowMs`/`resolutionMs`/`oldestAt` say what was covered. The
 * one-hour payload above (with its holes) is the fixture's default, because the gap checks are built
 * on it; `6h` is the range the chart must be able to stretch to.
 */
function historyForRange(range) {
  if (range !== "6h" && range !== "15m") return history;
  const wide = range === "6h";
  const windowMs = wide ? 6 * 3600_000 : 15 * 60 * 1000;
  const resolutionMs = wide ? 60_000 : 15_000;
  const count = wide ? 360 : 60;
  return {
    at: NOW,
    intervalMs: 15_000,
    maxSamples: 360,
    maxSpanMs: 6 * 3600_000,
    pid: 4242,
    startedAt: NOW - 3 * 3600_000,
    range,
    truncatedBefore: wide ? NOW - 7 * 3600_000 : null,
    windowMs,
    resolutionMs,
    oldestAt: NOW - count * resolutionMs,
    points: Array.from({ length: count }, (_, i) => {
      const at = NOW - (count - i) * resolutionMs;
      return {
        at,
        web: { rss: 300 * MB + i * (wide ? 120 * 1024 : MB), heapUsed: 90 * MB + i * (wide ? 60 * 1024 : MB), heapTotal: 128 * MB, external: 40 * MB },
        runtime: { rss: 500 * MB + i * (wide ? 200 * 1024 : MB), heapUsed: 170 * MB + i * (wide ? 90 * 1024 : MB) },
        system: { used: null, free: null, total: 32 * GB, percentUsed: null },
        sseQueuedBytes: 300 * 1024 + (i % 20) * 40 * 1024,
        sseConnections: 6 + (i % 3),
      };
    }),
  };
}

const native = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input?.url ?? String(input);
  if (url.includes("/api/resources/history")) {
    // The window read is recorded apart from the sample: the dashboard is judged on the fact that a
    // range change reads history and never asks the server to sample the meters again. `beats` counts
    // the page's requests (what a tab that left would stop producing), `requests` splits the two.
    beats.push(Date.now());
    requests.push({ path: "history", url, at: Date.now() });
    const range = new URL(url, "http://localhost").searchParams.get("range");
    return new Response(JSON.stringify(historyForRange(range)), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url.includes("/api/resources")) {
    beats.push(Date.now());
    requests.push({ path: "snapshot", url, at: Date.now() });
    return new Response(JSON.stringify(snapshot), { status: 200, headers: { "content-type": "application/json" } });
  }
  // The i18n provider tells the server the locale; there is no server here.
  return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
};
void native;

const root = createRoot(document.getElementById("root"));
window.__unmount = () => root.unmount();
root.render(
  <I18nProvider>
    <ResourceDashboard />
  </I18nProvider>,
);
