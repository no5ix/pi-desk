/**
 * A tiny always-on gateway owned by the Pi runtime, not Next.js.
 *
 * Tailscale Serve points at this process. The UI server is started on first authenticated
 * request and stopped after its last request/stream has been idle for a short grace period.
 * The Pi SDK runtime is a separate process and is never stopped here.
 */

import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import { join, resolve } from "node:path";

import { isLocalRequest, isRemoteAccessRequestAuthorized, readRemoteAccessConfig } from "../lib/remote-access.ts";
import { DEFAULT_SERVE_PORT, ensureTailscaleServe, tailscaleServeDisabled } from "../lib/tailscale-serve.ts";

const GATEWAY_PORT = DEFAULT_SERVE_PORT;
const DEFAULT_NEXT_PORT = 30142;
const DEFAULT_IDLE_TIMEOUT_MS = 3 * 60_000;
const START_TIMEOUT_MS = 45_000;

export interface RemoteGatewayOptions {
  cwd: string;
  runtimeStatus: () => unknown;
  log?: (message: string) => void;
}

function idleTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.PI_WEB_GATEWAY_IDLE_TIMEOUT_MS);
  return Number.isFinite(value) && value >= 0 && value <= 2_147_483_647
    ? Math.floor(value)
    : DEFAULT_IDLE_TIMEOUT_MS;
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
}): NextLauncherSpawn {
  return {
    file: process.execPath,
    args: [options.launcher, "--port", String(options.nextPort)],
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

export async function startRemoteGateway(options: RemoteGatewayOptions): Promise<{ close: () => Promise<void> }> {
  const log = options.log ?? ((message: string) => console.log("[gateway] " + message));
  const nextPort = Number(process.env.PI_WEB_GATEWAY_NEXT_PORT) || DEFAULT_NEXT_PORT;
  const timeoutMs = idleTimeoutMs();
  const packageRoot = resolve(options.cwd);
  const nextMode = process.env.PI_WEB_GATEWAY_NEXT_MODE === "start" ? "start" : "dev";
  const launcher = join(packageRoot, "scripts", nextMode === "start" ? "start-server.mjs" : "dev-server.mjs");

  let nextChild: ChildProcess | null = null;
  let nextOwned = false;
  let starting: Promise<void> | null = null;
  let stoppingNext: Promise<void> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let activeRequests = 0;
  let closed = false;
  const sockets = new Set<Socket>();

  const clearIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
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
    log("stopped the Next.js server; Pi runtime remains running");
    return true;
  };

  const scheduleIdleStop = () => {
    if (closed || !nextOwned || activeRequests > 0 || timeoutMs === 0) return;
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (activeRequests === 0) void stopNext();
    }, timeoutMs);
    idleTimer.unref?.();
  };

  const ensureNext = async () => {
    if (closed) throw new Error("gateway is shutting down");
    clearIdleTimer();
    if (stoppingNext) await stoppingNext;
    if (await portOpen(nextPort)) return;
    if (starting) return starting;
    starting = (async () => {
      const plan = nextLauncherSpawn({ cwd: packageRoot, nextPort, launcher, env: process.env });
      const child = spawn(plan.file, plan.args, plan.options);
      nextChild = child;
      nextOwned = true;
      // The piped stdin is the launcher's parent-death signal: nothing writes to it,
      // and once the child is gone the parent side must not keep the pipe's write end.
      child.stdin?.on("error", () => {});
      child.once("exit", (code, signal) => {
        child.stdin?.destroy();
        if (nextChild === child) {
          nextChild = null;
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
    clearIdleTimer();
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      activeRequests = Math.max(0, activeRequests - 1);
      scheduleIdleStop();
    };
  };

  const sendError = (response: ServerResponse, status: number, message: string) => {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    response.end(JSON.stringify({ error: message }));
  };

  const server = createServer((request, response) => {
    if (!authorized(request)) {
      sendError(response, 403, "Remote access is not authorized");
      return;
    }
    if (request.method === "GET" && request.url?.split("?")[0] === "/__gateway/status") {
      void portOpen(nextPort).then((nextAvailable) => {
        if (response.destroyed) return;
        response.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        response.end(JSON.stringify({
          gateway: "running",
          runtime: options.runtimeStatus(),
          next: nextAvailable ? "running" : "stopped",
          nextPort,
          activeRequests,
          idleTimeoutMs: timeoutMs,
        }));
      });
      return;
    }

    if (request.method === "POST" && request.url?.split("?")[0] === "/__gateway/stop-next") {
      void (async () => {
        // This is an explicit stop request: terminate the owned Next.js process even when
        // requests or streams are active. Those connections will close with the child.
        const interruptedRequests = activeRequests;
        const stopped = await stopNext();
        if (!stopped && await portOpen(nextPort)) {
          sendError(response, 409, "Next.js is running but is not owned by this gateway; refusing to stop it");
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
        response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.statusMessage, upstreamResponse.headers);
        upstreamResponse.pipe(response);
        upstreamResponse.once("end", finish);
        upstreamResponse.once("error", finish);
      });
      upstream.once("error", (error) => {
        finish();
        sendError(response, 502, "Next.js proxy failed: " + error.message);
      });
      response.once("close", finish);
      request.pipe(upstream);
    }).catch((error: unknown) => {
      finish();
      sendError(response, 503, error instanceof Error ? error.message : String(error));
    });
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  server.on("upgrade", (request, clientSocket, clientHead) => {
    if (!authorized(request)) {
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
        const lines = ["HTTP/" + upstreamResponse.httpVersion + " " + String(upstreamResponse.statusCode)
          + " " + String(upstreamResponse.statusMessage ?? "Switching Protocols")];
        for (let index = 0; index < upstreamResponse.rawHeaders.length; index += 2) {
          lines.push(upstreamResponse.rawHeaders[index] + ": " + upstreamResponse.rawHeaders[index + 1]);
        }
        clientSocket.write(lines.join("\r\n") + "\r\n\r\n");
        if (upstreamHead.length) clientSocket.write(upstreamHead);
        if (clientHead.length) upstreamSocket.write(clientHead);
        clientSocket.pipe(upstreamSocket);
        upstreamSocket.pipe(clientSocket);
        const closeBoth = () => {
          clientSocket.destroy();
          upstreamSocket.destroy();
          finish();
        };
        clientSocket.once("close", closeBoth);
        upstreamSocket.once("close", closeBoth);
      });
      upstreamRequest.once("response", (upstreamResponse) => {
        clientSocket.write("HTTP/1.1 " + String(upstreamResponse.statusCode) + " " + String(upstreamResponse.statusMessage) + "\r\n");
        for (let index = 0; index < upstreamResponse.rawHeaders.length; index += 2) {
          clientSocket.write(upstreamResponse.rawHeaders[index] + ": " + upstreamResponse.rawHeaders[index + 1] + "\r\n");
        }
        clientSocket.write("\r\n");
        upstreamResponse.pipe(clientSocket);
        upstreamResponse.once("end", finish);
      });
      upstreamRequest.once("error", () => {
        finish();
        clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      });
      upstreamRequest.end();
    }).catch((error: unknown) => {
      finish();
      clientSocket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      log("could not start Next.js: " + (error instanceof Error ? error.message : String(error)));
    });
  });

  await new Promise<void>((resolveResult, reject) => {
    server.once("error", reject);
    server.listen(GATEWAY_PORT, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolveResult();
    });
  });
  log("listening on 127.0.0.1:" + String(GATEWAY_PORT) + "; Next.js starts on demand");
  if (process.platform === "darwin" && !tailscaleServeDisabled()) {
    void ensureTailscaleServe(GATEWAY_PORT).then((result) => {
      log("Tailscale Serve: " + result.state + (result.detail ? " (" + result.detail + ")" : ""));
    }).catch((error: unknown) => {
      log("Tailscale Serve setup failed: " + (error instanceof Error ? error.message : String(error)));
    });
  }

  return {
    close: async () => {
      if (closed) return;
      closed = true;
      clearIdleTimer();
      await stopNext();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolveResult) => server.close(() => resolveResult()));
    },
  };
}
