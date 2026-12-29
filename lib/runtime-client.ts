// The web process's client of the Pi SDK runtime process.
//
// This module is the whole runtime surface the Next.js process has. It replaced direct use of
// `lib/rpc-manager.ts` in the routes: the same calls, the same response shapes, one `await`
// where a function that used to be in-process is now across a socket. The web bundle no longer
// imports the SDK's session layer at all, so there is exactly one session registry - in the
// runtime - and no second copy of the truth to drift.
//
// What it owns, and what it deliberately does not:
//
//   - **A mirrored cache, never the authority.** `getRunningRpcSessionIds()` and the session list
//     are answered from a cache fed by the runtime's snapshots and event frames, because the
//     routes read them synchronously and the browser polls them often. Every entry has a
//     freshness rule (a snapshot at connect, an event feed while connected, a TTL refresh), and
//     anything that acts on a session goes through the runtime. A mirror is a client's cache; the
//     runtime decides.
//   - **The connection's state, named.** `connecting`, `connected`, `reconnecting`,
//     `disconnected`, `unavailable`, `incompatible` are the UI's words too (a disconnected
//     runtime is not a failed agent), and the state is on the app-wide event stream with the
//     runtime's identity, so a page can say "reconnecting to the runtime" instead of going idle.
//   - **Sequence numbers and replay.** One `/stream` subscription per web process carries every
//     session's events with a runtime-wide sequence. The client keeps the last sequence it
//     processed; a reconnect asks `?since=`, and a `replay_gap` closes the affected browser
//     streams so their pages re-snapshot - the honest repair, not a partial timeline.
//   - **Idempotency keys.** A mutating call that dies mid-flight is retried with the same key, so
//     the runtime answers with the first result. A prompt is never sent twice by a reconnect.
//
// A browser tab closing, a page reloading, and Next restarting all look the same from here: a
// subscription ended. None of them is an abort, and none of them reaches a running agent.

import {
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_RECONNECT_MAX_DELAY_MS,
  RUNTIME_RECONNECT_MIN_DELAY_MS,
  RUNTIME_REPLAY_GAP_EVENT,
  RUNTIME_REQUEST_TIMEOUT_MS,
  isMutatingMethod,
  type RuntimeEndpointRecord,
  type RuntimeEventFrame,
  type RuntimeLeafEntry,
  type RuntimeMethod,
  type RuntimeMemoryReport,
  type RuntimeProcessReport,
  type RuntimeStatus,
} from "./runtime-protocol.ts";
import {
  readRuntimeEndpoint,
  runtimeInstanceKey,
} from "./runtime-endpoint.ts";
import {
  RuntimeTransport,
  RuntimeTransportError,
  type RuntimeEndpointTarget,
} from "./runtime-ipc.ts";
import type { AgentTaskSnapshot, SessionInfo } from "./types.ts";
import type { RuntimeSchedulerStatus } from "./scheduled-tasks/service-runtime.ts";
import type { AgentEventLike } from "./agent-event-wire.ts";
import type { ComposerQueueSnapshot, PendingComposerMessage } from "./composer-queue-types.ts";
import { rebuildSessionTree, type FlatSessionTreeNode, type SessionTreeWireNode } from "./session-tree-wire.ts";
import { serverPerf } from "./server-perf.ts";
import type { NoticeModelLookup } from "./transcript-notices-server.ts";
import type { SessionViewParams, SessionViewPayload } from "./session-view.ts";

/** How the web process's connection to the runtime is doing, in the words the UI uses. */
export type RuntimeConnectionState =
  /** No connection attempt has been made in this process. */
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  /** The socket closed and the backoff is running. */
  | "disconnected"
  /** No endpoint: the runtime is not running. */
  | "unavailable"
  /** A runtime answered with a protocol this app does not speak. */
  | "incompatible";

export interface RuntimeConnectionStatus {
  state: RuntimeConnectionState;
  runtimeId: string | null;
  pid: number | null;
  protocol: number | null;
  transport: string | null;
  startedAt: number | null;
  /** The last sequence this process processed; a reconnect asks from here. */
  seq: number;
  reconnects: number;
  lastError: string | null;
  lastStateChangedAt: number;
  connectedAt: number | null;
  /** The runtime's own counters, read on connect and on each status refresh. */
  runtime: RuntimeStatus | null;
}

/** A runtime call that the web process can name: unavailable, incompatible, cancelled, not "fetch failed". */
export class RuntimeClientError extends Error {
  // Plain fields, not constructor parameter properties: `runtime/host.ts`'s import graph reaches this
  // file, and a `.ts` graph that Node's `--experimental-strip-types` loader walks cannot contain
  // parameter properties (they are type-only syntax it refuses, and the whole test file dies at
  // import time). The public shape is unchanged.
  code: string;
  data?: Record<string, unknown>;

  constructor(message: string, code: string, data?: Record<string, unknown>) {
    super(message);
    this.name = "RuntimeClientError";
    this.code = code;
    this.data = data;
  }
}

export function isRuntimeUnavailableError(error: unknown): boolean {
  return error instanceof RuntimeClientError
    && (error.code === "runtime_unavailable" || error.code === "runtime_disconnecting" || error.code === "runtime_shutting_down");
}

// ---------------------------------------------------------------------------
// The mirror
// ---------------------------------------------------------------------------

/** One session as this process knows it. The runtime is the authority; this is a cache. */
interface SessionMirror {
  sessionId: string;
  sessionFile: string | null;
  cwd: string;
  alive: boolean;
  running: boolean;
  awaitingInput: boolean;
  isStreaming: boolean;
  streamingMessage: unknown;
  leaf: RuntimeLeafEntry | null;
  /** The runtime's sequence when this proxy subscribed: the gap this proxy must fill. */
  seqAtSubscribe: number | null;
  /** Events kept to fill the gap between the subscribe answer and a listener attaching. */
  buffer: { seq: number; event: AgentEventLike }[];
  /**
   * Events this session had to drop because the buffer hit its cap.
   *
   * The cap exists (a backgrounded tab during a codemode run is routine), and the events past
   * it are gone: a stream that reopens and is replayed the surviving tail over a transcript
   * that lacks the middle gets duplicated-free *missing* content - a `tool_execution_start`
   * dropped and its `tool_execution_end` kept is a tool card stuck "running" forever. The
   * count is the hole signal: a reopen that sees it fires the gap path (stream closes, the
   * page re-snapshots) instead of feeding a partial timeline.
   */
  bufferDropped: number;
  listeners: Set<(event: AgentEventLike) => void>;
  gapListeners: Set<() => void>;
  /** Local event streams (the browser's SSE streams), the in-process `hasEventListeners()`. */
  streamCount: number;
}

interface BgRunningMirror {
  sessions: Record<string, { running: number; unseenFailed?: number; observedAt?: number; [key: string]: unknown }>;
}

const SESSION_BUFFER_LIMIT = 400;

/**
 * The client, one per web process.
 *
 * On `globalThis` because Next's dev server re-evaluates route modules constantly and a
 * connection in module scope would be replaced by a new one on every hot reload - which would
 * reconnect, re-subscribe and re-send the session snapshot dozens of times a minute.
 */
interface RuntimeClientState {
  status: RuntimeConnectionStatus;
  sessions: Map<string, SessionMirror>;
  running: Set<string>;
  awaitingInput: Set<string>;
  completionSuppressed: Set<string>;
  subagentsActive: string[];
  sessionInfos: SessionInfo[];
  sessionInfosAt: number;
  bgRunning: BgRunningMirror;
  runningListeners: Set<(ids: string[]) => void>;
  statusListeners: Set<(status: RuntimeConnectionStatus) => void>;
  bgRunningListeners: Set<(map: BgRunningMirror["sessions"]) => void>;
  transport: RuntimeTransport | null;
  endpoint: RuntimeEndpointRecord | null;
  connecting: Promise<void> | null;
  streamRelease: (() => void) | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  reconnects: number;
  reconnectDelay: number;
  /**
   * Count of live sessions this process has seen **appear** in the runtime's registry.
   *
   * The runtime owns the sessions, so a session it creates - a supervisor's evaluator, a
   * subagent child, a conversation started in another window - writes no file this process
   * scans and bumps no `getSessionListVersion()`. Nothing the sidebar compares would move, so
   * the row appeared only after the reader reloaded the page. This epoch is that news.
   */
  liveSessionEpoch: number;
  /** Ids the sidebar's list can already show: the live sets and the ids it last reported. */
  liveSessionIds: Set<string>;
  liveSessionListeners: Set<() => void>;
  closed: boolean;
}

const STATE_KEY = "__piWebRuntimeClient";

function state(): RuntimeClientState {
  const host = globalThis as unknown as { [STATE_KEY]?: RuntimeClientState };
  const existing = host[STATE_KEY];
  if (existing && !existing.closed) {
    // A state object born before this field existed (a hot reload keeps the connection, and
    // with it this object) has no live-session bookkeeping. Seed it from the live sets and the
    // last list so a reload never re-announces a session the sidebar already shows.
    if (!(existing.liveSessionIds instanceof Set)) {
      const seeded = new Set(existing.running);
      for (const info of existing.sessionInfos) {
        const id = info.id ?? (info as { sessionId?: string }).sessionId;
        if (id) seeded.add(id);
      }
      existing.liveSessionIds = seeded;
    }
    if (!(existing.liveSessionListeners instanceof Set)) existing.liveSessionListeners = new Set();
    if (typeof existing.liveSessionEpoch !== "number") existing.liveSessionEpoch = 0;
    return existing;
  }
  const created: RuntimeClientState = {
    status: {
      state: "idle",
      runtimeId: null,
      pid: null,
      protocol: null,
      transport: null,
      startedAt: null,
      seq: 0,
      reconnects: 0,
      lastError: null,
      lastStateChangedAt: Date.now(),
      connectedAt: null,
      runtime: null,
    },
    sessions: new Map(),
    running: new Set(),
    awaitingInput: new Set(),
    completionSuppressed: new Set(),
    subagentsActive: [],
    sessionInfos: [],
    sessionInfosAt: 0,
    bgRunning: { sessions: {} },
    runningListeners: new Set(),
    statusListeners: new Set(),
    bgRunningListeners: new Set(),
    transport: null,
    endpoint: null,
    connecting: null,
    streamRelease: null,
    reconnectTimer: null,
    reconnects: 0,
    reconnectDelay: RUNTIME_RECONNECT_MIN_DELAY_MS,
    liveSessionEpoch: 0,
    liveSessionIds: new Set(),
    liveSessionListeners: new Set(),
    closed: false,
  };
  Object.defineProperty(host, STATE_KEY, { value: created, configurable: true, writable: true });
  return created;
}

function setState(next: Partial<RuntimeConnectionStatus>): void {
  const current = state();
  const changed = Object.entries(next).some(([key, value]) => current.status[key as keyof RuntimeConnectionStatus] !== value);
  if (next.state && next.state !== current.status.state) current.status.lastStateChangedAt = Date.now();
  Object.assign(current.status, next);
  if (!changed) return;
  const snapshot = { ...current.status };
  for (const listener of [...current.statusListeners]) {
    try {
      listener(snapshot);
    } catch {
      // A status listener is a fan-out to a page stream; one broken page is not a reason to
      // stop the others.
    }
  }
}

export function getRuntimeStatus(): RuntimeConnectionStatus {
  return { ...state().status };
}

export function subscribeRuntimeStatus(listener: (status: RuntimeConnectionStatus) => void): () => void {
  const current = state();
  current.statusListeners.add(listener);
  listener({ ...current.status });
  return () => { current.statusListeners.delete(listener); };
}

// ---------------------------------------------------------------------------
// Endpoint discovery and connection
// ---------------------------------------------------------------------------

/** The project root this web process belongs to; one runtime per checkout. */
export function runtimeCwdForThisProcess(): string {
  return process.env.PI_RUNTIME_CWD ?? process.cwd();
}

export function runtimeKeyForThisProcess(): string {
  return runtimeInstanceKey(runtimeCwdForThisProcess());
}

function readEndpoint(): RuntimeEndpointRecord | null {
  return readRuntimeEndpoint(runtimeKeyForThisProcess());
}

function targetOf(record: RuntimeEndpointRecord): RuntimeEndpointTarget {
  // The record writes both address families and nulls the one that does not apply; the transport
  // wants them absent when they do not apply, so the null is turned away here and nowhere else.
  if (record.transport === "unix" && record.socketPath) {
    return { transport: "unix", socketPath: record.socketPath, token: record.token };
  }
  return { transport: "tcp", host: record.host ?? "127.0.0.1", port: record.port ?? 0, token: record.token };
}

/**
 * Connect, if this process is not connected.
 *
 * The handshake is a `/info` read, verified against `RUNTIME_PROTOCOL_VERSION` and the endpoint
 * record's `runtimeId`: a web process refuses to run a runtime it cannot speak to, and it
 * refuses to believe it reconnected to the runtime it knew unless the id says so.
 */
export async function connectRuntime(options: { force?: boolean; timeoutMs?: number } = {}): Promise<void> {
  const current = state();
  if (!options.force && current.status.state === "connected" && current.transport) return;
  if (current.connecting) return current.connecting;
  const pending = (async () => {
    setState({ state: current.transport ? "reconnecting" : "connecting", lastError: null });
    const record = readEndpoint();
    if (!record) {
      setState({
        state: "unavailable",
        lastError: `no Pi SDK runtime is running for ${runtimeCwdForThisProcess()} - start it with \`npm run dev\` (the supervisor starts the runtime) or \`npm run dev:runtime\``,
        runtimeId: null,
        pid: null,
      });
      throw new RuntimeClientError(
        "The Pi SDK runtime is not running. Start it with `npm run dev`, or `npm run dev:runtime` on its own.",
        "runtime_unavailable",
      );
    }
    const target = targetOf(record);
    let info: { runtimeId?: string; protocol?: number; pid?: number; startedAt?: number; version?: string };
    try {
      const transport = new RuntimeTransport(target);
      info = await transport.info(options.timeoutMs ?? 5_000) as typeof info;
      transport.close();
    } catch (error) {
      const code = error instanceof RuntimeTransportError ? error.code : "runtime_unavailable";
      const address = record.transport === "unix"
        ? String(record.socketPath)
        : `${record.host ?? "127.0.0.1"}:${String(record.port ?? 0)}`;
      // A refusal is not an outage. A socket that answers `unauthorized` is a working runtime whose
      // token this record does not have: the address belongs to a runtime started from another state
      // directory, and the pid and the heartbeat of *our* record say nothing about it. Naming the
      // socket is the point - it is the one address a client of this record can act on.
      const words = code === "unauthorized"
        ? `the runtime socket ${address} is answered by a process this app's endpoint record cannot open (the record names pid ${record.pid}, ${record.runtimeId}): the socket belongs to a runtime started from another state directory. Stop that runtime from the checkout that owns it, or give this checkout its own PI_RUNTIME_STATE_DIR / PI_RUNTIME_SOCKET_DIR.`
        : (error instanceof Error ? error.message : String(error));
      setState({
        state: code === "runtime_unavailable" ? "unavailable" : "disconnected",
        lastError: words,
      });
      throw new RuntimeClientError(
        words,
        code === "unauthorized" ? "unauthorized" : "runtime_unavailable",
      );
    }
    if (info.protocol !== RUNTIME_PROTOCOL_VERSION) {
      setState({
        state: "incompatible",
        protocol: info.protocol ?? null,
        runtimeId: info.runtimeId ?? null,
        lastError: `the runtime speaks protocol ${String(info.protocol)}; this app speaks ${RUNTIME_PROTOCOL_VERSION}`,
      });
      throw new RuntimeClientError(
        `The Pi SDK runtime speaks protocol ${String(info.protocol)}; this web build speaks ${RUNTIME_PROTOCOL_VERSION}. Start them from the same build.`,
        "protocol_mismatch",
      );
    }
    if (info.runtimeId !== record.runtimeId) {
      setState({
        state: "disconnected",
        lastError: `the endpoint file names ${record.runtimeId} and the process that answered is ${String(info.runtimeId)}`,
      });
      throw new RuntimeClientError(
        "the runtime that answered is not the one the endpoint record names",
        "runtime_unavailable",
      );
    }
    // The previous connection's identity, captured before `setState` overwrites it below.
    const knownRuntimeId = current.status.runtimeId;
    const runtimeReplaced = knownRuntimeId !== null && knownRuntimeId !== record.runtimeId;
    current.transport?.close();
    current.transport = new RuntimeTransport(target);
    current.endpoint = record;
    current.status.transport = record.transport;
    setState({
      state: "connected",
      runtimeId: record.runtimeId,
      pid: record.pid,
      protocol: info.protocol,
      startedAt: info.startedAt ?? record.startedAt,
      connectedAt: Date.now(),
      lastError: null,
    });
    if (runtimeReplaced) {
      // A new runtime process is a new sequence space and an empty registry. The old cursor
      // is past the new log's whole life (`seq` restarts at 1), so the stream opened with it
      // would have every frame dropped by the server's `<= since` filter, name no gap, and
      // the page would sit `connected` and deaf forever: no streamed text, no completion,
      // frozen spinners. The mirrors are the old process's facts: sessions it held, running
      // ids it reported. All of it belongs to the process that is gone.
      //
      // Closing the mirrors goes through `gapListeners` first: that is the channel the open
      // browser streams registered for "your timeline is invalid, rebuild", and a page whose
      // stream is left attached to an orphaned mirror is a page that never hears again.
      for (const mirror of current.sessions.values()) {
        mirror.alive = false;
        mirror.running = false;
        for (const listener of [...mirror.gapListeners]) {
          try { listener(); } catch { /* the stream is closing */ }
        }
      }
      current.sessions.clear();
      current.running.clear();
      current.awaitingInput.clear();
      current.completionSuppressed.clear();
      current.bgRunning = { sessions: {} };
      current.subagentsActive = [];
      current.sessionInfos = [];
      current.sessionInfosAt = 0;
      setState({ seq: 0 });
      notifyRunningListeners();
    }
    current.reconnectDelay = RUNTIME_RECONNECT_MIN_DELAY_MS;
    openEventStream();
    await refreshSnapshots().catch(() => undefined);
  })();
  current.connecting = pending;
  try {
    await pending;
  } finally {
    if (current.connecting === pending) current.connecting = null;
  }
}

/** The session list, the running set and the runtime's counters, read together. */
async function refreshSnapshots(): Promise<void> {
  const current = state();
  const [infos, running, bg, status] = await Promise.all([
    requestRuntime<SessionInfo[]>("sessions.list", { includeTransient: false }),
    requestRuntime<{
      runningSessionIds: string[];
      awaitingInputSessionIds: string[];
      completionNotificationSuppressedSessionIds: string[];
      subagentsActiveSessionIds: string[];
    }>("sessions.running"),
    requestRuntime<BgRunningMirror["sessions"]>("backgroundTasks.running"),
    requestRuntime<RuntimeStatus>("status"),
  ]);
  current.sessionInfos = infos;
  current.sessionInfosAt = Date.now();
  for (const info of infos) ensureMirror(info.id ?? (info as { sessionId?: string }).sessionId ?? "", info);
  current.running = new Set(running.runningSessionIds);
  current.awaitingInput = new Set(running.awaitingInputSessionIds);
  current.completionSuppressed = new Set(running.completionNotificationSuppressedSessionIds);
  current.subagentsActive = running.subagentsActiveSessionIds ?? [];
  current.bgRunning = { sessions: bg ?? {} };
  // The cursor is this process's high-water mark of *applied* frames, and the stream is the
  // only thing that moves it. `status.seq` was sampled when the runtime answered - the
  // concurrent stream may already have applied frames past it. Writing the smaller number
  // back moves the cursor **backwards**, the next reconnect replays frames already applied,
  // and every listener sees the same `message_end` twice: duplicate rows in the chat. Forward
  // is the only direction a cursor has.
  setState({ runtime: status, seq: Math.max(current.status.seq, status.seq) });
  noteLiveSessions(current.running);
  notifyRunningListeners();
  for (const listener of [...current.bgRunningListeners]) {
    try { listener(current.bgRunning.sessions); } catch { /* a page stream ended */ }
  }
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

let requestCounter = 0;

function newIdempotencyKey(method: RuntimeMethod): string {
  requestCounter += 1;
  return `${method}-${Date.now().toString(36)}-${requestCounter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * One runtime call.
 *
 * A mutating call retries exactly once, with the *same* idempotency key, when the connection died
 * under it: the runtime answers a duplicate key with the first result, so the retry is what makes
 * "the web process restarted while a prompt was in flight" safe instead of duplicated.
 */
/**
 * A suite that used to drive the in-process core can answer runtime methods in-process with this.
 * It is a seam for tests only: production reaches the runtime over the transport and nothing else.
 * The point is that the assertions stay about the *contract* - what the web process asks the
 * runtime and what it does with the answer - rather than about a registry the web process no longer
 * holds.
 */
export type RuntimeRequestHandler = (method: RuntimeMethod, params: Record<string, unknown>) => unknown | Promise<unknown>;

// The handler lives on `globalThis` under a named key, for one reason: the suites load this module
// through their own module loader, and a module-level variable would belong to one copy of the file
// while the code under test holds another. The registry the sessions live in is `globalThis` for the
// same reason. Production sets nothing.
const RUNTIME_REQUEST_HANDLER_KEY = "__piRuntimeRequestHandler";

export function setRuntimeRequestHandlerForTests(handler: RuntimeRequestHandler | null): void {
  const scope = globalThis as Record<string, unknown>;
  if (handler) scope[RUNTIME_REQUEST_HANDLER_KEY] = handler;
  else delete scope[RUNTIME_REQUEST_HANDLER_KEY];
}

function testRequestHandler(): RuntimeRequestHandler | null {
  const handler = (globalThis as Record<string, unknown>)[RUNTIME_REQUEST_HANDLER_KEY];
  return typeof handler === "function" ? (handler as RuntimeRequestHandler) : null;
}

export async function requestRuntime<T = unknown>(
  method: RuntimeMethod,
  params: Record<string, unknown> = {},
  options: { key?: string; timeoutMs?: number; signal?: AbortSignal; retries?: number } = {},
): Promise<T> {
  // The socket round trip, in the debug ring (lib/server-perf.ts): the routes all
  // speak through this one door, so one mark here is the whole RPC latency picture.
  const done = serverPerf().start("runtime.rpc", { method });
  try {
    const value = await requestRuntimeInner<T>(method, params, options);
    done();
    return value;
  } catch (error) {
    done({ failed: true, ...(error instanceof RuntimeClientError ? { code: error.code } : {}) });
    throw error;
  }
}

async function requestRuntimeInner<T = unknown>(
  method: RuntimeMethod,
  params: Record<string, unknown> = {},
  options: { key?: string; timeoutMs?: number; signal?: AbortSignal; retries?: number } = {},
): Promise<T> {
  const seam = testRequestHandler();
  if (seam) return await (seam(method, params) as Promise<T>);
  const current = state();
  const mutating = isMutatingMethod(method);
  const key = mutating ? (options.key ?? newIdempotencyKey(method)) : undefined;
  const retries = options.retries ?? (mutating ? 1 : 0);
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      if (!current.transport || current.status.state !== "connected") await connectRuntime();
      const transport = current.transport;
      if (!transport) throw new RuntimeClientError("the runtime connection is not open", "runtime_unavailable");
      return await transport.rpc<T>(
        { method, params, ...(key ? { key } : {}), protocol: RUNTIME_PROTOCOL_VERSION },
        { timeoutMs: options.timeoutMs ?? RUNTIME_REQUEST_TIMEOUT_MS, signal: options.signal },
      );
    } catch (error) {
      lastError = error;
      const code = error instanceof RuntimeTransportError ? error.code : error instanceof RuntimeClientError ? error.code : "internal";
      if (code === "protocol_mismatch") {
        setState({ state: "incompatible", lastError: error instanceof Error ? error.message : String(error) });
        throw new RuntimeClientError(error instanceof Error ? error.message : String(error), code);
      }
      if (code === "cancelled") {
        // The caller stopped caring. Re-issuing a mutation after the caller walked away is how
        // a browser-side cancel becomes a duplicate prompt; an un-coded abort used to arrive
        // here as `runtime_unavailable` and take the shared transport down with it.
        throw new RuntimeClientError(error instanceof Error ? error.message : String(error), "cancelled");
      }
      if (code === "timeout") {
        // This call is late; the connection is not proven dead. Tearing the shared transport
        // down over one slow lease tick kills the event stream and every other in-flight call,
        // and re-sending a mutating call the runtime is *still working on* is a duplicate run
        // (the first is usually mid-prompt: the retry collides with "session is running").
        // A timeout is answered as 504 with its own words, and the transport stays.
        throw new RuntimeClientError(error instanceof Error ? error.message : String(error), "timeout");
      }
      const transient = code === "runtime_unavailable" || code === "runtime_disconnecting";
      if (code === "unauthorized") {
        // The record and the socket do not agree. A transport to a process this record cannot
        // authenticate to must not stay open: the state would read `connected` forever, every route
        // would answer 500 with a refusal, and the sidebar would report no conversations at all.
        // Drop it, re-read the record (a runtime that stopped publishes its replacement's), and
        // give the request one more chance against the address the record names now.
        current.transport?.close();
        current.transport = null;
        current.endpoint = null;
        setState({ state: "disconnected", lastError: error instanceof Error ? error.message : String(error) });
        if (attempt < retries) {
          await connectRuntime({ force: true }).catch(() => undefined);
          continue;
        }
        throw new RuntimeClientError(
          error instanceof Error ? error.message : String(error),
          "unauthorized",
          (error as { data?: Record<string, unknown> })?.data,
        );
      }
      if (!transient || attempt === retries) {
        throw new RuntimeClientError(error instanceof Error ? error.message : String(error), code, (error as { data?: Record<string, unknown> })?.data);
      }
      // The connection is gone: mark it, reconnect, and (for a mutating call) repeat with the key.
      if (current.transport) {
        current.transport.close();
        current.transport = null;
      }
      setState({ state: "disconnected", lastError: error instanceof Error ? error.message : String(error) });
      await connectRuntime().catch(() => undefined);
    }
  }
  throw new RuntimeClientError(lastError instanceof Error ? lastError.message : String(lastError), "runtime_unavailable");
}

// `isMutatingMethod` is the protocol's own list - the exact one the runtime uses to decide
// whether an idempotency key is honoured. Two hand-maintained copies of this list is how a
// mutating call ends up keyed by the client and uncached by the server, silently losing the
// "a reconnect never sends a prompt twice" property with nothing failing in CI.

// ---------------------------------------------------------------------------
// The event stream
// ---------------------------------------------------------------------------

/**
 * Open (or reopen) the process's one event stream.
 *
 * One connection carries every session's events, the running set, the session-list changes and
 * the background-task counts, because the browser's connection budget is the reason the app
 * already shares its app-wide streams (lib/app-events). Reconnect is exponential from 250 ms to
 * 5 s, and every reconnect asks for the events after the last sequence this process processed.
 */
function openEventStream(): void {
  const current = state();
  if (!current.transport || current.closed) return;
  current.streamRelease?.();
  current.streamRelease = null;
  // One mark per stream life (lib/server-perf.ts): the count is the open/reconnect
  // total, and each life's meta says how many events it delivered over how many
  // seconds — the events-per-second a "it feels laggy" report needs, per stream.
  const openedAt = Date.now();
  let framesDelivered = 0;
  const since = current.status.seq;
  const release = current.transport.stream({
    since,
    onOpen: () => {
      if (current.reconnects > 0) {
        setState({ state: "connected", lastError: null, connectedAt: Date.now() });
        // A gap is not a partial timeline: every page that was streaming re-snapshots, and the
        // session list is re-read, so the UI rebuilds from the runtime's authority.
        void refreshSnapshots().catch(() => undefined);
        for (const mirror of current.sessions.values()) {
          for (const listener of [...mirror.gapListeners]) {
            try { listener(); } catch { /* the stream is closing */ }
          }
        }
      }
    },
    onFrame: (frame) => {
      // One floor for the whole stream: frames arrive in sequence order, so a frame at or below
      // the applied cursor is a duplicate (a replay from a cursor a concurrent status read
      // dragged backwards), and delivering it twice is a duplicate message row, a double tool
      // result, a twice-applied running set. The shutdown sentinel (seq -1) is not part of the
      // sequence and always passes.
      if (frame.seq >= 0 && frame.seq <= current.status.seq) return;
      if (frame.seq > current.status.seq) setState({ seq: frame.seq });
      framesDelivered += 1;
      applyFrame(frame);
    },
    onEnd: (error) => {
      current.streamRelease = null;
      serverPerf().record("runtime.event-stream", Math.max(0, Date.now() - openedAt), {
        frames: framesDelivered,
        reconnects: current.reconnects,
      });
      if (current.closed) return;
      if (error && error.code === "protocol_mismatch") {
        setState({ state: "incompatible", lastError: error.message });
        return;
      }
      const reason = error?.message ?? "the runtime closed the event stream";
      if (current.transport) {
        current.transport.close();
        current.transport = null;
      }
      setState({ state: current.reconnectTimer ? "reconnecting" : "disconnected", lastError: reason });
      scheduleReconnect();
    },
  });
  current.streamRelease = release;
}

function scheduleReconnect(): void {
  const current = state();
  if (current.closed || current.reconnectTimer) return;
  current.reconnects += 1;
  setState({ reconnects: current.reconnects, state: "reconnecting" });
  const delay = current.reconnectDelay;
  current.reconnectDelay = Math.min(current.reconnectDelay * 2, RUNTIME_RECONNECT_MAX_DELAY_MS);
  const timer = setTimeout(() => {
    current.reconnectTimer = null;
    void connectRuntime({ force: true }).catch(() => scheduleReconnect());
  }, delay);
  timer.unref?.();
  current.reconnectTimer = timer;
}

function applyFrame(frame: RuntimeEventFrame): void {
  const current = state();
  // Every subscriber of the app-wide feed sees every frame; the switch below is what this
  // process's own mirror does with it.
  for (const [listener, scope] of globalEventListeners) {
    if (!scope.wanted.has(frame.type)) continue;
    if (scope.scoped && !scope.scoped.has(frame.sessionId) && frame.sessionId !== "*") continue;
    try { listener(frame); } catch { /* a page stream ended */ }
  }
  switch (frame.type) {
    case "session_event": {
      const mirror = ensureMirror(frame.sessionId);
      const payload = frame.payload as { event?: AgentEventLike; leaf?: RuntimeLeafEntry | null; leafAfter?: RuntimeLeafEntry | null; isStreaming?: boolean } | null;
      const event = payload?.event;
      if (!event) return;
      // The leaf *before* the append is what a listener compares against; the leaf *after* is
      // installed after delivery, so the stream's microtask (which names the entry a finished
      // message became) reads the appended one. That is the in-process rule, kept across the wire.
      if (payload?.leaf !== undefined) mirror.leaf = payload.leaf ?? null;
      if (typeof payload?.isStreaming === "boolean") mirror.isStreaming = payload.isStreaming;
      mirror.running = mirror.running || event.type === "agent_start";
      if (event.type === "agent_end" || event.type === "agent_settled") mirror.running = false;
      for (const listener of [...mirror.listeners]) {
        try { listener(event); } catch { /* a browser stream ended */ }
      }
      mirror.buffer.push({ seq: frame.seq, event });
      if (payload?.leafAfter) mirror.leaf = payload.leafAfter;
      while (mirror.buffer.length > SESSION_BUFFER_LIMIT) {
        mirror.buffer.shift();
        mirror.bufferDropped += 1;
      }
      return;
    }
    case "running_changed": {
      const payload = frame.payload as {
        runningSessionIds?: string[];
        awaitingInputSessionIds?: string[];
        completionNotificationSuppressedSessionIds?: string[];
      } | null;
      current.running = new Set(payload?.runningSessionIds ?? []);
      current.awaitingInput = new Set(payload?.awaitingInputSessionIds ?? []);
      current.completionSuppressed = new Set(payload?.completionNotificationSuppressedSessionIds ?? []);
      for (const mirror of current.sessions.values()) {
        mirror.running = current.running.has(mirror.sessionId);
        mirror.awaitingInput = current.awaitingInput.has(mirror.sessionId);
      }
      noteLiveSessions(current.running);
      notifyRunningListeners();
      return;
    }
    case "session_lifecycle": {
      const payload = frame.payload as { kind?: string; sessionFile?: string | null; cwd?: string } | null;
      if (payload?.kind === "destroyed") {
        const mirror = current.sessions.get(frame.sessionId);
        if (mirror) {
          mirror.alive = false;
          mirror.running = false;
          for (const listener of [...mirror.gapListeners]) {
            try { listener(); } catch { /* closing */ }
          }
        }
        current.running.delete(frame.sessionId);
        notifyRunningListeners();
      } else if (payload?.kind === "registered") {
        const mirror = ensureMirror(frame.sessionId);
        mirror.alive = true;
        mirror.sessionFile = payload?.sessionFile ?? mirror.sessionFile;
        mirror.cwd = payload?.cwd ?? mirror.cwd;
        // The runtime registered a wrapper. Nothing else in this process told the browser: no
        // file was scanned, no running set moved yet, and the disk list's version is unchanged.
        noteLiveSessions([frame.sessionId]);
      }
      current.sessionInfosAt = 0;
      void refreshSnapshots().catch(() => undefined);
      return;
    }
    case "background_tasks_changed": {
      const payload = frame.payload as BgRunningMirror["sessions"] & { sessions?: BgRunningMirror["sessions"] } | null;
      const map = payload?.sessions ?? null;
      if (map) current.bgRunning = { sessions: map };
      for (const listener of [...current.bgRunningListeners]) {
        try { listener(current.bgRunning.sessions); } catch { /* a page stream ended */ }
      }
      return;
    }
    case "replay_gap":
      // The window no longer reaches this process. Every open browser stream re-snapshots; the
      // session list is re-read. A partial timeline is the failure this names.
      for (const mirror of current.sessions.values()) {
        for (const listener of [...mirror.listeners]) {
          try {
            listener({ type: RUNTIME_REPLAY_GAP_EVENT, seq: frame.seq } as AgentEventLike);
          } catch { /* closing */ }
        }
        for (const listener of [...mirror.gapListeners]) {
          try { listener(); } catch { /* closing */ }
        }
      }
      void refreshSnapshots().catch(() => undefined);
      return;
    case "runtime_shutdown":
      // The runtime named itself ending. Its mirrors are facts about a process that is
      // leaving: `alive` and the running sets must go now, and the browser streams attached
      // to each mirror must hear it (a `session_shutdown` on the event channel closes the
      // stream, exactly as a destroyed session does; `gapListeners` closes any stream that is
      // mid-subscribe). A page whose runtime died and whose stream keeps heartbeating is a
      // page that shows "Running…" forever for an agent that no longer exists.
      setState({ state: "unavailable", lastError: "the runtime shut down" });
      for (const mirror of current.sessions.values()) {
        mirror.alive = false;
        mirror.running = false;
        mirror.isStreaming = false;
        for (const listener of [...mirror.listeners]) {
          try {
            listener({ type: "session_shutdown", sessionId: mirror.sessionId } as AgentEventLike);
          } catch { /* closing */ }
        }
        for (const listener of [...mirror.gapListeners]) {
          try { listener(); } catch { /* closing */ }
        }
      }
      current.running.clear();
      current.awaitingInput.clear();
      notifyRunningListeners();
      return;
    default:
      return;
  }
}

function notifyRunningListeners(): void {
  const current = state();
  const ids = [...current.running];
  for (const listener of [...current.runningListeners]) {
    try { listener(ids); } catch { /* a page stream ended */ }
  }
}

/**
 * Record the sessions the runtime is holding, and announce the ids this process has never seen.
 *
 * A session the runtime creates (the supervisor's evaluator, a subagent child, a conversation
 * another window started) is a row the sidebar does not have, and it is a row no disk scan will
 * ever report: the evaluator's transcript lives in a temporary folder, and a session the runtime
 * is building has no file at all. So it bumps no `getSessionListVersion()`, and the running set
 * alone cannot carry the news - the id leaves the running set long before the reader looks.
 *
 * An id the current list already shows is not news, and the known set is rebuilt from the live
 * sets and the last list, so it cannot grow with every session this process ever met.
 */
function noteLiveSessions(currentIds: Iterable<string>): void {
  const current = state();
  const ids = [...currentIds].filter((id) => id !== "");
  const appeared = ids.filter((id) => !current.liveSessionIds.has(id));
  const known = new Set<string>(current.running);
  for (const info of current.sessionInfos) {
    const id = info.id ?? (info as { sessionId?: string }).sessionId;
    if (id) known.add(id);
  }
  for (const id of ids) known.add(id);
  current.liveSessionIds = known;
  if (appeared.length === 0) return;
  current.liveSessionEpoch += 1;
  for (const listener of [...current.liveSessionListeners]) {
    try { listener(); } catch { /* a page stream ended */ }
  }
}

/** The live-session epoch - the sidebar's reload signal for rows only the runtime knows about. */
export function getLiveSessionEpoch(): number {
  return state().liveSessionEpoch;
}

/** Subscribe to "the runtime created a session no list has reported". */
export function subscribeLiveSessionChange(listener: () => void): () => void {
  const current = state();
  current.liveSessionListeners.add(listener);
  return () => { current.liveSessionListeners.delete(listener); };
}

function ensureMirror(sessionId: string, info?: SessionInfo): SessionMirror {
  const current = state();
  const existing = current.sessions.get(sessionId);
  if (existing) {
    if (info) {
      existing.sessionFile = info.path ?? existing.sessionFile;
      existing.cwd = info.cwd ?? existing.cwd;
    }
    return existing;
  }  const mirror: SessionMirror = {
    sessionId,
    sessionFile: info?.path ?? null,
    cwd: info?.cwd ?? "",
    alive: true,
    running: current.running.has(sessionId),
    awaitingInput: current.awaitingInput.has(sessionId),
    isStreaming: false,
    streamingMessage: undefined,
    leaf: null,
    seqAtSubscribe: null,
    buffer: [],
    bufferDropped: 0,
    listeners: new Set(),
    gapListeners: new Set(),
    streamCount: 0,
  };
  current.sessions.set(sessionId, mirror);
  return mirror;
}

// ---------------------------------------------------------------------------
// Session proxies
// ---------------------------------------------------------------------------

/**
 * The web process's handle on a session the runtime owns.
 *
 * It answers the cheap, frequently-read questions from the mirror (is it running? what is its
 * file?) and sends everything that acts to the runtime. It also satisfies the
 * `AgentEventStreamSession` shape the SSE layer already consumes (`isStreaming`,
 * `streamingMessage`, `onEvent()`, `leafEntry()`), which is why the browser-facing stream code -
 * the deltas, the backpressure, the deferred projection - did not have to be rewritten.
 */
export class RuntimeSessionProxy {
  // A plain field, not a parameter property: a test that imports this file goes through Node's
  // `--experimental-strip-types` loader, which refuses parameter properties and fails the file.
  sessionId: string;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  private get mirror(): SessionMirror | undefined {
    return state().sessions.get(this.sessionId);
  }

  get sessionFile(): string {
    return this.mirror?.sessionFile ?? "";
  }

  get cwd(): string {
    return this.mirror?.cwd ?? "";
  }

  isAlive(): boolean {
    return this.mirror?.alive === true;
  }

  isRunning(): boolean {
    return this.mirror?.running === true || state().running.has(this.sessionId);
  }

  isAwaitingInput(): boolean {
    return this.mirror?.awaitingInput === true || state().awaitingInput.has(this.sessionId);
  }

  /** The browser streams this process has open for this session; the in-process listener count. */
  hasEventListeners(): boolean {
    return (this.mirror?.streamCount ?? 0) > 0;
  }

  get isStreaming(): boolean {
    return this.mirror?.isStreaming === true;
  }

  get streamingMessage(): unknown {
    return this.mirror?.streamingMessage;
  }

  leafEntry(): RuntimeLeafEntry | null {
    return this.mirror?.leaf ?? null;
  }

  /** Renew the runtime's idle countdown for this session (a page's lease). */
  renewIdleTimer(): void {
    void requestRuntime("session.lease", { sessionId: this.sessionId }, { timeoutMs: 5_000, retries: 0 }).catch(() => undefined);
  }

  releaseIdleTimer(): void {
    void requestRuntime("session.release", { sessionId: this.sessionId }, { timeoutMs: 5_000, retries: 0 }).catch(() => undefined);
  }

  /** One command, run by the runtime. `type` is the app's existing command vocabulary. */
  send(command: Record<string, unknown>): Promise<unknown> {
    return requestRuntime("session.command", { sessionId: this.sessionId, command }, {
      key: command.idempotencyKey as string | undefined,
    });
  }

  /** Append a custom session entry, written by the runtime's loaded session. */
  appendCustomEntry(customType: string, data: unknown): Promise<boolean> {
    return requestRuntime("session.appendCustomEntry", { sessionId: this.sessionId, customType, data });
  }

  /**
   * Subscribe to this session's SDK events.
   *
   * Frames recorded between the runtime's subscribe answer and this call are delivered first, so a
   * stream that opens after an event started cannot miss it - the ordering rule the in-process
   * listener got from replaying its pending requests. The listener count is the in-process
   * `hasEventListeners()`: one browser stream registers one listener, and the idle-release rule
   * counts streams, not pages.
   */
  onEvent(listener: (event: AgentEventLike) => void, options: { onGap?: () => void } = {}): () => void {
    const mirror = ensureMirror(this.sessionId);
    mirror.listeners.add(listener);
    mirror.streamCount += 1;
    if (options.onGap) mirror.gapListeners.add(options.onGap);
    const from = mirror.seqAtSubscribe ?? state().status.seq;
    if (mirror.bufferDropped > 0) {
      // The buffer lost this session's events while this stream was closed (a tab backgrounded
      // through a busy run). Replaying the surviving tail onto a transcript that lacks the
      // middle renders the partial timeline the replay contract forbids - a dropped
      // `tool_execution_start` with its `tool_execution_end` kept is a tool card running
      // forever. Say so: the gap closes this stream, the page re-snapshots from the routes.
      try {
        listener({ type: RUNTIME_REPLAY_GAP_EVENT } as AgentEventLike);
      } catch { /* closing */ }
      if (options.onGap) {
        try { options.onGap(); } catch { /* closing */ }
      }
    } else {
      for (const buffered of mirror.buffer) {
        if (buffered.seq <= from) continue;
        try { listener(buffered.event); } catch { /* the stream is closing */ }
      }
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      mirror.listeners.delete(listener);
      mirror.streamCount = Math.max(0, mirror.streamCount - 1);
      if (options.onGap) mirror.gapListeners.delete(options.onGap);
      this.releaseIdleTimerIfLastStream();
    };
  }

  /**
   * Ask the runtime to re-arm this session's idle timer when this process holds no more browser
   * streams for it. A page that navigates away is not a user pressing stop: nothing is aborted, the
   * run continues in the runtime, and the only thing that changes is that the session is eligible
   * to leave memory again - the rule `hasEventListeners()` enforced in process.
   */
  private releaseIdleTimerIfLastStream(): void {
    const mirror = ensureMirror(this.sessionId);
    if ((mirror.streamCount ?? 0) > 0) return;
    void requestRuntime("session.release", { sessionId: this.sessionId }).catch(() => {
      // A runtime that is not answering applies its own idle rule; the count is kept here so it is
      // right when the connection returns.
    });
  }

  /** The runtime's snapshot for a stream: the state the live event feed continues from. */
  async subscribe(): Promise<{
    isStreaming: boolean;
    streamingMessage?: unknown;
    leaf?: RuntimeLeafEntry | null;
    pendingExtensionUiIds?: string[];
    seq: number;
  }> {
    const snapshot = await requestRuntime<{
      isStreaming: boolean;
      streamingMessage?: unknown;
      leaf?: RuntimeLeafEntry | null;
      pendingExtensionUiIds?: string[];
      seq: number;
    }>("session.subscribe", { sessionId: this.sessionId });
    const mirror = ensureMirror(this.sessionId);
    mirror.isStreaming = snapshot.isStreaming === true;
    mirror.streamingMessage = snapshot.streamingMessage;
    mirror.leaf = snapshot.leaf ?? null;
    mirror.seqAtSubscribe = snapshot.seq;
    mirror.buffer = [];
    // The fresh `seqAtSubscribe` is a hole-free starting point; the drops are the *old* window's
    // news and the streams that had to hear them are the ones that just re-subscribed.
    mirror.bufferDropped = 0;
    return snapshot;
  }

  /**
   * Count one browser stream, and re-arm the runtime's idle timer when the last one goes away.
   *
   * A page that navigates away is not a user pressing stop: nothing is aborted, and the run keeps
   * going in the runtime. What the count does decide is when the session becomes eligible to be
   * released from memory again — in process that was `hasEventListeners()`, and across a socket the
   * web process has to say so.
   */
  addStream(): () => void {
    const mirror = ensureMirror(this.sessionId);
    mirror.streamCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      mirror.streamCount = Math.max(0, mirror.streamCount - 1);
      this.releaseIdleTimerIfLastStream();
    };
  }
}

/**
 * Open the runtime's event feed for one session, ready to hand to `createAgentEventStream`.
 *
 * The subscribe round trip is part of opening the stream: the runtime starts publishing this
 * session and answers with the state the live feed continues from (`isStreaming`, the in-flight
 * message, the leaf, the pending extension dialogs). A stream that skipped this would read a
 * mirror that was never asked to be true - the idle-session rule, the `connected` frame's pending
 * dialogs, and the first frame's snapshot all come from that answer.
 */
export async function openRuntimeEventStream(sessionId: string): Promise<RuntimeSessionProxy | undefined> {
  const proxy = new RuntimeSessionProxy(sessionId);
  await proxy.subscribe();
  return proxy;
}

/** Session ids this process's mirror knows the runtime has loaded (the live-read gate). */
export function getLoadedRpcSessionIds(): string[] {
  const loaded: string[] = [];
  for (const [sessionId, mirror] of state().sessions) if (mirror.alive) loaded.push(sessionId);
  return loaded;
}

/** The running count for one conversation, from the mirror (the announcer's gate). */
export function backgroundTasksRunningCount(sessionId: string): number {
  return state().bgRunning.sessions[sessionId]?.running ?? 0;
}

/** The runtime's running counts for one conversation, from the mirror (a sidebar row's question). */
export function hasBackgroundTasksRunningIn(sessionId: string): boolean {
  const entry = state().bgRunning.sessions[sessionId];
  return (entry?.running ?? 0) > 0;
}

/** The running-counts feed (the sidebar's marks and the composer's disc). */
export function subscribeBackgroundTasksRunningChanges(listener: (map: BgRunningMirror["sessions"]) => void): () => void {
  return subscribeBackgroundTasksRunning(listener);
}

export function getRpcSession(sessionId: string): RuntimeSessionProxy | undefined {
  const current = state();
  if (current.sessions.has(sessionId)) return new RuntimeSessionProxy(sessionId);
  return undefined;
}

export function getLiveRpcSession(sessionId: string): RuntimeSessionProxy | undefined {
  const proxy = getRpcSession(sessionId);
  return proxy?.isAlive() ? proxy : undefined;
}

// ---------------------------------------------------------------------------
// The operations, named as the routes know them
// ---------------------------------------------------------------------------

export interface RuntimeSessionStartOptions {
  toolNames?: string[];
  initialModel?: { provider: string; modelId: string };
  thinkingLevel?: string;
  parentSession?: string;
  allowInitialModelFallback?: boolean;
  /** Register and connect the session's MCP servers at creation, without waiting (lib/rpc-manager.ts). */
  warmMcp?: boolean;
  [key: string]: unknown;
}

/**
 * Reserve a durable session id and header-only transcript without waiting for Pi's full
 * extension/model initialization. The runtime later opens the same file through session.start.
 */
export async function reserveRpcSession(
  cwd: string,
  options: Pick<RuntimeSessionStartOptions, "toolNames" | "initialModel" | "thinkingLevel"> = {},
): Promise<{ sessionId: string; sessionFile: string; cwd: string }> {
  return requestRuntime<{ sessionId: string; sessionFile: string; cwd: string }>(
    "session.reserve",
    { cwd, options },
  );
}

/**
 * Create or resume a session, in the runtime.
 *
 * `sessionId` is the app's key: a `__new__<uuid>` key means "a session of mine, not yet named",
 * and the answer is pi's real session id. The id is the runtime's to mint and never changes for
 * the life of the session, which is what keeps a session addressable across a web restart.
 */
export async function startRpcSession(
  sessionId: string,
  sessionFile = "",
  cwd?: string,
  options: RuntimeSessionStartOptions = {},
  idempotencyKey?: string,
): Promise<{ session: RuntimeSessionProxy; realSessionId: string }> {
  const started = await requestRuntime<{ sessionId: string; sessionFile: string | null; cwd: string }>(
    "session.start",
    { sessionId, sessionFile, cwd, options },
    { key: idempotencyKey },
  );
  const mirror = ensureMirror(started.sessionId);
  mirror.alive = true;
  mirror.sessionFile = started.sessionFile;
  mirror.cwd = started.cwd;
  return { session: new RuntimeSessionProxy(started.sessionId), realSessionId: started.sessionId };
}

export async function setRpcSessionTools(
  sessionId: string,
  sessionFile: string | undefined,
  toolNames: string[] | undefined,
): Promise<{ sessionId: string; recreated: boolean }> {
  const result = await requestRuntime<{ sessionId: string; recreated: boolean }>("session.setTools", {
    sessionId,
    ...(sessionFile ? { sessionFile } : {}),
    ...(toolNames ? { toolNames } : {}),
  });
  if (result?.sessionId && result.sessionId !== sessionId) ensureMirror(result.sessionId);
  return result;
}

export async function setRpcChatUnlock(
  sessionId: string,
  sessionFile: string | undefined,
  unlocked: boolean,
): Promise<{ sessionId: string; recreated: boolean }> {
  return requestRuntime("session.setChatUnlock", {
    sessionId,
    ...(sessionFile ? { sessionFile } : {}),
    unlocked,
  });
}

export async function renameRpcSession(sessionId: string, name: string): Promise<boolean> {
  return requestRuntime("session.rename", { sessionId, name });
}

/**
 * The reader flipped a conversation's supervisor switch.
 *
 * The web process owns the state file and writes it; the runtime owns the decision. This tells the
 * runtime because a flip is the one change to that file no run's end, no task frame and no quiet moment
 * would otherwise carry to it — and the conversation a reader turns the switch on for is usually one
 * that has already finished, which has made none of those. Without it the dot goes green and the
 * supervisor stays quiet until the reader types again.
 */
export async function noteSupervisorSwitch(
  sessionId: string,
  supervisor: boolean,
): Promise<{ sessionId: string; live: boolean }> {
  return requestRuntime("session.supervisorChanged", { sessionId, supervisor });
}

/**
 * A session's chat policy, as the runtime derived it (a locked chat withholds an extension's
 * tools, and the composer needs to name them). Asked of the runtime because the runtime is what
 * built the policy: the web process does not load extensions and cannot recompute it.
 */
export async function getRuntimeChatAccess(sessionId: string): Promise<{
  live: boolean;
  chatOnly: boolean;
  chatWorkspace: boolean;
  chatFolder: boolean;
  chatUnlocked: boolean;
  withheldToolNames: string[];
  cwd: string;
  sessionFile: string | null;
} | null> {
  try {
    return await requestRuntime("session.chatAccess", { sessionId }, { timeoutMs: 10_000 });
  } catch (error) {
    if (error instanceof RuntimeClientError && error.code === "session_not_found") return null;
    throw error;
  }
}

/** The sidebar's list. The runtime owns the live sessions; the file scan stays a disk read. */
export async function getRpcSessionInfos(_options: { includeTransient?: boolean } = {}): Promise<SessionInfo[]> {
  const current = state();
  if (current.sessionInfos.length > 0 && Date.now() - current.sessionInfosAt < SESSION_LIST_TTL_MS) {
    return current.sessionInfos;
  }
  const infos = await requestRuntime<SessionInfo[]>("sessions.list", { includeTransient: _options.includeTransient === true });
  current.sessionInfos = infos;
  current.sessionInfosAt = Date.now();
  for (const info of infos) ensureMirror(info.id ?? (info as { sessionId?: string }).sessionId ?? "", info);
  return infos;
}

/**
 * The runtime applies the subagent display status itself (it owns the subagent runtime). This
 * pass-through keeps the routes' existing composition reading the same.
 */
export function withSubagentDisplayStatus(sessions: SessionInfo[]): SessionInfo[] {
  return sessions;
}

export function getRunningRpcSessionIds(): string[] {
  return [...state().running];
}

export function getAwaitingInputRpcSessionIds(): string[] {
  return [...state().awaitingInput];
}

export function getCompletionNotificationSuppressedRpcSessionIds(): string[] {
  return [...state().completionSuppressed];
}

export function getSessionIdsWithUnsettledSubagentRuns(): string[] {
  return [...state().subagentsActive];
}

export function subscribeRunningSessions(listener: (ids: string[]) => void): () => void {
  const current = state();
  current.runningListeners.add(listener);
  listener([...current.running]);
  return () => { current.runningListeners.delete(listener); };
}

export async function getRpcTaskSnapshots(): Promise<AgentTaskSnapshot[]> {
  return requestRuntime("tasks.snapshots");
}

/**
 * The session's live state, answered by the runtime's **non-mutating** `session.state`.
 *
 * The state poll used to ride `session.command`, which is mutating: every 15-second reconcile and
 * every `includeState` load carried an idempotency key and a retry, and a runtime outage answered
 * as a bare 500 the hook swallows. Same answer, no key, no retry, and the failure arrives with
 * the runtime's code for `runtimeFailureResponse`.
 */
export async function getRuntimeSessionState(
  sessionId: string,
  options: { omitSystemPrompt?: boolean } = {},
): Promise<Record<string, unknown>> {
  return requestRuntime("session.state", {
    sessionId,
    ...(options.omitSystemPrompt === true ? { omitSystemPrompt: true } : {}),
  }, { timeoutMs: 15_000 });
}

export async function hasBusyRpcSessionForCwd(cwd: string): Promise<boolean> {
  try {
    return await requestRuntime("sessions.hasBusyForCwd", { cwd });
  } catch (error) {
    // No runtime means no session can be running; other failures still refuse.
    if (error instanceof RuntimeClientError && error.code === "runtime_unavailable") return false;
    throw error;
  }
}

export async function destroyRpcSessionsForCwd(cwd: string): Promise<number> {
  try {
    return await requestRuntime("sessions.destroyForCwd", { cwd });
  } catch (error) {
    // No runtime means no sessions to destroy; other failures still surface.
    if (error instanceof RuntimeClientError && error.code === "runtime_unavailable") return 0;
    throw error;
  }
}

export async function getQueuedComposerMessages(sessionId: string): Promise<ComposerQueueSnapshot & { pending: PendingComposerMessage[] }> {
  try {
    const answer = await requestRuntime<{ pending: PendingComposerMessage[]; pendingVersion: number }>("session.queuedMessages", { sessionId }, { timeoutMs: 10_000 });
    return { pending: answer?.pending ?? [], pendingVersion: answer?.pendingVersion ?? 0 };
  } catch {
    return { pending: [], pendingVersion: 0 };
  }
}

export async function getSubagentRun(sessionId: string): Promise<unknown> {
  return requestRuntime("subagent.get", { sessionId });
}

export async function steerSubagent(sessionId: string, message: string): Promise<unknown> {
  return requestRuntime("subagent.steer", { sessionId, message });
}

export async function abortSubagent(sessionId: string): Promise<unknown> {
  return requestRuntime("subagent.abort", { sessionId });
}

export async function hasUnsettledSubagentRun(sessionId: string): Promise<boolean> {
  try {
    return await requestRuntime("subagent.hasUnsettled", { sessionId }, { timeoutMs: 5_000 });
  } catch {
    return false;
  }
}

export async function getRpcSessionDebugSnapshots(): Promise<unknown[]> {
  return requestRuntime("debug.sessions");
}

export async function getRpcStartingSessionIds(): Promise<string[]> {
  return requestRuntime("debug.starting");
}

export async function getRpcSessionLifecycle(sessionId: string): Promise<unknown> {
  return requestRuntime("debug.lifecycle", { sessionId });
}

/**
 * The runtime's own memory report, over the method it already answers (`runtime.memory`).
 *
 * The Pi runtime is a **separate process**, so this web process's `process.memoryUsage()` says
 * nothing about it; the only supported way to see those bytes is the runtime's own socket, which
 * is how `npm run runtime:memory` reads them. This is the web-side call of the same method, added
 * for the Resource dashboard: no new runtime code, no new protocol verb, and no polling of a
 * collection the runtime already meters on its own beat (`RUNTIME_MEMORY_SAMPLE_INTERVAL_MS`).
 *
 * `samples` is the runtime's bounded sample ring, oldest first — the runtime keeps 2,880 of them
 * and the dashboard asks for an hour's worth. `limit` bounds the per-session retention rows.
 * Returns null when the runtime is not answering: a missing runtime is reported as unavailable,
 * never as a process at zero bytes.
 */
export async function requestRuntimeMemoryReport(options: { limit?: number; samples?: number } = {}): Promise<RuntimeMemoryReport | null> {
  try {
    return await requestRuntime<RuntimeMemoryReport>(
      "runtime.memory",
      { ...(options.limit === undefined ? {} : { limit: options.limit }), ...(options.samples === undefined ? {} : { samples: options.samples }) },
      { timeoutMs: 8_000, retries: 0 },
    );
  } catch {
    return null;
  }
}

/**
 * The runtime's process-tree report, over the method it answers (`runtime.processes`).
 *
 * The web process has no view of the trusted child launcher or of the per-session
 * executors: those live in the **runtime** process (the registry) and in the
 * launcher (the OS processes it supervises). This is the web-side read of the
 * runtime's own bounded, read-only report — the same pattern as the memory
 * report above — so the Resource dashboard sees the real process tree without
 * the web process ever touching a launcher socket, a token, or a process table.
 * Returns null when the runtime is not answering: the tree is then unavailable,
 * never a fabricated set of nodes.
 */
export async function requestRuntimeProcessReport(): Promise<RuntimeProcessReport | null> {
  try {
    return await requestRuntime<RuntimeProcessReport>("runtime.processes", {}, { timeoutMs: 8_000, retries: 0 });
  } catch {
    return null;
  }
}

/** The runtime meters the process that holds the sessions; the debug panel shows both. */
export async function getRuntimeDiagnostics(): Promise<RuntimeStatus | null> {  try {
    const status = await requestRuntime<RuntimeStatus>("status", {}, { timeoutMs: 5_000 });
    // An answer is a connection: the status is the proof, so the state is recorded with it. A panel
    // that reads the runtime's numbers must not report "idle" while naming its pid. The `seq` is
    // monotonic for the same reason `refreshSnapshots` clamps it: this sample is older than the
    // frames the stream may have applied while the status call was in flight, and a cursor moved
    // backwards replays applied frames as duplicates.
    setState({ state: "connected", runtime: status, seq: Math.max(state().status.seq, status.seq), lastError: null });
    return status;
  } catch {
    return state().status.runtime;
  }
}

/** The memory valve for the sessions, asked of the process that owns them. */
export async function requestIdleSessionCapSweep(limits?: { maxBytes?: number; graceMs?: number }): Promise<{
  released: string[];
  idleTimeoutMs: number;
  capBytes: number;
} | null> {
  try {
    return await requestRuntime("sessions.enforceIdleCap", limits ?? {}, { timeoutMs: 30_000, retries: 0 });
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Background tasks
// ---------------------------------------------------------------------------

export async function readBackgroundTasksSnapshot(sessionId: string, options: { limit?: number; cursors?: Record<string, string> } = {}): Promise<unknown> {
  return requestRuntime("backgroundTasks.snapshot", { sessionId, ...options });
}

export async function readBackgroundTaskDetail(sessionId: string, taskId: string): Promise<unknown> {
  return requestRuntime("backgroundTasks.detail", { sessionId, taskId });
}

export async function readBackgroundTaskLogs(sessionId: string, taskId: string, options: { maxBytes?: number; tail?: boolean } = {}): Promise<unknown> {
  return requestRuntime("backgroundTasks.logs", { sessionId, taskId, ...options });
}

export async function runBackgroundTasksAction(sessionId: string, payload: Record<string, unknown>): Promise<unknown> {
  // The panel's `kind` is the app's existing vocabulary; the method names are the runtime's.
  const methodByKind: Record<string, RuntimeMethod> = {
    stop: "backgroundTasks.stop",
    "stop-all": "backgroundTasks.stopAll",
    rerun: "backgroundTasks.rerun",
    "mark-seen": "backgroundTasks.markSeen",
  };
  const method = methodByKind[String(payload.kind ?? "")];
  if (!method) throw new RuntimeClientError(`unknown background-task action ${String(payload.kind)}`, "bad_request");
  return requestRuntime(method, { sessionId, payload });
}

export function listBackgroundTasksRunning(): BgRunningMirror["sessions"] {
  return state().bgRunning.sessions;
}

/**
 * Test seam, production-inert: replace the background-tasks running mirror the
 * way a runtime `background_tasks_changed` frame would, and notify the same
 * listeners. Suites that drive the routes through this file need a way to seed
 * the mirror the runtime owns; nothing in the app calls this.
 */
export function setBackgroundTasksRunningForTests(sessions: BgRunningMirror["sessions"]): void {
  const current = state();
  current.bgRunning = { sessions };
  for (const listener of [...current.bgRunningListeners]) {
    try { listener(current.bgRunning.sessions); } catch { /* a page stream ended */ }
  }
}

// ---------------------------------------------------------------------------
// Scheduled tasks
//
// The Pi SDK runtime owns the scheduler (`lib/scheduled-tasks/service-runtime.ts`): the store, the
// lease and the run index are shared on disk, the session a run prompts is here, and this process
// outlives every web restart - which is what lets a task fire with the Next server closed. The web
// process asks for status and actions; it runs its own clock only while this one cannot
// (`lib/scheduled-tasks/ownership.ts`).
// ---------------------------------------------------------------------------

/** The probe is a page's read, not a run: it answers fast or the request is abandoned. */
const SCHEDULER_STATUS_TIMEOUT_MS = 4_000;

/**
 * The runtime's scheduler state. Throws a coded `RuntimeClientError` when the runtime is absent
 * (`runtime_unavailable`) or has no scheduler methods (`unknown_method`, an older build); the
 * caller turns those into the fallback rule, so the distinction has to survive.
 */
export async function getRuntimeSchedulerStatus(options: { timeoutMs?: number } = {}): Promise<RuntimeSchedulerStatus> {
  return await requestRuntime<RuntimeSchedulerStatus>("scheduledTasks.status", {}, { timeoutMs: options.timeoutMs ?? SCHEDULER_STATUS_TIMEOUT_MS });
}

/** Start a task now, in the process that owns the schedule. */
export async function runtimeSchedulerRunNow(taskId: string): Promise<{ run: unknown }> {
  return await requestRuntime<{ run: unknown }>("scheduledTasks.runNow", { taskId });
}

/** Take the schedule when no live process owns it. */
export async function runtimeSchedulerTakeover(): Promise<boolean> {
  return await requestRuntime<boolean>("scheduledTasks.takeover", {});
}

/** Run one scheduling pass now (a page's nudge after it created a task, and the tests). */
export async function runtimeSchedulerTick(): Promise<RuntimeSchedulerStatus> {
  return await requestRuntime<RuntimeSchedulerStatus>("scheduledTasks.tick", {}, { timeoutMs: SCHEDULER_STATUS_TIMEOUT_MS });
}

export function subscribeBackgroundTasksRunning(listener: (map: BgRunningMirror["sessions"]) => void): () => void {
  const current = state();
  current.bgRunningListeners.add(listener);
  listener(current.bgRunning.sessions);
  return () => { current.bgRunningListeners.delete(listener); };
}

/**
 * The change feed for one conversation.
 *
 * The runtime takes the extension's subscription (the extension publishes only while a lease is
 * live, and the lease lives where the extension is activated) and forwards the frames. A page's
 * open stream is the reason the feed is taken at all; closing it releases the lease. The payload is
 * the extension's own change frame, and it is an invalidation: the card re-reads its snapshot on it
 * instead of trying to apply a delta it was never given.
 */
export function subscribeBackgroundTasksChanges(sessionId: string, listener: (change: unknown) => void): () => void {
  return subscribeGlobalEvents(["background_tasks_registry"], (frame) => {
    listener(frame.payload);
  }, [sessionId, "*"]);
}

/** Subscribe to the runtime's event stream (the app-wide feed this process already holds). */
export function subscribeGlobalEvents(
  types: RuntimeEventFrame["type"][],
  listener: (frame: RuntimeEventFrame) => void,
  sessionIds: string[] = [],
): () => void {
  const wanted = new Set(types);
  const scoped = sessionIds.length > 0 ? new Set(sessionIds) : null;
  const wrapped = (frame: RuntimeEventFrame) => {
    if (!wanted.has(frame.type)) return;
    if (scoped && !scoped.has(frame.sessionId) && frame.sessionId !== "*") return;
    listener(frame);
  };
  globalEventListeners.set(wrapped, { wanted, scoped });
  return () => { globalEventListeners.delete(wrapped); };
}

const globalEventListeners = new Map<(frame: RuntimeEventFrame) => void, { wanted: Set<RuntimeEventFrame["type"]>; scoped: Set<string> | null }>();

// ---------------------------------------------------------------------------
// Session reads (the runtime's live SessionManager, as JSON)
// ---------------------------------------------------------------------------

export async function readLiveSessionEntries(sessionId: string): Promise<{
  entries: unknown[];
  leafId: string | null;
  sessionFile: string | null;
} | null> {
  try {
    return await requestRuntime("session.entries", { sessionId }, { timeoutMs: 30_000 });
  } catch (error) {
    if (error instanceof RuntimeClientError && error.code === "session_not_found") return null;
    throw error;
  }
}

export async function readLiveSessionEntry(sessionId: string, entryId: string): Promise<{ entry: unknown | undefined } | null> {
  try {
    return await requestRuntime("session.entry", { sessionId, entryId }, { timeoutMs: 30_000 });
  } catch (error) {
    if (error instanceof RuntimeClientError && error.code === "session_not_found") return null;
    throw error;
  }
}

export async function liveSessionHasEntry(sessionId: string, entryId: string): Promise<boolean> {
  try {
    const answer = await requestRuntime<{ exists: boolean }>("session.hasEntry", { sessionId, entryId }, { timeoutMs: 10_000 });
    return answer?.exists === true;
  } catch {
    return false;
  }
}

export async function readLiveSession(sessionId: string, options: { evictIfDiskAhead?: boolean } = {}): Promise<{
  evicted: boolean;
  source: string;
  sessionId: string;
  sessionFile: string | null;
  cwd: string;
  leafId: string | null;
  sessionName: string | null;
  header: Record<string, unknown> | null;
  entries: unknown[];
}> {
  return requestRuntime("session.liveRead", { sessionId, ...(options.evictIfDiskAhead ? { evictIfDiskAhead: true } : {}) }, {
    timeoutMs: 60_000,
  });
}

export async function evictSessionWrapperIfDiskAhead(sessionId: string): Promise<boolean> {
  try {
    return await requestRuntime("session.evict", { sessionId }, { timeoutMs: 30_000 });
  } catch {
    return false;
  }
}

/**
 * A read-only view of a live session's `SessionManager`, as JSON.
 *
 * The routes that read a session ask the same question of two sources: the live manager, when the
 * runtime has the session (it holds entries the disk file has not flushed - the tail of a run),
 * and the file on disk, when it does not. The shape here matches the manager's own method names so
 * a route can pick a source and read it the same way. It is a snapshot: taken at one instant, and
 * every method answers from that instant. A live read that fails is not a disk read: the runtime
 * is the one place that knows what the session appended, so a failed live read is a real error.
 */
/**
 * A live session's header, as the routes read it. The runtime answers JSON, and these are the
 * fields the session routes touch - the same fields the in-process `SessionManager` header carried.
 */
export interface LiveSessionHeader {
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
  name?: string;
}

export interface LiveSessionManagerView {
  getEntries(): unknown[];
  getLeafId(): string | null;
  /**
   * The session tree, in the shape `SessionManager.getTree()` gives.
   *
   * The wire carries it flat - one node per entry, children by id - because a session's tree is a
   * chain as long as the session, and nesting that over a socket is what broke every live session
   * read. `lib/session-tree-wire.ts` owns both halves; this is the side that puts the nodes back.
   */
  getTree(): SessionTreeWireNode[];
  getHeader(): LiveSessionHeader | null;
  getSessionName(): string | null;
  getSessionFile(): string | undefined;
  getEntry(id: string): unknown | undefined;
  /**
   * The session's model, as the transcript notices' price lookup.
   *
   * In process this was pi's live model runtime. Across the socket it is the answer for this
   * session's current model, taken with the snapshot: the notices need one price, and a lookup that
   * crossed a socket per usage entry would turn every session read into a round trip. A usage entry
   * from a model the session has since switched away of is then reported without a price.
   */
  getModelRuntime(): NoticeModelLookup | undefined;
  entryCount: number;
}

export async function getLiveSessionView(sessionId: string): Promise<LiveSessionManagerView | null> {
  const snapshot = await requestRuntime<{
    entries: unknown[];
    sessionFile?: string | null;
    leafId: string | null;
    tree: FlatSessionTreeNode[];
    header: Record<string, unknown> | null;
    sessionName: string | null;
    modelRuntime: { model?: unknown; thinkingLevel?: string } | null;
    entryCount: number;
  }>("session.manager", { sessionId }, { timeoutMs: 60_000 }).catch((error) => {
    if (error instanceof RuntimeClientError && error.code === "session_not_found") return null;
    throw error;
  });
  if (!snapshot) return null;
  const entries = snapshot.entries ?? [];
  const byId = new Map<string, unknown>();
  for (const entry of entries) {
    const id = (entry as { id?: unknown }).id;
    if (typeof id === "string") byId.set(id, entry);
  }
  // The tree is rebuilt from the flat nodes and the entries of the same answer, once, at the
  // snapshot's instant - the same instant every method of this view answers from.
  const tree = rebuildSessionTree(Array.isArray(snapshot.tree) ? snapshot.tree : [], entries);
  return {
    getEntries: () => entries,
    getLeafId: () => snapshot.leafId ?? null,
    getTree: () => tree,
    getHeader: () => (snapshot.header as LiveSessionHeader | null) ?? null,
    getSessionName: () => snapshot.sessionName ?? null,
    getSessionFile: () => snapshot.sessionFile ?? undefined,
    getEntry: (id: string) => byId.get(id),
    getModelRuntime: () => {
      const model = (snapshot.modelRuntime as { model?: { provider?: string; id?: string; cost?: { cacheRead?: number } } } | null)?.model;
      if (!model?.provider || !model.id) return undefined;
      const provider = model.provider;
      const id = model.id;
      const cost = model.cost;
      return { getModel: (wantProvider: string, wantId: string) => (wantProvider === provider && wantId === id ? { cost } : undefined) };
    },
    entryCount: snapshot.entryCount ?? entries.length,
  };
}

/**
 * The bounded live-session read: one call, one projection, no transcript transfer.
 *
 * The host runs the routes' own pure computations over the entries in the runtime process and
 * returns only what the response shows (a tail-windowed context, cumulative stats, the
 * projected tree). The projected tree crosses the wire flat - the same flat wire format as
 * `session.manager`, because a projection is still a tree - and is rebuilt nested here, so the
 * route reads the exact node shape it always read.
 *
 * Returns null only when the runtime does not hold the session (`session_not_found`); any other
 * runtime failure *throws* - a live read that fails is not answered with a file read, because
 * the file is missing the tail the manager holds.
 */
export async function requestRuntimeSessionView(
  sessionId: string,
  view: SessionViewParams,
): Promise<SessionViewPayload & { tree?: SessionTreeWireNode[] } | null> {
  const payload = await requestRuntime<SessionViewPayload & { tree?: FlatSessionTreeNode[]; treeEntries?: unknown[] }>(
    "session.view",
    { sessionId, view },
    { timeoutMs: 60_000 },
  ).catch((error) => {
    if (error instanceof RuntimeClientError && error.code === "session_not_found") return null;
    throw error;
  });
  if (!payload) return null;
  if (payload.tree) {
    const rebuilt = rebuildSessionTree(payload.tree, payload.treeEntries ?? []);
    delete (payload as { treeEntries?: unknown[] }).treeEntries;
    (payload as { tree?: unknown }).tree = rebuilt;
  }
  return payload as SessionViewPayload & { tree?: SessionTreeWireNode[] };
}

/** Stop one session: flush, MCP, extensions. The runtime owns the sequence; a page close never calls this. */
export async function shutdownRuntimeSession(sessionId: string): Promise<{ closed: boolean }> {
  return requestRuntime("session.shutdown", { sessionId }, { timeoutMs: 60_000 });
}

/**
 * Name a session from its content. The title generator talks to the SDK's model runtime, so the
 * call runs in the runtime process, which names the session on the way back (live wrapper, else
 * the file).
 */
export async function autoNameRuntimeSession(sessionId: string): Promise<{
  title: string | null;
  usage?: unknown;
  named?: boolean;
  reason?: string;
}> {
  return requestRuntime("session.autoName", { sessionId }, { timeoutMs: 120_000, retries: 0 });
}

// ---------------------------------------------------------------------------
// Shutdown of this client
// ---------------------------------------------------------------------------

/** Release the connection (a test seam, and the web process's own teardown). */
export function closeRuntimeClient(): void {
  const current = state();
  current.closed = true;
  current.streamRelease?.();
  current.streamRelease = null;
  if (current.reconnectTimer) clearTimeout(current.reconnectTimer);
  current.reconnectTimer = null;
  current.transport?.close();
  current.transport = null;
  current.sessions.clear();
  current.running.clear();
  current.awaitingInput.clear();
  current.completionSuppressed.clear();
  current.transport = null;
}

/** Ask the runtime to stop (the supervisor's `dev:stop`, and nothing else). */
export async function stopRuntime(options: { reason?: string } = {}): Promise<{ ok: boolean; runtimeId: string; pid: number } | null> {
  const record = readEndpoint();
  if (!record) return null;
  const transport = new RuntimeTransport(targetOf(record));
  try {
    return await transport.rpc<{ ok: boolean; runtimeId: string; pid: number }>(
      { method: "runtime.shutdown", params: { reason: options.reason ?? "operator request" }, protocol: RUNTIME_PROTOCOL_VERSION },
      { timeoutMs: 15_000 },
    );
  } finally {
    transport.close();
  }
}

const SESSION_LIST_TTL_MS = 1_500;
