// The Pi SDK runtime process.
//
// This is the process that owns every `AgentSession`, every running tool call, every MCP child
// and the session event stream. It is a plain Node process (started by `runtime/start.mjs`,
// supervised by the launchers) and it never imports Next.js: Next is a client of it, and Next
// starting, restarting, hot-reloading, crashing or being killed changes nothing here.
//
// What it does, in order:
//
//   1. Refuse to duplicate. If an endpoint record for this project answers, this process exits
//      (code 3) and says so; the supervisor adopts the runtime that is already running. Stale
//      records, dead pids and orphaned sockets are cleaned first, and only when the process that
//      wrote them is gone.
//   2. Boot the manager (`runtime/host.ts`): the state record from the previous boot is read
//      before anything runs, so a runtime that died with runs in it is reported as interrupted
//      and never resumed silently.
//   3. Bind the listener (a Unix socket, 0600; a loopback port with a token where a socket path
//      cannot fit) and write the endpoint record, atomically, mode 0600.
//   4. Say it is ready, on one line, with its pid and runtimeId: the supervisor starts Next only
//      after this line and a `/health` answer.
//   5. Serve, heartbeat, and stop only when it is asked to.
//
// A web-client disconnect is not a shutdown: there is no path from a closed socket to a stopped
// session here. The only ways this process ends are a signal, the `runtime.shutdown` method, and
// a crash - and a crash leaves the state record un-closed, which is the evidence the next boot
// reports.

import { appendFileSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { RUNTIME_PROTOCOL_VERSION, type RuntimeEndpointRecord } from "../lib/runtime-protocol.ts";
import {
  cleanStaleSocket,
  endpointPathFor,
  generateRuntimeId,
  generateRuntimeToken,
  readRuntimeEndpoint,
  removeRuntimeEndpointForRecord,
  removeStaleRuntimeEndpoint,
  runtimeInstanceKey,
  runtimePaths,
  socketOccupantReason,
  socketPathFor,
  staleRuntimeEndpointReason,
  writeRuntimeEndpoint,
} from "../lib/runtime-endpoint.ts";
import { startRuntimeServer, type RuntimeEndpointTarget } from "../lib/runtime-ipc.ts";
import {
  INSTALL_GUARD_CONFIRMATIONS,
  formatInstallStamp,
  readInstallStamp,
  startInstallGuard,
} from "../lib/runtime-install-stamp.mjs";
import { RuntimeHost, type RuntimeCallError } from "./host.ts";
import { installRuntimeCrashGuards } from "./crash-policy.ts";
import { startRuntimeSchedulerService, type RuntimeSchedulerService } from "../lib/scheduled-tasks/service-runtime.ts";
import { startRemoteGateway } from "./gateway.ts";

const require = createRequire(import.meta.url);
const { version: APP_VERSION } = require("../package.json") as { version: string };

/** Another runtime for this project is already answering: the supervisor adopts it. */
export const EXIT_ALREADY_RUNNING = 3;

const HEARTBEAT_INTERVAL_MS = 20_000;

function log(line: string): void {
  // The prefix names the process, so a supervisor's log (web and runtime interleaved) can be
  // read: `[runtime] …` was not written by Next, and `[web] …` was not written by the runtime.
  console.log(`[runtime] ${line}`);
  appendToRuntimeLog(line);
}

const LOG_MAX_BYTES = 2 * 1024 * 1024;
const LOG_KEEP_BYTES = 1024 * 1024;

/**
 * The runtime's own log file.
 *
 * A detached runtime has no terminal: the supervisor starts it with the log as its channel, and
 * "why did my agent die" must be answerable from a file. The path is the supervisor's choice
 * (`PI_RUNTIME_LOG`); a runtime started in a terminal keeps everything on stdout.
 */
function appendToRuntimeLog(line: string): void {
  const logPath = process.env.PI_RUNTIME_LOG;
  if (!logPath) return;
  try {
    appendFileSync(logPath, `${new Date().toISOString()} [runtime] ${line}\n`, "utf8");
    rotateRuntimeLog(logPath);
  } catch {
    // A log that cannot be written never justifies stopping the session layer.
  }
}

/** Keep the runtime log bounded: the last 1 MB of it, rewritten in place. */
function rotateRuntimeLog(logPath: string): void {
  let size = 0;
  try {
    size = statSync(logPath).size;
  } catch {
    return;
  }
  if (size <= LOG_MAX_BYTES) return;
  try {
    const tail = readFileSync(logPath, "utf8").slice(-LOG_KEEP_BYTES);
    writeFileSync(logPath, `… rotated …\n${tail}`, "utf8");
  } catch {
    // leave an oversized log alone rather than lose it
  }
}

function readAppVersion(): string {
  return APP_VERSION;
}

/** `--session` is the debug form: one named session id, so a test can pin one runtime's logs. */

/**
 * The guard's clock, overridable for a test.
 *
 * Five seconds and two sightings is right for a machine that is being used: it is longer than the
 * window in which an install has legitimately removed the receipt, and short enough that the app
 * learns about a real tree change in seconds. The guard only ever *reports*, so a slow clock is a
 * late notice and never a survival risk. A test that has to watch a report happen in real time sets
 * the pair by env - the same reason `--session` exists.
 */
function guardSettings(): { intervalMs?: number; confirmations?: number; transientMs?: number } {
  const settings: { intervalMs?: number; confirmations?: number; transientMs?: number } = {};
  const interval = Number(process.env.PI_RUNTIME_INSTALL_GUARD_MS);
  const confirmations = Number(process.env.PI_RUNTIME_INSTALL_GUARD_CONFIRMATIONS);
  const transientMs = Number(process.env.PI_RUNTIME_INSTALL_GUARD_TRANSIENT_MS);
  if (Number.isFinite(interval) && interval >= 50) settings.intervalMs = interval;
  if (Number.isInteger(confirmations) && confirmations >= 1) settings.confirmations = confirmations;
  if (Number.isFinite(transientMs) && transientMs >= 0) settings.transientMs = transientMs;
  return settings;
}

export async function main(): Promise<void> {
  const cwd = realpathSync(process.env.PI_RUNTIME_CWD ?? process.cwd());
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? "";
  const key = runtimeInstanceKey(cwd);
  const { stateDir } = runtimePaths();
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const runtimeId = generateRuntimeId();
  const startedAt = Date.now();
  const appVersion = readAppVersion();
  // Read before the SDK is touched: this is the tree the process is about to load its code from,
  // and the guard's whole job is to notice when it stops being that tree. An `npm ci` in this
  // checkout deletes it; a live Node process holds no fd on a module it already compiled, so the
  // only sign is a lazy `import()` of a path that is gone - which is why this is checked on a clock
  // and reported on `/health`, not discovered by a failing session.
  const installStamp = readInstallStamp(cwd);

  const existing = readRuntimeEndpoint(key);
  if (existing) {
    const reason = staleRuntimeEndpointReason(existing);
    if (reason === null) {
      log(`a runtime for ${cwd} is already running (pid ${existing.pid}, ${existing.transport}); this process is not needed.`);
      process.exit(EXIT_ALREADY_RUNNING);
    }
    log(`the endpoint record is stale (${reason}); removing it${existing.transport === "unix" ? " and its socket" : ""}.`);
    removeStaleRuntimeEndpoint(key, existing);
    await cleanStaleSocket(existing.socketPath ?? null);
  }

  const token = generateRuntimeToken();
  const socketPath = socketPathFor(key);
  const transport = socketPath ? "unix" : "tcp";
  const requestedPort = Number(process.env.PI_RUNTIME_PORT);
  if (transport === "unix") {
    // Never steal a socket. A live listener is a working runtime with clients connected to that
    // inode: unlinking it strands them (every call they make is then answered by a process whose
    // token they do not have) and leaves this process serving a record nobody can reach. The socket
    // name carries this state dir's tag, so reaching here means the socket namespaces were forced
    // together (`PI_RUNTIME_SOCKET_DIR`) - say so instead of winning the fight.
    const occupant = await socketOccupantReason(socketPath);
    if (occupant) {
      log(`the socket ${socketPath} is taken: ${occupant}.`);
      log(`this runtime (state dir ${stateDir}) will not remove a live socket. Give this checkout its own PI_RUNTIME_SOCKET_DIR, or stop the other runtime from the checkout that owns it.`);
      process.exit(EXIT_ALREADY_RUNNING);
    }
    await cleanStaleSocket(socketPath);
  }
  // A fixed port is a deliberate choice (a test, a container); the default is an ephemeral port,
  // because nothing in the app is supposed to reach a runtime by number.
  const port = Number.isFinite(requestedPort) && requestedPort > 0 ? requestedPort : 0;

  const host = new RuntimeHost({
    runtimeId,
    cwd,
    agentDir,
    appVersion,
    startedAt,
    stateDir,
    key,
    installStamp,
    log,
  });
  host.boot();

  let closeGateway: (() => Promise<void>) | null = null;
  let resolveGatewayReady: () => void = () => undefined;
  const gatewayReady = new Promise<void>((resolveReady) => {
    resolveGatewayReady = resolveReady;
  });

  let server: Awaited<ReturnType<typeof startRuntimeServer>>;
  try {
    server = await startRuntimeServer({
    token,
    transport,
    socketPath: socketPath ?? undefined,
    host: "127.0.0.1",
    port,
    sequence: () => host.events.sequence,
    handlers: {
      log,
      async onHealth() {
        await gatewayReady;
        host.heartbeat();
        return host.health();
      },
      async onInfo() {
        return host.info();
      },
      async onRpc(request, context) {
        const params = (request.params ?? {}) as Record<string, unknown>;
        const value = await host.call(request.method, params, { key: request.key, signal: context.signal });
        host.heartbeat();
        return value;
      },
      async onShutdown() {
        // Answer first, stop second: the caller has to see that its request was heard.
        setTimeout(() => { void stop("runtime.shutdown request", 0); }, 0).unref?.();
        return { ok: true, runtimeId, pid: process.pid };
      },
      onStream(subscription) {
        return host.openStream(subscription);
      },
    },
    });
  } catch (error) {
    // The address is taken (or the socket directory is not writable). The reason goes in the log:
    // a process that booted the SDK, failed to listen and wrote no endpoint record is the
    // "not running" report that reads like a repo bug.
    const code = (error as { code?: string } | null)?.code;
    log(`the runtime cannot listen${transport === "unix" ? ` on ${socketPath}` : ` on port ${String(port)}`}: ${error instanceof Error ? error.message : String(error)}`
      + (code === "EADDRINUSE" ? " - a live listener owns that address, and this process will not take it over" : ""));
    await host.shutdown("the runtime could not listen").catch(() => undefined);
    process.exit(1);
  }

  const target: RuntimeEndpointTarget = server.target;  const record: RuntimeEndpointRecord = {
    version: 1,
    protocol: RUNTIME_PROTOCOL_VERSION,
    runtimeId,
    pid: process.pid,
    key,
    cwd,
    transport,
    // Both families of address are declared on every record, so a reader never has to know which
    // transport was chosen to parse the file. `socketPathFor` answers null for a too-long path and
    // the TCP branch answers null for a socket it does not have.
    socketPath: transport === "unix" ? target.socketPath ?? null : null,
    host: transport === "tcp" ? "127.0.0.1" : null,
    port: transport === "tcp" ? target.port : null,
    token,
    startedAt,
    heartbeatAt: Date.now(),
    appVersion,
    nodeVersion: process.version,
    logPath: process.env.PI_RUNTIME_LOG ?? "",
    installStamp,
  };
  writeRuntimeEndpoint(record);
  process.env.PI_RUNTIME_ENDPOINT_FILE = endpointPathFor(key);

  // The unix transport refuses to bind over a live listener; a tcp runtime on port 0 has no such
  // guard. Two start-ups racing on the fallback bind *both* succeed - the kernel hands each a free
  // port - and the last rename wins the shared record, leaving the other process fully booted with
  // no address any client can find: an unaddressed orphan holding sessions. Name-check the record
  // right after publishing it: the process the record does not name retires, and the runtime that
  // owns the address keeps the sessions.
  const published = readRuntimeEndpoint(key);
  if (published && published.runtimeId !== runtimeId) {
    log(`the endpoint record names ${published.runtimeId}, not this process (${runtimeId}): another runtime won the address during the bind. Retiring without touching the sessions.`);
    await server.close().catch(() => undefined);
    await host.shutdown("the endpoint record was taken by another runtime").catch(() => undefined);
    process.exit(0);
  }

  // The schedule runs here. This process owns the session registry a run needs, and it outlives
  // every web restart, so a cron task and a Send Later prompt fire at their moment with the Next
  // server closed - which is the whole reason the clock moved out of `instrumentation-node.ts`.
  //
  // Started here, after the endpoint record is published and name-checked: a runtime that retires
  // because another process owns the address must never have taken the scheduler lease, and a tick
  // that ran before this process was addressable would have fired tasks from a process about to
  // exit. The lease (`~/.pi/agent/scheduled-tasks/scheduler.lock`) is what makes it safe for a web
  // process to be ticking as a fallback: exactly one of them owns a slot.
  let scheduler: RuntimeSchedulerService | null = null;
  try {
    scheduler = startRuntimeSchedulerService({
      ...(agentDir ? { agentDir } : {}),
      publish: (event) => host.publishScheduledTaskEvent(event),
      log,
    });
  } catch (error) {
    // A scheduler that cannot start is a report, not an outage: the sessions this process serves
    // keep working, and the web process's fallback takes the lease on its next tick.
    log(`the scheduled-task scheduler could not start: ${error instanceof Error ? error.message : String(error)}`);
  }
  host.setScheduler(scheduler);

  // Bind the gateway before reporting runtime readiness. The launchers allocate Next's port
  // immediately after ensureRuntime resolves, so health must not answer until 30141 is claimed.
  try {
    if (process.env.PI_WEB_DISABLE_GATEWAY !== "1") {
      const gateway = await startRemoteGateway({ cwd, runtimeStatus: () => host.health(), log });
      closeGateway = gateway.close;
    }
  } catch (error) {
    log("remote gateway could not start: " + (error instanceof Error ? error.message : String(error)));
  } finally {
    resolveGatewayReady();
  }

  const heartbeat = setInterval(() => {
    host.heartbeat();
    host.refreshState();
    try {
      // Same name-check per beat, and it runs **before** the write. The beat writes the record with
      // this process's address, so a process that wrote first and checked second had already made
      // itself the record's owner - and the retire path it then took removes "the record the record
      // names", which is now its own: the loser unlinked the **winner's** endpoint file and the
      // winner's live socket path. One healthy runtime, unaddressable, with clients reading "no
      // endpoint record" until the winner's next beat re-published it. Look, then write.
      const owner = readRuntimeEndpoint(key);
      if (owner && owner.runtimeId !== runtimeId && !stopping) {
        log(`the endpoint record now names ${owner.runtimeId}, not this process: retiring this orphan.`);
        // `endpoint: "keep"`: this process does not own the address, so it must not remove what it
        // does not own. The winner's record and socket stay exactly where they are.
        void stop("the endpoint record was taken by another runtime", 0, "keep");
        return;
      }
      writeRuntimeEndpoint({ ...record, heartbeatAt: Date.now() });
    } catch (error) {
      log(`the endpoint record could not be refreshed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();

  // The one line the supervisor waits for, and the one line that proves a web restart did not
  // move this process: it names the pid, the id, the transport, and the sequence it is starting at.
  log(
    `Ready pid=${process.pid} runtimeId=${runtimeId} protocol=${RUNTIME_PROTOCOL_VERSION} `
    + `transport=${transport}${transport === "unix" ? ` socket=${target.socketPath}` : ` port=${target.port}`} `
    + `sessions=${host.health().sessions} scheduler=${scheduler ? "on" : "off"} seq=${host.events.sequence}`,
  );

  let stopping = false;
  let releaseInstallGuard: () => void = () => undefined;
  const stop = async (reason: string, code: number, endpoint: "own" | "keep" = "own"): Promise<void> => {
    if (stopping) return;
    stopping = true;
    clearInterval(heartbeat);
    releaseInstallGuard();
    const deadline = setTimeout(() => {
      log(`the graceful stop (${reason}) passed its deadline; exiting.`);
      process.exit(code);
    }, 20_000);
    deadline.unref?.();
    try {
      await closeGateway?.();
    } catch (error) {
      log("gateway shutdown reported: " + (error instanceof Error ? error.message : String(error)));
    }
    try {
      await host.shutdown(reason);
    } catch (error) {
      log(`shutdown reported: ${error instanceof Error ? error.message : String(error)}`);
    }
    // "keep" is the retiring-orphan path: this process lost the address, so the record and the
    // socket belong to the runtime that won it. Removing them is the outage, not the cleanup.
    if (endpoint === "own") removeRuntimeEndpointForRecord(key, record);
    await server.close();
    clearTimeout(deadline);
    log(`stopped (${reason}).`);
    process.exit(code);
  };

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      log(`received ${signal}.`);
      void stop(`signal ${signal}`, 0);
    });
  }
  // The `/shutdown` method and the `runtime.shutdown` RPC both end the process through here, so
  // there is one stop path: record what is running, shut the sessions down, close the listener.
  host.onRequestStop(() => { void stop("runtime.shutdown request", 0); });

  // The install guard: one `stat` of npm's install receipt on a clock, plus its bytes. It **never
  // ends this process.** The runtime is the user's daemon: it outlives a `next dev` restart, a
  // Ctrl-C and every `npm ci` the user runs, and only a user stop ends it (`npm run dev:stop`,
  // `runtime.shutdown`, `SIGINT`/`SIGTERM`, all of them through the one stop path below).
  //
  // What the guard does with a change:
  //   - identical rewrite (npm moved the inode, the bytes are the same) - re-baseline the stamp, log
  //     it once, stay silent to the UI: the installed set did not change, so this runtime is current.
  //   - a real change - mark the host, so `/health` and `/status` say `degraded` and name the tree,
  //     and keep serving. The reads and the writes this process can do from the tree it booted from
  //     keep working, which is exactly why a page mid-conversation must not lose its runtime here.
  //   - a receipt that stays gone past the install's own window - the same kind of notice, phrased as
  //     "no install tree here", and still no stop.
  //
  // The old behaviour - retire on the second sighting - is what the user's `npm ci` habit exposed:
  // it killed a daemon that was serving six agents over a rewrite that changed nothing, and it made
  // "keep the runtime" (`--keep-runtime`) a flag that could not work.
  const guard = guardSettings();
  releaseInstallGuard = startInstallGuard({
    cwd,
    stamp: installStamp,
    ...guard,
    onAdopt: (found) => {
      log(`install tree rewritten with identical content: staying. ${formatInstallStamp(found.from)} → ${formatInstallStamp(found.to)}.`);
    },
    onDrift: (found, strikes) => {
      host.setInstallDrift(found.reason);
      log(`install drift confirmed ${String(strikes)} of ${String(guard.confirmations ?? INSTALL_GUARD_CONFIRMATIONS)} times: ${found.reason} `
        + `(booted from ${formatInstallStamp(found.from)}; on disk ${formatInstallStamp(found.to)}).`);
    },
  });
  log(`install fingerprint: ${formatInstallStamp(installStamp)}.`);

  // The crash policy, in one place: `runtime/crash-policy.ts`.
  //
  // A peer hanging up is not a crash. The measured outage was one reset TCP connection - a browser
  // tab, a phone on the tailnet, Next's dev-server websocket - whose `error` event landed on a
  // socket nobody owned: `FATAL Error: read ECONNRESET at TCP.onStreamRead`, exit 1, every session
  // in this process ended, and the parent-death watch stopped the Next.js server started with it.
  // A connection-level fault is now news (logged, counted, rate-limited) and the daemon keeps
  // serving; a real bug in this process stays fatal exactly as it was, with the same crash report.
  installRuntimeCrashGuards({
    log,
    writeCrashReport: (error: unknown) => {
      const stack = error instanceof Error ? (error.stack ?? error.message) : String(error);
      writeFileSync(`${stateDir}/crash-${runtimeId}.log`, `${new Date().toISOString()} uncaughtException\n${stack}\n`, { mode: 0o600 });
    },
  });
  process.on("exit", () => {
    // A kill that skipped the signal handlers still leaves the socket behind; removing it is a
    // best effort, and a stale record is cleaned by the next start.
    try {
      removeRuntimeEndpointForRecord(key, record);
    } catch {
      // The next start cleans it.
    }
  });
}

/** The message a launcher prints when the runtime refused to start because one is running. */
export function alreadyRunningMessage(): string {
  return "a Pi SDK runtime is already running for this project";
}

// The entry. `node runtime/main.ts` runs this file directly, and `runtime/start.mjs` imports it
// and calls `main()` after registering the resolver. Both paths have to start the process: a
// runtime that loads its own definition and runs nothing exits cleanly in half a second, leaves no
// endpoint record, and the web process reports "not running" for a process that never did anything.
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main();
}

export type { RuntimeCallError };
