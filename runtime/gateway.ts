/**
 * A tiny always-on host-side gateway, separate from the Pi runtime and Next.js.
 *
 * Tailscale Serve points at this process. The UI server is started on first authorized
 * request and stopped after its last request/stream has been idle for a short grace period.
 * The Pi SDK runtime is a separate process and is never stopped here.
 *
 * This gateway proxies raw TCP as well as requests - a websocket upgrade leaves Node's HTTP server
 * and becomes this process's socket - so every socket it takes is guarded (`guardSocket`,
 * `pipeUpgradePair`). The process behind it owns every AgentSession: one client that hung up, left
 * unowned, was an uncaught `read ECONNRESET`, and the whole runtime died with it. See
 * `runtime/crash-policy.ts`.
 */

import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import { guardSocket } from "./socket-guard.ts";
import {
  DEFAULT_SERVER_ACTIVITY_TIMEOUT_MS,
  DEFAULT_SERVER_IDLE_TIMEOUT_MS,
  SERVER_RUN_DEFERRAL_MAX_MS,
  SERVER_RUN_DEFERRAL_MS,
  evaluateServerIdlePolicy,
} from "./server-idle-policy.mjs";
import { join, resolve } from "node:path";

import { isLocalRequest, isRemoteAccessRequestAuthorized, readRemoteAccessConfig } from "../lib/remote-access.ts";
import { DEFAULT_SERVE_PORT, ensureTailscaleServe, tailscaleServeDisabled } from "../lib/tailscale-serve.ts";

const GATEWAY_PORT = DEFAULT_SERVE_PORT;
const DEFAULT_NEXT_PORT = 30142;
const DEFAULT_IDLE_TIMEOUT_MS = DEFAULT_SERVER_IDLE_TIMEOUT_MS;
/**
 * The ceiling on how long a gateway-owned Next.js stays up when the page behind the proxy is open
 * and silent. `DEFAULT_IDLE_TIMEOUT_MS` only elapses while **no request is in flight**, and the app
 * keeps its event streams open for the whole life of a page: an app-events stream, an agent stream,
 * a file-watch stream and a running-tasks stream are four requests that never finish, so an open tab
 * that nobody is using is counted as activity forever (measured on a live gateway: `activeRequests: 4`
 * and its Next.js 35 minutes past the three-minute grace, with the browser on six idle connections).
 * This second clock is keyed on **requests** - a page that is used starts and completes them; a page
 * that is only open does not - so the on-demand server really does go back to sleep.
 */
const DEFAULT_ACTIVITY_TIMEOUT_MS = DEFAULT_SERVER_ACTIVITY_TIMEOUT_MS;
/** The beat the idle rule re-evaluates on, so no single request's accounting can wedge Next awake. */
const IDLE_TICK_MS = 5_000;
/** Run-deferral bounds shared with the LAN supervisor policy. */
const RUN_DEFERRAL_MS = SERVER_RUN_DEFERRAL_MS;
const RUN_DEFERRAL_MAX_MS = SERVER_RUN_DEFERRAL_MAX_MS;
const START_TIMEOUT_MS = 45_000;

export interface RemoteGatewayOptions {
  cwd: string;
  runtimeStatus: () => unknown;
  log?: (message: string, level?: "DEBUG" | "INFO" | "WARN" | "ERROR") => void;
  /**
   * The TCP address to bind. Defaults to 127.0.0.1:30141, the port Tailscale Serve points at.
   * A test (or a second listener) binds an ephemeral port and reads the bound one back.
   */
  port?: number;
  host?: string;
  authorize?: (request: IncomingMessage) => boolean;
  onNextChild?: (child: ChildProcess | null) => void;
  nextPort?: number;
  /** Additional Next.js CLI flags, with port/host flags filtered by the caller. */
  nextArgs?: string[];
}

/**
 * The gateway's listen port. `PI_WEB_GATEWAY_PORT` moves it off 30141 for a test on an ephemeral
 * port; in normal use it stays 30141, because that is the port the tailnet name is configured to
 * forward and the port a concurrent checkout's Next.js walks away from.
 */
export function gatewayPort(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.PI_WEB_GATEWAY_PORT);
  return Number.isInteger(value) && value > 0 && value <= 65_535 ? value : GATEWAY_PORT;
}


/**
 * Bridge an upgraded connection between a client and the upstream it is proxied to.
 *
 * The pair is one tunnel: both sockets get owners, the first reset (either side) tears **both**
 * down, and `onDone` runs exactly once so the gateway's idle clock sees the request as finished.
 * `pipe()` forwards a source's `error` to its destination - destroying it and emitting `error` there
 * - which is why both sockets must carry a handler *before* the pipes are wired, not after.
 */
export function pipeUpgradePair(
  clientSocket: Socket,
  upstreamSocket: Socket,
  clientHead: Buffer,
  options: { onDone: () => void; log?: (message: string, level?: "DEBUG" | "INFO" | "WARN" | "ERROR") => void },
): void {
  const log = options.log ?? (() => undefined);
  guardSocket(clientSocket, "client (websocket)", log);
  guardSocket(upstreamSocket, "Next.js (websocket)", log);
  let done = false;
  const tear = () => {
    if (done) return;
    done = true;
    clientSocket.destroy();
    upstreamSocket.destroy();
    options.onDone();
  };
  clientSocket.once("close", tear);
  upstreamSocket.once("close", tear);
  if (clientHead.length) {
    try {
      upstreamSocket.write(clientHead);
    } catch {
      // The peer is already gone; the `close` handlers finish the tunnel.
      tear();
      return;
    }
  }
  clientSocket.pipe(upstreamSocket);
  upstreamSocket.pipe(clientSocket);
}

/** The `101 Switching Protocols` answer, relayed verbatim; a client that left mid-handshake is not an error. */
function relayUpgradeResponse(clientSocket: Socket, upstreamResponse: IncomingMessage, upstreamHead: Buffer): boolean {
  const lines = [
    "HTTP/" + upstreamResponse.httpVersion + " " + String(upstreamResponse.statusCode)
      + " " + String(upstreamResponse.statusMessage ?? "Switching Protocols"),
  ];
  for (let index = 0; index < upstreamResponse.rawHeaders.length; index += 2) {
    lines.push(upstreamResponse.rawHeaders[index] + ": " + upstreamResponse.rawHeaders[index + 1]);
  }
  try {
    clientSocket.write(lines.join("\r\n") + "\r\n\r\n");
    if (upstreamHead.length) clientSocket.write(upstreamHead);
    return true;
  } catch {
    return false;
  }
}

/** The answer to a client that is already gone. */
function answerClientGone(socket: { destroy: () => void }): void {
  try {
    socket.destroy();
  } catch {
    // It is already destroyed.
  }
}

function idleTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.PI_WEB_SERVER_IDLE_TIMEOUT_MS ?? env.PI_WEB_GATEWAY_IDLE_TIMEOUT_MS);
  return Number.isFinite(value) && value >= 0 && value <= 2_147_483_647
    ? Math.floor(value)
    : DEFAULT_IDLE_TIMEOUT_MS;
}

/** `PI_WEB_SERVER_ACTIVITY_TIMEOUT_MS` (legacy alias: `PI_WEB_GATEWAY_ACTIVITY_TIMEOUT_MS`). */
function activityTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.PI_WEB_SERVER_ACTIVITY_TIMEOUT_MS ?? env.PI_WEB_GATEWAY_ACTIVITY_TIMEOUT_MS);
  return Number.isFinite(value) && value >= 0 && value <= 2_147_483_647
    ? Math.floor(value)
    : DEFAULT_ACTIVITY_TIMEOUT_MS;
}

function toWebRequest(request: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (typeof value === "string") headers.set(name, value);
    else if (Array.isArray(value)) for (const item of value) headers.append(name, item);
  }
  const host = request.headers.host ?? "127.0.0.1";
  return new Request("http://" + host + (request.url ?? "/"), { headers });
}

function isLoopbackPeer(request: IncomingMessage): boolean {
  const peer = request.socket.remoteAddress ?? "";
  return peer === "127.0.0.1" || peer === "::1" || peer.startsWith("::ffff:127.");
}

function gatewayControlAuthorized(request: IncomingMessage): boolean {
  if (!isLoopbackPeer(request) || !isLocalRequest(toWebRequest(request))) return false;
  const expectedToken = process.env.PI_WEB_GATEWAY_SHUTDOWN_TOKEN;
  const suppliedToken = request.headers["x-pi-gateway-shutdown-token"];
  if (!expectedToken || typeof suppliedToken !== "string") return false;
  const expected = Buffer.from(expectedToken);
  const supplied = Buffer.from(suppliedToken);
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

function authorized(request: IncomingMessage): boolean {
  try {
    const webRequest = toWebRequest(request);
    if (isLocalRequest(webRequest)) return true;
    const config = readRemoteAccessConfig();
    return Boolean(config && isRemoteAccessRequestAuthorized(webRequest, config));
  } catch {
    return false;
  }
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolveResult) => {
    const socket = connect({ host: "127.0.0.1", port });
    const finish = (open: boolean) => {
      socket.destroy();
      resolveResult(open);
    };
    socket.setTimeout(500);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("timeout", () => finish(false));
  });
}

async function waitForPort(port: number, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error("Next.js launcher exited before the server became ready");
    }
    if (await portOpen(port)) return;
    await new Promise((resolveResult) => setTimeout(resolveResult, 200));
  }
  throw new Error("Next.js did not become ready within " + String(START_TIMEOUT_MS) + " ms");
}

export interface NextLauncherSpawn {
  file: string;
  args: string[];
  options: SpawnOptions;
}

/**
 * The spawn shape of a gateway-owned launcher, as data so the contract is testable.
 *
 * The launcher's stdin is a pipe this process holds open and never writes to, and
 * the env marks the child as gateway-owned. The pipe's write end closes when this
 * process dies - including the heap-exhaustion aborts and SIGKILLs that skip every
 * shutdown handler - and the launcher watches that EOF and stops the Next.js server
 * it was started with (bin/parent-death-watch.js). Without it, a runtime that dies
 * abnormally leaves its detached `next dev` holding the port and the heap forever.
 */
export function nextLauncherSpawn(options: {
  cwd: string;
  nextPort: number;
  launcher: string;
  env: NodeJS.ProcessEnv;
  nextArgs?: string[];
}): NextLauncherSpawn {
  return {
    file: process.execPath,
    args: [options.launcher, ...(options.nextArgs ?? []), "--port", String(options.nextPort)],
    options: {
      cwd: options.cwd,
      env: {
        ...options.env,
        PI_WEB_DISABLE_TAILSCALE_SERVE: "1",
        // The key bin/parent-death-watch.js arms on; pinned by lib/parent-death-watch.test.mjs.
        PI_WEB_GATEWAY_OWNED: "1",
      },
      stdio: ["pipe", "inherit", "inherit"],
      detached: process.platform !== "win32",
    },
  };
}

export async function startRemoteGateway(options: RemoteGatewayOptions): Promise<{ close: () => Promise<void>; port: number }> {
  const log = options.log ?? ((message: string) => console.log("[gateway] " + message));
  const nextPort = options.nextPort ?? (Number(process.env.PI_WEB_GATEWAY_NEXT_PORT) || DEFAULT_NEXT_PORT);
  const listenPort = options.port ?? gatewayPort();
  const listenHost = options.host ?? "127.0.0.1";
  const timeoutMs = idleTimeoutMs();
  const activityMs = activityTimeoutMs();
  const packageRoot = resolve(options.cwd);
  const nextMode = process.env.PI_WEB_GATEWAY_NEXT_MODE === "start" ? "start" : "dev";
  const launcher = join(packageRoot, "scripts", nextMode === "start" ? "start-server.mjs" : "dev-server.mjs");

  let nextChild: ChildProcess | null = null;
  let nextOwned = false;
  /** A Next.js the gateway found on its Next port and only proxies to: never this process's to stop. */
  let nextAttached = false;
  let attachedReported = false;
  let starting: Promise<void> | null = null;
  let stoppingNext: Promise<void> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTick: ReturnType<typeof setInterval> | null = null;
  /** The last moment a request started or completed - the thing the idle rule calls activity. */
  let lastActivityAt = Date.now();
  /** The deadline the armed idle timer points at, or `null` while nothing is armed. */
  let idleStopAt: number | null = null;
  /** The idle rule's own state, as the status endpoint reports it. */
  let idleState: "idle" | "active" | "armed" | "waiting-for-run" | "not-owned" | "disabled" = "idle";
  let runDeferredSince: number | null = null;
  let activeRequests = 0;
  /** The requests in flight, so stopping the server this process owns also closes their accounting. */
  const liveRequests = new Set<() => void>();
  let closed = false;
  let shutdownRequested = false;
  let shutdownStarted = false;
  const sockets = new Set<Socket>();

  const clearIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    idleStopAt = null;
  };

  const touchActivity = () => {
    lastActivityAt = Date.now();
    runDeferredSince = null;
  };

  /**
   * Whether the runtime is in the middle of an agent run.
   *
   * Stopping the web process never ends a run - every AgentSession lives in the runtime - but it
   * does cut the page's streams, and a reader watching a long run has done nothing wrong. So the
   * idle rule asks the runtime before it stops the server a page is talking to, and a health read
   * that throws counts as busy: an unreadable runtime is not a licence to stop its server.
   */
  const runtimeBusy = (): boolean => {
    try {
      const status = options.runtimeStatus() as { running?: unknown } | null;
      return typeof status?.running === "number" && status.running > 0;
    } catch {
      return true;
    }
  };

  const armIdleStop = (stopAt: number) => {
    // The deadline only moves when the activity it is measured from moves, so the beat re-arming
    // this on `IDLE_TICK_MS` is a no-op in the common case.
    if (idleTimer && idleStopAt !== null && Math.abs(idleStopAt - stopAt) < 1_000) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleStopAt = stopAt;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      idleStopAt = null;
      evaluateIdleStop();
    }, Math.max(0, stopAt - Date.now()));
    idleTimer.unref?.();
  };

  const stopNext = async (): Promise<boolean> => {
    clearIdleTimer();
    if (stoppingNext) {
      await stoppingNext;
      return true;
    }
    const child = nextChild;
    if (!child || !nextOwned) return false;
    nextChild = null;
    options.onNextChild?.(null);
    nextOwned = false;
    if (child.exitCode !== null || child.signalCode !== null) return false;
    const signalGroup = (signal: NodeJS.Signals) => {
      if (process.platform !== "win32" && child.pid) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // Fall back to the launcher pid when process-group signaling is unavailable.
        }
      }
      child.kill(signal);
    };
    stoppingNext = new Promise<void>((resolveResult) => {
      const timer = setTimeout(() => {
        signalGroup("SIGKILL");
        resolveResult();
      }, 10_000);
      timer.unref?.();
      child.once("exit", () => {
        clearTimeout(timer);
        resolveResult();
      });
      signalGroup("SIGTERM");
    }).finally(() => {
      stoppingNext = null;
    });
    await stoppingNext;
    // Every request proxied to the child that just died is over, whatever its socket thinks: release
    // the counts so the idle rule is never holding a stream with no server behind it.
    for (const finish of [...liveRequests]) finish();
    touchActivity();
    log("stopped the Next.js server; Pi runtime remains running");
    return true;
  };

  /**
   * Decide what the idle rule does right now, and arm the timer for the next moment it can act.
   *
   * Two clocks, one decision:
   *  - the grace (`PI_WEB_GATEWAY_IDLE_TIMEOUT_MS`, three minutes): the classic rule - nothing in
   *    flight, so the server goes back to sleep;
   *  - the activity ceiling (`PI_WEB_GATEWAY_ACTIVITY_TIMEOUT_MS`, thirty minutes): a gateway-owned
   *    Next.js also stops when no request has *started or completed* for that long, open streams
   *    included. The grace alone never elapses on a page that is open and silent, because the app's
   *    event streams are requests that never finish; the ceiling is the rule that answers the
   *    report "I disconnected for five minutes and the Next.js server is still running".
   *
   * Two refusals: a Next.js this gateway did not start is never its to stop (AGENTS §7), and a run
   * in progress is waited out, bounded by `RUN_DEFERRAL_MAX_MS`.
   *
   * A hoisted declaration, not a `const`: `armIdleStop`'s timer fires this, and the beat calls it
   * from below - one function, no forward reference to resolve.
   */
  function evaluateIdleStop(): void {
    if (closed) return;
    const decision = evaluateServerIdlePolicy({
      now: Date.now(),
      owned: nextOwned,
      attached: nextAttached,
      activeRequests,
      lastActivityAt,
      idleTimeoutMs: timeoutMs,
      activityTimeoutMs: activityMs,
      runtimeBusy: runtimeBusy(),
      runDeferredSince,
      runDeferralMs: RUN_DEFERRAL_MS,
      runDeferralMaxMs: RUN_DEFERRAL_MAX_MS,
    });
    idleState = decision.state;
    runDeferredSince = decision.runDeferredSince;
    if (decision.action === "stop") {
      clearIdleTimer();
      void stopNext();
      return;
    }
    if (decision.deadline === null) {
      clearIdleTimer();
      return;
    }
    armIdleStop(decision.deadline);
  }

  const ensureNext = async () => {
    if (closed) throw new Error("gateway is shutting down");
    clearIdleTimer();
    if (stoppingNext) await stoppingNext;
    if (await portOpen(nextPort)) {
      // Somebody else's server: a terminal's `npm run dev`, or a listener left by an older gateway.
      // The idle rule cannot stop what it did not start, so say so once - the report the gateway
      // otherwise produces is a Next.js that never sleeps and a status line that says nothing.
      if (!nextOwned && !attachedReported) {
        attachedReported = true;
        nextAttached = true;
        log(`Next.js on 127.0.0.1:${String(nextPort)} is not this gateway's child: the idle grace does not stop it. `
          + "Stop it from the terminal that started it, or run this gateway's Next.js by stopping that server first.");
      }
      return;
    }
    if (starting) return starting;
    starting = (async () => {
      const plan = nextLauncherSpawn({ cwd: packageRoot, nextPort, launcher, env: process.env, nextArgs: options.nextArgs });
      const child = spawn(plan.file, plan.args, plan.options);
      nextChild = child;
      options.onNextChild?.(child);
      nextOwned = true;
      nextAttached = false;
      touchActivity();
      // The piped stdin is the launcher's parent-death signal: nothing writes to it,
      // and once the child is gone the parent side must not keep the pipe's write end.
      child.stdin?.on("error", () => {});
      child.once("exit", (code, signal) => {
        child.stdin?.destroy();
        if (nextChild === child) {
          nextChild = null;
          options.onNextChild?.(null);
          nextOwned = false;
        }
        log("Next.js exited (code=" + String(code) + ", signal=" + String(signal) + ")");
      });
      try {
        await waitForPort(nextPort, child);
        log("Next.js is ready on 127.0.0.1:" + String(nextPort));
      } catch (error) {
        child.stdin?.destroy();
        if (nextChild === child) nextChild = null;
        nextOwned = false;
        child.kill("SIGTERM");
        throw error;
      }
    })().finally(() => {
      starting = null;
    });
    return starting;
  };

  const beginRequest = () => {
    activeRequests += 1;
    touchActivity();
    clearIdleTimer();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      liveRequests.delete(finish);
      activeRequests = Math.max(0, activeRequests - 1);
      touchActivity();
      evaluateIdleStop();
    };
    liveRequests.add(finish);
    return finish;
  };

  const sendError = (response: ServerResponse, status: number, message: string, code?: string) => {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    response.end(JSON.stringify(code ? { error: message, code } : { error: message }));
  };

  let closeGateway: () => Promise<void> = async () => {};
  const server = createServer((request, response) => {
    if (shutdownRequested) {
      sendError(response, 503, "Gateway is shutting down");
      return;
    }
    if (!(options.authorize ? options.authorize(request) : authorized(request))) {
      sendError(response, 403, "Remote access is not authorized");
      return;
    }
    if (request.method === "GET" && request.url?.split("?")[0] === "/__gateway/status") {
      if (!gatewayControlAuthorized(request)) {
        sendError(response, 403, "Gateway status requires an authenticated local request");
        return;
      }
      void portOpen(nextPort).then((nextAvailable) => {
        if (response.destroyed) return;
        response.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        response.end(JSON.stringify({
          gateway: "running",
          cwd: packageRoot,
          runtime: options.runtimeStatus(),
          next: nextAvailable
            ? (nextOwned ? "running" : "running (not started by this gateway)")
            : "stopped",
          nextPort,
          nextOwned,
          activeRequests,
          idleTimeoutMs: timeoutMs,
          activityTimeoutMs: activityMs,
          idle: {
            state: idleState,
            idleMs: Math.max(0, Date.now() - lastActivityAt),
            stopInMs: idleStopAt === null ? null : Math.max(0, idleStopAt - Date.now()),
          },
        }));
      });
      return;
    }

    if (request.method === "POST" && request.url?.split("?")[0] === "/__gateway/shutdown") {
      // Host headers are client-controlled. Require the actual TCP peer to be loopback as well
      // as passing the app's local-request checks, so a LAN client cannot spoof Host: localhost.
      const peer = request.socket.remoteAddress ?? "";
      const loopbackPeer = peer === "127.0.0.1" || peer === "::1" || peer.startsWith("::ffff:127.");
      const expectedToken = process.env.PI_WEB_GATEWAY_SHUTDOWN_TOKEN;
      const suppliedToken = request.headers["x-pi-gateway-shutdown-token"];
      if (
        !loopbackPeer
        || !isLocalRequest(toWebRequest(request))
        || !expectedToken
        || typeof suppliedToken !== "string"
        || suppliedToken.length !== expectedToken.length
        || !timingSafeEqual(Buffer.from(suppliedToken), Buffer.from(expectedToken))
      ) {
        sendError(response, 403, "Gateway shutdown requires an authenticated local request");
        return;
      }
      shutdownRequested = true;
      let shutdownFallback: ReturnType<typeof setTimeout> | null = null;
      const beginShutdown = () => {
        if (shutdownStarted) return;
        shutdownStarted = true;
        if (shutdownFallback) clearTimeout(shutdownFallback);
        void closeGateway().catch((error) => log("gateway shutdown failed: " +
          (error instanceof Error ? error.message : String(error)), "ERROR"));
      };
      response.writeHead(202, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      // Prefer the socket closing after the acknowledgement is delivered. A bounded fallback
      // still shuts down if a local caller reuses a keep-alive connection or disconnects oddly.
      response.once("finish", () => {
        const socket = response.socket;
        if (!socket || socket.destroyed) {
          beginShutdown();
          return;
        }
        socket.once("close", beginShutdown);
        shutdownFallback = setTimeout(beginShutdown, 1_500);
        shutdownFallback.unref?.();
      });
      response.once("close", () => {
        if (!response.writableFinished) beginShutdown();
      });
      response.end(JSON.stringify({ stopping: true }));
      return;
    }

    if (request.method === "POST" && request.url?.split("?")[0] === "/__gateway/stop-next") {
      if (!gatewayControlAuthorized(request)) {
        sendError(response, 403, "Stopping Next.js requires an authenticated local request");
        return;
      }
      void (async () => {
        // This is an explicit stop request: terminate the owned Next.js process even when
        // requests or streams are active. Those connections will close with the child.
        const interruptedRequests = activeRequests;
        const stopped = await stopNext();
        if (!stopped && await portOpen(nextPort)) {
          // The code is the contract: ns-stop answers a launcher-started server through the
          // dev-server record (bin/runtime.mjs stopNextServerForCheckout), and a client that
          // string-matches this sentence breaks the moment the sentence is reworded.
          sendError(response, 409, "Next.js is running but is not owned by this gateway; refusing to stop it", "next_not_owned");
          return;
        }
        if (response.destroyed) return;
        response.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        response.end(JSON.stringify({
          stopped,
          interruptedRequests,
          next: "stopped",
          runtime: "running",
          gateway: "running",
        }));
      })().catch((error: unknown) => {
        sendError(response, 500, error instanceof Error ? error.message : String(error));
      });
      return;
    }

    const finish = beginRequest();
    void ensureNext().then(() => {
      const upstream = httpRequest({
        hostname: "127.0.0.1",
        port: nextPort,
        method: request.method,
        path: request.url ?? "/",
        headers: { ...request.headers, host: request.headers.host ?? "127.0.0.1:" + String(nextPort) },
      }, (upstreamResponse) => {
        if (response.headersSent || response.writableEnded) {
          // The client left while Next was answering; drain the upstream and finish the request.
          upstreamResponse.resume();
          finish();
          return;
        }
        try {
          response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.statusMessage, upstreamResponse.headers);
        } catch (error: unknown) {
          upstreamResponse.resume();
          finish();
          log("could not relay the response: " + (error instanceof Error ? error.message : String(error)));
          return;
        }
        upstreamResponse.pipe(response);
        upstreamResponse.once("end", finish);
        // A response that dies half-way (Next restarting, a stream cut) is a finished request with
        // a truncated body, not an exception: `pipe` forwards this error onto `response`, whose own
        // handler below closes the upstream and the idle clock.
        upstreamResponse.once("error", () => { upstreamResponse.destroy(); });
        // A body truncated by the upstream's death - the idle stop, a Next restart - is announced by
        // `close`, never by `end` or `error`: a socket closed with a FIN mid-chunk is a truncation,
        // not a fault. Release the request count and close the client's response with it, or the
        // gateway keeps answering a stream that has no server behind it, and the count it holds is a
        // request the idle rule can never see finish (measured: `activeRequests: 1` after a stop).
        // The browser's EventSource reconnects the moment it sees the end, and the next request
        // starts Next again.
        upstreamResponse.once("close", () => {
          finish();
          if (!response.writableEnded && !response.destroyed) response.destroy();
        });
      });
      upstream.once("error", (error) => {
        finish();
        sendError(response, 502, "Next.js proxy failed: " + error.message);
      });
      const abandonUpstream = () => {
        if (!upstream.destroyed) upstream.destroy();
      };
      // The client is a browser tab, and a tab closes mid-upload. Its request stream then errors -
      // an unowned `error` on a stream is fatal - and the upstream request must not be left holding
      // a Next.js socket for a body that will never arrive. `aborted` is the abridged-request event,
      // `error` the stream's own, `close` the client's last word.
      request.once("aborted", abandonUpstream);
      request.once("error", () => { abandonUpstream(); finish(); });
      response.once("close", () => { abandonUpstream(); finish(); });
      request.pipe(upstream);
    }).catch((error: unknown) => {
      finish();
      sendError(response, 503, error instanceof Error ? error.message : String(error));
    });
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    // Take ownership of the socket's `error` event now, while it is still a plain connection. Once
    // the server hands this same socket to the `upgrade` handler it stops answering socket errors,
    // and a client that resets a live websocket would then land on the process's uncaughtException
    // handler - which in this process means every AgentSession it owns dies with a browser tab.
    guardSocket(socket, "client", log);
    socket.once("close", () => sockets.delete(socket));
  });

  // A malformed request line, announced by Node in place of its own silent socket destroy. Logged,
  // refused, closed: a scanner's garbage is news for the log, never a crash.
  server.on("clientError", (error: NodeJS.ErrnoException, socket) => {
    const detail = error.code ? `${error.code} ${error.message}` : error.message;
    // A peer can reset its connection while Node is still parsing the request. That is a
    // disconnect, not evidence that it sent a malformed request; reserve refusal wording
    // for actual HTTP parser errors.
    if (error.code !== "ECONNRESET" && error.code !== "EPIPE") {
      // The accepted socket's guard already records transport resets. Logging the same parser
      // notification here produces a second line for one ordinary client disconnect.
      log(`refused a malformed request: ${detail}`);
    }
    answerClientGone(socket);
  });

  server.on("upgrade", (request, rawClientSocket, clientHead) => {
    // Node types the socket of an upgrade as a `stream.Duplex`; what it hands over is the accepted
    // connection's own `net.Socket`, detached from the server. The socket guards below speak to that
    // surface (`once("error")`, `destroy`), so this is the one cast, taken at the boundary.
    const clientSocket = rawClientSocket as Socket;
    // From this line the gateway owns this socket: Node's HTTP server has detached its own socket
    // handlers, so every `error` on it belongs to this process. Guard it before anything can await.
    guardSocket(clientSocket, "client (upgrade)", log);
    if (shutdownRequested) {
      clientSocket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }
    if (!(options.authorize ? options.authorize(request) : authorized(request))) {
      clientSocket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const finish = beginRequest();
    void ensureNext().then(() => {
      const upstreamRequest = httpRequest({
        hostname: "127.0.0.1",
        port: nextPort,
        method: request.method,
        path: request.url ?? "/",
        headers: { ...request.headers, host: request.headers.host ?? "127.0.0.1:" + String(nextPort) },
      });
      upstreamRequest.once("upgrade", (upstreamResponse, upstreamSocket, upstreamHead) => {
        if (!relayUpgradeResponse(clientSocket, upstreamResponse, upstreamHead)) {
          // The client is gone; close the tunnel's upstream side and report the request finished.
          upstreamSocket.destroy();
          finish();
          return;
        }
        pipeUpgradePair(clientSocket, upstreamSocket, clientHead, { onDone: finish, log });
      });
      upstreamRequest.once("response", (upstreamResponse) => {
        // Not an upgrade after all (Next refused the handshake): relay the answer and drain it.
        const head = ["HTTP/1.1 " + String(upstreamResponse.statusCode) + " " + String(upstreamResponse.statusMessage ?? "")];
        for (let index = 0; index < upstreamResponse.rawHeaders.length; index += 2) {
          head.push(upstreamResponse.rawHeaders[index] + ": " + upstreamResponse.rawHeaders[index + 1]);
        }
        try {
          clientSocket.write(head.join("\r\n") + "\r\n\r\n");
        } catch {
          upstreamResponse.resume();
          finish();
          return;
        }
        upstreamResponse.pipe(clientSocket);
        upstreamResponse.once("end", finish);
        upstreamResponse.once("error", () => { upstreamResponse.destroy(); finish(); });
        clientSocket.once("close", () => { upstreamResponse.destroy(); finish(); });
      });
      upstreamRequest.once("error", (error) => {
        finish();
        clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        log("websocket proxy failed: " + error.message);
      });
      upstreamRequest.end();
    }).catch((error: unknown) => {
      finish();
      clientSocket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      log("could not start Next.js: " + (error instanceof Error ? error.message : String(error)));
    });
  });

  closeGateway = async () => {
    if (closed) return;
    shutdownRequested = true;
    closed = true;
    if (idleTick) clearInterval(idleTick);
    idleTick = null;
    clearIdleTimer();
    try {
      await stopNext();
    } finally {
      // Even if the owned Next launcher fails to stop cleanly, the gateway must release its
      // listener and all client sockets. Its parent-death pipe remains the final child safeguard.
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolveResult) => server.close(() => resolveResult()));
    }
  };

  await new Promise<void>((resolveResult, reject) => {
    server.once("error", reject);
    server.listen(listenPort, listenHost, () => {
      server.removeListener("error", reject);
      resolveResult();
    });
  });
  // The beat the idle rule rides: the stop used to be armed only by the last request's completion,
  // so a stream whose `close` never landed (a phone that roamed, a sleeping tab) left the clock
  // unarmed and the server awake forever. Re-evaluating on a beat makes the rule self-healing.
  idleTick = setInterval(() => evaluateIdleStop(), IDLE_TICK_MS);
  idleTick.unref?.();
  const bound = server.address();
  const port = typeof bound === "object" && bound ? bound.port : listenPort;
  log("listening on " + listenHost + ":" + String(port) + "; Next.js starts on demand");
  // Only the default port is the tailnet's target: an ephemeral or moved port must never rewrite
  // the machine's `tailscale serve` config off the Pi the user actually opens.
  if (process.platform === "darwin" && port === GATEWAY_PORT && !tailscaleServeDisabled()) {
    void ensureTailscaleServe(GATEWAY_PORT).then((result) => {
      log("Tailscale Serve: " + result.state + (result.detail ? " (" + result.detail + ")" : ""));
    }).catch((error: unknown) => {
      log("Tailscale Serve setup failed: " + (error instanceof Error ? error.message : String(error)));
    });
  }

  return {
    port,
    close: closeGateway,
  };
}
