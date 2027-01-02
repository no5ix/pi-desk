// `npm run dev:lan` / `npm run start:lan`: next on 0.0.0.0, with PI_WEB_HOSTNAME set so the
// server knows it is exposed (it switches off what must stay on this computer, such as a
// chat reading the user's files). Setting it from a script keeps it working on Windows.
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ensureRuntime, stopOwnedHostGateway, runtimeLaunchLine, openNextServerLog, LOG_MAX_BYTES, LOG_KEEP_BYTES, trackDevServerChild, armDevServerRecordCleanup } from "../bin/runtime.mjs";
import { applyTailscaleDevHostname } from "../bin/tailscale-dev-origin.mjs";

const require = createRequire(import.meta.url);
const { checkNetworkExposure } = require("../bin/network-exposure-warning.js");
const { keepAliveArgs } = require("../bin/keep-alive.js");
const { readPortArgument, stripPortArguments, resolveServerPort, applyDevDistDir } = require("../bin/worktree-port.js");
const { resolveNextBin } = require("../bin/next-launch.js");
const { wireChildProcessLifecycle, spawnOwnedChildProcess } = require("../bin/process-lifecycle.js");
const { getNextNodeArgs } = require("../bin/pi-web-node-args.js");
const { applyDevEnvDefaults, applyServerMemoryEnv } = require("../bin/server-flags.js");
const { planNextServerStdio, createNextLogWriter, attachNextLogTee, serverLogLaunchLine } = require("../bin/server-log.js");

const HOSTNAME = "0.0.0.0";
const mode = process.argv[2];
if (mode !== "dev" && mode !== "start") {
  console.error("Usage: node scripts/lan-server.mjs <dev|start> [-p <port>]");
  process.exit(1);
}

const exposure = checkNetworkExposure(HOSTNAME);
if (exposure) console.warn(exposure.message);
if (exposure?.fatal) process.exit(1);

function fail(message) {
  console.error(`[pi-web] ${message}`);
  process.exit(1);
}

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptArgs = process.argv.slice(3);
const nextArgsFromCli = scriptArgs.filter((arg) => arg !== "--no-runtime");
const requestedPort = readPortArgument(scriptArgs, process.env);
const configuredPort = (value, fallback) => {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : fallback;
};
// Tailscale Serve's stable HTTPS endpoint is configured to proxy to the gateway port
// (30141 by default). After retiring this checkout's gateway, the direct LAN server starts
// allocation at that configured port so the existing HTTPS mapping keeps working. If another
// process still owns it, the shared allocator advances to the next available port.
const gatewayPort = configuredPort(process.env.PI_WEB_GATEWAY_PORT, 30141);
// Keep the configured Tailscale Serve entry point as the automatic starting port. The
// allocator itself detects occupied listeners and walks forward; explicit --port values
// are never rewritten or rejected based on gateway defaults.
const lanStartPort = gatewayPort;

let nextBin;
try {
  nextBin = resolveNextBin(root);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

// Retire this checkout's loopback gateway before starting the direct LAN server. The gateway
// and its on-demand Next process are separate listeners and must not remain as a second entry.
try {
  const gateway = await stopOwnedHostGateway({ cwd: root });
  if (gateway.stopped) console.log(`[pi-web] stopped this checkout's host gateway on port ${String(gateway.port)} for direct LAN serving`);
  else if (gateway.unidentified) fail(`found a legacy gateway on port ${String(gateway.port)} but could not prove its ownership; refusing to start another web server`);
  else if (gateway.foreign) console.warn(`[pi-web] left port ${String(gateway.port)} untouched because its listener did not identify itself as this checkout's gateway`);
  else if (gateway.wedged) console.warn(`[pi-web] this checkout's gateway on port ${String(gateway.port)} did not release it within 20s of its acknowledged shutdown${gateway.pid ? ` (pid ${String(gateway.pid)} escalated)` : ""}; starting on the next free port`);
} catch (error) {
  fail(`could not stop this checkout's host gateway safely: ${error instanceof Error ? error.message : String(error)}`);
}

let port;
try {
  // Allocate on the host this server binds, starting after the gateway's reserved listener ports.
  const portEnv = { ...process.env };
  if (requestedPort === undefined) {
    // Let the allocator scan from the first non-gateway port instead of treating a synthetic
    // PI_WEB_PORT as an explicit user request (which would fail rather than walk when occupied).
    delete portEnv.PI_WEB_PORT;
    delete portEnv.PORT;
    delete portEnv.npm_config_port;
  }
  port = await resolveServerPort({
    env: portEnv,
    explicitPort: requestedPort,
    host: HOSTNAME,
    startPort: lanStartPort,
  });
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
// The Pi SDK runtime, before the web process. A LAN-exposed web server does not expose the
// runtime: the runtime binds a private socket (Unix socket, or 127.0.0.1), authenticates every
// request with the endpoint token, and refuses any network address. Only this web process talks
// to it, and it is the only thing reachable over the LAN.
process.env.PI_WEB_GATEWAY_NEXT_MODE ??= mode;
if (!scriptArgs.includes("--no-runtime")) {
  try {
    const runtime = await ensureRuntime({ cwd: root, ensureGateway: false });
    console.log(runtimeLaunchLine(runtime, { cwd: root, scope: "local only" }));
  } catch (error) {
    console.error(`[pi-web] the Pi SDK runtime did not start: ${error instanceof Error ? error.message : String(error)}`);
    console.error("[pi-web] sessions cannot be created until it does · retry with: npm run runtime");
  }
}

// A server on 0.0.0.0 is the one whose failures are worth a file: nobody is watching the
// terminal when the machine that reaches it is a phone. bin/server-log.js.
const serverLog = openNextServerLog(root, process.env);
console.log(
  `[pi-web] LAN ${mode} server port: ${port} · `
  + (requestedPort ? "as requested" : `first free port from ${String(lanStartPort)}`)
  + ` · ${serverLogLaunchLine(serverLog)}`
  + " · -p / --port / PI_WEB_PORT override",
);

// Next's production server retires an idle keep-alive connection after five seconds, and a
// browser happily reuses a socket the server closed at the same moment: the request is
// refused, and the service worker answers that with a fallback page (e2e/offline-navigation.mjs).
// The server's window has to outlast the browser's reuse window. See bin/keep-alive.js.
const keepAlive = mode === "start" ? keepAliveArgs(process.env) : [];
// One heap ceiling for every way of starting the server, dev included:
// `next dev` on its own gives the server child half of physical RAM.
const env = { ...process.env, PI_WEB_HOSTNAME: HOSTNAME };
if (mode === "dev") {
  // Bind 0.0.0.0 is reachable through Tailscale's MagicDNS name, but Next 16
  // blocks cross-origin dev resources (HMR) unless next.config.ts adds it
  // to allowedDevOrigins. Resolve it before Next evaluates the config;
  // allowedDevOrigins has no effect for `start`, so skip the probe there.
  await applyTailscaleDevHostname(env);
}
applyServerMemoryEnv(env, mode);
if (mode === "dev") {
  applyDevEnvDefaults(env);
  applyDevDistDir(env, port);
}
function startNext() {
  // Same rule as every other launcher: the server's words are tee'd - to this launcher's
  // stdout/stderr and to `next-<checkout key>.log`. bin/server-log.js.
  const plan = planNextServerStdio({ log: serverLog, isTTY: Boolean(process.stdout.isTTY), env });
  const child = spawnOwnedChildProcess(process.execPath, getNextNodeArgs(nextBin, [mode, "-H", HOSTNAME, ...stripPortArguments(nextArgsFromCli), ...keepAlive, "-p", port]), {
    cwd: root,
    stdio: plan.stdio,
    env: plan.env,
  });
  if (plan.mode === "tee") {
    attachNextLogTee(child, createNextLogWriter(serverLog, { maxBytes: LOG_MAX_BYTES, keepBytes: LOG_KEEP_BYTES }));
  }
  trackDevServerChild(root, child, { port, launcher: "lan-server.mjs" });
  return child;
}
armDevServerRecordCleanup(root);
// A server that asks to restart gets a new process on the same port, up to the
// restart budget (bin/process-lifecycle.js). In dev mode the stop signal is
// relayed as a group SIGKILL, not SIGTERM/SIGINT: a `next dev` torn down
// gracefully SIGINT-s its Turbopack loader pool workers mid-compile, which is
// the "Node.js subprocess crashed while evaluating loaders … signal: 2
// (SIGINT) … reading packet length" report, and the child leads a group
// covering CLI, server and pool, so one SIGKILL ends the tree cleanly. The
// `start` server keeps the graceful ladder: it carries live SSE streams and
// in-flight requests a SIGKILL would sever mid-response.
wireChildProcessLifecycle(startNext(), process, undefined, console.error, {
  restart: startNext,
  killSignal: mode === "dev" ? "SIGKILL" : undefined,
});
