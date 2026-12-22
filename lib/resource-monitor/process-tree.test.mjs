import assert from "node:assert/strict";
import test from "node:test";

import { buildProcessTreeSection } from "./process-tree.ts";

// The process-tree builder is the Resource dashboard's architecture section in
// one pure function, and these tests are the honesty of that section: services
// are never processes, an uncollected number is never a zero, a total with a
// missing addend is unknown, Seatbelt is never claimed on a platform that does
// not have it, and every figure carries the source that produced it.

function baseInput(overrides = {}) {
  const input = {
    at: 1_000_000,
    platform: "darwin",
    web: { pid: 100, ppid: 90, uptimeMs: 60_000, rss: 200_000_000, heapUsed: 80_000_000, cpuPct: 1.5 },
    ancestry: [
      { pid: 90, ppid: 1, cpuPct: 0.2, rssBytes: 30_000_000, comm: "node", label: "web-launcher" },
    ],
    ancestryUnavailableReason: null,
    processReport: {
      at: 1_000_000,
      platform: "darwin",
      strict: true,
      runtime: { pid: 200, ppid: 1, startedAt: 900_000, uptimeMs: 100_000, cpuPct: 2.5, rss: 300_000_000, heapUsed: 90_000_000 },
      launcher: {
        pid: 300, ppid: 200, workerPid: 301, workerAlive: true, uptimeMs: 90_000, cpuPct: 0.5, rss: 40_000_000, heapUsed: 10_000_000,
        taskChildren: [
          { pid: 400, ppid: 300, role: "git-command", sessionId: "sess-a", startedAt: 990_000, cpuPct: 3.0, rss: 12_000_000, comm: "git" },
          { pid: 401, ppid: 300, role: "task", sessionId: null, startedAt: 995_000, cpuPct: 1.0, rss: 8_000_000, comm: "node" },
        ],
      },
      launcherUnavailableReason: null,
      executors: [
        {
          sessionId: "sess-a", state: "ready", generation: "gen-aaaa", pid: 350, ppid: 300, startedAt: 950_000,
          cpuPct: 4.0, rss: 50_000_000, heapUsed: 12_000_000, uptimeMs: 50_000,
          bashRuns: 1, toolRuns: 2, pending: 1, selfReported: true, comm: "node",
        },
        {
          sessionId: "sess-idle", state: "idle", generation: null, pid: null, ppid: null, startedAt: null,
          cpuPct: null, rss: null, heapUsed: null, uptimeMs: null,
          bashRuns: null, toolRuns: null, pending: null, selfReported: false, comm: null,
        },
      ],
    },
    counters: { sseConnections: 3, fileWatchers: 2, terminals: 1, loadedSessions: 4, mcpProcesses: 2, backgroundTaskFeeds: 1 },
    ...overrides,
  };
  return input;
}

function full() {
  return buildProcessTreeSection(baseInput());
}

test("nodes are OS processes and services are not: no service carries a pid, every service names its host", () => {
  const section = full();
  for (const service of section.services) {
    assert.ok(section.nodes.some((node) => node.key === service.host), `service ${service.key} is hosted by a node`);
    assert.ok(!("pid" in service), `service ${service.key} has no pid field at all`);
  }
  const roles = new Set(section.nodes.map((node) => node.role));
  assert.ok(roles.has("web") && roles.has("runtime") && roles.has("launcher") && roles.has("executor"));
  // The Git broker is a service of the launcher, not a box of its own.
  assert.ok(section.services.some((s) => s.key === "git-broker" && s.host === "launcher"));
  // The session registry is a service of the runtime, not a process.
  assert.ok(section.services.some((s) => s.key === "session-registry" && s.host === "runtime"));
});

test("parent-child linkage: the ancestry chain, the launcher's children, and the executor pids come from the sources", () => {
  const section = full();
  const byKey = new Map(section.nodes.map((n) => [n.key, n]));
  assert.equal(byKey.get("web").ppid, 90, "the web node's parent is the launcher row read from ps");
  assert.equal(byKey.get("web-launcher-90").ppid, 1, "the ancestry row keeps the pid ps reported");
  const launcher = byKey.get("launcher");
  assert.equal(launcher.pid, 300);
  const child = byKey.get("child-400");
  assert.equal(child.ppid, 300, "the git broker command links to the launcher pid");
  assert.equal(child.role, "git-command");
  assert.equal(byKey.get("executor-sess-a").pid, 350);
});

test("an idle executor is a row with no pid and no counters: the registry knows the session, the OS has no process", () => {
  const section = full();
  const idle = section.nodes.find((n) => n.sessionId === "sess-idle");
  assert.equal(idle.status, "idle");
  assert.equal(idle.pid, null, "no pid is invented for a process that does not exist");
  assert.equal(idle.cpu.state, "unavailable");
  assert.equal(idle.cpu.value, null);
  assert.equal(idle.rss.value, null);
  assert.match(idle.cpu.note ?? "", /launches on its first sandboxed operation/);
});

test("a first sample has no CPU rate: the web cpu is unavailable, never 0, and the app total follows", () => {
  const input = baseInput();
  input.web.cpuPct = null;
  const section = buildProcessTreeSection(input);
  assert.equal(section.totals.webCpu.state, "unavailable");
  assert.equal(section.totals.webCpu.value, null, "the first sample prints no number");
  assert.match(section.totals.webCpu.note ?? "", /first sample/);
  assert.equal(section.totals.appCpu.state, "unavailable", "a total with a missing addend is unknown, not a partial sum");
  assert.match(section.totals.appCpu.note ?? "", /web/);
});

test("the sandbox tree sums the launcher-named processes; the application total sums web + runtime + tree", () => {
  const section = full();
  // launcher 0.5 + executor 4.0 + children 3.0 + 1.0
  assert.equal(section.totals.treeCpu.value, 8.5);
  // launcher 40M + executor 50M + children 12M + 8M
  assert.equal(section.totals.treeRss.value, 110_000_000);
  // 1.5 + 2.5 + 8.5
  assert.equal(section.totals.appCpu.value, 12.5);
  // 200M + 300M + 110M
  assert.equal(section.totals.appRss.value, 610_000_000);
  assert.equal(section.totals.appRss.state, "measured");
});

test("a running executor whose status read did not answer makes the tree totals unknown, not smaller", () => {
  const input = baseInput();
  input.processReport.executors = [{
    ...input.processReport.executors[0],
    cpuPct: null, rss: null, selfReported: false,
  }];
  const section = buildProcessTreeSection(input);
  assert.equal(section.totals.treeCpu.state, "unavailable");
  assert.match(section.totals.treeCpu.note ?? "", /executor gen-aaaa/);
});

test("runtime silent: the runtime row, the launcher row, and every total go unavailable with the reason; no pid is invented", () => {
  const input = baseInput();
  input.processReport = null;
  const section = buildProcessTreeSection(input);
  const byKey = new Map(section.nodes.map((n) => [n.key, n]));
  assert.equal(byKey.get("runtime").status, "unavailable");
  assert.equal(byKey.get("runtime").pid, null);
  assert.equal(byKey.get("launcher").status, "unavailable");
  assert.equal(byKey.get("launcher").cpu.value, null);
  assert.equal(section.totals.appRss.state, "unavailable");
  assert.equal(section.launcherAvailable, false);
  assert.equal(section.processInfoUnavailable, null, "the ancestry chain is this process's own read and survives the runtime outage");
});

test("Seatbelt is never claimed where the platform has none: non-strict and linux reports the launcher as unavailable", () => {
  const strictOff = baseInput();
  strictOff.processReport.strict = false;
  strictOff.processReport.platform = "linux";
  strictOff.processReport.launcher = null;
  strictOff.processReport.executors = [];
  strictOff.processReport.launcherUnavailableReason = "the trusted child launcher runs only in strict macOS sandbox mode";
  const section = buildProcessTreeSection(strictOff);
  assert.equal(section.strict, false);
  assert.equal(section.launcherAvailable, false);
  assert.match(section.launcherUnavailableReason ?? "", /strict macOS/);
  const runtime = section.nodes.find((n) => n.key === "runtime");
  assert.equal(runtime.sandbox, "none", "the runtime is not reported as Seatbelt-confined on linux");
  const launcher = section.nodes.find((n) => n.key === "launcher");
  assert.equal(launcher.sandbox, "unknown");
  // No executors, no children: the tree total is the honest 0 with its sentence.
  assert.equal(section.totals.treeCpu.value, 0);
  assert.match(section.totals.treeCpu.note ?? "", /no processes on this platform/);
});

test("Windows: no ps means the ancestry chain is absent with its reason, and the web node stands on its own facts", () => {
  const input = baseInput();
  input.platform = "win32";
  input.ancestry = null;
  input.ancestryUnavailableReason = "Windows has no ps; the parent chain is not read";
  const section = buildProcessTreeSection(input);
  assert.equal(section.processInfoUnavailable, "Windows has no ps; the parent chain is not read");
  assert.ok(!section.nodes.some((n) => n.role === "web-launcher"));
  assert.equal(section.nodes.find((n) => n.key === "web").pid, 100, "the web pid comes from process.pid, not from ps");
});

test("cpu sources are stated: self-measured deltas and ps lifetime averages never read alike", () => {
  const section = full();
  const byKey = new Map(section.nodes.map((n) => [n.key, n]));
  assert.match(byKey.get("web").cpu.source, /self-measured/);
  assert.match(byKey.get("child-400").cpu.source, /ps -o pcpu/);
  assert.match(byKey.get("executor-sess-a").cpu.source, /self-measured/, "a self-reporting executor is a delta, not a lifetime average");
});

test("services carry live counts where the app counts them and unavailable counts where it does not", () => {
  const section = full();
  const sse = section.services.find((s) => s.key === "sse-streams");
  assert.equal(sse.count.value, 3);
  assert.equal(sse.count.state, "measured");
  const git = section.services.find((s) => s.key === "git-broker");
  assert.equal(git.count.value, 1, "exactly the one git-command child is counted");
  const api = section.services.find((s) => s.key === "api-routes");
  assert.equal(api.count, null, "a service nobody counts has no count at all, never a zero");
});

test("truncation is reported: rows cut at the launcher's bound make the totals a floor, and the page says so", () => {
  const input = baseInput();
  input.processReport.launcher.taskChildren = Array.from({ length: 200 }, (_, i) => ({
    pid: 500 + i, ppid: 300, role: "task", sessionId: null, startedAt: null, cpuPct: 0, rss: 1000, comm: "sh",
  }));
  const section = buildProcessTreeSection(input);
  assert.equal(section.truncated, true);
  assert.equal(section.childCount, 200);
});

test("the section exposes no secret-shaped field: no socket paths, profile paths, tokens, or temp dirs", () => {
  const section = full();
  const json = JSON.stringify(section);
  for (const needle of [".sock", "token", "profile", "tmp", "auth.json", "mcp.json", "/var/folders"]) {
    assert.ok(!json.toLowerCase().includes(needle), `the payload names no ${needle}`);
  }
});
