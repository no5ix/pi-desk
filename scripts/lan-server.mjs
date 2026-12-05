// `npm run dev:lan` / `npm run start:lan`: next on 0.0.0.0, with PI_WEB_HOSTNAME set so the
// server knows it is exposed (it switches off what must stay on this computer, such as a
// chat reading the user's files). Setting it from a script keeps it working on Windows.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ensureRuntime, runtimeLaunchLine } from "../bin/runtime.mjs";

const require = createRequire(import.meta.url);
const { checkNetworkExposure } = require("../bin/network-exposure-warning.js");
const { keepAliveArgs } = require("../bin/keep-alive.js");
const { readPortArgument, stripPortArguments, resolveServerPort, applyDevDistDir } = require("../bin/worktree-port.js");
const { resolveNextBin } = require("../bin/next-launch.js");
const { wireChildProcessLifecycle } = require("../bin/process-lifecycle.js");
const { memoryHeartbeatPath, readMemoryHeartbeat } = require("../bin/memory-heartbeat.js");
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

let nextBin;
try {
  nextBin = resolveNextBin(root);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

let port;
try {
  // The same allocation as the loopback launchers, probed on the host this one binds, so a
  // second checkout on an exposed port walks up from 30141 too.
  const portEnv = { ...process.env };
  if (requestedPort === undefined && !portEnv.PI_WEB_PORT && !portEnv.PORT && !portEnv.npm_config_port
    && portEnv.PI_WEB_DISABLE_GATEWAY !== "1") portEnv.PI_WEB_PORT = "30142";
  port = await resolveServerPort({ env: portEnv, explicitPort: requestedPort, host: HOSTNAME });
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
    const runtime = await ensureRuntime({ cwd: root });
    console.log(runtimeLaunchLine(runtime, { cwd: root, scope: "local only" }));
  } catch (error) {
    console.error(`[pi-web] the Pi SDK runtime did not start: ${error instanceof Error ? error.message : String(error)}`);
    console.error("[pi-web] sessions cannot be created until it does · retry with: npm run runtime");
  }
}

console.log(
  `[pi-web] LAN ${mode} server port: ${port} · `
  + (requestedPort ? "as requested" : "first free port from 30141")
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
applyServerMemoryEnv(env, mode);
if (mode === "dev") {
  applyDevEnvDefaults(env);
  applyDevDistDir(env, port);
}
// The meter's last sample, on disk, for this launcher to print when the child dies
// (bin/memory-heartbeat.js, lib/server-memory.ts).
const heartbeatFile = memoryHeartbeatPath(port, env);
env.PI_WEB_MEMORY_HEARTBEAT = heartbeatFile;
function startNext() {
  return spawn(process.execPath, [nextBin, mode, "-H", HOSTNAME, ...stripPortArguments(scriptArgs), ...keepAlive, "-p", port], {
    cwd: root,
    stdio: "inherit",
    env,
  });
}
// A server that asks to restart gets a new process on the same port, up to the
// restart budget, and so does one that crashes (a heap OOM abort, an uncaught
// exception, a SIGKILL from the system's out-of-memory killer) — with an escalating
// backoff and its own budget, because the detached Pi SDK runtime keeps its sessions,
// running generations, MCP children and background tasks through a web restart.
// Past the crash budget the launcher stops and says why (bin/process-lifecycle.js).
wireChildProcessLifecycle(startNext(), process, undefined, console.error, {
  restart: startNext,
  crashRestart: startNext,
  readHeartbeat: () => readMemoryHeartbeat(heartbeatFile, env),
});
