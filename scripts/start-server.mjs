// `npm start`: the production server, with the same sequential port allocation as dev and
// the keep-alive window the published launchers set.
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { ensureRuntime, runtimeLaunchLine, stopRuntime, openNextServerLog, LOG_MAX_BYTES, LOG_KEEP_BYTES } from "../bin/runtime.mjs";

const require = createRequire(import.meta.url);
const { readPortArgument, stripPortArguments, resolveServerPort } = require("../bin/worktree-port.js");
const { resolveNextBin } = require("../bin/next-launch.js");
const { keepAliveArgs } = require("../bin/keep-alive.js");
const { wireChildProcessLifecycle, createTerminationSignalGate, spawnOwnedChildProcess, shutdownChild } = require("../bin/process-lifecycle.js");
const { startParentDeathWatch } = require("../bin/parent-death-watch.js");
const { applyServerMemoryEnv } = require("../bin/server-flags.js");
const { planNextServerStdio, createNextLogWriter, attachNextLogTee, serverLogLaunchLine } = require("../bin/server-log.js");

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
// The server's own log on disk, before the child exists. bin/server-log.js decides the shape:
// the log's fd when this launcher has no terminal, a tee (terminal + file) when it has one, so
// `npm start` in Terminal.app keeps printing every error it prints today.
const serverLog = openNextServerLog(pkgDir, process.env);
console.log(
  `[pi-web] production server port: ${port} · `
  + (requestedPort ? "as requested" : "first free port from 30141")
  + ` · ${serverLogLaunchLine(serverLog)}`
  + " · -p / --port / PI_WEB_PORT override",
);

// The Pi SDK runtime first, then Next. In production this matters the same way it does in dev:
// a server restart (a deploy, an explicit restart, a crash under the supervisor) is not a reason
// to stop a session that is mid-tool-call, and the runtime is the process that owns it.
process.env.PI_WEB_GATEWAY_NEXT_MODE ??= "start";
// The window the supervision cannot cover: the runtime starts before there is a
// child to protect, and a signal in that window used to kill the launcher by
// Node's default and leave behind whatever the start-up had produced. What this
// launcher *started* is its own to stop; an adopted runtime is the user's daemon
// and is never touched (AGENTS §7).
const runtimeCwd = process.env.PI_RUNTIME_CWD ?? pkgDir;
let runtimeStartedByThisLauncher = false;
const startupSignals = createTerminationSignalGate(process, {
  onStartupSignal: async () => {
    console.log(`[pi-web] ${startupSignals.getSignal()}: the launcher was stopped before the Next.js server started.`);
    if (runtimeStartedByThisLauncher) {
      try {
        await stopRuntime({ cwd: runtimeCwd });
        console.log("[pi-web] stopped the Pi SDK runtime this launcher started.");
      } catch (error) {
        console.log(
          `[pi-web] the Pi SDK runtime this launcher started is left running: ${error instanceof Error ? error.message : String(error)}\n`
          + "           stop it with: npm run runtime:stop",
        );
      }
    } else {
      console.log("[pi-web] the Pi SDK runtime was adopted, not started here: it keeps running (it is the user's daemon).");
    }
  },
});
if (!args.includes("--no-runtime")) {
  const cwd = runtimeCwd;
  try {
    const runtime = await ensureRuntime({ cwd });
    runtimeStartedByThisLauncher = runtime?.adopted !== true;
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
function startNext() {
  // A child of its own process group (POSIX), so the shutdown ladder reaches the
  // processes the server forks under itself, not only the CLI process spawned here.
  // The heap ceiling every entry point sets (bin/server-flags.js): the server keeps every
  // loaded session's transcript in this one process.
  const serverEnv = applyServerMemoryEnv({ ...process.env }, "start");
  const plan = planNextServerStdio({ log: serverLog, isTTY: Boolean(process.stdout.isTTY), env: serverEnv });
  const child = spawnOwnedChildProcess(
    process.execPath,
    [nextBin, ...nextArgs],
    {
      cwd: pkgDir,
      // `npm start` in Terminal.app keeps printing every error it prints today - the tee
      // forwards each byte - and the same bytes land in `next-<checkout key>.log`, so the
      // 3 a.m. crash is readable after the window closes. PI_WEB_NEXT_LOG moves the file;
      // PI_WEB_NEXT_LOG=off leaves the plain inherited stdio of before. bin/server-log.js.
      stdio: plan.stdio,
      env: plan.env,
    },
  );
  if (plan.mode === "tee") {
    attachNextLogTee(child, createNextLogWriter(serverLog, { maxBytes: LOG_MAX_BYTES, keepBytes: LOG_KEEP_BYTES }));
  }
  return child;
}
// A production server that exits with Next's restart code gets a new process from
// this launcher: the published app stays reachable on the same port, and a server
// that cannot start is stopped by the restart budget rather than looping
// (bin/process-lifecycle.js). Production never takes Next's dev heap-threshold
// restart — that check is dev-only — so this path answers an explicit restart
// request, not memory pressure.
const lifecycle = wireChildProcessLifecycle(startNext(), process, undefined, console.error, { restart: startNext });
// The child exists and is supervised: from this call it owns shutdown, and a
// signal that arrived during the runtime start takes effect now.
startupSignals.open();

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
    // The whole ladder, into the group the child leads: SIGTERM, SIGINT, SIGKILL.
    // A group is signalled only while it is verifiably this child's; the Pi SDK
    // runtime runs in a session of its own and is never reachable from here.
    void shutdownChild(lifecycle.getChild(), 10_000, { politeStages: ["SIGINT"] }).then(() => process.exit(0));
  },
});
