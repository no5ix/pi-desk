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
import { spawn } from "node:child_process";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { ensureRuntime, runtimeLaunchLine } from "../bin/runtime.mjs";

const require = createRequire(import.meta.url);
const { getNextNodeArgs } = require("../bin/pi-web-node-args.js");
const { readPortArgument, stripPortArguments, resolveServerPort, applyDevDistDir } = require("../bin/worktree-port.js");
const { resolveNextBin } = require("../bin/next-launch.js");
const { wireChildProcessLifecycle } = require("../bin/process-lifecycle.js");
const { memoryHeartbeatPath, readMemoryHeartbeat } = require("../bin/memory-heartbeat.js");
const { startParentDeathWatch } = require("../bin/parent-death-watch.js");
const { applyDevEnvDefaults, applyServerMemoryEnv, maxOldSpaceMb } = require("../bin/server-flags.js");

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
if (!noRuntime) {
  const cwd = process.env.PI_RUNTIME_CWD ?? pkgDir;
  try {
    const runtime = await ensureRuntime({ cwd });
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
console.log(
  `[pi-web] dev server port: ${port} · `
  + (requestedPort ? "as requested" : "first free port from 30141")
  + ` · Next output: ${env.PI_WEB_DEV_DIST_DIR}`
  + " · -p / --port / PI_WEB_PORT override",
);

// Every port spelling npm can hand a lifecycle script (`-p 30166`, `-port 30166`,
// `--port 30143`, `--port=30166`, `-- -p 30166`, PI_WEB_PORT) resolves here: with nothing
// asked for, the scan starts at 30141 and walks up to the first free port.
const nextArgs = ["dev", "-H", "127.0.0.1", ...stripPortArguments(nextArgsFromCli), "-p", port];

// The meter's last sample, on disk, for this launcher to print when the child dies
// (bin/memory-heartbeat.js, lib/server-memory.ts). Keyed by port, because the
// worktree launchers run several checkouts at once and each server's numbers belong
// to its own process.
env.PI_WEB_MEMORY_HEARTBEAT = memoryHeartbeatPath(port, env);

// A function, not a one-shot spawn: a Next server that asks to restart (exit 77,
// `NEXT_RESTART_EXIT_CODE`) gets a fresh child from this same launcher, so the
// terminal, the allocated port and the supervision survive the server. A dev
// restart no longer ends the app: `next.config.ts` turns Next's own
// heap-threshold restart off (the change that stops agents being killed), and
// `bin/process-lifecycle.js` names the four kinds of exit and bounds a restart
// storm. What a restart does to running agents is recorded by
// `lib/agent-runtime-state.ts`, so it is visible in the app instead of being a
// missing session in the sidebar.
function startNext() {
  return spawn(
    process.execPath,
    getNextNodeArgs(nextBin, nextArgs),
    {
      cwd: pkgDir,
      // Inherited, not piped: `next dev` writes its ready line, its progress and
      // its notices to a terminal, and nothing here has to read them.
      stdio: "inherit",
      env,
    },
  );
}
// A dev server that crashes (a heap OOM abort, an uncaught exception, a SIGKILL from
// the system's out-of-memory killer) is restarted here, with a backoff and its own
// budget, because the process that holds the sessions, the running generations, the
// MCP children and the background tasks is the detached Pi SDK runtime — a web
// restart leaves it and its work running. An overnight OOM is therefore a UI that
// comes back in seconds, not an app that stays dead until someone wakes up. Past the
// crash budget the launcher stops and says why, because a server that cannot stay up
// is not a server that needs reboots. bin/process-lifecycle.js.
const lifecycle = wireChildProcessLifecycle(startNext(), process, undefined, console.error, {
  restart: startNext,
  crashRestart: startNext,
  readHeartbeat: () => readMemoryHeartbeat(env.PI_WEB_MEMORY_HEARTBEAT, env),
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
