// LAN mode uses the same persistent gateway/supervisor as the loopback and Tailscale entry
// points. The listener remains bound while its owned Next.js child sleeps, so the next browser
// request can wake Next without changing the public port or the Tailscale Serve target.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

import {
  ensureRuntime,
  runtimeStatus,
  runtimeLaunchLine,
  gatewayShutdownToken,
  stopOwnedHostGateway,
  readDevServerRecord,
  stopDevServer,
  trackDevServerChild,
  trackDevServerSupervisor,
  clearDevServerRecord,
  armDevServerRecordCleanup,
} from "../bin/runtime.mjs";
import { applyTailscaleDevHostname } from "../bin/tailscale-dev-origin.mjs";
import { startRemoteGateway } from "../runtime/gateway.ts";

const require = createRequire(import.meta.url);
const { checkNetworkExposure } = require("../bin/network-exposure-warning.js");
const { readPortArgument, stripPortArguments, resolveServerPort } = require("../bin/worktree-port.js");
const { applyDevEnvDefaults, applyServerMemoryEnv } = require("../bin/server-flags.js");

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
const requestedPort = readPortArgument(scriptArgs, process.env);
const rawNextArgs = stripPortArguments(scriptArgs.filter((arg) => arg !== "--no-runtime"));
function stripHostArguments(args) {
  const result = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "-H" || arg === "--hostname" || arg === "--host") { index += 1; continue; }
    if (arg.startsWith("--hostname=") || arg.startsWith("--host=")) continue;
    result.push(arg);
  }
  return result;
}
const nextArgs = stripHostArguments(rawNextArgs);
const configuredPort = (value, fallback) => {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : fallback;
};
const publicStartPort = configuredPort(process.env.PI_WEB_GATEWAY_PORT, 30141);
process.env.PI_WEB_GATEWAY_SHUTDOWN_TOKEN = gatewayShutdownToken(root, process.env);

// Stop a previous direct-LAN launcher from older releases as well as a gateway-owned listener.
try {
  const previousDev = readDevServerRecord(root, process.env);
  if (previousDev?.launcher === "lan-server.mjs") {
    const stopped = await stopDevServer({ cwd: root });
    if (stopped.refused || stopped.stillAlive) fail(stopped.reason ?? "could not stop the previous LAN server safely");
    if (stopped.stopped) console.log("[pi-web] stopped this checkout's previous LAN supervisor/server");
  }
} catch (error) {
  fail(`could not stop this checkout's previous LAN server safely: ${error instanceof Error ? error.message : String(error)}`);
}

// Retire only this checkout's old loopback gateway before binding the public LAN listener.
try {
  const previous = await stopOwnedHostGateway({ cwd: root });
  if (previous.stopped) console.log(`[pi-web] stopped this checkout's previous gateway on port ${String(previous.port)}`);
  else if (previous.unidentified) fail(`found a legacy gateway on port ${String(previous.port)} but could not prove its ownership; refusing to start another web server`);
  else if (previous.foreign) console.warn(`[pi-web] left port ${String(previous.port)} untouched because its listener did not identify itself as this checkout's gateway`);
} catch (error) {
  fail(`could not stop this checkout's previous gateway safely: ${error instanceof Error ? error.message : String(error)}`);
}

let publicPort;
try {
  const portEnv = { ...process.env };
  if (requestedPort === undefined) {
    delete portEnv.PI_WEB_PORT;
    delete portEnv.PORT;
    delete portEnv.npm_config_port;
  }
  publicPort = await resolveServerPort({
    env: portEnv,
    explicitPort: requestedPort,
    host: HOSTNAME,
    startPort: publicStartPort,
  });
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

// The public listener and private Next child must never claim the same port. The default private
// port remains 30142 unless the caller explicitly chose it for the public listener.
let nextPort;
try {
  nextPort = await resolveServerPort({ env: {}, host: "127.0.0.1", startPort: 30142 });
  if (Number(nextPort) === Number(publicPort)) {
    nextPort = await resolveServerPort({ env: {}, host: "127.0.0.1", startPort: Number(publicPort) + 1 });
  }
} catch (error) {
  fail(`could not allocate a private Next.js port: ${error instanceof Error ? error.message : String(error)}`);
}

process.env.PI_WEB_GATEWAY_NEXT_MODE = mode;
process.env.PI_WEB_GATEWAY_NEXT_PORT = String(nextPort);

// Start/adopt the Pi runtime independently. The web supervisor never owns or stops it.
if (!scriptArgs.includes("--no-runtime")) {
  try {
    const runtime = await ensureRuntime({ cwd: root, ensureGateway: false });
    console.log(runtimeLaunchLine(runtime, { cwd: root, scope: "local only" }));
  } catch (error) {
    console.error(`[pi-web] the Pi SDK runtime did not start: ${error instanceof Error ? error.message : String(error)}`);
    console.error("[pi-web] sessions cannot be created until it does · retry with: npm run runtime");
  }
}

const env = { ...process.env, PI_WEB_HOSTNAME: HOSTNAME };
if (mode === "dev") {
  await applyTailscaleDevHostname(env);
  applyDevEnvDefaults(env);
}
applyServerMemoryEnv(env, mode);
Object.assign(process.env, env);

let runtimeBusy = false;
const refreshRuntimeStatus = async () => {
  try {
    const status = await runtimeStatus({ cwd: root });
    const info = status?.info ?? {};
    const running = Number(info.running ?? info.sessions?.running ?? 0);
    runtimeBusy = Number.isFinite(running) && running > 0;
  } catch {
    // An unreadable runtime status is treated as busy: uncertainty must not cut an active run's UI.
    runtimeBusy = true;
  }
};
await refreshRuntimeStatus();
const statusRefresh = setInterval(() => { void refreshRuntimeStatus(); }, 5_000);
statusRefresh.unref?.();

armDevServerRecordCleanup(root);
const log = (message, level = "INFO") => {
  console.log(level === "ERROR" ? `[pi-web] ERROR ${message}` : `[pi-web] LAN ${message}`);
};
let gateway;
try {
  gateway = await startRemoteGateway({
    cwd: root,
    runtimeStatus: () => ({ running: runtimeBusy ? 1 : 0 }),
    port: Number(publicPort),
    host: HOSTNAME,
    nextPort: Number(nextPort),
    nextArgs,
    // checkNetworkExposure refuses LAN binding without a password. Next's own middleware remains
    // the authority for end-user authentication; gateway control endpoints are loopback-only.
    authorize: () => true,
    onNextChild: (child) => {
      if (child?.pid) trackDevServerChild(root, child, { port: Number(publicPort), launcher: "lan-server.mjs" });
      else trackDevServerSupervisor(root, { port: Number(publicPort), launcher: "lan-server.mjs" });
    },
    log,
  });
  trackDevServerSupervisor(root, { port: Number(publicPort), launcher: "lan-server.mjs" });
} catch (error) {
  clearInterval(statusRefresh);
  fail(`could not start the LAN supervisor: ${error instanceof Error ? error.message : String(error)}`);
}

console.log(`[pi-web] LAN ${mode} supervisor listening on 0.0.0.0:${String(gateway.port)} · private Next.js port ${String(nextPort)}`);
console.log("[pi-web] Next.js starts on demand and stops after the shared server idle policy; the Pi runtime remains independent.");

let shuttingDown = false;
const shutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(statusRefresh);
  try {
    await gateway.close();
  } catch (error) {
    console.error(`[pi-web] LAN supervisor shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  clearDevServerRecord(root, process.env, process.pid);
  process.exit(signal === "SIGINT" ? 130 : 143);
};
process.once("SIGINT", () => { void shutdown("SIGINT"); });
process.once("SIGTERM", () => { void shutdown("SIGTERM"); });
