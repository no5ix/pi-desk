// The Pi SDK runtime process's manager: the only owner of `AgentSession` instances.
//
// Everything that used to run inside the Next.js server runs here: `lib/rpc-manager.ts` builds
// the sessions, the SDK services, the extensions, the MCP hosts and their child processes; the
// composer queue, the subagent runtime, the background-task bridges and the run-completion
// announcements all live in this process now. The web process is a client: it asks for an
// operation, receives JSON, and subscribes to events.
//
// Three ownership rules make the process boundary mean something:
//
//   1. **The registry is here and nowhere else.** No session, no tool call, no MCP child is
//      reachable from the web process. The web bundle does not import `lib/rpc-manager.ts` at
//      all, so there is no second registry to drift out of sync.
//   2. **A web-client disconnect is not a cancellation.** Streams and requests are connections;
//      an agent is stopped only by the explicit `abort` command. A disconnect ends a subscription
//      and the events keep being recorded (runtime/events.ts) for the client to catch up on.
//   3. **A run's outcome is recorded, never inferred.** What was running when this process ends
//      is written to `runtime-state.json` and reported as `interrupted` to the next process. The
//      app never shows an interrupted tool call as completed and never replays one.
//
// The methods are the app's existing operations, named by what the routes already did; this is
// a process boundary, not a new product API.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryUsage, hrtime } from "node:process";

import {
  IDLE_SESSION_CAP_BYTES,
  SESSION_IDLE_TIMEOUT_MS,
  abortSubagent,
  destroyRpcSessionsForCwd,
  enforceIdleSessionCap,
  getAwaitingInputRpcSessionIds,
  getCompletionNotificationSuppressedRpcSessionIds,
  getRetentionSummary,
  getRpcSession,
  getRpcSessionDebugSnapshots,
  getRpcSessionInfos,
  getRpcSessionLifecycle,
  getRpcStartingSessionIds,
  getRpcTaskSnapshots,
  getRunningRpcSessionIds,
  getRuntimeRetentionCounters,
  getSessionRetentionRecords,
  getIdleValveStats,
  getStartBookkeepingCounters,
  pruneStartBookkeeping,
  reapDestroyedRpcSessions,
  releaseIdleSessionsUnderPressure,
  getSubagentRun,
  hasBusyRpcSessionForCwd,
  listRpcSessionWrappers,
  onRpcSessionRegistered,
  persistRpcSessionFile,
  renameRpcSession,
  setRpcChatUnlock,
  setRpcSessionTools,
  shutdownAllRpcSessions,
  startRpcSession,
  steerSubagent,
  subscribeRunningSessions,
  withSubagentDisplayStatus,
  type AgentSessionWrapper,
  type RpcSessionStartOptions,
} from "../lib/rpc-manager.ts";
import { getSessionExecutorRegistry, requestChildLauncherStatus, sessionSandboxActive } from "../lib/sandbox/session-executor-registry.mjs";
import { extensionWorkerRegistry } from "../lib/extension-worker.ts";
import { adoptComposerSteeringIntoQueue, getComposerQueueVersion, getPendingComposerMessages } from "../lib/composer-queue.ts";
import { configureComposerOutboxStore } from "../lib/composer-outbox-store.ts";
import { noteSupervisorSwitchChanged } from "../lib/agent-supervisor.ts";
import { generateSessionTitle } from "../lib/session-title.ts";
import { getSessionIdsWithUnsettledSubagentRuns, hasUnsettledSubagentRun } from "../lib/subagent-runtime.ts";
import {
  readBackgroundTasksSnapshot,
  readBackgroundTaskDetail,
  readBackgroundTaskLogs,
  runBackgroundTasksAction,
  subscribeBackgroundTasksChanges,
} from "../lib/background-tasks/service.ts";
import {
  listBackgroundTasksRunning,
  subscribeBackgroundTasksRunning,
} from "../lib/background-tasks/running-index.ts";
import { resolveSessionPath } from "../lib/session-reader.ts";
import { readSchedulerOwnerMode } from "../lib/scheduled-tasks/ownership.ts";
import {
  isRunRejectedError,
  isSchedulerTakeoverError,
} from "../lib/scheduled-tasks/scheduler.ts";
import { flattenSessionTree, type SessionTreeWireNode } from "../lib/session-tree-wire.ts";
import { buildSessionViewPayload, type SessionViewParams } from "../lib/session-view.ts";
import { appendSessionInfoToPath } from "../lib/session-rename.ts";
import { isChatFolderPath, isChatWorkspacePath } from "../lib/chat-workspace.ts";
import {
  getRuntimeSchedulerService,
  type RuntimeSchedulerService,
  type RuntimeSchedulerStatus,
} from "../lib/scheduled-tasks/service-runtime.ts";
import type { ScheduledTaskEvent } from "../lib/scheduled-tasks/types.ts";
import {
  RUNTIME_API_SURFACE,
  RUNTIME_IDEMPOTENCY_RETENTION_MS,
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_REPLAY_MAX_BYTES,
  RUNTIME_REPLAY_MAX_EVENTS,
  isMutatingMethod,
  runtimeError,
  wireSafe,
  type IdleRetentionReason,
  type RuntimeErrorInfo,
  type RuntimeEventFrame,
  type RuntimeInterruptedSession,
  type RuntimeInstallStamp,
  type RuntimeLeafEntry,
  type RuntimeMemoryReport,
  type RuntimeMemorySample,
  type RuntimeMethod,
  type RuntimeProcessExecutor,
  type RuntimeProcessReport,
  type RuntimeSessionRetention,
  type RuntimeStatus,
} from "../lib/runtime-protocol.ts";
import { RuntimeEventLog } from "./events.ts";
import { estimateEntryBytes } from "../lib/byte-estimate.ts";
import { projectSessionEntryContent } from "../lib/session-entry-content.ts";
import { memoryEnvSummary,
  resolveHeapPressureSettings,
  resolveIdempotencyLimits,
  resolveIdleSweepIntervalMs,
  resolveMemoryMaxSamples,
  resolveMemorySampleIntervalMs,
  resolveReplayMaxFrameBytes,
} from "../lib/runtime-memory-settings.mjs";

export interface RuntimeHostOptions {
  runtimeId: string;
  /** The project root this runtime belongs to (one runtime per checkout). */
  cwd: string;
  agentDir: string;
  appVersion: string;
  startedAt: number;
  log(line: string): void;
  /** Where `runtime-state.json` (the crash-recovery record) lives. */
  stateDir: string;
  /**
   * The per-checkout instance key. The state record lives under this key, per checkout, exactly
   * like the endpoint record: one shared state dir serves many worktrees, and an un-keyed
   * `runtime-state.json` made checkout A's boot read checkout B's live record as crash evidence
   * (reporting B's runs as interrupted) while B's boot erased A's real evidence.
   */
  key: string;
  /**
   * The install tree this process booted from. The entry point reads it before anything runs, the
   * guard watches it, and `/health`, `/info` and the endpoint record carry it so a supervisor can
   * prove a live runtime is still built from the tree that is on disk now.
   */
  installStamp?: RuntimeInstallStamp;
}

/** A command the runtime refuses, with the code the web route needs to answer with. */
export class RuntimeCallError extends Error {
  readonly info: RuntimeErrorInfo;

  constructor(
    message: string,
    info: RuntimeErrorInfo,
  ) {
    super(message);
    this.name = "RuntimeCallError";
    this.info = info;
  }
}

/**
 * The durable record of what this runtime was doing when it last stopped.
 *
 * It is not a session store and not a journal of events: sessions are pi's JSONL files and the
 * events are the runtime's replay buffer. This file answers one narrow question - *was a run
 * interrupted?* - and answers it after the process that could ask is gone. It is written at
 * boot, refreshed when a run starts or ends, and marked closed only by a graceful shutdown; a
 * file with no `closedAt` is the evidence that the runtime died, and the sessions listed in it
 * are reported as interrupted by the runtime that starts next.
 */
interface RuntimeStateRecord {
  version: 1;
  runtimeId: string;
  pid: number;
  startedAt: number;
  closedAt: number | null;
  shutdownReason: string | null;
  updatedAt: number;
  running: RuntimeInterruptedSession[];
}

export interface StreamSubscription {
  sessionIds: string[];
  since: number | null;
  lastEventId: number | null;
  signal: AbortSignal;
  send(frame: RuntimeEventFrame): void;
  close(reason?: string): void;
}

export class RuntimeHost {
  readonly events: RuntimeEventLog;
  private readonly options: RuntimeHostOptions;
  /** sessionId -> release, for the wrapper subscriptions this host keeps for the event log. */
  private watched = new Map<string, () => void>();
  /** Idempotency: one key per mutating request, one answer per key. */
  private idempotency = new Map<string, { at: number; value: unknown; method: RuntimeMethod; bytes: number }>();
  /** Estimated bytes held by `idempotency`, kept current on every insert and eviction. */
  private idempotencyBytes = 0;
  private readonly idempotencyLimits = resolveIdempotencyLimits();
  private readonly idempotencyStats = {
    hits: 0,
    joins: 0,
    cached: 0,
    oversizedSkipped: 0,
    expired: 0,
    evicted: 0,
  };
  /**
   * Mutating calls in flight, keyed by their idempotency key.
   *
   * The answer-only cache closed the loop *after* the operation: a client that timed out at
   * 120 s retried the same key while the first dispatch was still running, and the runtime ran
   * the prompt a second time (and the second collided with "session is already running",
   * surfacing as a spurious prompt_rejected). A duplicate key that arrives mid-flight joins
   * the first execution's promise instead of starting a second one.
   */
  private inFlight = new Map<string, Promise<unknown>>();
  private openStreams = 0;
  private openRpc = 0;
  private shuttingDown = false;
  private shutdownReason: string | null = null;
  /**
   * Set when the install tree under this process was replaced (`npm ci`). The process is not broken
   * yet - what it has already loaded keeps working, because Node compiled it - so reads are still
   * answered and pages can still be read. What it must not do is start anything: a session, a tool
   * call, an MCP child is loaded lazily, and a lazy `import()` of a path whose file was deleted
   * throws in the middle of a run. So mutating calls are refused by name, and the guard ends the
   * process a moment later.
   */
  private installDrift: string | null = null;
  private lastHeartbeatAt = Date.now();
  private statePath: string;
  private stateRecord: RuntimeStateRecord;
  /** Sessions the *previous* runtime process left behind, for the UI to name. */
  private interruptedFromPreviousRun: RuntimeInterruptedSession[] = [];
  private unregisterWatcher: (() => void) | null = null;
  private runningFeedRelease: (() => void) | null = null;
  /** Set by the process entry: end the process, through the one stop path. */
  private stopRequest: (() => void) | null = null;
  /**
   * The scheduled-task scheduler, started by `main()` once this process owns its endpoint record.
   * Started there and not in `boot()`: a runtime that exits because another runtime owns the
   * address must never have taken the scheduler lease, and a service that began ticking before the
   * endpoint existed would fire tasks from a process about to retire.
   */
  /**
   * The scheduled-task scheduler this runtime owns, set by the process entry (`runtime/main.ts`).
   * Stopped **first** on shutdown so its lease is free for the web process's fallback while this
   * process is still saying goodbye.
   */
  private scheduler: RuntimeSchedulerService | null = null;

  // ---------------------------------------------------------------------
  // The memory sampler: a bounded ring of the counters this process keeps
  // ---------------------------------------------------------------------

  /**
   * One `memoryUsage()` plus the counters the process already holds, stamped.
   *
   * A single snapshot cannot diagnose a 32-hour process; the question is always a trend, and the
   * only honest way to see one is to have been recording. The ring is bounded in **count** (so a
   * sample costs a fixed number of numbers, and the whole history is a few hundred KB), the beat
   * is slow (a minute), and every field is a counter this process already maintains: sampling
   * never walks a transcript, never serializes a session, and never asks for a collection.
   */
  private memorySamples: RuntimeMemorySample[] = [];
  private readonly memorySampleMs = resolveMemorySampleIntervalMs();
  private readonly memorySamplesMax = resolveMemoryMaxSamples();
  private samplerTimer: ReturnType<typeof setInterval> | null = null;
  /** The idle byte cap, on a clock. See `runIdleSweep` for why a clock is the point. */
  private readonly idleSweepMs = resolveIdleSweepIntervalMs();
  private readonly heapPressure = resolveHeapPressureSettings();
  private lastIdleSweepAt: number | null = null;
  private lastIdleSweepReleased = 0;
  private idleSweepReleased = 0;
  private lastProcessCpu: { at: number; user: number; system: number } | null = null;
  private pressureActive = false;

  constructor(options: RuntimeHostOptions) {
    this.options = options;
    // The replay window's third bound - the ceiling on one retained event - is resolved here, not
    // in the protocol module: the protocol is the wire contract both sides compile against, and the
    // tuning of one process's memory belongs to that process.
    this.events = new RuntimeEventLog(
      options.runtimeId,
      RUNTIME_REPLAY_MAX_EVENTS,
      RUNTIME_REPLAY_MAX_BYTES,
      resolveReplayMaxFrameBytes(),
    );
    this.statePath = join(options.stateDir, `runtime-state-${options.key}.json`);
    this.stateRecord = {
      version: 1,
      runtimeId: options.runtimeId,
      pid: process.pid,
      startedAt: options.startedAt,
      closedAt: null,
      shutdownReason: null,
      updatedAt: Date.now(),
      running: [],
    };
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Read the previous boot's record before anything runs: a file with no `closedAt` is the proof
   * that the last runtime process died with runs in it. Writing the fresh record happens here,
   * not later, so a crash two seconds after boot still leaves an honest record.
   */
  boot(): void {
    mkdirSync(this.options.stateDir, { recursive: true, mode: 0o700 });
    // The composer's outbox - queued prompts and the steering rows of a run that died with the
    // process - is written to disk beside pi's state. Restarting pi-desk ended the runtime, and
    // the reader who reopened a session met an empty tray with the prompt they queued and the
    // steer they sent gone. The store is enabled here, at boot, before any session opens.
    configureComposerOutboxStore(this.options.agentDir, this.options.log);
    const previous = this.readStateRecord();
    if (previous && previous.runtimeId !== this.options.runtimeId && previous.closedAt === null) {
      this.interruptedFromPreviousRun = previous.running.map((session) => ({
        ...session,
        reason: "runtime_gone" as const,
        at: previous.updatedAt,
      }));
      if (this.interruptedFromPreviousRun.length > 0) {
        this.options.log(
          `the previous runtime (${previous.runtimeId}, pid ${previous.pid}) did not shut down: `
          + `${this.interruptedFromPreviousRun.length} run(s) are reported as interrupted `
          + `(${this.interruptedFromPreviousRun.map((s) => s.sessionId).join(", ")}).`,
        );
      }
    } else if (
      previous
      && previous.runtimeId !== this.options.runtimeId
      && previous.closedAt !== null
      && previous.running.length > 0
    ) {
      // A **graceful** stop that ended runs is an interruption too. The old gate reported only
      // un-closed records, so `npm run runtime:stop` with agents running left the next boot with
      // an empty `interrupted` list: the transcript kept the user prompt with no assistant reply,
      // the tool card sat running with no result, and nothing in the app said why. The record
      // already names the runs that were active at the stop; they are carried forward, verbatim,
      // with the shutdown reason the stopping process recorded.
      this.interruptedFromPreviousRun = previous.running.map((session) => ({
        ...session,
        reason: session.reason === "runtime_shutdown" ? ("runtime_shutdown" as const) : ("runtime_gone" as const),
        at: previous.closedAt ?? previous.updatedAt,
      }));
      this.options.log(
        `the previous runtime (${previous.runtimeId}, pid ${previous.pid}) stopped with `
        + `${this.interruptedFromPreviousRun.length} run(s) active; they are reported as interrupted.`,
      );
    }
    this.writeState();
    // Watch every wrapper the registry creates, from now on, and any that a previous boot left
    // in the registry (impossible in a fresh process, normal after a hot reload of this file).
    this.unregisterWatcher = onRpcSessionRegistered((wrapper) => this.watch(wrapper));
    for (const wrapper of listRpcSessionWrappers()) this.watch(wrapper);
    // The running set is the sidebar's spinner and the composer's stop control: it is a runtime
    // fact, so the runtime is the one that says when it changed.
    this.runningFeedRelease = subscribeRunningSessions(() => {
      this.events.publish("*", "running_changed", {
        runningSessionIds: getRunningRpcSessionIds(),
        awaitingInputSessionIds: getAwaitingInputRpcSessionIds(),
        completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds(),
      });
      // The crash record tracks run starts and ends on the transition, not on the 20 s
      // heartbeat: a run that finished and a `kill -9` 19 seconds later used to leave the
      // completed run in `running`, and the next boot reported a finished conversation as
      // interrupted. Transitions are rare (run start/end); the heartbeat stays as the tail
      // coverage for phase moves inside one run.
      this.refreshState();
    });
    subscribeBackgroundTasksRunning((map) => {
      this.events.publish("*", "background_tasks_changed", { sessions: map });
    });
    this.startSampler();
  }

  // -------------------------------------------------------------------------
  // The sampler: the memory trend, the idle valve on a clock, and the sweeps
  // -------------------------------------------------------------------------

  /**
   * Start the beat: a memory sample, and on a slower multiple the idle sweeps.
   *
   * The idle byte cap used to run only on events - a session registered, a session unwatched - and
   * the periodic valve the web process used to own was left with no caller in the split, so a
   * runtime whose sessions all went idle at once never swept: the warm transcripts stayed parsed
   * until the next session event happened to trigger a sweep. The process that owns the sessions is
   * the process that has to keep the clock.
   *
   * The timer is `unref`ed: a runtime with nothing to do must stay idle, and the supervisor's
   * heartbeat is the thing that keeps this process alive, not a sampler.
   */
  private startSampler(): void {
    const beatMs = this.memorySampleMs > 0
      ? this.memorySampleMs
      : (this.idleSweepMs > 0 ? this.idleSweepMs : 0);
    if (beatMs <= 0) return;
    // The ring starts at boot. The question this ring exists to answer is "what was this process
    // holding up to 48 hours ago", and a process that has been up for two minutes needs its own
    // baseline the moment it is asked - a report that answers "no samples yet" until the first beat
    // lands is a report that is silent exactly when a runtime is fresh and a person is looking.
    this.noteMemorySample();
    this.samplerTimer = setInterval(() => {
      try {
        this.samplerTick();
      } catch (error) {
        // The beat must never take the process with it: a diagnostic that throws is a diagnostic
        // that says nothing, and the sessions it is watching are the user's work.
        this.options.log(`the memory sampler skipped a beat: ${error instanceof Error ? error.message : String(error)}`);
      }
    }, beatMs);
    this.samplerTimer.unref?.();
  }

  private stopSampler(): void {
    if (!this.samplerTimer) return;
    clearInterval(this.samplerTimer);
    this.samplerTimer = null;
  }

  /** One beat: sample, and run the sweeps their own intervals allow. */
  private samplerTick(now: number = Date.now()): void {
    if (this.memorySampleMs > 0) this.noteMemorySample(now);
    if (this.idleSweepMs > 0 && (this.lastIdleSweepAt === null || now - this.lastIdleSweepAt >= this.idleSweepMs)) {
      this.runIdleSweep(now);
    }
    // Cheap bookkeeping, once a beat: the start maps, the disposed wrappers, the expired idempotency
    // answers. All three are second lines of defence - the destroy hooks, the start `finally`, and
    // the cache's own expiry are the first - and a beat is the cheapest moment to find out that one
    // of them did not fire. A cache that pruned itself only when a *new* key arrived kept every
    // answer of a busy hour forever in a process that went quiet.
    this.expireIdempotency(now);
    reapDestroyedRpcSessions();
    pruneStartBookkeeping();
  }

  /**
   * Run the idle-session byte cap, and say what it released.
   *
   * Observable on purpose: a valve that runs in silence is a valve nobody can trust, and "the heap
   * is flat" is not evidence that it is flat because the valve worked.
   */
  runIdleSweep(now: number = Date.now()): { released: string[]; pressure: string[] } {
    this.lastIdleSweepAt = now;
    const released = enforceIdleSessionCap(now);
    this.lastIdleSweepReleased = released.length;
    this.idleSweepReleased += released.length;
    const pressure = this.applyHeapPressure(now);
    if (released.length > 0) {
      this.options.log(`idle sweep released ${released.length} idle session(s): ${released.join(", ")}`);
      this.events.publish("*", "session_lifecycle", { kind: "idle_sweep", released });
    }
    return { released, pressure };
  }

  /**
   * The heap-pressure policy, off by default, and never keyed on RSS.
   *
   * RSS is the axis that lies about sessions: it carries allocator pages and native memory that no
   * session release can hand back, so a policy that watched RSS would destroy warm work in a process
   * that had plenty of room. This watches heapUsed, asks for the oldest genuinely idle sessions
   * (the same predicate the byte cap uses: nothing running, nothing watching, nothing queued), sheds
   * a bounded number per sweep, and stays active until measured heapUsed falls below its clear mark.
   * Session-file bytes are never compared with heapUsed. Off unless
   * `PI_RUNTIME_HEAP_PRESSURE_MB` is set - the runtime cannot tell from inside whether releasing a
   * session is worth the cold reopen it costs, and a silent default that destroys work is worse than
   * a loud default that does not.
   */
  private applyHeapPressure(now: number): string[] {
    if (!this.heapPressure.enabled) {
      this.pressureActive = false;
      return [];
    }
    const heapUsed = process.memoryUsage().heapUsed;
    if (!this.pressureActive) {
      if (heapUsed < this.heapPressure.highWaterBytes) return [];
      this.pressureActive = true;
      this.options.log(
        `heap pressure: ${Math.round(heapUsed / 1024 / 1024)} MB used, over the `
        + `${Math.round(this.heapPressure.highWaterBytes / 1024 / 1024)} MB trigger. `
        + `The runtime will release at most ${this.heapPressure.maxEvictionsPerSweep} eligible idle session(s) per sweep; `
        + `pressure clears only when measured heap use falls below ${Math.round(this.heapPressure.recoverBytes / 1024 / 1024)} MB.`,
      );
    }
    if (heapUsed < this.heapPressure.recoverBytes) {
      this.pressureActive = false;
      this.options.log(`heap pressure cleared: ${Math.round(heapUsed / 1024 / 1024)} MB used.`);
      return [];
    }
    // The recovery mark is a heapUsed hysteresis threshold, not a session-file byte budget.
    // Session file sizes are only eviction ordering metadata; never compare them to process heap.
    const released = releaseIdleSessionsUnderPressure({
      graceMs: this.heapPressure.graceMs,
      maxEvictions: this.heapPressure.maxEvictionsPerSweep,
      now,
    });
    if (released.length > 0) {
      this.options.log(`heap pressure released ${released.length} idle session(s): ${released.join(", ")}`);
      this.events.publish("*", "session_lifecycle", { kind: "heap_pressure", released });
    }
    return released;
  }

  /** One sample of the process's own counters, pushed into the bounded ring. */
  noteMemorySample(now: number = Date.now()): RuntimeMemorySample {
    const usage = process.memoryUsage();
    const counters = getRuntimeRetentionCounters();
    const window = this.events.window;
    const sample: RuntimeMemorySample = {
      at: now,
      rss: usage.rss,
      heapUsed: usage.heapUsed,
      heapTotal: usage.heapTotal,
      external: usage.external,
      arrayBuffers: usage.arrayBuffers ?? 0,
      sessions: counters.loaded,
      loaded: counters.loaded,
      running: counters.running,
      listeners: counters.listeners,
      streams: this.openStreams,
      pendingRpc: this.openRpc,
      replayEvents: window.events,
      replayBytes: window.bytes,
      idempotencyEntries: this.idempotency.size,
      idempotencyBytes: this.idempotencyBytes,
    };
    this.memorySamples.push(sample);
    while (this.memorySamples.length > this.memorySamplesMax) this.memorySamples.shift();
    return sample;
  }

  /** The sample ring, oldest first. Cheap to answer; it is only an array of counters. */
  memorySampleSeries(limit = 0): RuntimeMemorySample[] {
    if (limit <= 0) return [...this.memorySamples];
    return this.memorySamples.slice(Math.max(0, this.memorySamples.length - limit));
  }

  /**
   * Take the scheduler the process entry started.
   *
   * The entry hands the service a `publish` that calls `publishScheduledTaskEvent` below, so the
   * frames leave through the same sequence-replay log every other event of this process uses - and
   * a web process that reconnects replays the runs it missed.
   */
  setScheduler(service: RuntimeSchedulerService | null): void {
    this.scheduler = service;
  }

  /**
   * Forward one scheduler event to the web process.
   *
   * A scheduled run that opens a session **changed the session list**, and the web process caches
   * that list. Nothing else in this process told it - `sessions_changed` is a kind the protocol
   * declared and nobody published - so a task that ran at 03:00 made a conversation the sidebar
   * kept not showing until the cache aged out. The run's frame and the list's frame go out
   * together: the session a task created is in the sidebar the moment the page asks.
   */
  publishScheduledTaskEvent(event: ScheduledTaskEvent): void {
    this.events.publish("*", "scheduled_task_event", event);
    const sessionId = "sessionId" in event ? event.sessionId : undefined;
    if (event.type === "run_started" && sessionId) {
      this.events.publish("*", "sessions_changed", { sessionId, reason: "scheduled_run" });
    }
  }

  /** The scheduler's state as the page reads it, including "this runtime has no scheduler". */
  schedulerStatus(): RuntimeSchedulerStatus {
    const service = this.scheduler ?? getRuntimeSchedulerService();
    if (service) return service.status();
    return {
      kind: "runtime",
      pid: process.pid,
      owner: false,
      ownerInfo: null,
      activeRuns: 0,
      tickMs: 0,
      enabled: false,
      ownerMode: readSchedulerOwnerMode(),
    };
  }

  /** Graceful shutdown: record what is running, shut the sessions down, end the streams. */
  async shutdown(reason: string): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.shutdownReason = reason;
    // Stop the clock before anything else, and release its lease: the web process's fallback takes
    // over as soon as the lease is free, so a runtime restart does not leave the schedule parked in
    // a process that no longer exists for the lease's whole takeover window.
    try {
      await this.scheduler?.stop();
    } catch (error) {
      this.options.log(`the scheduled-task scheduler could not stop: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.scheduler = null;
    const running = this.runningSessions();
    this.stateRecord.running = running;
    this.stateRecord.updatedAt = Date.now();
    const summary = running.length
      ? `${running.length} run(s) were active: ${running.map((s) => s.sessionId).join(", ")}`
      : "no run was active";
    this.options.log(`shutting down (${reason}); ${summary}`);
    this.events.publish("*", "runtime_shutdown", { reason, interrupted: running.map((s) => s.sessionId) });
    // Ask running sessions to stop **before** tearing the sessions down. `shutdownAllRpcSessions`
    // disposes each session; a running prompt left to that path dies with the JSONL holding the
    // user message, no assistant reply and no aborted marker - the file reads as a turn that is
    // still happening. The abort is best-effort with its own short grace: a run that will not
    // settle is closed by the session shutdown that follows, exactly as before.
    if (running.length > 0) {
      const grace = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        timer.unref?.();
      });
      const aborts = Promise.allSettled(
        running.map((session) => getRpcSession(session.sessionId)?.send({ type: "abort" }) ?? Promise.resolve()),
      );
      await Promise.race([aborts, grace]);
    }
    const { running: ended } = await shutdownAllRpcSessions(15_000);
    // Backstop: every wrapper destroy() released its own executor; sweep the
    // registry so no sandbox executor, shell tree, or private temp dir of this
    // runtime outlives a graceful shutdown.
    try {
      getSessionExecutorRegistry().releaseAll();
    } catch (error) {
      this.options.log("session executor release failed: " + String(error));
    }
    this.stateRecord.closedAt = Date.now();
    this.stateRecord.shutdownReason = reason;
    this.stateRecord.running = ended.map((sessionId) => ({
      sessionId,
      sessionFile: null,
      cwd: this.options.cwd,
      reason: "runtime_shutdown",
      at: Date.now(),
      phase: null,
    }));
    this.stateRecord.updatedAt = Date.now();
    this.writeState();
    this.stopSampler();
    this.releaseWatchers();
    this.options.log("every session is shut down; the event log is closed.");
  }

  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  /**
   * The install tree under this process is not the one it booted from.
   *
   * Reporting it is what lets `/health`, `/status`, the debug panel and the supervisor say "this
   * runtime's dependencies moved; it is serving the tree it booted from, restart it to move" - the
   * silent version was the measured outage, where `/health` answered `ok` from memory while a lazy
   * `import()` of a moved path was already doomed.
   *
   * It is a **report, not a gate.** The runtime is the user's daemon and an install never ends it, so
   * every call this process can serve from the tree it loaded stays served - including prompts and
   * tool calls, which is what keeps a user's agents running through the `npm ci` they run all the
   * time. Only `shuttingDown` refuses calls, and only because the process is on its way out.
   */
  setInstallDrift(reason: string): void {
    if (this.installDrift) return;
    this.installDrift = reason;
  }

  get installDriftReason(): string | null {
    return this.installDrift;
  }

  /**
   * Who ends the process. The manager owns the sessions and the event log; the entry owns the
   * listener, the endpoint record and the exit. A `runtime.shutdown` call therefore asks the
   * process to stop, and the process performs the whole stop - so the state record, the endpoint
   * removal and the socket close happen on every path, not only on a signal.
   */
  onRequestStop(stop: () => void): void {
    this.stopRequest = stop;
  }

  private releaseWatchers(): void {
    this.stopSampler();
    this.clearLeaseClock();
    for (const release of this.watched.values()) {
      try { release(); } catch { /* the wrapper is gone */ }
    }
    this.watched.clear();
    this.unregisterWatcher?.();
    this.unregisterWatcher = null;
    this.runningFeedRelease?.();
    this.runningFeedRelease = null;
  }

  private watch(wrapper: AgentSessionWrapper): void {
    const sessionId = wrapper.sessionId;
    if (this.watched.has(sessionId)) return;
    const gated: { event: unknown; leafBefore: RuntimeLeafEntry | null; role: string | null }[] = [];
    let gateQueued = false;
    const toLeaf = (leaf: { id: string; type: string; role?: string } | null): RuntimeLeafEntry | null =>
      (leaf ? { id: leaf.id, type: leaf.type, role: leaf.role } : null);
    const flush = () => {
      gateQueued = false;
      if (this.watched.get(sessionId) === undefined) {
        gated.length = 0;
        return;
      }
      // One microtask late is when the SDK has appended the finished message, so this is the
      // moment its entry id is knowable. The web process needs that id with the event: it builds
      // the deferred thinking/media projection from it, and a page that has to ask for the entry
      // it was just handed is the regression the in-process code was written against.
      const leafNow = toLeaf(wrapper.leafEntry?.() ?? null);
      for (const item of gated.splice(0)) {
        const entry = leafNow
          && leafNow.id !== item.leafBefore?.id
          && leafNow.type === "message"
          && leafNow.role === item.role
          ? leafNow
          : null;
        this.events.publish(sessionId, "session_event", {
          event: item.event,
          leaf: item.leafBefore,
          ...(entry ? { leafAfter: entry } : {}),
          isStreaming: wrapper.isStreaming === true,
        });
      }
    };
    const unsubscribe = wrapper.onEvent((event) => {
      const leafBefore = toLeaf(wrapper.leafEntry?.() ?? null);
      const message = (event as { message?: { role?: unknown } })?.message;
      const role = typeof message?.role === "string" && message.role !== "system" ? message.role : null;
      gated.push({ event, leafBefore, role: event.type === "message_end" ? role : null });
      if (!gateQueued) {
        gateQueued = true;
        queueMicrotask(flush);
      }
    // Internal: this feed publishes to the web process, and it is not a page. Counting it as a
    // watcher made `hasEventListeners()` permanently true, `idleCapCandidate()` refuse every
    // wrapper, and `session.release` never start the idle timer - the runtime then kept every
    // loaded transcript for the full idle timeout and the byte-cap valve answered `released: []`
    // forever. A page is a watcher; the host's own feed is infrastructure.
    }, { internal: true });
    this.watched.set(sessionId, unsubscribe);
    this.events.publish(sessionId, "session_lifecycle", {
      kind: "registered",
      sessionId,
      sessionFile: wrapper.sessionFile ?? null,
      cwd: wrapper.cwd,
    });
    const release = () => {
      if (!this.watched.delete(sessionId)) return;
      try { unsubscribe(); } catch { /* already released */ }
      this.leaseClock.delete(sessionId);
      const watchdog = this.leaseWatchdogs.get(sessionId);
      if (watchdog) {
        clearTimeout(watchdog);
        this.leaseWatchdogs.delete(sessionId);
      }
      // Release the gate's queue with the subscription. `gated` holds the **raw** SDK event objects
      // between an event and the microtask that publishes it; the queue drains on every event, and a
      // session that goes quiet between events keeps whatever the last microtask left. On a released
      // wrapper nothing publishes them, so the only correct thing to do with them is drop them: they
      // are the heaviest objects in this closure, and they have no destination.
      gated.length = 0;
      // Release the gate's queue with the subscription. `gated` holds the **raw** SDK event objects
      // between an event and the microtask that publishes it; the queue is drained on every event,
      // and a session that goes quiet between events keeps whatever the last microtask left. On a
      // released wrapper nothing will publish them, so the only correct thing to do with them is
      // drop them - they are the heaviest objects in this closure, and they have no destination.
      gated.length = 0;
      // The conversation's background-task feed follows the wrapper: the extension bridge it
      // watches is gone with it, and a listener kept past the session is a leak with no subject.
      this.dropBackgroundTaskFeed(sessionId);
      this.events.publish(sessionId, "session_lifecycle", { kind: "destroyed", sessionId });
    };
    wrapper.onDestroy(release);
    // A wrapper that is already closing has no destroy left to fire.
    if (!wrapper.isAlive()) release();
  }

  // -------------------------------------------------------------------------
  // Health, identity, status
  // -------------------------------------------------------------------------

  health() {
    return {
      ok: !this.shuttingDown,
      runtimeId: this.options.runtimeId,
      protocol: RUNTIME_PROTOCOL_VERSION,
      pid: process.pid,
      uptimeMs: Date.now() - this.options.startedAt,
      version: this.options.appVersion,
      seq: this.events.sequence,
      sessions: listRpcSessionWrappers().filter((w) => w.isAlive()).length,
      running: getRunningRpcSessionIds().length,
      ...(this.options.installStamp ? { installStamp: this.options.installStamp } : {}),
      ...(this.installDrift ? { installDrift: this.installDrift } : {}),
    };
  }

  info() {
    return {
      runtimeId: this.options.runtimeId,
      protocol: RUNTIME_PROTOCOL_VERSION,
      apiSurface: RUNTIME_API_SURFACE,
      version: this.options.appVersion,
      pid: process.pid,
      ppid: process.ppid,
      startedAt: this.options.startedAt,
      cwd: this.options.cwd,
      agentDir: this.options.agentDir,
      nodeVersion: process.version,
      platform: process.platform,
      methods: RUNTIME_METHOD_LIST,
      shuttingDown: this.shuttingDown,
      // Which install tree this process runs from, and the drift it has seen. `/info` is the identity
      // answer the supervisor's `status` reads, so the tree belongs in it: an install moved the tree,
      // this runtime keeps serving the old one, and the report says so. A drift is never a shutdown -
      // `shuttingDown` above is the field that means going away.
      ...(this.options.installStamp ? { installStamp: this.options.installStamp } : {}),
      ...(this.installDrift ? { installDrift: this.installDrift } : {}),
    };
  }

  status(): RuntimeStatus {
    const debug = getRpcSessionDebugSnapshots();
    const toolCalls = debug.reduce((total, entry) => total + (entry.snapshot?.run?.runningTools ?? 0), 0);
    const mcpServers = listRpcSessionWrappers()
      .flatMap((wrapper) => wrapper.getMcpDebugSnapshot?.()?.servers ?? []);
    const mcpProcesses = mcpServers.filter((server) => !server.released
      && (server.state === "connected" || server.state === "connecting" || server.state === "starting")).length;
    const usage = memoryUsage();
    const window = this.events.window;
    return {
      runtimeId: this.options.runtimeId,
      pid: process.pid,
      startedAt: this.options.startedAt,
      uptimeMs: Date.now() - this.options.startedAt,
      protocol: RUNTIME_PROTOCOL_VERSION,
      version: this.options.appVersion,
      apiSurface: RUNTIME_API_SURFACE,
      nodeVersion: process.version,
      cwd: this.options.cwd,
      agentDir: this.options.agentDir,
      health: this.shuttingDown ? "shutting-down" : this.installDrift ? "degraded" : "ok",
      ...(this.options.installStamp ? { installStamp: this.options.installStamp } : {}),
      ...(this.installDrift ? { installDrift: this.installDrift } : {}),
      sessions: (() => {
        // Counted by reason, in one walk: the question a person with a growing runtime is asking is
        // never "how many sessions" alone, it is "which condition is holding how many". The reasons
        // are the idle valve's own clauses, so the counts cannot drift from the rule they describe.
        const summary = getRetentionSummary();
        return {
          total: summary.total,
          alive: listRpcSessionWrappers().filter((w) => w.isAlive()).length,
          running: getRunningRpcSessionIds().length,
          awaitingInput: getAwaitingInputRpcSessionIds().length,
          idle: summary.idle,
          evictable: summary.evictable,
          retainedBy: summary.retainedBy,
        };
      })(),
      toolCalls,
      mcpProcesses,
      connections: { streams: this.openStreams, rpc: this.openRpc },
      // The limits the panel and the memory valve read: this process applies them, so this process reports them.
      limits: { sessionIdleTimeoutMs: SESSION_IDLE_TIMEOUT_MS, idleCapBytes: IDLE_SESSION_CAP_BYTES },
      lastHeartbeatAt: this.lastHeartbeatAt,
      reconnects: 0,
      seq: this.events.sequence,
      replay: {
        oldestSeq: window.oldestSeq,
        events: window.events,
        bytes: window.bytes,
        unretained: window.unretained,
        unretainedBytes: window.unretainedBytes,
        maxBytes: RUNTIME_REPLAY_MAX_BYTES,
        maxEvents: RUNTIME_REPLAY_MAX_EVENTS,
        maxFrameBytes: resolveReplayMaxFrameBytes(),
      },
      memory: {
        rss: process.memoryUsage.rss(),
        heapUsed: usage.heapUsed,
        heapTotal: usage.heapTotal,
        external: usage.external,
        arrayBuffers: usage.arrayBuffers ?? 0,
        heapUtilization: usage.heapTotal > 0 ? Math.round((usage.heapUsed / usage.heapTotal) * 100) : 0,
      },
      // Bounded, newest kept: `interrupted` is read by a periodic status poll and by the debug
      // snapshot, and a record that only ever grows is a report that gets larger with the process's
      // age. The newest runs are the ones a person is looking at, and the count says when the list
      // is a sample of a bigger fact.
      interrupted: (() => {
        const all = [...this.interruptedFromPreviousRun, ...this.interruptedNow()];
        return all.length > INTERRUPTED_REPORT_LIMIT ? all.slice(-INTERRUPTED_REPORT_LIMIT) : all;
      })(),
      interruptedTruncated: Math.max(0, [...this.interruptedFromPreviousRun, ...this.interruptedNow()].length - INTERRUPTED_REPORT_LIMIT),
    } satisfies RuntimeStatus;
  }

  /**
   * The runs this runtime is supervising right now, for its own report.
   *
   * Not in the shared status shape, and read by the integration test: naming the runs that were
   * active is how "a web restart did not take them down" is checked, not asserted.
   */
  interruptedRunRecord(): { count: number; sessionIds: string[] } {
    return { count: this.stateRecord.running.length, sessionIds: this.stateRecord.running.map((run) => run.sessionId) };
  }

  heartbeat(): void {
    this.lastHeartbeatAt = Date.now();
  }

  // -------------------------------------------------------------------------
  // The memory report: one cheap call that says where the bytes are
  // -------------------------------------------------------------------------

  /**
   * The runtime's memory report, for `npm run runtime:memory` and `npm run runtime:status -- --json`.
   *
   * Design rules, all of them earned by the thing being diagnosed:
   *
   *   - **No transcript is read.** Sessions are described by counters and by one `stat` of their
   *     file, which is the byte proxy the idle cap already spends. A diagnostic that walks entries
   *     is a diagnostic that becomes the largest allocation in the process, and the report would
   *     then measure itself.
   *   - **The session rows are capped** (largest first, `limit` of them, default 40) and the report
   *     says how many it covered. The list exists to answer "which sessions, and why are they
   *     loaded", and 200 rows of a registry is a terminal nobody reads.
   *   - **The trend comes from the ring**, not from work done now: samples were taken on the beat,
   *     so a 32-hour process can be asked what it was holding eight hours ago.
   *   - **Nothing is secret here.** No prompt text, no transcript, no credentials. A session id is
   *     present because a person diagnosing the process needs to point a follow-up command at it;
   *     the report is served on the runtime's authenticated socket, and the CLI is a local tool.
   *   - RSS is reported and explained, never treated as the target. High RSS with a modest heap is
   *     the process holding allocator pages, and no session release hands those pages back.
   */
  memoryReport(options: { limit?: number; samples?: number } = {}): RuntimeMemoryReport {
    const limit = Math.max(0, Math.min(200, Math.round(options.limit ?? 40)));
    const now = Date.now();
    const usage = process.memoryUsage();
    const records = getSessionRetentionRecords(now);
    const counters = getRuntimeRetentionCounters();
    const debug = getRpcSessionDebugSnapshots();
    const window = this.events.window;
    const countersByReason: Partial<Record<IdleRetentionReason, number>> = {};
    let loadedBytes = 0;
    let running = 0;
    let idle = 0;
    let evictable = 0;
    let viewerOnly = 0;
    for (const record of records) {
      countersByReason[record.retentionReason] = (countersByReason[record.retentionReason] ?? 0) + 1;
      if (record.bytes > 0) loadedBytes += record.bytes;
      if (record.state === "running") running += 1;
      else idle += 1;
      if (record.eligibleForIdleEviction) evictable += 1;
      if (record.viewer) viewerOnly += 1;
    }
    const mcpServers = listRpcSessionWrappers()
      .flatMap((wrapper) => wrapper.getMcpDebugSnapshot?.()?.servers ?? []);
    const mcpProcesses = mcpServers.filter((server) => !server.released
      && (server.state === "connected" || server.state === "connecting" || server.state === "starting")).length;
    const toolCalls = debug.reduce((total, entry) => total + (entry.snapshot?.run?.runningTools ?? 0), 0);
    const starting = getStartBookkeepingCounters();

    const rows = [...records]
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, limit)
      .map((record): RuntimeSessionRetention => ({
        sessionId: record.sessionId,
        sessionLabel: sessionLabel(record.sessionId),
        cwd: record.cwd,
        loadedForMs: record.createdAt > 0 ? Math.max(0, now - record.createdAt) : 0,
        lastActivityMsAgo: record.lastUsedAt > 0 ? Math.max(0, now - record.lastUsedAt) : -1,
        lastViewerMsAgo: record.viewer && record.lastUsedAt > 0 ? Math.max(0, now - record.lastUsedAt) : null,
        state: record.state,
        viewer: record.viewer,
        bytes: record.bytes,
        // Deliberately absent: an entry count means walking the transcript, and the report is not
        // allowed to be O(session size). `bytes` is the file's size, which is the same proxy the
        // idle cap spends, and `entries` stays null so no reader can mistake the two.
        entries: null,
        listeners: record.listeners,
        internalListeners: record.internalListeners,
        pendingExtensionRequests: record.pendingExtensionRequests,
        activeCustomUis: record.activeCustomUis,
        queuedComposer: record.queuedComposer,
        hasActiveTools: record.hasActiveTools,
        eligibleForIdleEviction: record.eligibleForIdleEviction,
        retentionReason: record.retentionReason,
        idleForMs: record.idleForMs,
      }));

    const series = this.memorySampleSeries(options.samples ?? 0);
    const latest = series[series.length - 1] ?? null;
    const baseline = series.length > 1 ? series[0] : null;
    const replayLimits = {
      maxEvents: RUNTIME_REPLAY_MAX_EVENTS,
      maxBytes: RUNTIME_REPLAY_MAX_BYTES,
      maxFrameBytes: resolveReplayMaxFrameBytes(),
    };
    const valve = getIdleValveStats();
    const report: RuntimeMemoryReport = {
      runtimeId: this.options.runtimeId,
      pid: process.pid,
      startedAt: this.options.startedAt,
      uptimeMs: now - this.options.startedAt,
      at: now,
      nodeVersion: process.version,
      process: {
        rss: usage.rss,
        heapUsed: usage.heapUsed,
        heapTotal: usage.heapTotal,
        external: usage.external,
        arrayBuffers: usage.arrayBuffers ?? 0,
        heapUtilization: usage.heapTotal > 0 ? Math.round((usage.heapUsed / usage.heapTotal) * 100) : 0,
        gcAvailable: typeof (globalThis as { gc?: unknown }).gc === "function",
      },
      sessions: {
        total: records.length,
        loaded: records.length,
        running,
        idle,
        evictable,
        viewerOnly,
        retainedBy: countersByReason,
        loadedBytes,
      },
      retention: { sessions: rows, covered: records.length, limit },
      resources: {
        streams: this.openStreams,
        pendingRpc: this.openRpc,
        toolCalls,
        mcpProcesses,
        mcpConnections: mcpServers.filter((server) => !server.released).length,
        eventListeners: this.events.listenerCount,
        watchedSessions: this.watched.size,
        backgroundTaskFeeds: this.backgroundTaskFeeds.size,
        subagentRuns: getSessionIdsWithUnsettledSubagentRuns().length,
        composerQueues: counters.queuedComposer,
        startLocks: starting.startLocks,
        diskProbeCache: starting.registeredIds,
      },
      replay: {
        events: window.events,
        bytes: window.bytes,
        oldestSeq: window.oldestSeq,
        newestSeq: window.newestSeq,
        published: this.events.counters.published,
        dropped: this.events.counters.dropped,
        unretained: window.unretained,
        unretainedBytes: window.unretainedBytes,
        ...replayLimits,
      },
      idempotency: {
        entries: this.idempotency.size,
        bytes: this.idempotencyBytes,
        inFlight: this.inFlight.size,
        ...this.idempotencyStats,
        retentionMs: RUNTIME_IDEMPOTENCY_RETENTION_MS,
        maxKeys: this.idempotencyLimits.maxKeys,
        maxBytes: this.idempotencyLimits.maxBytes,
        maxValueBytes: this.idempotencyLimits.maxValueBytes,
      },
      idleValve: {
        idleTimeoutMs: SESSION_IDLE_TIMEOUT_MS,
        capBytes: IDLE_SESSION_CAP_BYTES,
        sweepIntervalMs: this.idleSweepMs,
        lastSweepAt: valve.lastSweepAt,
        lastSweepReleased: valve.lastSweepReleased,
        totalReleased: valve.totalReleased,
        pressureEnabled: this.heapPressure.enabled,
        pressureHighWaterBytes: this.heapPressure.highWaterBytes,
        pressureRecoverBytes: this.heapPressure.recoverBytes,
        pressureActive: this.pressureActive,
        pressureReleased: valve.totalPressureReleased,
      },
      limits: {
        sessionIdleTimeoutMs: SESSION_IDLE_TIMEOUT_MS,
        idleCapBytes: IDLE_SESSION_CAP_BYTES,
        // The bounds, in the numbers this process applies. A report of "the cache holds 15 MB" is
        // worth nothing next to a cap nobody can find, and the CLI prints these beside the counters.
        replay: {
          maxBytes: RUNTIME_REPLAY_MAX_BYTES,
          maxEvents: RUNTIME_REPLAY_MAX_EVENTS,
          maxFrameBytes: resolveReplayMaxFrameBytes(),
        },
        idempotency: {
          maxKeys: this.idempotencyLimits.maxKeys,
          maxBytes: this.idempotencyLimits.maxBytes,
          maxValueBytes: this.idempotencyLimits.maxValueBytes,
          retentionMs: RUNTIME_IDEMPOTENCY_RETENTION_MS,
        },
        env: memoryEnvSummary(),
      },
      samples: {
        intervalMs: this.memorySampleMs,
        maxSamples: this.memorySamplesMax,
        count: this.memorySamples.length,
        oldestAt: series[0]?.at ?? null,
        newestAt: latest?.at ?? null,
        latest,
        baseline,
        delta: baseline && latest ? {
          rss: latest.rss - baseline.rss,
          heapUsed: latest.heapUsed - baseline.heapUsed,
          external: latest.external - baseline.external,
          arrayBuffers: latest.arrayBuffers - baseline.arrayBuffers,
          sessions: latest.sessions - baseline.sessions,
          replayBytes: latest.replayBytes - baseline.replayBytes,
          idempotencyBytes: latest.idempotencyBytes - baseline.idempotencyBytes,
          overMs: latest.at - baseline.at,
        } : null,
        series,
      },
      largest: [
        { category: "sessions (loaded transcripts)", bytes: loadedBytes, note: `${records.length} loaded (${viewerOnly} view-only, ${idle} idle, ${evictable} releasable now)` },
        { category: "event replay window", bytes: window.bytes, note: `${window.events} frames kept; ${window.unretained} oversized events delivered and not retained` },
        { category: "idempotency answers", bytes: this.idempotencyBytes, note: `${this.idempotency.size} keys of ${this.idempotencyLimits.maxKeys}` },
        { category: "heap total (V8)", bytes: usage.heapTotal, note: `${usage.heapUsed} in use; RSS ${usage.rss} includes allocator and native memory a session release cannot hand back` },
        { category: "external memory", bytes: usage.external, note: "Node external memory; includes the arrayBuffers counter below" },
        { category: "array buffers (included in external)", bytes: usage.arrayBuffers ?? 0, note: "subset of external memory; shown separately and must not be added to it" },
      ]
        .sort((a, b) => b.bytes - a.bytes)
        .map((entry) => ({ ...entry, bytes: Math.max(0, entry.bytes) })),
    };
    return report;
  }

  // -------------------------------------------------------------------------
  // The process report: what the Resource dashboard draws as the tree
  // -------------------------------------------------------------------------

  /**
   * The process tree, for the Resource dashboard's architecture view: this
   * process's own counters, the trusted child launcher's bounded status, and
   * the per-session executor rows.
   *
   * Read-only and shallow by design. It starts no process and opens no
   * executor lease: the registry's one long-lived RPC connection per executor
   * answers a status op (no new connection), and the launcher is asked over one
   * short-lived authenticated status connection. It carries no token, socket
   * path, profile path, temp dir, command line, or transcript content. The
   * CPU percent is a delta over this process's own clock between consecutive
   * reports, so the first answer is `null` — the honest "no interval has been
   * measured yet" — and every later one is the share of one core used between
   * the two calls. A `ps`-derived counter names what the OS sees; a null there
   * is an unavailable figure, never a zero.
   */
  async processesReport(): Promise<RuntimeProcessReport> {
    const now = Date.now();
    const usage = process.memoryUsage();
    const cpuPct = this.cpuDelta();
    // The registry is a `.mjs` module, so the status seams are typed here, at
    // the one consumer, in the shapes `summarize()`, the executor's `status`
    // frame, and the launcher's `launcher-status` frame actually answer.
    type ExecutorSummary = { sessionId: string; state: string; hasLease: boolean; hasRpc: boolean; pending: number; generation: string | null };
    type ExecutorStatusFrame = { pid: number; ppid: number; uptimeMs: number; cpuPct: number | null; rss: number; heapUsed: number; bashRuns: number; toolRuns: number; shuttingDown: boolean };
    type LauncherExecutorRow = { sessionId: string; pid: number | null; generation: string | null; startedAt: number | null; ppid?: number; cpuPct?: number; rssBytes?: number; comm?: string };
    type LauncherChildRow = { pid: number; role: string; sessionId: string | null; startedAt: number | null; ppid?: number; cpuPct?: number; rssBytes?: number; comm?: string };
    type LauncherStatusFrame = { pid: number; ppid: number; workerPid: number; workerAlive: boolean; uptimeMs: number; cpuPct: number | null; rss: number; heapUsed: number; executors: LauncherExecutorRow[]; taskChildren: LauncherChildRow[] };
    type LauncherStatusResult = { ok: true; status: LauncherStatusFrame } | { ok: false; reason: string };
    const registry = getSessionExecutorRegistry() as {
      queryExecutorStatus(timeoutMs?: number): Promise<Array<{ sessionId: string; frame: ExecutorStatusFrame }>>;
      listExecutors(): ExecutorSummary[];
    };
    const [statuses, launcherResult] = await Promise.all([
      registry.queryExecutorStatus(1500).catch(() => [] as Array<{ sessionId: string; frame: ExecutorStatusFrame }>),
      requestChildLauncherStatus(2500) as Promise<LauncherStatusResult>,
    ]);
    const statusBySession = new Map<string, ExecutorStatusFrame>(statuses.map((entry) => [entry.sessionId, entry.frame]));
    const launcherExecutors = launcherResult.ok
      ? new Map<string, LauncherExecutorRow>(launcherResult.status.executors.map((row) => [row.sessionId, row]))
      : new Map<string, LauncherExecutorRow>();
    const executors: RuntimeProcessExecutor[] = registry.listExecutors().slice(0, 100).map((summary) => {
      const launcherRow = launcherExecutors.get(summary.sessionId) ?? null;
      const frame = statusBySession.get(summary.sessionId) ?? null;
      return {
        sessionId: summary.sessionId,
        state: summary.state,
        hasLease: summary.hasLease,
        hasRpc: summary.hasRpc,
        pending: summary.pending,
        generation: summary.generation,
        pid: frame?.pid ?? launcherRow?.pid ?? null,
        ppid: frame?.ppid ?? launcherRow?.ppid ?? null,
        startedAt: launcherRow?.startedAt ?? null,
        cpuPct: frame?.cpuPct ?? launcherRow?.cpuPct ?? null,
        selfReported: Boolean(frame),
        rss: frame?.rss ?? launcherRow?.rssBytes ?? null,
        heapUsed: frame?.heapUsed ?? null,
        uptimeMs: frame?.uptimeMs ?? null,
        bashRuns: frame?.bashRuns ?? null,
        toolRuns: frame?.toolRuns ?? null,
        comm: launcherRow?.comm ?? null,
      };
    });
    const launcher = launcherResult.ok
      ? {
        pid: launcherResult.status.pid,
        ppid: launcherResult.status.ppid ?? null,
        workerPid: launcherResult.status.workerPid,
        workerAlive: launcherResult.status.workerAlive,
        uptimeMs: launcherResult.status.uptimeMs,
        cpuPct: launcherResult.status.cpuPct ?? null,
        rss: launcherResult.status.rss,
        heapUsed: launcherResult.status.heapUsed,
        taskChildren: (launcherResult.status.taskChildren ?? []).slice(0, 200).map((child) => ({
          pid: child.pid,
          ppid: child.ppid ?? null,
          role: String(child.role ?? "task"),
          sessionId: child.sessionId ?? null,
          startedAt: child.startedAt ?? null,
          cpuPct: child.cpuPct ?? null,
          rss: child.rssBytes ?? null,
          comm: child.comm ?? null,
        })),
      }
      : null;
    return {
      at: now,
      platform: process.platform,
      strict: sessionSandboxActive(),
      runtime: {
        pid: process.pid,
        ppid: process.ppid,
        startedAt: this.options.startedAt,
        uptimeMs: now - this.options.startedAt,
        cpuPct,
        rss: usage.rss,
        heapUsed: usage.heapUsed,
      },
      launcher,
      launcherUnavailableReason: launcherResult.ok ? null : launcherResult.reason,
      executors,
    };
  }

  /**
   * CPU percent of one core, from the delta of this process's cumulative
   * `process.cpuUsage()` counters between consecutive reports. The first call
   * answers null: a process has no rate to report before a second sample, and
   * the dashboard prints that as unavailable, not as `0`.
   */
  private cpuDelta(): number | null {
    const now = Date.now();
    const usage = process.cpuUsage();
    const previous = this.lastProcessCpu;
    this.lastProcessCpu = { at: now, user: usage.user, system: usage.system };
    if (!previous || now <= previous.at) return null;
    const cpuMicros = (usage.user - previous.user) + (usage.system - previous.system);
    if (cpuMicros < 0) return null;
    return Math.round((cpuMicros / ((now - previous.at) * 10)) * 10) / 10;
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  /**
   * Serve one `/stream`. The client's sequence is honoured from either query parameter, replay
   * comes first (in order), and live frames follow. The subscription is released when the client
   * disconnects; the runtime keeps running and keeps recording.
   */
  openStream(subscription: StreamSubscription): () => void {
    this.openStreams += 1;
    // A client's cursor is monotonic **for one runtime**; a new runtime's sequence starts at 1.
    // A client that kept a cursor from the previous process (a web process that outlived a
    // runtime restart) would otherwise have its cursor used as a live filter below - every
    // frame at-or-below the stale cursor is dropped, the fresh log has evicted nothing so it
    // names no gap, and the stream sits open delivering nothing forever: spinners frozen, no
    // agent_end, no running-set news, while the runtime works fine. Clamping the cursor to
    // this log says "you are ahead of me": the client receives everything this runtime will
    // publish from now on, which is all a new runtime can honestly offer.
    const rawSince = subscription.lastEventId ?? subscription.since;
    const since = typeof rawSince === "number" && Number.isFinite(rawSince)
      ? Math.min(rawSince, this.events.sequence)
      : null;
    let liveOnly = false;
    const queue: RuntimeEventFrame[] = [];
    const flush = () => {
      for (const frame of queue.splice(0)) subscription.send(frame);
    };
    const sendFrame = (frame: RuntimeEventFrame) => {
      if (subscription.signal.aborted) return;
      if (frame.seq <= (since ?? 0)) return;
      subscription.send(frame);
    };
    // A per-conversation background-task feed exists only while a stream is asking for that
    // conversation: the extension's change listener is attached to its activation, and an
    // unwatched conversation should not have a listener of ours on it.
    for (const sessionId of subscription.sessionIds) this.addBackgroundTaskFeed(sessionId);
    const releaseLive = this.events.subscribe((frame) => {
      if (liveOnly) {
        sendFrame(frame);
        return;
      }
      // Replaying: a live event that arrives mid-replay is queued, so the order on the wire is
      // the order the runtime produced, and the replay's last sequence is the live start.
      queue.push(frame);
    }, subscription.sessionIds.length ? { sessionIds: subscription.sessionIds } : undefined);

    const replayed = typeof since === "number" && Number.isFinite(since)
      ? this.events.replay(since, subscription.sessionIds)
      : [];
    for (const frame of replayed) subscription.send(frame);
    liveOnly = true;
    flush();

    const release = () => {
      releaseLive();
      // The background-task feed deliberately outlives the stream: it belongs to the observed
      // conversation (a page leased it, this stream named it), and the wrapper's destroy is the
      // event that ends it. Streams open and close many times a minute; the extension's lease
      // must not flicker with them.
      this.openStreams = Math.max(0, this.openStreams - 1);
    };
    subscription.signal.addEventListener("abort", release, { once: true });
    return release;
  }


  /**
   * One host-client lease per observed conversation.
   *
   * The extension publishes a change frame only while a lease is live, and the web process's
   * one event stream is session-less, so a feed tied only to stream filters never attaches and
   * the task card goes deaf. "Observed" is stated by `session.lease` (a page watching the
   * conversation - the app's existing statement) and by a stream that names the session; the
   * wrapper's destroy is the statement that nobody can be watching any more. The entry is
   * created once per observed session (repeat leases and streams are no-ops on the map), so
   * lease renewals cannot inflate anything.
   */
  private backgroundTaskFeeds = new Map<string, { release: () => void; timer: ReturnType<typeof setTimeout> | null; pending: unknown }>();

  /**
   * The runtime's own "a page is watching this conversation" clock, and the watchdog that arms the
   * idle timer once it goes quiet. The `session.release` case explains why the clock lives here.
   *
   * Bounded by the session count: one number per conversation the web has leased, cleared when the
   * wrapper dies with the release. The watchdogs are `unref`ed, so a process with nothing to do
   * stays idle.
   */
  private leaseClock = new Map<string, number>();
  private leaseWatchdogs = new Map<string, ReturnType<typeof setTimeout>>();

  private noteLease(sessionId: string): void {
    this.leaseClock.set(sessionId, Date.now());
  }

  /** Arm the idle timer when the lease clock goes quiet, if nothing claimed the session by then. */
  private armReleaseWhenQuiet(sessionId: string): void {
    const existing = this.leaseWatchdogs.get(sessionId);
    if (existing) clearTimeout(existing);
    const last = this.leaseClock.get(sessionId) ?? 0;
    const timer = setTimeout(() => {
      this.leaseWatchdogs.delete(sessionId);
      const wrapper = getRpcSession(sessionId);
      if (!wrapper?.isAlive()) return;
      // Re-check everything at the deadline: a lease that landed in the meantime, a stream that
      // attached, a run that started - each of those makes this release stale news.
      if (wrapper.hasEventListeners() || wrapper.isRunning()) return;
      if (Date.now() - (this.leaseClock.get(sessionId) ?? 0) < LEASE_QUIET_MS) {
        this.armReleaseWhenQuiet(sessionId);
        return;
      }
      wrapper.releaseIdleTimer();
    }, Math.max(0, LEASE_QUIET_MS - (Date.now() - last)));
    timer.unref?.();
    this.leaseWatchdogs.set(sessionId, timer);
  }

  private clearLeaseClock(): void {
    for (const timer of this.leaseWatchdogs.values()) clearTimeout(timer);
    this.leaseWatchdogs.clear();
    this.leaseClock.clear();
  }

  private addBackgroundTaskFeed(sessionId: string): void {
    if (this.backgroundTaskFeeds.has(sessionId)) return;
    const release = subscribeBackgroundTasksChanges(sessionId, (change) => {
      // The card re-reads its snapshot on an invalidation, not on every extension write: the
      // protocol's `background_tasks_registry` frame is the coalesced invalidation (one per
      // 100 ms) and `background_tasks_changed` stays the count news.
      const entry = this.backgroundTaskFeeds.get(sessionId);
      if (!entry) return;
      entry.pending = change;
      if (entry.timer) return;
      entry.timer = setTimeout(() => {
        const current = this.backgroundTaskFeeds.get(sessionId);
        if (!current) return;
        current.timer = null;
        const payload = current.pending;
        current.pending = undefined;
        if (payload === undefined) return;
        this.events.publish(sessionId, "background_tasks_registry", payload);
        this.events.publish(sessionId, "background_tasks_changed", (payload as { sessions?: unknown })?.sessions ?? payload);
      }, 100);
      entry.timer.unref?.();
    });
    this.backgroundTaskFeeds.set(sessionId, { release, timer: null, pending: undefined });
  }

  /** Release a feed on the wrapper's destroy: its extension bridge is gone with it. */
  private dropBackgroundTaskFeed(sessionId: string): void {
    const entry = this.backgroundTaskFeeds.get(sessionId);
    if (!entry) return;
    this.backgroundTaskFeeds.delete(sessionId);
    if (entry.timer) clearTimeout(entry.timer);
    try { entry.release(); } catch { /* already released */ }
  }

  replay(since: number, sessionId: string | null) {
    const sessionIds = sessionId ? [sessionId] : [];
    // The log's answer is the wire's answer: frames, the window, and the honest gap flag. A client
    // that reads `gap` is a client that reloads the transcript instead of rendering a partial one.
    return { frames: this.events.replay(since, sessionIds), window: this.events.window };
  }

  // -------------------------------------------------------------------------
  // The methods
  // -------------------------------------------------------------------------

  /**
   * One call. Mutating methods honour the idempotency key: a request the web process sent,
   * lost in a disconnect, and retried on the new connection is answered with the *first* answer,
   * so a prompt is never sent twice and a session is never started twice.
   */
  async call(method: RuntimeMethod, params: Record<string, unknown>, context: { key?: string; signal?: AbortSignal }): Promise<unknown> {
    if (this.shuttingDown && method !== "health" && method !== "info" && method !== "status") {
      throw new RuntimeCallError("the runtime is shutting down", runtimeError("runtime_shutting_down", "the runtime is shutting down"));
    }
    // Install drift is deliberately **not** gated here. An install moved the tree under this process:
    // every module it already compiled works, a dependency it loads lazily resolves to the version
    // that is on disk now, and the agents the user is running keep running - which is the whole reason
    // the daemon outlives `npm ci`. The news is carried on `/health` and `/status` (and in the
    // supervisor's report) as `degraded` plus the sentence naming `npm run dev:stop`; the user chooses
    // when to move the daemon to the new tree.
    const key = typeof context.key === "string" && context.key.length > 0 ? context.key : null;
    if (key && isMutatingMethod(method)) {
      const cached = this.idempotency.get(key);
      if (cached && Date.now() - cached.at < RUNTIME_IDEMPOTENCY_RETENTION_MS) {
        this.idempotencyStats.hits += 1;
        this.options.log(`duplicate ${method} for key ${key}: the first answer is returned again.`);
        return cached.value;
      }
      if (cached) {
        // Expired, and nothing was going to remove it: the cache pruned itself only when a *new*
        // key arrived, so a quiet process kept every answer of a busy hour forever.
        this.idempotency.delete(key);
        this.idempotencyBytes = Math.max(0, this.idempotencyBytes - cached.bytes);
        this.idempotencyStats.expired += 1;
      }
      const running = this.inFlight.get(key);
      if (running) {
        // The first call has not answered yet - and the answer it gives is this caller's answer
        // too. Starting a second dispatch here is what duplicated a prompt after the client's
        // 120 s timeout retried the same key while the first run was still going.
        this.idempotencyStats.joins += 1;
        this.options.log(`duplicate ${method} for key ${key}: joining the call already in flight.`);
        return running;
      }
      const exec = this.execute(method, params, context, key);
      this.inFlight.set(key, exec);
      try {
        return await exec;
      } finally {
        if (this.inFlight.get(key) === exec) this.inFlight.delete(key);
      }
    }
    return this.execute(method, params, context, null);
  }

  private async execute(
    method: RuntimeMethod,
    params: Record<string, unknown>,
    context: { signal?: AbortSignal },
    key: string | null,
  ): Promise<unknown> {
    this.openRpc += 1;
    try {
      const value = await this.dispatch(method, params, context.signal);
      // The wire-safe copy is the deep one, and a huge read (a 50 MB transcript) spends its
      // whole cost in it. A caller that hung up while it was serialising is not going to read
      // the answer, and the copy is pure heap for a socket nobody is listening on.
      if (context.signal?.aborted) {
        throw new RuntimeCallError(
          "the caller hung up before the answer was built",
          runtimeError("cancelled", "the caller hung up before the answer was built"),
        );
      }
      const safe = wireSafe(value);
      if (key) {
        this.rememberIdempotency(key, method, safe);
      }
      return safe;
    } finally {
      this.openRpc = Math.max(0, this.openRpc - 1);
    }
  }

  /**
   * Remember a mutating call's answer, inside a count **and** a byte budget.
   *
   * The count bound (500 keys) was the only bound, and each value is a complete `wireSafe` answer:
   * a `session.command` snapshot carries the composer queue, and the composer queue carries base64
   * images. Counting entries is not bounding memory, and 500 keys x a 100 KB answer is 50 MB of the
   * process's long-lived heap for ten minutes of duplicate-request protection. So: an answer over
   * `maxValueBytes` is returned and not cached (the retry that needs it is a small-command retry,
   * and a 40 MB answer's duplicate is a re-read, not a re-run), the total is capped in bytes,
   * oldest first, and an expired entry is dropped on sight and on the sweep - not only when a new
   * key happens to arrive.
   */
  private rememberIdempotency(key: string, method: RuntimeMethod, value: unknown): void {
    const now = Date.now();
    const previous = this.idempotency.get(key);
    if (previous) {
      this.idempotency.delete(key);
      this.idempotencyBytes = Math.max(0, this.idempotencyBytes - previous.bytes);
    }
    const bytes = estimateEntryBytes(value);
    if (bytes > this.idempotencyLimits.maxValueBytes) {
      this.idempotencyStats.oversizedSkipped += 1;
      return;
    }
    this.idempotency.set(key, { at: now, value, method, bytes });
    this.idempotencyBytes += bytes;
    this.idempotencyStats.cached += 1;
    this.expireIdempotency(now);
    while (this.idempotency.size > this.idempotencyLimits.maxKeys
      || this.idempotencyBytes > this.idempotencyLimits.maxBytes) {
      const oldestKey = this.idempotency.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      const oldest = this.idempotency.get(oldestKey);
      this.idempotency.delete(oldestKey);
      if (oldest) this.idempotencyBytes = Math.max(0, this.idempotencyBytes - oldest.bytes);
      this.idempotencyStats.evicted += 1;
    }
  }

  /** Drop every entry older than the retention window. Called on the beat, so a quiet cache drains. */
  private expireIdempotency(now: number = Date.now()): number {
    let expired = 0;
    for (const [entryKey, entry] of [...this.idempotency.entries()]) {
      if (now - entry.at < RUNTIME_IDEMPOTENCY_RETENTION_MS) continue;
      this.idempotency.delete(entryKey);
      this.idempotencyBytes = Math.max(0, this.idempotencyBytes - entry.bytes);
      expired += 1;
    }
    this.idempotencyStats.expired += expired;
    return expired;
  }

  private async dispatch(method: RuntimeMethod, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    switch (method) {
      case "health": return this.health();
      case "info": return this.info();
      case "status": return this.status();
      case "events.replay": return this.replay(number(params.since, 0), params.session == null ? null : String(params.session));
      case "runtime.shutdown": {
        // Answer first, stop second: the caller has to see that it was heard. The process's own
        // stop path performs the shutdown, so the record and the endpoint are handled once.
        const reason = stringOr(params.reason, "operator request");
        if (this.stopRequest) {
          setTimeout(() => this.stopRequest?.(), 0).unref?.();
        } else {
          setTimeout(() => { void this.shutdown(reason).catch(() => undefined); }, 0).unref?.();
        }
        return { ok: true, reason };
      }

      case "sessions.list": {
        const includeTransient = params.includeTransient === true;
        return withSubagentDisplayStatus(getRpcSessionInfos({ includeTransient }));
      }
      case "sessions.running":
        return {
          runningSessionIds: getRunningRpcSessionIds(),
          awaitingInputSessionIds: getAwaitingInputRpcSessionIds(),
          completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds(),
          subagentsActiveSessionIds: getSessionIdsWithUnsettledSubagentRuns(),
        };
      case "sessions.hasBusyForCwd": return hasBusyRpcSessionForCwd(required(params.cwd, "cwd"));
      case "sessions.destroyForCwd": return destroyRpcSessionsForCwd(required(params.cwd, "cwd"));
      case "sessions.enforceIdleCap": {
        // The memory valve for the process that owns the sessions. The web process cannot release
        // what it does not hold, so it asks; the runtime's own sampler also runs it on its clock.
        const limits = params.maxBytes === undefined && params.graceMs === undefined
          ? undefined
          : { maxBytes: number(params.maxBytes, IDLE_SESSION_CAP_BYTES), graceMs: number(params.graceMs, 0) };
        const released = enforceIdleSessionCap(Date.now(), limits);
        this.lastIdleSweepAt = Date.now();
        this.lastIdleSweepReleased = released.length;
        this.idleSweepReleased += released.length;
        return { released, idleTimeoutMs: SESSION_IDLE_TIMEOUT_MS, capBytes: IDLE_SESSION_CAP_BYTES };
      }

      case "runtime.memory": {
        // The memory report. Read-only, and bounded by `limit` (the session rows) and `samples`
        // (the trend): a diagnostic that copies every session is the largest allocation in the
        // process, and the process being diagnosed is the one running the user's agents.
        return this.memoryReport({
          limit: number(params.limit, 40),
          samples: number(params.samples, 0),
        });
      }
      case "runtime.processes": {
        // The process-tree report: this process's own counters, the trusted child
        // launcher's bounded status, and the per-session executor rows. Read-only:
        // it starts no process, opens no lease beyond one status connection, and
        // carries no token, socket path, profile path, temp dir, or command text.
        return this.processesReport();
      }
      case "extensionWorker.diagnostics": {
        const client = extensionWorkerRegistry().get(String(required(params.sessionId, "sessionId")));
        return client ? client.diagnosticsReport() : { sessionId: String(params.sessionId), state: "none", pid: null, generation: null, plugins: [], unsupported: [], diagnostics: [], restartCount: 0 };
      }
      case "tasks.snapshots": return getRpcTaskSnapshots();

      case "session.start": {
        const sessionId = required(params.sessionId, "sessionId");
        const sessionFile = stringOr(params.sessionFile, "") ?? "";
        const cwd = stringOrUndefined(params.cwd);
        const options = (params.options ?? {}) as RpcSessionStartOptions;
        const started = await startRpcSession(sessionId, sessionFile, cwd, options);
        return {
          ...this.snapshotOf(started.session),
          sessionId: started.realSessionId,
          requestedSessionId: sessionId,
        };
      }
      case "session.exists": {
        const wrapper = getRpcSession(required(params.sessionId, "sessionId"));
        if (!wrapper || !alive(wrapper)) return { alive: false, running: false, sessionFile: null, cwd: "" };
        return {
          alive: true,
          // The state reads are asked one at a time: a wrapper whose SDK object throws on one of
          // them (a version skew, a session mid-teardown, a fixture that models less than the
          // interface) is still alive, and its file path is the fact the caller needs. Losing the
          // whole answer here costs the caller the live read and the file fallback at once.
          running: flag(wrapper, () => wrapper.isRunning()),
          awaitingInput: flag(wrapper, () => wrapper.isAwaitingInput()),
          sessionFile: wrapper.sessionFile ?? null,
          cwd: wrapper.cwd ?? "",
        };
      }
/**
 * One session fact, asked defensively. A session that cannot answer one question is reported as
 * "no" for that question, not as an error: these reads back the web process's liveness, running
 * feed, entry reads and debug panel, and one unreadable session must not blackhole any of them.
 */
function alive(wrapper: { isAlive(): boolean }): boolean {
  try {
    return wrapper.isAlive() === true;
  } catch {
    return false;
  }
}

function flag(wrapper: unknown, read: () => boolean): boolean {
  try {
    return read() === true;
  } catch {
    return false;
  }
}

      case "session.persistFile": {
        // The file of a conversation pi has not written yet.
        //
        // Pi delays a session's first JSONL flush until a user or assistant message exists, so a chat
        // the reader just opened (and armed with Send Later) is **alive with no file** — to a caller that
        // reaches sessions by their file that is indistinguishable from a deleted conversation. The
        // registry owns the wrapper, so it writes the file here: the same call the runtime's own
        // scheduler clock makes in-process (`persistRpcSessionFile` in lib/scheduled-tasks/in-process.ts),
        // answered across the socket for the web process's fallback clock. No wrapper, `sessionFile: null`.
        const sessionId = required(params.sessionId, "sessionId");
        const wrapper = getRpcSession(sessionId);
        if (!wrapper || !alive(wrapper)) return { sessionFile: null };
        return { sessionFile: persistRpcSessionFile(sessionId) };
      }
      case "session.chatAccess": {
        // The chat policy is the runtime's: it built the session's tools and loaded its
        // extensions, so it is the only process that can say which tools a locked chat withholds.
        // The web process asks; it does not recompute.
        const wrapper = getRpcSession(required(params.sessionId, "sessionId"));
        if (!wrapper || !wrapper.isAlive()) return null;
        const cwd = wrapper.cwd ?? "";
        return {
          live: true,
          chatOnly: wrapper.isChatOnly?.() === true,
          chatWorkspace: isChatWorkspacePath(cwd),
          chatFolder: isChatFolderPath(cwd),
          chatUnlocked: wrapper.isChatUnlocked?.() === true,
          withheldToolNames: wrapper.chatWithheldToolNames?.() ?? [],
          cwd,
          sessionFile: wrapper.sessionFile ?? null,
        };
      }
      case "session.manager": {
        // A read-only view of the live SessionManager: the entries, the tree, the header, the
        // leaf, the name and the model runtime, as JSON. Two routes ask for this shape (fork,
        // file-diff) because they read *every* entry, and a live manager is the only thing that
        // can answer "what has this session appended since its last flush" - the disk file
        // lags, and a web-side read of it loses the tail. Page reads (detail, context, stats)
        // use `session.view`, which sends a projection, not the transcript.
        const sessionId = required(params.sessionId, "sessionId");
        const wrapper = await this.liveSession(sessionId);
        // The serialisation of a tens-of-MB transcript into a socket nobody is listening on is
        // pure waste; a caller that hung up is told so, before the deep copy.
        if (signal?.aborted) {
          throw new RuntimeCallError("the caller hung up", runtimeError("cancelled", "the caller hung up"));
        }
        const manager = wrapper.inner.sessionManager as unknown as {
          getEntries(): unknown[];
          getLeafId(): string | null;
          getTree(): unknown;
          getHeader(): Record<string, unknown> | null;
          getSessionName(): string | null;
        };
        const entries = manager.getEntries();
        const sessionFile = (wrapper.inner.sessionManager as unknown as { getSessionPath?(): string | null }).getSessionPath?.()
          ?? wrapper.sessionFile
          ?? null;
        return {
          entries,
          sessionFile,
          leafId: manager.getLeafId(),
          // Flat, not nested: a session's tree is a chain as long as the session, and the nested
          // form killed the answer twice over - JSON.stringify recurses, and any depth-bounded
          // sanitizer replaced a deep node's children with a string. The client rebuilds the nodes.
          tree: flattenSessionTree(manager.getTree() as SessionTreeWireNode[]),
          header: manager.getHeader(),
          sessionName: manager.getSessionName(),
          modelRuntime: wireSafeModelRuntime(wrapper.inner.modelRuntime as Record<string, unknown> | undefined),
          entryCount: entries.length,
        };
      }
      case "session.view": {
        // The bounded live-session read: the projection the route shows, computed over the
        // entries inside this process, never the entries themselves. `session.manager` keeps
        // the two consumers that genuinely read every entry (fork, file-diff); the page reads
        // - detail, context, stats - come here, so opening a 50 MB transcript is a window-
        // sized response, not a three-copy full-session transfer that dies at the byte cap.
        const sessionId = required(params.sessionId, "sessionId");
        const wrapper = await this.liveSession(sessionId);
        if (signal?.aborted) {
          throw new RuntimeCallError("the caller hung up", runtimeError("cancelled", "the caller hung up"));
        }
        const manager = wrapper.inner.sessionManager as unknown as {
          getEntries(): unknown[];
          getBranch(): unknown[];
          getLeafId(): string | null;
          getTree(): unknown;
          getHeader(): Record<string, unknown> | null;
          getSessionName(): string | null;
        };
        const sessionFile = (wrapper.inner.sessionManager as unknown as { getSessionPath?(): string | null }).getSessionPath?.()
          ?? wrapper.sessionFile
          ?? null;
        const paramsIn = (params.view ?? {}) as SessionViewParams;
        return buildSessionViewPayload(manager, wireSafeModelRuntime(wrapper.inner.modelRuntime as Record<string, unknown> | undefined), {
          mode: paramsIn.mode === "context" || paramsIn.mode === "stats" ? paramsIn.mode : "detail",
          tail: typeof paramsIn.tail === "number" && paramsIn.tail > 0 ? Math.min(paramsIn.tail, 1000) : 50,
          wholeTurns: paramsIn.wholeTurns === true,
          deferThinking: paramsIn.deferThinking === true,
          deferMedia: paramsIn.deferMedia === true,
          summaryTree: paramsIn.summaryTree === true,
          leafId: typeof paramsIn.leafId === "string" ? paramsIn.leafId : null,
          before: typeof paramsIn.before === "string" ? paramsIn.before : null,
        }, {
          sessionId,
          sessionFile,
          cwd: wrapper.cwd,
        });
      }
      case "session.autoName": {
        // The title generator talks to the SDK's model runtime, so it runs where the session does.
        // The route asks for a title and the ordinary rename path puts it on the session.
        const wrapper = await this.liveSession(required(params.sessionId, "sessionId"));
        if (wrapper.isRunning()) return { title: null, reason: "running" };
        const generated = await generateSessionTitle(wrapper.inner as never);
        if (!generated?.title) return { title: null, reason: "no_title" };
        const filePath = wrapper.sessionFile ?? await resolveSessionPath(wrapper.sessionId);
        const appended = filePath ? await appendSessionInfoToPath(filePath, generated.title) : false;
        const named = await renameRpcSession(wrapper.sessionId, generated.title, () => appended);
        return {
          title: generated.title,
          usage: generated.usage ?? null,
          named,
        };
      }
      case "session.state": {
        const wrapper = await this.liveSession(required(params.sessionId, "sessionId"));
        const state = await wrapper.send({ type: "get_state" }) as Record<string, unknown>;
        if (params.omitSystemPrompt === true) delete state.systemPrompt;
        return state;
      }
      case "session.command": {
        const sessionId = required(params.sessionId, "sessionId");
        const command = params.command;
        if (typeof command !== "object" || command === null || typeof (command as { type?: unknown }).type !== "string") {
          throw new RuntimeCallError("command.type is required", runtimeError("bad_request", "command.type is required"));
        }
        const wrapper = await this.liveSession(sessionId);
        return await wrapper.send(command as Record<string, unknown>);
      }
      case "session.setTools": {
        const sessionId = required(params.sessionId, "sessionId");
        const toolNames = Array.isArray(params.toolNames) ? params.toolNames.filter((n): n is string => typeof n === "string") : undefined;
        const filePath = stringOrUndefined(params.sessionFile) ?? (await resolveSessionPath(sessionId)) ?? undefined;
        const changed = await setRpcSessionTools(sessionId, filePath, toolNames);
        return { sessionId: changed.sessionId, recreated: changed.recreated };
      }
      case "session.setChatUnlock": {
        const sessionId = required(params.sessionId, "sessionId");
        const filePath = stringOrUndefined(params.sessionFile) ?? (await resolveSessionPath(sessionId)) ?? undefined;
        const changed = await setRpcChatUnlock(sessionId, filePath, params.unlocked === true);
        return { sessionId: changed.sessionId, recreated: changed.recreated };
      }
      case "session.supervisorChanged": {
        const sessionId = required(params.sessionId, "sessionId");
        const supervisor = params.supervisor === true;
        // The web process owns the state file and the reader's click; this process owns the decision.
        // It is told because a flip is the one change to that file no run's end, no task frame and no
        // quiet moment would otherwise carry here — and a conversation that has already finished has
        // made none of those, so the switch would change nothing until the reader typed again.
        noteSupervisorSwitchChanged(sessionId, supervisor);
        return { sessionId, live: getRpcSession(sessionId)?.isAlive() === true };
      }
      case "session.rename": {
        const sessionId = required(params.sessionId, "sessionId");
        const name = stringOr(params.name, "");
        // The live wrapper owns the name; when the session is not loaded, the runtime writes the
        // entry to the file it resolves for that id. A name write that lands on an id-shaped path
        // would create a file next to the sessions, so the path is resolved first.
        const filePath = getRpcSession(sessionId)?.sessionFile ?? (await resolveSessionPath(sessionId));
        if (!filePath) return false;
        const appended = await appendSessionInfoToPath(filePath, name);
        return await renameRpcSession(sessionId, name, () => appended);
      }
      case "session.setName": {
        const wrapper = getRpcSession(required(params.sessionId, "sessionId"));
        if (!wrapper?.isAlive()) return false;
        wrapper.inner.setSessionName(String(params.name ?? "").trim());
        return true;
      }
      case "session.appendCustomEntry": {
        // A caller outside this process (the scheduled-task runner) marking a session with a
        // custom entry. The session it names was just started and is loaded here, so a missing
        // one is an error, not a silent no-op.
        const sessionId = required(params.sessionId, "sessionId");
        const wrapper = getRpcSession(sessionId);
        if (!wrapper?.isAlive()) {
          throw new RuntimeCallError("Session not found", runtimeError("session_not_found", "Session not found", { sessionId }));
        }
        wrapper.inner.sessionManager.appendCustomEntry(String(params.customType ?? ""), params.data);
        return true;
      }
      case "session.lease": {
        const wrapper = getRpcSession(required(params.sessionId, "sessionId"));
        if (!wrapper?.isAlive()) return { alive: false, running: false, awaitingInput: false };
        this.noteLease(wrapper.sessionId);
        wrapper.renewIdleTimer();
        // A page leases the conversations it is watching, and the per-conversation
        // background-task feed is exactly that interest: the web process's single event
        // stream names no sessions, so the feed cannot be attached from the stream. It is
        // attached here, once per observed session, and released when the wrapper dies.
        this.addBackgroundTaskFeed(wrapper.sessionId);
        return { alive: true, running: wrapper.isRunning(), awaitingInput: wrapper.isAwaitingInput() };
      }
      case "session.release": {
        const wrapper = getRpcSession(required(params.sessionId, "sessionId"));
        if (!wrapper?.isAlive()) return { alive: false, released: false, running: false };
        // A release is one web process saying "my last stream of this conversation closed". It is not
        // the fact "nobody is watching": the runtime is shared, and the wrapper's listeners cannot
        // tell the two apart, because the host's own feed is `{internal:true}` - in this process
        // `hasEventListeners()` is always false, so a release from the second web process armed the
        // idle timer on a conversation the first one was streaming. The desktop shell plus a dev
        // server on one checkout is exactly that pair, and the invariant ("a release with an event
        // stream attached is not a release") was enforced only by one web process's stream count.
        //
        // So the runtime keeps its own clock. A lease is a page saying "I am watching", renewed on
        // the page's beat; a release arms the idle timer only once that clock has gone quiet, which
        // is older than two renewal beats. Any watcher still renewing keeps the conversation warm,
        // and a conversation nobody watches is released about one renewal beat after its last page
        // closes - which is the same moment the idle timer would have fired anyway.
        const quiet = Date.now() - (this.leaseClock.get(wrapper.sessionId) ?? 0) >= LEASE_QUIET_MS;
        const released = !wrapper.hasEventListeners() && quiet;
        if (released) wrapper.releaseIdleTimer();
        else this.armReleaseWhenQuiet(wrapper.sessionId);
        return { alive: true, released, running: wrapper.isRunning() };
      }
      case "session.shutdown": {
        const wrapper = getRpcSession(required(params.sessionId, "sessionId"));
        if (!wrapper) return { closed: false };
        await wrapper.shutdown();
        return { closed: true };
      }
      case "session.queuedMessages": {
        // The queue belongs to the session's wrapper, in this process.
        const sessionId = required(params.sessionId, "sessionId");
        // Steering rows the old process lost become composer rows for this read: the page that
        // opens the session asks this route for the tray, and the tray it paints carries them.
        adoptComposerSteeringIntoQueue(sessionId);
        return {
          pending: getPendingComposerMessages(sessionId),
          pendingVersion: getComposerQueueVersion(sessionId),
        };
      }
      case "session.subscribe": {
        const wrapper = await this.liveSession(required(params.sessionId, "sessionId"));
        const leaf = wrapper.leafEntry?.() ?? null;
        return {
          ...this.snapshotOf(wrapper),
          leaf: leaf ? { id: leaf.id, type: leaf.type, role: leaf.role } : null,
          pendingExtensionUiIds: wrapper.pendingExtensionUiRequestIds(),
          seq: this.events.sequence,
        };
      }
      case "session.liveRead": {
        const wrapper = await this.liveSession(required(params.sessionId, "sessionId"));
        if (signal?.aborted) {
          throw new RuntimeCallError("the caller hung up", runtimeError("cancelled", "the caller hung up"));
        }
        if (params.evictIfDiskAhead === true && wrapper.evictIfDiskAhead()) {
          return { evicted: true };
        }
        const manager = wrapper.inner.sessionManager as unknown as {
          getEntries(): unknown[];
          getLeafId(): string | null;
          getHeader(): Record<string, unknown> | null;
          getSessionName(): string | null;
          getSessionFile(): string | null;
        };
        return {
          evicted: false,
          source: "runtime",
          sessionId: wrapper.inner.sessionId,
          sessionFile: wrapper.sessionFile ?? null,
          cwd: wrapper.cwd,
          leafId: manager.getLeafId(),
          sessionName: manager.getSessionName(),
          header: manager.getHeader(),
          // No tree here: this read answers entries, leaf and file, and that is all any caller of
          // it reads. The tree has its own method (`session.manager`) and its own wire format.
          entries: manager.getEntries(),
        };
      }
      case "session.entries": {
        const wrapper = getRpcSession(required(params.sessionId, "sessionId"));
        if (!wrapper?.isAlive()) return null;
        const manager = wrapper.inner.sessionManager as unknown as { getEntries(): unknown[]; getLeafId(): string | null };
        return { entries: manager.getEntries(), leafId: manager.getLeafId(), sessionFile: wrapper.sessionFile ?? null };
      }
      case "session.entry": {
        const wrapper = getRpcSession(required(params.sessionId, "sessionId"));
        if (!wrapper?.isAlive()) return null;
        const manager = wrapper.inner.sessionManager as unknown as { getEntry(id: string): unknown };
        const entry = manager.getEntry(required(params.entryId, "entryId"));
        const projection = params.projection;
        if (projection === "thinking" || projection === "tool-result-content" || projection === "tool-result-image") {
          if (signal?.aborted) {
            throw new RuntimeCallError("the caller hung up", runtimeError("cancelled", "the caller hung up"));
          }
          // Project before IPC serialization: a tool result can contain a huge image or output
          // beside the one deferred block being requested. Copying the whole entry over IPC
          // defeats deferral even when the web route immediately discards those sibling blocks.
          const blockIndex = number(params.blockIndex, -1);
          if (!Number.isSafeInteger(blockIndex) || blockIndex < 0) return { found: entry !== undefined && entry !== null, role: null, content: null };
          return projectSessionEntryContent(entry, blockIndex, projection);
        }
        return { entry: entry ?? undefined };
      }
      case "session.hasEntry": {
        const wrapper = getRpcSession(required(params.sessionId, "sessionId"));
        if (!wrapper?.isAlive()) return null;
        const manager = wrapper.inner.sessionManager as unknown as { getEntry(id: string): unknown };
        return { exists: Boolean(manager.getEntry(required(params.entryId, "entryId"))) };
      }
      case "session.evict": {
        const wrapper = getRpcSession(required(params.sessionId, "sessionId"));
        if (!wrapper?.isAlive()) return false;
        return wrapper.evictIfDiskAhead();
      }

      case "subagent.get": return getSubagentRun(required(params.sessionId, "sessionId"));
      case "subagent.steer": return steerSubagent(required(params.sessionId, "sessionId"), string(params.message, "message"));
      case "subagent.abort": return abortSubagent(required(params.sessionId, "sessionId"));
      case "subagent.unsettled": return getSessionIdsWithUnsettledSubagentRuns();
      case "subagent.hasUnsettled": return hasUnsettledSubagentRun(required(params.sessionId, "sessionId"));

      case "backgroundTasks.snapshot":
        return readBackgroundTasksSnapshot(required(params.sessionId, "sessionId"), {
          limit: typeof params.limit === "number" ? params.limit : undefined,
          cursors: (params.cursors ?? undefined) as Record<string, string> | undefined,
        });
      case "backgroundTasks.detail":
        return readBackgroundTaskDetail(required(params.sessionId, "sessionId"), required(params.taskId, "taskId"));
      case "backgroundTasks.logs":
        return readBackgroundTaskLogs(required(params.sessionId, "sessionId"), required(params.taskId, "taskId"), {
          maxBytes: typeof params.maxBytes === "number" ? params.maxBytes : undefined,
          tail: params.tail === true,
        });
      case "backgroundTasks.stop":
      case "backgroundTasks.stopAll":
      case "backgroundTasks.rerun":
      case "backgroundTasks.markSeen":
        return runBackgroundTasksAction(required(params.sessionId, "sessionId"), params.payload as never);
      case "backgroundTasks.running": return listBackgroundTasksRunning();

      case "scheduledTasks.status": return this.schedulerStatus();
      case "scheduledTasks.runNow": {
        const service = this.scheduler ?? getRuntimeSchedulerService();
        if (!service) throw runtimeError("bad_request", "this runtime is not running the scheduled-task scheduler");
        // The answer is the run record, once its session exists - the route's shape unchanged. The
        // run's `done` promise stays here: a page must not hold a socket open for the length of a
        // run, and its outcome arrives on the event stream as a `scheduled_task_event` frame.
        //
        // A refusal is carried as `data.code`, because the scheduler's two refusals are two
        // different HTTP answers (404 "no such task", 409 "it is running") and a route cannot
        // re-create them from a sentence.
        try {
          const started = await service.runNow(required(params.taskId, "taskId"));
          return { run: started.run };
        } catch (error) {
          if (isRunRejectedError(error)) {
            throw new RuntimeCallError(error.message, runtimeError("bad_request", error.message, { code: error.code }));
          }
          throw error;
        }
      }
      case "scheduledTasks.takeover": {
        const service = this.scheduler ?? getRuntimeSchedulerService();
        if (!service) throw runtimeError("bad_request", "this runtime is not running the scheduled-task scheduler");
        try {
          return await service.takeover();
        } catch (error) {
          // "A live process owns the lease" is an answer with a name in it: the page shows who.
          if (isSchedulerTakeoverError(error)) {
            throw new RuntimeCallError(error.message, runtimeError("bad_request", error.message, {
              code: "owner_live",
              ownerInfo: error.info as unknown as Record<string, unknown>,
            }));
          }
          throw error;
        }
      }
      case "scheduledTasks.tick": {
        // "Run the schedule now": the page's nudge after it created a task, and the tests that
        // drive time by hand. A tick is not a mutation: the lease and the slot claim decide.
        const service = this.scheduler ?? getRuntimeSchedulerService();
        if (!service) throw runtimeError("bad_request", "this runtime is not running the scheduled-task scheduler");
        await service.tick();
        return this.schedulerStatus();
      }

      case "debug.sessions":
        // The debug panel shows the sessions this process owns. `readMcp()` is a function in
        // process; across a socket it is its answer, taken now: the panel is a snapshot of state,
        // not a live hook, and a function that crossed a socket would be code execution.
        return getRpcSessionDebugSnapshots().map((entry) => {
          let mcp: unknown = null;
          try {
            mcp = entry.readMcp();
          } catch {
            mcp = null;
          }
          return {
            sessionId: entry.snapshot.sessionId,
            sessionFile: entry.sessionFile ?? null,
            snapshot: entry.snapshot,
            mcp,
          };
        });
      case "debug.starting": return getRpcStartingSessionIds();
      case "debug.lifecycle": return getRpcSessionLifecycle(required(params.sessionId, "sessionId"));
      default:
        throw new RuntimeCallError(
          `the runtime does not answer ${String(method)}`,
          runtimeError("unknown_method", `the runtime does not answer ${String(method)}`),
        );
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * The wrapper a session call needs, starting it when the session exists on disk.
   *
   * This is the in-process behaviour, kept exactly: the routes always started a wrapper for a
   * session they found a file for, so a cold session answers and the runtime decides - which is
   * the point of the boundary. `session_not_found` is typed, because the routes answer a prompt
   * to a missing session with `prompt_rejected` and that shape is the composer's.
   */
  private async liveSession(sessionId: string): Promise<AgentSessionWrapper> {
    const existing = getRpcSession(sessionId);
    if (existing?.isAlive()) {
      await existing.waitUntilReady().catch(() => undefined);
      return existing;
    }
    const filePath = await resolveSessionPath(sessionId);
    if (!filePath) {
      throw new RuntimeCallError("Session not found", runtimeError("session_not_found", "Session not found", { sessionId }));
    }
    const started = await startRpcSession(sessionId, filePath, undefined);
    return started.session;
  }

  private snapshotOf(wrapper: AgentSessionWrapper) {
    return {
      sessionId: wrapper.sessionId,
      sessionFile: wrapper.sessionFile ?? null,
      cwd: wrapper.cwd,
      alive: wrapper.isAlive(),
      running: wrapper.isRunning(),
      awaitingInput: wrapper.isAwaitingInput(),
      isStreaming: wrapper.isStreaming === true,
      streamingMessage: wrapper.streamingMessage ?? undefined,
    };
  }

  /** Every session that is working right now, as the state record and the UI name them. */
  private runningSessions(): RuntimeInterruptedSession[] {
    const sessions: RuntimeInterruptedSession[] = [];
    for (const wrapper of listRpcSessionWrappers()) {
      if (!wrapper.isRunning()) continue;
      sessions.push({
        sessionId: wrapper.sessionId,
        sessionFile: wrapper.sessionFile ?? null,
        cwd: wrapper.cwd,
        reason: this.shuttingDown ? "runtime_shutdown" : "runtime_gone",
        at: Date.now(),
        phase: wrapper.getRunLiveness?.()?.phase ?? null,
      });
    }
    return sessions;
  }

  /**
   * Sessions the app must not present as finished. The previous boot's (this process read them
   * from the state record) plus any the web process is told about while this runtime runs.
   */
  private interruptedNow(): RuntimeInterruptedSession[] {
    if (!this.shuttingDown) return [];
    return this.runningSessions();
  }

  private writeState(): void {
    try {
      const temp = `${this.statePath}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify(this.stateRecord, null, 1)}\n`, { encoding: "utf8", mode: 0o600 });
      renameSync(temp, this.statePath);
    } catch (error) {
      // The record is a safety net, not the server: a filesystem that refuses it costs the
      // crash-time answer, not the process.
      this.options.log(`could not write ${this.statePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private readStateRecord(): RuntimeStateRecord | null {
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, "utf8")) as RuntimeStateRecord;
      if (parsed?.version !== 1 || typeof parsed.runtimeId !== "string") return null;
      return parsed;
    } catch {
      return null;
    }
  }

  /** Called on every request, to refresh the record's `running` list cheaply. */
  refreshState(): void {
    if (this.shuttingDown) return;
    const running = this.runningSessions();
    if (running.length === 0 && this.stateRecord.running.length === 0) return;
    this.stateRecord.running = running;
    this.stateRecord.updatedAt = Date.now();
    this.writeState();
  }
}

const RUNTIME_METHOD_LIST = [
  "health", "info", "status", "events.replay",
  "sessions.list", "sessions.running", "sessions.hasBusyForCwd", "sessions.destroyForCwd", "sessions.enforceIdleCap",
  "tasks.snapshots", "session.start", "session.exists", "session.persistFile", "session.chatAccess", "session.state", "session.command", "session.setTools",
  "session.setChatUnlock", "session.supervisorChanged", "session.rename", "session.setName", "session.appendCustomEntry", "session.lease", "session.release", "session.shutdown",
  "session.queuedMessages", "session.subscribe", "session.liveRead", "session.entries", "session.entry",
  "session.manager", "session.view", "session.autoName",
  "session.hasEntry", "session.evict", "subagent.get", "subagent.steer", "subagent.abort", "subagent.unsettled",
  "subagent.hasUnsettled", "backgroundTasks.snapshot", "backgroundTasks.detail", "backgroundTasks.logs",
  "backgroundTasks.stop", "backgroundTasks.stopAll", "backgroundTasks.rerun", "backgroundTasks.markSeen",
  "backgroundTasks.running", "debug.sessions", "debug.starting", "debug.lifecycle",
  "runtime.memory", "runtime.processes", "runtime.shutdown",
] as const;

function required(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new RuntimeCallError(`${name} is required`, runtimeError("bad_request", `${name} is required`));
  }
  return value;
}

function string(value: unknown, name: string): string {
  return required(value, name);
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * The model runtime, as JSON.
 *
 * A page reads a session's model and thinking level with its context, and the runtime owns the
 * model registry, whose instances carry functions (the API-key resolver, the stream factory).
 * Copying those across a socket is what turns a read into code execution, so this names the plain
 * fields a page shows and drops the rest - the same rule `lib/rpc-manager.ts` applies in process.
 */
function wireSafeModelRuntime(modelRuntime: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!modelRuntime) return undefined;
  const model = modelRuntime.model as Record<string, unknown> | undefined;
  const out: Record<string, unknown> = {};
  if (model) {
    out.model = {
      provider: model.provider,
      id: model.id,
      name: model.name,
      ...(typeof model.contextWindow === "number" ? { contextWindow: model.contextWindow } : {}),
      ...(typeof model.maxTokens === "number" ? { maxTokens: model.maxTokens } : {}),
      ...(Array.isArray(model.reasoningLevels) ? { reasoningLevels: model.reasoningLevels } : {}),
    };
  }
  if (typeof modelRuntime.thinkingLevel === "string") out.thinkingLevel = modelRuntime.thinkingLevel;
  return Object.keys(out).length > 0 ? out : undefined;
}

function number(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * A session id a terminal can show without being the whole id.
 *
 * The report carries the real id (a person diagnosing a runtime has to be able to name the session
 * to a follow-up command), and this is the form the summary lines use: long enough to tell two
 * sessions apart, short enough to read in a column.
 */
function sessionLabel(sessionId: string): string {
  const clean = sessionId.replace(/[^A-Za-z0-9_-]/g, "");
  if (clean.length <= 12) return clean;
  return `${clean.slice(0, 6)}…${clean.slice(-4)}`;
}

/** How many interrupted runs the status report carries: the newest ones, and no more. */
const INTERRUPTED_REPORT_LIMIT = 200;

/**
 * How long a lease stays believed after its last renewal - two renewal beats plus a margin.
 *
 * The web process renews a watched conversation's lease on its own beat. A release that arrives
 * while that clock is fresh means *another* web process is still watching this shared runtime, and
 * arming the idle timer on that is how a second server closes a conversation the first is streaming.
 */
const LEASE_QUIET_MS = 65_000;

/** A monotonic clock reading, for measuring the runtime's own work. */
export function monotonicMs(): number {
  const [seconds, nanos] = hrtime();
  return seconds * 1000 + nanos / 1e6;
}
