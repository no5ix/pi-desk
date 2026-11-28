"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { spawn } = require("child_process");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const os = require("os");

function isNonEmpty(value) {
  return typeof value === "string" && value.length > 0;
}

function isWsl({ env = process.env, release = os.release() } = {}) {
  return isNonEmpty(env.WSL_DISTRO_NAME)
    || isNonEmpty(env.WSL_INTEROP)
    || String(release).toLowerCase().includes("microsoft");
}

function shouldOpenBrowser(env = process.env) {
  return !isNonEmpty(env.SSH_CONNECTION) && !isNonEmpty(env.SSH_TTY);
}

function canonicalLoopbackUrl(port) {
  return `http://127.0.0.1:${port}`;
}

function powershellStartProcess(url) {
  const literal = `'${String(url).replace(/'/g, "''")}'`;
  return ["powershell.exe", ["-NoProfile", "-Command", `Start-Process ${literal}`]];
}

function resolveBrowserOpenArgv(url, { platform = process.platform, isWsl: wsl = isWsl() } = {}) {
  if (platform === "darwin") {
    return ["open", [url]];
  }
  if (wsl || platform === "win32") {
    return powershellStartProcess(url);
  }
  return ["xdg-open", [url]];
}

function shortSpawnReason(error, command) {
  if (error && error.code === "ENOENT") {
    return `${command} was not found on PATH`;
  }
  return error?.message || "spawn failed";
}

function openBrowser(url, options = {}) {
  const [command, args] = resolveBrowserOpenArgv(url, options);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: "ignore",
      detached: true,
    });
    child.once("error", (error) => {
      reject(new Error(shortSpawnReason(error, command)));
    });
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

function isEpipe(error) {
  return Boolean(error && error.code === "EPIPE");
}

function writeStdout(text, stream = process.stdout) {
  if (!stream.writable) return;
  try {
    stream.write(text);
  } catch (error) {
    if (!isEpipe(error)) throw error;
  }
}

const epipeGuarded = new WeakSet();

function ignoreEpipe(stream) {
  if (!stream || epipeGuarded.has(stream)) return;
  epipeGuarded.add(stream);
  stream.on("error", (error) => {
    if (!isEpipe(error)) throw error;
  });
}

// What port Next settled on, read from its own banner:
//   - Local:        http://localhost:30142
//   ⚠ Port 30141 is in use, trying 30142 instead.
// The "trying" line is read first because it names the move explicitly; the Local URL is
// the address, and it is what the browser handoff opens.
const NEXT_LOCAL_PORT = /https?:\/\/[^\s/]*?:(\d{2,5})/g;
const NEXT_PORT_MOVE = /Port\s+(\d{2,5})\s+is in use[^\d]*?(\d{2,5})/i;

function portFromNextOutput(text) {
  const move = NEXT_PORT_MOVE.exec(text);
  if (move) return move[2];
  let port;
  for (const match of text.matchAll(NEXT_LOCAL_PORT)) port = match[1];
  return port;
}

function attachReadyHandoff(stdout, {
  port,
  wantOpen,
  log = console,
  open = openBrowser,
  forward,
} = {}) {
  let opened = false;
  // The port Next says it is on. The launcher probes a free port and asks for it, but a
  // server that took the port in the meantime makes Next move on, and the launcher's own
  // number is then the address of somebody else's server. bin/worktree-port.js.
  let observedPort;
  let tail = "";
  const write = forward ?? ((text) => writeStdout(text));

  ignoreEpipe(stdout);
  if (!forward) ignoreEpipe(process.stdout);

  stdout.on("data", (chunk) => {
    const text = String(chunk);
    write(text);
    if (opened) return;
    // Chunks arrive at arbitrary boundaries, so the scan runs over a bounded tail.
    tail = (tail + text).slice(-4000);
    const seen = portFromNextOutput(tail);
    if (seen) observedPort = seen;
    if (!text.includes("Ready")) return;
    const readyPort = observedPort ?? port;
    const url = canonicalLoopbackUrl(readyPort);
    opened = true;
    if (observedPort && String(observedPort) !== String(port)) {
      log.log(`pi-web: Next moved off port ${port} and is serving ${url}`);
    }
    log.log(`pi-web: ${url}`);
    if (!wantOpen) return;
    log.log("pi-web: opening the default browser; pass --no-open to disable");
    Promise.resolve()
      .then(() => open(url))
      .catch((error) => {
        log.error(`pi-web: could not open the default browser because ${error.message}; use the URL printed above`);
      });
  });
}

module.exports = {
  isWsl,
  shouldOpenBrowser,
  canonicalLoopbackUrl,
  resolveBrowserOpenArgv,
  openBrowser,
  writeStdout,
  portFromNextOutput,
  attachReadyHandoff,
};
