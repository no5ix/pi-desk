import { AGENT_EVENT_HEARTBEAT_MS } from "./agent-event-wire";
import { countAgentEventStreams, listAgentEventStreams } from "./agent-event-stream";
import type {
  DebugEventStream,
  DebugMcpHost,
  DebugParentNotification,
  DebugServerGlobal,
  DebugServerPage,
  DebugSessionDetail,
  DebugSessionLifecycle,
  DebugSessionSummary,
  DebugSnapshotResponse,
  DebugSubagentRun,
  DebugWrapperSnapshot,
} from "./debug-types";
import { countFileWatches } from "./file-watch-registry";
import { listPageStreams } from "./page-stream-registry";
import {
  getRuntimeDiagnostics,
  getRpcSessionDebugSnapshots,
  getRpcSessionLifecycle,
  getRpcStartingSessionIds,
  getRuntimeStatus,
} from "./runtime-client";
import { listRegisteredSessionLivenessProviders, listSessionLivenessProviders } from "./session-liveness";
import { sampleServerMemory } from "./server-memory";
import { serverPerf } from "./server-perf.ts";
import { hasUnsettledSubagentRun, subagentDebugSnapshot } from "./subagent-runtime";
import { getTerminalStats } from "./terminal-manager";

/**
 * One session's debug entry, as the runtime answers it.
 *
 * In process this was an object with a `readMcp()` function. Across a socket it is the answer:
 * the panel is a snapshot of state, and a function that crossed a socket would be code execution.
 */
interface DebugSessionEntry {
  sessionId: string;
  sessionFile: string | null;
  snapshot: DebugWrapperSnapshot;
  mcp: DebugMcpHost | null;
}

// Each source on its own: one that throws reads as empty, so the panel always gets a well-formed
// answer. Not logged: the panel polls every two seconds.
function read<T>(source: () => T, fallback: T): T {
  try {
    return source();
  } catch {
    return fallback;
  }
}

/** The same rule across a socket: a source that cannot answer reads as its fallback. */
async function readAsync<T>(source: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await source();
  } catch {
    return fallback;
  }
}

/** This process's view of the runtime connection, for the panel's own line. */
function readRuntimeStateName(): string {
  return getRuntimeStatus().state;
}

const NO_TERMINALS: DebugServerGlobal["terminals"] = { count: 0, listeners: 0, detached: 0, exited: 0, nextCleanupAt: null };

/** Ids in the subagent run map: a subagent between its wrapper's close and its result entry. */
function subagentRunIds(): Set<string> {
  const runs = globalThis.__piSubagentRuns;
  return runs instanceof Map ? new Set(runs.keys()) : new Set();
}

// Field by field, so a row never carries more than the contract names.
function toEventStream(stream: DebugEventStream): DebugEventStream {
  const { holder, address, client, openedAt, connectedAt, lastWriteAt, droppedEvents, queuedBytes } = stream;
  return { holder, address: address ?? null, client: client ?? null, openedAt, connectedAt, lastWriteAt, droppedEvents, queuedBytes };
}

function countBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(key(row), (counts.get(key(row)) ?? 0) + 1);
  return counts;
}

async function buildDetail(
  sessionId: string,
  entry: DebugSessionEntry | undefined,
  starting: readonly string[],
  streams: readonly (DebugEventStream & { sessionId: string })[],
): Promise<DebugSessionDetail> {
  const subagents = read<{ runs: DebugSubagentRun[]; notifications: DebugParentNotification[] }>(
    () => subagentDebugSnapshot(sessionId),
    { runs: [], notifications: [] },
  );
  return {
    sessionId,
    wrapper: entry?.snapshot ?? null,
    lifecycle: (await readAsync(() => getRpcSessionLifecycle(sessionId), null)) as DebugSessionLifecycle | null,
    starting: starting.includes(sessionId),
    // The only place extension code runs: each of this session's providers says whether it is
    // active. Extensions are activated in the runtime, so this list is the web process's own
    // registrations - empty when the runtime holds them, and the panel says so by being empty.
    providers: read(
      () => listSessionLivenessProviders({ sessionId, ...(entry?.sessionFile ? { sessionFile: entry.sessionFile } : {}) })
        ?.map(({ name, active, byFile }) => ({ name, active, byFile })) ?? null,
      null,
    ),
    eventStreams: streams.filter((stream) => stream.sessionId === sessionId).map(toEventStream),
    subagents: {
      active: read(() => hasUnsettledSubagentRun(sessionId), false),
      runs: subagents.runs,
      notifications: subagents.notifications,
    },
    mcp: entry ? read(() => entry.mcp, null) : null,
  };
}

/**
 * What `GET /api/agent/debug` answers (lib/debug-types.ts): the server's registries as counts,
 * states and times, with `sessionId`'s detail. Synchronous and read-only: it starts no wrapper,
 * opens no stream, moves no idle timer and never calls `send()`.
 * `sessions` holds every id with a wrapper or an event stream.
 */
export async function buildDebugSnapshot(
  sessionId: string | null,
  now = Date.now(),
  options: { memory?: boolean; perf?: boolean } = {},
): Promise<DebugSnapshotResponse> {
  // The sessions are the runtime's; the streams, terminals and file watches are this process's.
  // Both are read here so the panel answers one snapshot of the whole app, and each source is read
  // on its own: a runtime that is not answering reads as an empty session list plus a named
  // connection state, not as a failed request.
  const [wrappers, starting, diagnostics] = await Promise.all([
    readAsync(() => getRpcSessionDebugSnapshots() as Promise<DebugSessionEntry[]>, [] as DebugSessionEntry[]),
    readAsync(() => getRpcStartingSessionIds(), [] as string[]),
    // The runtime's own status: live limits, pid, sequence. It answers `status` over the transport
    // and falls back to the last status the client saw, so a runtime that is not answering still
    // leaves a readable panel.
    readAsync(() => getRuntimeDiagnostics(), null),
  ]);
  // Registered, not asked: a summary runs no extension code.
  const providers = read(() => listRegisteredSessionLivenessProviders(), null) ?? [];
  const streams = read(() => listAgentEventStreams(), []);
  const subagentIds = read(subagentRunIds, new Set<string>());

  const wrapperById = new Map<string, DebugSessionEntry>();
  for (const entry of wrappers) {
    if (!wrapperById.has(entry.snapshot.sessionId)) wrapperById.set(entry.snapshot.sessionId, entry);
  }
  const streamsBySession = countBy(streams, (stream) => stream.sessionId);

  const ids = new Set<string>([
    ...wrapperById.keys(),
    ...streams.map((stream) => stream.sessionId),
  ]);
  const sessions: DebugSessionSummary[] = await Promise.all([...ids].map(async (id) => {
    const entry = wrapperById.get(id);
    const snapshot = entry?.snapshot;
    const sessionFile = entry?.sessionFile ?? null;
    return {
      sessionId: id,
      state: snapshot?.state ?? "none",
      running: snapshot?.run.running ?? false,
      awaitingInput: snapshot?.awaitingInput ?? false,
      subagent: snapshot?.subagent === true || subagentIds.has(id),
      eventStreams: streamsBySession.get(id) ?? 0,
      providers: providers.filter((provider) => provider.sessionId === id
        || (sessionFile !== null && provider.sessionFile === sessionFile)).length,
      nextIdleCheckAt: snapshot?.idle.nextCheckAt ?? null,
      forcedByStop: snapshot?.idle.forcedByStop ?? false,
      starts: await readAsync(async () => (await getRpcSessionLifecycle(id) as { starts?: number } | null)?.starts ?? 0, 0),
    };
  }));

  // Each page with its streams of every kind, labelled by the first one's request.
  const pages = new Map<string | null, DebugServerPage>();
  const countFor = (holder: string | null, address: string | null | undefined, client: string | null | undefined, kind: "agent" | "terminal" | "fileWatch" | "appEvents" | "git") => {
    let page = pages.get(holder);
    if (!page) {
      page = { holder, address: address ?? null, client: client ?? null, agent: 0, terminal: 0, fileWatch: 0, appEvents: 0, git: 0 };
      pages.set(holder, page);
    }
    page[kind] += 1;
  };
  for (const stream of streams) countFor(stream.holder, stream.address, stream.client, "agent");
  const pageStreams = read(() => listPageStreams(), []);
  for (const stream of pageStreams) {
    countFor(
      stream.holder,
      stream.address,
      stream.client,
      stream.kind === "terminal" ? "terminal" : stream.kind === "file-watch" ? "fileWatch" : stream.kind === "git" ? "git" : "appEvents",
    );
  }
  const agentTotal = read(() => countAgentEventStreams(), streams.length);
  const fileWatches = read(() => countFileWatches(), 0);
  const terminals = read(() => getTerminalStats(now), NO_TERMINALS);

  const server: DebugServerGlobal = {
    startedAt: Math.round(now - process.uptime() * 1000),
    // The limits that matter are the runtime's: it is the process that holds the sessions and
    // applies the idle rule. A runtime that is not answering reports none, and the panel shows 0
    // rather than this process's numbers, which would describe nothing.
    idleTimeoutMs: diagnostics?.limits.sessionIdleTimeoutMs ?? 0,
    idleCapBytes: diagnostics?.limits.idleCapBytes ?? 0,
    runtime: diagnostics
      ? {
        state: readRuntimeStateName(),
        runtimeId: diagnostics.runtimeId,
        pid: diagnostics.pid,
        protocol: diagnostics.protocol,
        uptimeMs: diagnostics.uptimeMs,
        seq: diagnostics.seq,
        toolCalls: diagnostics.toolCalls,
        mcpProcesses: diagnostics.mcpProcesses,
        connections: diagnostics.connections,
        replay: diagnostics.replay,
        sessions: diagnostics.sessions ?? null,
        interrupted: diagnostics.interrupted.map((run) => run.sessionId),
      }
      : { state: "unavailable", runtimeId: null, pid: null, protocol: null, uptimeMs: 0, seq: 0, toolCalls: 0, mcpProcesses: 0, connections: { streams: 0, rpc: 0 }, replay: { oldestSeq: 0, events: 0, bytes: 0 }, sessions: null, interrupted: [] },
    heartbeatMs: AGENT_EVENT_HEARTBEAT_MS,
    wrappers: {
      alive: wrappers.filter((entry) => entry.snapshot.state === "alive").length,
      closing: wrappers.filter((entry) => entry.snapshot.state === "closing").length,
      starting: starting.length,
    },
    eventStreams: {
      // The closer registry also counts streams opened before a hot reload of the stream module.
      total: agentTotal,
    },
    // The counters, not the page list: they also hold streams opened without a page id.
    // `fileWatches` is the file-watch registry (the shared fan-in stream registers its
    // watchers there), and the two page-stream kinds it does not cover — the app's one
    // shared app-events stream and a Git panel's stream — are counted here, because
    // every one of these is a connection of the browser's HTTP/1.1 pool.
    sseTotal:
      agentTotal + terminals.listeners + fileWatches
      + pageStreams.filter((stream) => stream.kind === "app-events").length
      + pageStreams.filter((stream) => stream.kind === "git").length,
    pages: [...pages.values()],
    fileWatches,
    terminals,
    // `?memory=1`: the metered view (lib/server-memory.ts). A meter read is cheap
    // and cannot throw the panel into an error, so it goes through `read` like
    // every other source.
    ...(options.memory ? { memory: read(() => sampleServerMemory(now), null) } : {}),
    // `?perf=1`: the phase ring (lib/server-perf.ts). The RPC round trips, the
    // event-stream lives (frames over seconds), and the stream opens — the three
    // rates an investigation names and the panel could not answer.
    ...(options.perf ? {
      perf: read(() => serverPerf().summary(), {}),
      perfRecent: read(() => serverPerf().recent(16), []),
    } : {}),
  };

  return {
    now,
    server,
    sessions,
    session: sessionId === null
      ? null
      : (await buildDetail(sessionId, wrapperById.get(sessionId), starting, streams)),
  };
}
