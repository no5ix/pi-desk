import { spawn } from "node:child_process";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { ensureRuntime, runtimeLaunchLine } from "../bin/runtime.mjs";

const require = createRequire(import.meta.url);
const { getHelpText, parseLaunchOptions } = require("../bin/pi-web-options.js");
const { getNextNodeArgs } = require("../bin/pi-web-node-args.js");
const { readPortArgument, stripPortArguments, resolveServerPort, applyDevDistDir } = require("../bin/worktree-port.js");
const { resolveNextBin } = require("../bin/next-launch.js");
const { wireChildProcessLifecycle } = require("../bin/process-lifecycle.js");
const { memoryHeartbeatPath, readMemoryHeartbeat } = require("../bin/memory-heartbeat.js");
const { attachReadyHandoff, shouldOpenBrowser } = require("../lib/browser-open.js");
const { applyDevEnvDefaults, applyServerMemoryEnv } = require("../bin/server-flags.js");

const pkgDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const loopbackHosts = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const scriptArgs = process.argv.slice(2);
// npm rewrites the port spellings (`-p 30166`, `-port 30166`, `--port 30143` all arrive as the
// bare number), and a bare number is a positional this strict parser would reject. Consume the
// port first, then parse what is left.
const requestedPort = readPortArgument(scriptArgs, process.env);
const launchArgs = stripPortArguments(scriptArgs);

let launchOptions;
try {
  launchOptions = parseLaunchOptions(launchArgs, process.env);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

if (launchOptions.help) {
  process.stdout.write(getHelpText());
  process.exit(0);
}

if (!loopbackHosts.has(launchOptions.hostname)) {
  console.error("npm run web listens on 127.0.0.1. Use npm run dev:lan to bind another host.");
  process.exit(1);
}

/** A launcher's own problem is one line with the fix, never a Node stack. */
function fail(message) {
  console.error(`[pi-web] ${message}`);
  process.exit(1);
}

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
const env = applyDevDistDir(applyDevEnvDefaults(applyServerMemoryEnv({
  ...process.env,
  PI_WEB_HOSTNAME: "127.0.0.1",
  PI_WEB_VERBOSE: launchOptions.verbose ? "1" : "0",
}, "dev")), port);

console.log(
  `[pi-web] dev server port: ${port} · `
  + (requestedPort ? "as requested" : "first free port from 30141")
  + ` · Next output: ${env.PI_WEB_DEV_DIST_DIR}`
  + " · -p / --port / PI_WEB_PORT override",
);

// The Pi SDK runtime is started here and lives outside this process tree: `npm run web` is the
// web UI, and the runtime is the agent. A runtime already running for this checkout is adopted, so
// `npm run web` after `npm run dev:runtime` shares it, and stopping this terminal never stops it.
process.env.PI_WEB_GATEWAY_NEXT_MODE ??= "dev";
if (!scriptArgs.includes("--no-runtime")) {
  const cwd = process.env.PI_RUNTIME_CWD ?? pkgDir;
  try {
    const runtime = await ensureRuntime({ cwd });
    console.log(runtimeLaunchLine(runtime, { cwd }));
  } catch (error) {
    console.error(`[pi-web] the Pi SDK runtime did not start: ${error instanceof Error ? error.message : String(error)}`);
    console.error("[pi-web] sessions cannot be created until it does · retry with: npm run dev:runtime");
  }
}

// The meter's last sample, on disk, for this launcher to print when the child dies
// (bin/memory-heartbeat.js, lib/server-memory.ts).
const heartbeatFile = memoryHeartbeatPath(port, env);
env.PI_WEB_MEMORY_HEARTBEAT = heartbeatFile;

function startNext() {
  return spawn(
    process.execPath,
    getNextNodeArgs(nextBin, ["dev", "-H", "127.0.0.1", "-p", port]),
    {
      cwd: pkgDir,
      stdio: ["inherit", "pipe", "inherit"],
      // The capped heap and the shorter dev session warm-keeping, the same as
      // `npm run dev`: every dev entry point must run under one ceiling, so a
      // measured number means the same thing in both. bin/server-flags.js.
      env,
    },
  );
}
const child = startNext();

attachReadyHandoff(child.stdout, {
  port,
  wantOpen: launchOptions.openBrowser && shouldOpenBrowser(process.env),
});
// A dev server that asks to restart (exit 77) gets a new process here, and so does
// one that crashes (a heap OOM abort, an uncaught exception, a SIGKILL from the
// system's out-of-memory killer) — with an escalating backoff and its own budget,
// because the detached Pi SDK runtime keeps its sessions, running generations, MCP
// children and background tasks through a web restart. Past the crash budget the
// launcher stops and says why. bin/process-lifecycle.js.
// The ready handoff is attached to the first child only: its job is to open the
// browser once, and a restart must not open a second window.
wireChildProcessLifecycle(child, process, undefined, console.error, {
  restart: startNext,
  crashRestart: startNext,
  readHeartbeat: () => readMemoryHeartbeat(heartbeatFile, env),
});
