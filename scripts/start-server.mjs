// `npm start`: the production server, with the same sequential port allocation as dev and
// the keep-alive window the published launchers set.
import { spawn } from "node:child_process";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { readPortArgument, stripPortArguments, resolveServerPort } = require("../bin/worktree-port.js");
const { resolveNextBin } = require("../bin/next-launch.js");
const { keepAliveArgs } = require("../bin/keep-alive.js");
const { wireChildProcessLifecycle } = require("../bin/process-lifecycle.js");
const { applyServerMemoryEnv } = require("../bin/server-flags.js");

const pkgDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function fail(message) {
  console.error(`[pi-web] ${message}`);
  process.exit(1);
}

const args = process.argv.slice(2);
const requestedPort = readPortArgument(args, process.env);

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
  port = await resolveServerPort({ env: process.env, explicitPort: requestedPort });
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
console.log(
  `[pi-web] production server port: ${port} · `
  + (requestedPort ? "as requested" : "first free port from 30141")
  + " · -p / --port / PI_WEB_PORT override",
);

// Next's production server retires an idle keep-alive connection after five seconds, and a
// browser happily reuses a socket the server closed at the same moment: the request is
// refused, and the service worker answers that with a fallback page (e2e/offline-navigation.mjs).
// The server's window has to outlast the browser's reuse window. See bin/keep-alive.js.
const nextArgs = [
  "start",
  "-H",
  "127.0.0.1",
  ...stripPortArguments(args),
  ...keepAliveArgs(process.env),
  "-p",
  port,
];

// One spawn function for the first process and for every restart of it, so the
// heap ceiling, the host and the port are the same bytes every time.
function startNext() {
  return spawn(
    process.execPath,
    [nextBin, ...nextArgs],
    {
      cwd: pkgDir,
      stdio: "inherit",
      // The heap ceiling every entry point sets (bin/server-flags.js): the server keeps every
      // loaded session's transcript in this one process.
      env: applyServerMemoryEnv({ ...process.env }, "start"),
    },
  );
}
// A production server that exits with Next's restart code gets a new process from
// this launcher: the published app stays reachable on the same port, and a server
// that cannot start is stopped by the restart budget rather than looping
// (bin/process-lifecycle.js). Production never takes Next's dev heap-threshold
// restart — that check is dev-only — so this path answers an explicit restart
// request, not memory pressure.
wireChildProcessLifecycle(startNext(), process, undefined, console.error, { restart: startNext });
