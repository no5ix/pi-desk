// `npm start`: the production server, with the same sequential port allocation as dev and
// the keep-alive window the published launchers set.
import { spawn } from "node:child_process";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { ensureRuntime, runtimeLaunchLine } from "../bin/runtime.mjs";

const require = createRequire(import.meta.url);
const { readPortArgument, stripPortArguments, resolveServerPort } = require("../bin/worktree-port.js");
const { resolveNextBin } = require("../bin/next-launch.js");
const { keepAliveArgs } = require("../bin/keep-alive.js");
const { wireChildProcessLifecycle } = require("../bin/process-lifecycle.js");
const { memoryHeartbeatPath, readMemoryHeartbeat } = require("../bin/memory-heartbeat.js");
const { startParentDeathWatch } = require("../bin/parent-death-watch.js");
const { applyServerMemoryEnv } = require("../bin/server-flags.js");

const pkgDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function fail(message) {
  console.error(`[pi-web] ${message}`);
  process.exit(1);
}

const args = process.argv.slice(2);
const nextArgsFromCli = args.filter((arg) => arg !== "--no-runtime");
const requestedPort = readPortArgument(nextArgsFromCli, process.env);

// Next first, port second: a checkout with no installed dependencies leaves no allocated port
// behind. bin/next-launch.js.
let nextBin;
try {
  nextBin = resolveNextBin(pkgDir);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

let port;
try {
  const portEnv = { ...process.env };
  if (requestedPort === undefined && !portEnv.PI_WEB_PORT && !portEnv.PORT && !portEnv.npm_config_port
    && portEnv.PI_WEB_DISABLE_GATEWAY !== "1") portEnv.PI_WEB_PORT = "30142";
  port = await resolveServerPort({ env: portEnv, explicitPort: requestedPort });
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
console.log(
  `[pi-web] production server port: ${port} · `
  + (requestedPort ? "as requested" : "first free port from 30141")
  + " · -p / --port / PI_WEB_PORT override",
);

// The Pi SDK runtime first, then Next. In production this matters the same way it does in dev:
// a server restart (a deploy, an explicit restart, a crash under the supervisor) is not a reason
// to stop a session that is mid-tool-call, and the runtime is the process that owns it.
process.env.PI_WEB_GATEWAY_NEXT_MODE ??= "start";
if (!args.includes("--no-runtime")) {
  const cwd = process.env.PI_RUNTIME_CWD ?? pkgDir;
  try {
    const runtime = await ensureRuntime({ cwd });
    console.log(runtimeLaunchLine(runtime, { cwd }));
  } catch (error) {
    console.error(`[pi-web] the Pi SDK runtime did not start: ${error instanceof Error ? error.message : String(error)}`);
    console.error("[pi-web] sessions cannot be created until it does · retry with: npm run runtime");
  }
}

// Next's production server retires an idle keep-alive connection after five seconds, and a
// browser happily reuses a socket the server closed at the same moment: the request is
// refused, and the service worker answers that with a fallback page (e2e/offline-navigation.mjs).
// The server's window has to outlast the browser's reuse window. See bin/keep-alive.js.
const nextArgs = [
  "start",
  "-H",
  "127.0.0.1",
  ...stripPortArguments(nextArgsFromCli),
  ...keepAliveArgs(process.env),
  "-p",
  port,
];

// One spawn function for the first process and for every restart of it, so the
// heap ceiling, the host and the port are the same bytes every time.
// The meter's last sample goes to a port-keyed file the supervisor prints when the
// child dies (bin/memory-heartbeat.js).
const heartbeatFile = memoryHeartbeatPath(port, process.env);
function startNext() {
  return spawn(
    process.execPath,
    [nextBin, ...nextArgs],
    {
      cwd: pkgDir,
      stdio: "inherit",
      // The heap ceiling every entry point sets (bin/server-flags.js): the server keeps every
      // loaded session's transcript in this one process.
      env: applyServerMemoryEnv({ ...process.env, PI_WEB_MEMORY_HEARTBEAT: heartbeatFile }, "start"),
    },
  );
}
// A production server that exits with Next's restart code gets a new process from
// this launcher: the published app stays reachable on the same port, and a server
// that cannot start is stopped by the restart budget rather than looping
// (bin/process-lifecycle.js). Production never takes Next's dev heap-threshold
// restart — that check is dev-only — so that path answers an explicit restart
// request, not memory pressure.
//
// A crash is a different case, and it is restarted too: the sessions, the running
// generations, the MCP children and the background tasks live in the detached Pi SDK
// runtime, which this launcher does not own and a web restart does not touch, so an
// overnight heap OOM in the web process becomes a UI that returns in seconds. The
// crash budget and the escalating backoff are the bound — past them the launcher
// stops with the reason, because a server that cannot stay up is not a server that
// needs reboots — and the child's last memory sample is printed with the crash.
const lifecycle = wireChildProcessLifecycle(startNext(), process, undefined, console.error, {
  restart: startNext,
  crashRestart: startNext,
  readHeartbeat: () => readMemoryHeartbeat(heartbeatFile, process.env),
});

// The gateway that started this launcher holds its stdin open and never writes to it;
// the pipe closes when the runtime dies - a heap-exhaustion abort or a SIGKILL skips
// every shutdown handler - and a detached launcher would otherwise keep the Next.js
// server alive after its owner. On that EOF the server stops with it.
// See bin/parent-death-watch.js and runtime/gateway.ts's spawn shape.
startParentDeathWatch({
  onDeath: () => {
    console.log(`[pi-web] the Pi SDK runtime (pid ${process.ppid}) is gone; stopping the Next.js server it started.`);
    if (process.platform !== "win32") {
      try {
        process.kill(-process.pid, "SIGTERM");
      } catch {
        // Not a group leader; the supervised child's own kill below covers it.
      }
    }
    lifecycle.getChild()?.kill("SIGTERM");
    const backstop = setTimeout(() => {
      lifecycle.getChild()?.kill("SIGKILL");
      process.exit(0);
    }, 10_000);
    backstop.unref?.();
  },
});
