/**
 * The Resource dashboard's process-tree builder: a pure function from the
 * readings that exist into the `processes` section the page draws. No fs, no
 * spawn, no socket — the I/O lives in `sample.ts` (the runtime's
 * `runtime.processes` report, one bounded `ps` scan of this process's ancestry),
 * and everything that turns those readings into nodes, services, and totals is
 * here, where the honesty of every figure can be tested without a process to ask.
 *
 * The rules this module is judged on, all of them the app's existing monitoring
 * rules applied to processes:
 *
 *  - **A node is an OS process, a service is not.** Services carry a host and,
 *    where the app truly counts one, a live count — never a pid. The Git broker,
 *    the scheduler, the MCP host, the session registry: each is a service of
 *    the process that hosts it.
 *  - **A number is measured, derived, ps-averaged, or absent.** CPU from a
 *    self-measured `process.cpuUsage()` delta, CPU from `ps` (a lifetime
 *    average — the source says which), a first sample's CPU percent is
 *    unavailable, never `0`. A pid `ps` did not answer is null, never invented.
 *  - **A total with a missing addend is unknown.** The application total and the
 *    sandbox-tree total sum one source family; a member that did not answer
 *    makes the sum unavailable with the missing members named.
 *  - **Seatbelt is never claimed on a platform that does not have it.** On
 *    Linux, Windows, and non-strict macOS runs the sandbox fields read
 *    `none`/`unknown` and the launcher row is the unavailable state with the
 *    launcher's own reason.
 */

import type { RuntimeProcessReport } from "../runtime-protocol.ts";
import type {
  Metric,
  ProcessNode,
  ProcessRole,
  ProcessService,
  ProcessStatus,
  ProcessTreeSection,
  ProcessTreeTotals,
  SandboxScope,
} from "./protocol.ts";

export interface AncestryFact {
  pid: number;
  ppid: number;
  cpuPct: number;
  rssBytes: number;
  comm: string;
  label: "gateway" | "web-launcher" | "parent";
}

export interface WebProcessFacts {
  pid: number;
  ppid: number;
  uptimeMs: number;
  rss: number | null;
  heapUsed: number | null;
  /** CPU percent of one core, derived from two `process.cpuUsage()` samples; null on the first. */
  cpuPct: number | null;
}

export interface ServiceCounterFacts {
  /** Live SSE connections, file watch streams, terminal listeners (this process's registries). */
  sseConnections: number | null;
  fileWatchers: number | null;
  terminals: number | null;
  /** Loaded sessions, live MCP child processes, background-task feeds (the runtime's counters). */
  loadedSessions: number | null;
  mcpProcesses: number | null;
  backgroundTaskFeeds: number | null;
}

export interface ProcessTreeInput {
  at: number;
  platform: string;
  web: WebProcessFacts;
  /** This web process's parent chain from a bounded `ps` scan; null when the scan was not possible. */
  ancestry: AncestryFact[] | null;
  ancestryUnavailableReason: string | null;
  /** The runtime's process report; null when the runtime is not answering. */
  processReport: RuntimeProcessReport | null;
  counters: ServiceCounterFacts;
}

const WEB_KEY = "web";
const RUNTIME_KEY = "runtime";
const LAUNCHER_KEY = "launcher";

function measured(value: number, source: string, unit: Metric["unit"], note?: string): Metric {
  return { value, state: "measured", unit, source, ...(note ? { note } : {}) };
}

function unavailable(source: string, unit: Metric["unit"], note: string): Metric {
  return { value: null, state: "unavailable", unit, source, note };
}

function numberMetric(value: number | null | undefined, source: string, unit: Metric["unit"], note: string): Metric {
  return typeof value === "number" && Number.isFinite(value)
    ? measured(value, source, unit, note)
    : unavailable(source, unit, note);
}

const CPU_SOURCE_SELF = "process.cpuUsage() delta · self-measured";
const CPU_SOURCE_PS = "ps -o pcpu · average over the process lifetime";

function cpuMetric(value: number | null, selfMeasured: boolean, missingNote: string): Metric {
  if (typeof value !== "number" || !Number.isFinite(value)) return unavailable("cpu", "percent", missingNote);
  return measured(value, selfMeasured ? CPU_SOURCE_SELF : CPU_SOURCE_PS, "percent");
}

function rssMetric(value: number | null, source: string, missingNote: string): Metric {
  return numberMetric(value, source, "bytes", missingNote);
}

/**
 * Sum one family of byte counters. Every addend has to answer: a tree with a
 * process whose RSS nobody read has an unknown total, not the partial sum — the
 * same rule `sumMetric` enforces for the SSE and cache totals.
 */
function sumMetric(
  parts: { name: string; value: number | null }[],
  unit: Metric["unit"],
  source: string,
  note?: string,
): Metric {
  const missing = parts.filter((part) => typeof part.value !== "number" || !Number.isFinite(part.value));
  if (missing.length > 0) {
    return unavailable(source, unit, `${missing.map((part) => part.name).join(", ")}: ${unit} is unknown`);
  }
  const total = parts.reduce((sum, part) => sum + (part.value ?? 0), 0);
  return measured(Math.round(total * 10) / 10, source, unit, note);
}

function webNode(web: WebProcessFacts): ProcessNode {
  return {
    key: WEB_KEY,
    role: "web",
    pid: web.pid,
    ppid: web.ppid,
    status: "running",
    sandbox: "host",
    sessionId: null,
    generation: null,
    cpu: cpuMetric(web.cpuPct, true, "CPU percent is the delta between two samples; the first sample of a process has no rate yet"),
    rss: rssMetric(web.rss, "lib/server-memory.ts", "the memory meter did not answer in this process"),
    heapUsed: numberMetric(web.heapUsed, "lib/server-memory.ts", "bytes", "the memory meter did not answer in this process"),
    uptimeMs: measured(web.uptimeMs, "process.uptime()", "ms"),
    work: { bashRuns: null, toolRuns: null, pending: null },
    comm: null,
    startedAt: null,
    source: "self",
    note: null,
  };
}

function registryStateToStatus(state: string): ProcessStatus {
  switch (state) {
    case "ready": return "running";
    case "launching": return "launching";
    case "idle": return "idle";
    case "dead": return "stopped";
    case "released": return "stopped";
    default: return "unavailable";
  }
}

function taskChildRole(role: string): ProcessRole {
  switch (role) {
    case "task": return "task";
    case "session-task": return "session-task";
    case "git-command": return "git-command";
    case "git-transport": return "git-transport";
    case "git-worktree": return "git-worktree";
    default: return "unknown";
  }
}

/**
 * Build the section. Every input is a reading; every output figure carries the
 * source that produced it, so the page can print "self-measured delta" beside a
 * live CPU percent and "`ps` lifetime average" beside a child's — and print an
 * em-dash for everything nobody read.
 */
export function buildProcessTreeSection(input: ProcessTreeInput): ProcessTreeSection {
  const report = input.processReport;
  const strict = report?.strict === true;
  const launcher = report?.launcher ?? null;
  const nodes: ProcessNode[] = [webNode(input.web)];
  const services: ProcessService[] = [];

  // --- The web process's services (this process's registries; live counts) ----
  services.push(
    { host: WEB_KEY, key: "api-routes", count: null },
    { host: WEB_KEY, key: "sse-streams", count: numberMetric(input.counters.sseConnections, "lib/agent-event-stream.ts", "count", "not counted") },
    { host: WEB_KEY, key: "file-watches", count: numberMetric(input.counters.fileWatchers, "lib/file-watch-registry.ts", "count", "not counted") },
    { host: WEB_KEY, key: "terminals", count: numberMetric(input.counters.terminals, "lib/terminal-manager.ts", "count", "not counted") },
  );

  // --- The ancestry chain above the web process (gateway, web launcher) ------
  if (input.ancestry) {
    for (const row of input.ancestry) {
      nodes.push({
        key: `${row.label}-${row.pid}`,
        role: row.label === "gateway" ? "gateway" : row.label === "web-launcher" ? "web-launcher" : "parent",
        pid: row.pid,
        ppid: row.ppid,
        status: "running",
        sandbox: "host",
        sessionId: null,
        generation: null,
        cpu: cpuMetric(row.cpuPct, false, "ps did not report a counter for this pid"),
        rss: rssMetric(row.rssBytes, CPU_SOURCE_PS, "ps did not report a counter for this pid"),
        heapUsed: null,
        uptimeMs: null,
        work: { bashRuns: null, toolRuns: null, pending: null },
        comm: row.comm,
        startedAt: null,
        source: "ps",
        note: null,
      });
    }
  }

  // --- The runtime, the launcher, the executors, the launcher's children -----
  if (!report) {
    nodes.push({
      key: RUNTIME_KEY,
      role: "runtime",
      pid: null,
      ppid: null,
      status: "unavailable",
      sandbox: "unknown",
      sessionId: null,
      generation: null,
      cpu: unavailable("cpu", "percent", "the Pi runtime is not answering"),
      rss: unavailable("runtime.processes", "bytes", "the Pi runtime is not answering"),
      heapUsed: null,
      uptimeMs: null,
      work: { bashRuns: null, toolRuns: null, pending: null },
      comm: null,
      startedAt: null,
      source: "unavailable",
      note: "the Pi runtime is not answering",
    });
    // The launcher row exists on a silent runtime too: the page renders the
    // same unavailable box, with the outage as its reason.
    nodes.push({
      key: LAUNCHER_KEY,
      role: "launcher",
      pid: null,
      ppid: null,
      status: "unavailable",
      sandbox: "unknown",
      sessionId: null,
      generation: null,
      cpu: unavailable("launcher", "percent", "the Pi runtime is not answering"),
      rss: unavailable("launcher", "bytes", "the Pi runtime is not answering"),
      heapUsed: null,
      uptimeMs: null,
      work: { bashRuns: null, toolRuns: null, pending: null },
      comm: null,
      startedAt: null,
      source: "unavailable",
      note: "the Pi runtime is not answering",
    });
  } else {
    // The runtime worker is a plain host process: the runtime has no OS sandbox.
    // Seatbelt confines only the session executors and the launcher's session children.
    const runtimeSandbox: SandboxScope = "none";
    nodes.push({
      key: RUNTIME_KEY,
      role: "runtime",
      pid: report.runtime.pid,
      ppid: report.runtime.ppid,
      status: "running",
      sandbox: runtimeSandbox,
      sessionId: null,
      generation: null,
      cpu: cpuMetric(report.runtime.cpuPct, true, "CPU percent is the delta between two samples; the first sample of a process has no rate yet"),
      rss: measured(report.runtime.rss, "runtime.processes", "bytes"),
      heapUsed: measured(report.runtime.heapUsed, "runtime.processes", "bytes"),
      uptimeMs: measured(report.runtime.uptimeMs, "runtime.processes", "ms"),
      work: { bashRuns: null, toolRuns: null, pending: null },
      comm: null,
      startedAt: report.runtime.startedAt,
      source: "runtime-report",
      note: null,
    });

    services.push(
      { host: RUNTIME_KEY, key: "agent-sessions", count: numberMetric(input.counters.loadedSessions, "runtime", "count", "not counted") },
      { host: RUNTIME_KEY, key: "session-registry", count: null },
      { host: RUNTIME_KEY, key: "mcp-host", count: numberMetric(input.counters.mcpProcesses, "runtime", "count", "not counted") },
      { host: RUNTIME_KEY, key: "scheduler", count: numberMetric(input.counters.backgroundTaskFeeds, "runtime", "count", "not counted") },
      { host: RUNTIME_KEY, key: "supervisor", count: null },
    );

    // The launcher: a real, persistent OS process in strict mode; an honest
    // unavailable row (with its reason) everywhere else.
    if (launcher) {
      nodes.push({
        key: LAUNCHER_KEY,
        role: "launcher",
        pid: launcher.pid,
        ppid: launcher.ppid,
        status: launcher.workerAlive ? "running" : "stopping",
        sandbox: "host",
        sessionId: null,
        generation: null,
        cpu: cpuMetric(launcher.cpuPct, true, "CPU percent is the delta between two samples; the first sample of a process has no rate yet"),
        rss: measured(launcher.rss, "launcher status", "bytes"),
        heapUsed: measured(launcher.heapUsed, "launcher status", "bytes"),
        uptimeMs: measured(launcher.uptimeMs, "launcher status", "ms"),
        work: { bashRuns: null, toolRuns: null, pending: launcher.taskChildren.length },
        comm: null,
        startedAt: launcher.uptimeMs > 0 ? report.at - launcher.uptimeMs : null,
        source: "launcher+ps",
        note: null,
      });
      const gitCommands = launcher.taskChildren.filter((child) => child.role === "git-command").length;
      services.push(
        { host: LAUNCHER_KEY, key: "git-broker", count: measured(gitCommands, "launcher status", "count", "brokered Git commands running right now") },
        { host: LAUNCHER_KEY, key: "task-launcher", count: measured(launcher.taskChildren.length, "launcher status", "count", "tracked children running right now") },
        { host: LAUNCHER_KEY, key: "credential-broker", count: null },
      );
    } else {
      nodes.push({
        key: LAUNCHER_KEY,
        role: "launcher",
        pid: null,
        ppid: null,
        status: "unavailable",
        sandbox: "unknown",
        sessionId: null,
        generation: null,
        cpu: unavailable("launcher", "percent", report.launcherUnavailableReason ?? "the trusted child launcher runs only in strict macOS sandbox mode"),
        rss: unavailable("launcher", "bytes", report.launcherUnavailableReason ?? "the trusted child launcher runs only in strict macOS sandbox mode"),
        heapUsed: null,
        uptimeMs: null,
        work: { bashRuns: null, toolRuns: null, pending: null },
        comm: null,
        startedAt: null,
        source: "unavailable",
        note: report.launcherUnavailableReason ?? "the trusted child launcher runs only in strict macOS sandbox mode",
      });
    }

    // Executors: registry identity (state, generation) merged with the
    // launcher's pid bookkeeping and the executor's own counters when it is
    // ready. An `idle` executor is a registered session with **no process** —
    // the row exists to show that, with every counter unavailable.
    for (const executor of report.executors) {
      const status = registryStateToStatus(executor.state);
      const hasProcess = status === "running" || status === "launching";
      nodes.push({
        key: `executor-${executor.sessionId}`,
        role: "executor",
        pid: executor.pid,
        ppid: executor.ppid,
        status,
        sandbox: strict ? "seatbelt-session" : "unknown",
        sessionId: executor.sessionId,
        generation: executor.generation,
        cpu: cpuMetric(executor.cpuPct, executor.selfReported, hasProcess ? "the executor did not answer the status read" : "no process runs for this session yet: its executor launches on its first sandboxed operation"),
        rss: rssMetric(executor.rss, executor.selfReported ? "executor status" : CPU_SOURCE_PS, hasProcess ? "the executor did not answer the status read" : "no process runs for this session yet: its executor launches on its first sandboxed operation"),
        heapUsed: numberMetric(executor.heapUsed, "executor status", "bytes", "the executor did not answer the status read"),
        uptimeMs: numberMetric(executor.uptimeMs, "executor status", "ms", "the executor did not answer the status read"),
        work: { bashRuns: executor.bashRuns, toolRuns: executor.toolRuns, pending: executor.pending },
        comm: executor.comm,
        startedAt: executor.startedAt,
        source: executor.selfReported ? "executor" : hasProcess ? "launcher+ps" : "registry",
        note: null,
      });
      services.push(
        { host: `executor-${executor.sessionId}`, key: "fs-tools", count: numberMetric(executor.toolRuns, "executor status", "count", "not counted") },
        { host: `executor-${executor.sessionId}`, key: "bash", count: numberMetric(executor.bashRuns, "executor status", "count", "not counted") },
      );
    }

    // The launcher's tracked children: real OS processes (bash tasks, brokered
    // Git commands, SSH transports, worktree operations), with `ps` counters.
    for (const child of launcher?.taskChildren ?? []) {
      nodes.push({
        key: `child-${child.pid}`,
        role: taskChildRole(child.role),
        pid: child.pid,
        ppid: child.ppid,
        status: "running",
        sandbox: strict ? (child.role === "session-task" ? "seatbelt-session" : "seatbelt-task") : "none",
        sessionId: child.sessionId,
        generation: null,
        cpu: cpuMetric(child.cpuPct, false, "ps did not report a counter for this pid"),
        rss: rssMetric(child.rss, CPU_SOURCE_PS, "ps did not report a counter for this pid"),
        heapUsed: null,
        uptimeMs: child.startedAt ? measured(report.at - child.startedAt, "launcher status", "ms", "from the launch moment") : null,
        work: { bashRuns: null, toolRuns: null, pending: null },
        comm: child.comm,
        startedAt: child.startedAt,
        source: "launcher+ps",
        note: null,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // The accounting, in the families the page prints.
  // ---------------------------------------------------------------------------
  const webNodeRow = nodes.find((node) => node.key === WEB_KEY)!;
  const runtimeRow = nodes.find((node) => node.key === RUNTIME_KEY)!;
  const launcherRow = nodes.find((node) => node.key === LAUNCHER_KEY)!;
  const executorRows = nodes.filter((node) => node.role === "executor");
  const childRows = nodes.filter((node) => node.key.startsWith("child-"));

  const webCpu = webNodeRow.cpu;
  const runtimeCpu = runtimeRow.cpu;
  const treeMembers = [
    { name: "launcher", value: launcherRow.source === "unavailable" ? null : launcherRow.cpu.value },
    ...executorRows
      .filter((node) => node.status === "running" || node.status === "launching")
      .map((node) => ({ name: `executor ${node.generation ?? node.sessionId}`, value: node.cpu.value })),
    ...childRows.map((node) => ({ name: `${node.role} ${node.pid}`, value: node.cpu.value })),
  ];
  const treeCpu = launcherRow.source === "unavailable" && report
    // No launcher on this platform: the sandbox tree has no processes at all.
    ? (executorRows.length === 0 && childRows.length === 0
      ? measured(0, "runtime.processes", "percent", "the sandbox tree has no processes on this platform")
      : unavailable("runtime.processes", "percent", report.launcherUnavailableReason ?? "the trusted child launcher runs only in strict macOS sandbox mode"))
    : sumMetric(treeMembers, "percent", "launcher status · ps", "self-measured deltas where the process reports them; ps lifetime averages for the launcher children");

  const treeRssMembers = [
    { name: "launcher", value: launcherRow.source === "unavailable" ? null : launcherRow.rss.value },
    ...executorRows
      .filter((node) => node.status === "running" || node.status === "launching")
      .map((node) => ({ name: `executor ${node.generation ?? node.sessionId}`, value: node.rss.value })),
    ...childRows.map((node) => ({ name: `${node.role} ${node.pid}`, value: node.rss.value })),
  ];
  const treeRss = launcherRow.source === "unavailable" && report
    ? (executorRows.length === 0 && childRows.length === 0
      ? measured(0, "runtime.processes", "bytes", "the sandbox tree has no processes on this platform")
      : unavailable("runtime.processes", "bytes", report.launcherUnavailableReason ?? "the trusted child launcher runs only in strict macOS sandbox mode"))
    : sumMetric(treeRssMembers, "bytes", "launcher status · ps", "sum of per-process resident memory; shared pages counted once per process");

  const totals: ProcessTreeTotals = {
    webCpu,
    webRss: webNodeRow.rss,
    runtimeCpu,
    runtimeRss: runtimeRow.rss,
    treeCpu,
    treeRss,
    appCpu: sumMetric(
      [
        { name: "web", value: webCpu.value },
        { name: "runtime", value: runtimeCpu.value },
        { name: "sandbox tree", value: treeCpu.value },
      ],
      "percent",
      "sum of per-process CPU",
      "sum of per-process CPU: web and runtime self-measured deltas, launcher tree from ps averages; a process idle is 0",
    ),
    appRss: sumMetric(
      [
        { name: "web", value: webNodeRow.rss.value },
        { name: "runtime", value: runtimeRow.rss.value },
        { name: "sandbox tree", value: treeRss.value },
      ],
      "bytes",
      "sum of per-process RSS",
      "sum of per-process resident memory (web + runtime + sandbox tree); shared pages counted once per process",
    ),
  };

  const truncated = (launcher?.taskChildren.length ?? 0) >= 200 || report?.executors.length === 100;

  return {
    at: input.at,
    platform: report?.platform ?? input.platform,
    strict,
    nodes,
    services,
    totals,
    launcherAvailable: Boolean(report?.launcher),
    launcherUnavailableReason: report ? report.launcherUnavailableReason : "the Pi runtime is not answering",
    processInfoUnavailable: input.ancestry ? null : (input.ancestryUnavailableReason ?? "the process-table read was not available"),
    executorCount: report?.executors.length ?? 0,
    childCount: report?.launcher?.taskChildren.length ?? 0,
    truncated,
  };
}
