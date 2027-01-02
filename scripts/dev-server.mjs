// `npm run dev`: `next dev` with the server's heap ceiling set and a free port chosen.
//
// This launcher exists for one line of Next. When nothing set a heap ceiling,
// `next dev` forks the real server as a child with `--max-old-space-size` set to
// HALF OF PHYSICAL RAM (node_modules/next/dist/cli/next-dev.js). On a 128 GB
// machine that is a 64 GiB heap for a process that keeps every loaded session's
// full transcript in memory: the heap walks up to whatever the workload touched
// (measured 18.6 GB peak, 10.6 GB steady with a few agent sessions running) and
// macOS never gets those pages back, so the number stays after every session
// ends. `next-dev.js` honours a ceiling already in NODE_OPTIONS, so setting it
// there is both the fix and the only place a forked child inherits it.
// bin/server-flags.js holds the numbers and the reasoning.
//
// Dev also keeps sessions warm for less time (DEV_ENV_DEFAULTS): a dev process
// lives for hours and is browsed, while the production defaults keep a wrapper
// ten minutes to make switching back instant.
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { ensureRuntime, runtimeLaunchLine, stopRuntime, openNextServerLog, LOG_MAX_BYTES, LOG_KEEP_BYTES, trackDevServerChild, armDevServerRecordCleanup } from "../bin/runtime.mjs";
import { applyTailscaleDevHostname } from "../bin/tailscale-dev-origin.mjs";

const require = createRequire(import.meta.url);
const { getNextNodeArgs } = require("../bin/pi-web-node-args.js");
const { readPortArgument, stripPortArguments, resolveServerPort, applyDevDistDir } = require("../bin/worktree-port.js");
const { resolveNextBin } = require("../bin/next-launch.js");
const { wireChildProcessLifecycle, createTerminationSignalGate, spawnOwnedChildProcess, shutdownChild } = require("../bin/process-lifecycle.js");
const { startParentDeathWatch } = require("../bin/parent-death-watch.js");
const { applyDevEnvDefaults, applyServerMemoryEnv, maxOldSpaceMb } = require("../bin/server-flags.js");
const { planNextServerStdio, createNextLogWriter, attachNextLogTee, serverLogLaunchLine } = require("../bin/server-log.js");

const pkgDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** A launcher's own problem is one line with the fix, never a Node stack. */
function fail(message) {
  console.error(`[pi-web] ${message}`);
  process.exit(1);
}

const env = applyDevEnvDefaults(applyServerMemoryEnv({ ...process.env }, "dev"));
const heapMb = maxOldSpaceMb("dev", env);
// The line is the only place a developer sees which ceiling is live: a report of
// "the server ate 10 GB" has to name the number it ran under.
console.log(
  `[pi-web] dev server heap ceiling: ${heapMb > 0 ? `${heapMb} MB` : "Next's own default"}`
  + ` · idle sessions released after ${env.PI_WEB_IDLE_TIMEOUT_MS} ms`
  + " · PI_WEB_MAX_OLD_SPACE_SIZE / PI_WEB_IDLE_TIMEOUT_MS override",
);

// Resolve Next's CLI before a port is allocated: a checkout with no dependencies must not
// take a port (and print a port line) on its way out. bin/next-launch.js.
let nextBin;
try {
  nextBin = resolveNextBin(pkgDir);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

// The Pi SDK runtime starts before Next, and is not part of this process tree.
//
// `next dev` is disposable: a config change, a heap-threshold restart, a crash, Ctrl-C. The
// sessions, the tool calls that are running, the MCP children and the extensions are not, so they
// live in the runtime the supervisor starts here - detached, one per checkout, adopted when one is
// already running. From here on, this launcher owns Next and nothing else.
const scriptArgs = process.argv.slice(2);
const nextArgsFromCli = scriptArgs.filter((arg) => arg !== "--no-runtime");
process.env.PI_WEB_GATEWAY_NEXT_MODE ??= "dev";
const noRuntime = scriptArgs.includes("--no-runtime");
const runtimeOnly = scriptArgs.includes("--runtime-only");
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
if (!noRuntime) {
  const cwd = runtimeCwd;
  try {
    const runtime = await ensureRuntime({ cwd });
    runtimeStartedByThisLauncher = runtime?.adopted !== true;
    console.log(runtimeLaunchLine(runtime, { cwd, tail: " · Next restarts do not stop it" }));
  } catch (error) {
    console.error(`[pi-web] the Pi SDK runtime did not start: ${error instanceof Error ? error.message : String(error)}`);
    console.error(`[pi-web] web routes that create sessions will report \"The Pi SDK runtime is not running\" until it does.\n           retry with: npm run dev:runtime`);
    if (runtimeOnly) process.exit(1);
  }
}
if (runtimeOnly) {
  // The terminal's view of "start the runtime, print how to talk to it". No Next, no port, and no
  // process left attached to the terminal: the runtime is detached by design.
  process.exit(0);
}

const requestedPort = readPortArgument(nextArgsFromCli, process.env);
let port;
try {
  port = await resolveServerPort({ env: process.env, explicitPort: requestedPort });
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
applyDevDistDir(env, port);

// Resolve the current MagicDNS hostname before Next evaluates next.config.ts.
// The Tailscale status helper already knows the platform-specific CLI locations;
// no extra daemon or long-lived process is introduced. Tailscale is optional.
await applyTailscaleDevHostname(env);

// The server's own log on disk, opened before the child exists so a spawn failure is written
// to a file that already has a name. bin/server-log.js decides the shape (fd for a detached
// gateway, tee for a terminal); PI_WEB_NEXT_LOG moves the file and =off declines it.
const serverLog = openNextServerLog(pkgDir, process.env);
console.log(
  `[pi-web] dev server port: ${port} · `
  + (requestedPort ? "as requested" : "first free port from 30141")
  + ` · Next output: ${env.PI_WEB_DEV_DIST_DIR}`
  + ` · ${serverLogLaunchLine(serverLog)}`
  + " · -p / --port / PI_WEB_PORT override",
);

// Every port spelling npm can hand a lifecycle script (`-p 30166`, `-port 30166`,
// `--port 30143`, `--port=30166`, `-- -p 30166`, PI_WEB_PORT) resolves here: with nothing
// asked for, the scan starts at 30141 and walks up to the first free port.
const nextArgs = ["dev", "-H", "127.0.0.1", ...stripPortArguments(nextArgsFromCli), "-p", port];

// A function, not a one-shot spawn: a Next server that asks to restart (exit 77,
// `NEXT_RESTART_EXIT_CODE`) gets a fresh child from this same launcher, so the
// terminal, the allocated port and the supervision survive the server. A dev
// restart no longer ends the app: `next.config.ts` turns Next's own
// heap-threshold restart off (the change that stops agents being killed), and
// `bin/process-lifecycle.js` names the three kinds of exit and bounds a restart
// storm. What a restart does to running agents is recorded by
// `lib/agent-runtime-state.ts`, so it is visible in the app instead of being a
// missing session in the sidebar.
function startNext() {
  // A dev restart gets a fresh tee, so the old writer closes with the old child.
  // A child of its own process group (POSIX), so the shutdown ladder reaches the
  // server `next dev` forks under itself, not only the CLI process spawned here.
  const plan = planNextServerStdio({ log: serverLog, isTTY: Boolean(process.stdout.isTTY), env });
  const child = spawnOwnedChildProcess(
    process.execPath,
    getNextNodeArgs(nextBin, nextArgs),
    {
      cwd: pkgDir,
      // The server's words go to a file *and* to this launcher's stdout/stderr: a terminal, a
      // pipe, the gateway's log and a test that reads Next's own lines all keep what they read
      // today. bin/server-log.js; `PI_WEB_NEXT_LOG=off` leaves the plain inherited stdio.
      stdio: plan.stdio,
      env: plan.env,
    },
  );
  if (plan.mode === "tee") {
    attachNextLogTee(child, createNextLogWriter(serverLog, { maxBytes: LOG_MAX_BYTES, keepBytes: LOG_KEEP_BYTES }));
  }
  // `npm run dev:stop` stops this child through this record; a restart overwrites it.
  trackDevServerChild(pkgDir, child, { port, launcher: "dev-server.mjs" });
  return child;
}
armDevServerRecordCleanup(pkgDir);
// `killSignal: "SIGKILL"`: a dev server stopped by SIGTERM/SIGINT tears its
// Turbopack loader pool down by SIGINT-ing the workers mid-compile, and that
// is the crash report (`Node.js subprocess crashed while evaluating loaders
// … exited with signal: 2 (SIGINT) … reading packet length`). The child leads
// its own process group (spawnOwnedChildProcess), so one group SIGKILL ends
// the CLI, the server and the loader pool with no signal reaching a worker
// and no graceful teardown to storm through.
const lifecycle = wireChildProcessLifecycle(startNext(), process, undefined, console.error, { restart: startNext, killSignal: "SIGKILL" });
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
    // The whole ladder, into the group the child leads: SIGKILL at once. No
    // polite stage here - `firstSignal: "SIGKILL"` skips the SIGTERM/SIGINT
    // grace, which into a running `next dev` is the loader-pool teardown storm
    // above. The owner is already dead; nothing is waiting for a graceful
    // flush. A group is signalled only while it is verifiably this child's; the
    // Pi SDK runtime runs in a session of its own and is never reachable here.
    void shutdownChild(lifecycle.getChild(), 10_000, { firstSignal: "SIGKILL", politeStages: ["SIGKILL"] }).then(() => process.exit(0));
  },
});
