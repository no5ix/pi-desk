"use strict";

// The port every way of starting the server settles on, dev and production alike.
//
// Two rules:
//   - No port asked for: start at DEFAULT_PORT and walk up one port at a time. A linked
//     worktree is a full checkout, so several servers run at once on one machine, and the
//     checkout that got there first keeps 30141 while the next one takes 30142.
//   - A port asked for: that port or an honest failure. A developer who typed
//     `--port 30166` (a bookmark, a phone's pairing URL, an e2e harness) has to learn the
//     port was taken, not find a server on a port they never asked for.
//
// The spellings are npm's, not ours: `npm run dev --port 30143` is an *npm* option, so npm
// keeps the flag and forwards only its value as a positional argument, and
// `npm run dev -port 30166` sets `npm_config_port=true` (the boolean, not the number).
// readPortArgument consumes all of it; scripts/web-port-spellings.test.mjs measures the
// spellings against a real npm.

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createServer } = require("node:net");

const DEFAULT_PORT = 30141;
const MAX_PORT = 65535;
const MAX_PORT_PROBES = MAX_PORT - DEFAULT_PORT + 1;

function normalizePort(value) {
  const text = String(value);
  if (!/^\d+$/.test(text)) {
    throw new Error("Port must be a non-negative integer.");
  }
  const port = Number(text);
  if (!Number.isSafeInteger(port) || port > MAX_PORT) {
    throw new Error("Port must be between 0 and 65535.");
  }
  return String(port);
}

function asPort(value) {
  return typeof value === "string" && /^\d+$/.test(value.trim()) ? value.trim() : undefined;
}

/**
 * The port the user asked for, from any spelling that reaches a lifecycle script.
 *
 * npm 11 hands `npm run dev -p 30166`, `npm run dev -port 30166` and
 * `npm run dev --port 30143` to the script as the bare positional `30166`/`30143`, and
 * `--port=30166` only as `npm_config_port=30166`. A bare `-port`/`--port` with no value
 * leaves `npm_config_port=true`: that is npm's boolean, not a port, so the env port is
 * read only when it is a number (`asPort`).
 */
function readPortArgument(args = [], env = process.env) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--port" || arg === "-p" || arg === "-port") {
      const value = asPort(args[index + 1]);
      if (value) return value;
      continue;
    }
    if (arg.startsWith("--port=") || arg.startsWith("-port=")) {
      const value = asPort(arg.slice(arg.indexOf("=") + 1));
      if (value) return value;
      continue;
    }
    if (arg.startsWith("-p=")) {
      const value = asPort(arg.slice("-p=".length));
      if (value) return value;
      continue;
    }
    if (/^-p\d+$/.test(arg)) return arg.slice(2);
    if (/^\d+$/.test(arg)) return arg;
  }

  return asPort(env.npm_config_port) ?? asPort(env.PI_WEB_PORT) ?? asPort(env.PORT);
}

/**
 * The arguments to hand to Next with every port spelling removed, so Next never reads a
 * port as the project directory. The launcher passes the resolved port once, itself.
 */
function stripPortArguments(args = []) {
  const kept = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--port" || arg === "-p" || arg === "-port") {
      index += 1;
      continue;
    }
    if (
      arg.startsWith("--port=")
      || arg.startsWith("-port=")
      || arg.startsWith("-p=")
      || /^-p\d+$/.test(arg)
      || /^\d+$/.test(arg)
    ) {
      continue;
    }
    kept.push(arg);
  }
  return kept;
}

function getPortCandidates(startPort = DEFAULT_PORT) {
  const start = Number(normalizePort(startPort));
  if (start === 0) return [0];
  return Array.from({ length: MAX_PORT - start + 1 }, (_, index) => start + index);
}

/**
 * Give every concurrently running Next dev server its own output directory. Next stores
 * its dev-server lock under <distDir>/dev/lock, so changing only the TCP port is not enough
 * when another next dev is already running from this same checkout.
 */
function applyDevDistDir(env, port) {
  const normalized = normalizePort(port);
  if (normalized === "0") {
    throw new Error("A resolved development port must be between 1 and 65535.");
  }
  env.PI_WEB_DEV_DIST_DIR = `.next-dev-${normalized}`;
  return env;
}

function canListen(port, host) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", (error) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(false);
      else reject(error);
    });
    server.listen({ port: Number(port), host, exclusive: true }, () => {
      server.close((error) => error ? reject(error) : resolve(true));
    });
  });
}

function reserveEphemeralPort(host) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen({ port: 0, host, exclusive: true }, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not determine the allocated development port.")));
        return;
      }
      const selectedPort = String(address.port);
      server.close((error) => error ? reject(error) : resolve(selectedPort));
    });
  });
}

/**
 * The port to start on. `explicitPort` (or `PI_WEB_PORT`/`PORT`) is used as asked and an
 * occupied one fails loudly; with nothing requested, the scan starts at DEFAULT_PORT.
 */
async function resolveServerPort({
  env = process.env,
  explicitPort,
  host = "127.0.0.1",
  startPort = DEFAULT_PORT,
} = {}) {
  const envPort = asPort(env.PI_WEB_PORT) ?? asPort(env.PORT);
  const requested = explicitPort !== undefined ? asPort(String(explicitPort)) ?? String(explicitPort) : envPort;
  const fallbackStartPort = Number.isInteger(Number(startPort))
    && Number(startPort) >= 0 && Number(startPort) <= MAX_PORT
    ? Number(startPort)
    : DEFAULT_PORT;

  if (requested !== undefined && requested !== null) {
    const port = normalizePort(requested);
    if (port === "0") return reserveEphemeralPort(host);
    if (!(await canListen(port, host))) {
      throw new Error(
        `Port ${port} is already in use. `
        + `Start on another with --port/-p, PI_WEB_PORT, or with no port at all to take the first free port from ${fallbackStartPort}.`,
      );
    }
    return port;
  }

  const firstPort = Number(normalizePort(startPort));
  if (firstPort === 0) return reserveEphemeralPort(host);
  const candidates = getPortCandidates(firstPort);
  for (const candidate of candidates) {
    if (await canListen(candidate, host)) return String(candidate);
  }

  throw new Error("No available Pi Web development port found from " + firstPort + " through " + MAX_PORT + ". Set PI_WEB_PORT to choose one explicitly.");
}

module.exports = {
  DEFAULT_PORT,
  MAX_PORT,
  MAX_PORT_PROBES,
  normalizePort,
  readPortArgument,
  stripPortArguments,
  getPortCandidates,
  applyDevDistDir,
  resolveServerPort,
  // The name the first launchers called; kept so older call sites and tests read the same.
  resolveDevPort: resolveServerPort,
};
