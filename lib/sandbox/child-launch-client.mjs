// Source for the tiny Node client launched with `node -e` by launch.mjs.
// Keeping it as a JavaScript string lets webpack include it as server code rather
// than interpreting new URL(..., import.meta.url) as a browser asset reference.
export const CHILD_LAUNCH_CLIENT_SOURCE = String.raw`/**
 * Client shim for the trusted host-side session launcher.
 *
 * The unsandboxed runtime runs this shim when a SANDBOXED session needs a child
 * (a session shell command, a session background task). It can request a child
 * only under a host-registered session profile (via the private session
 * capability); a request without a capability is refused - the runtime spawns
 * its own generic children directly. The profile itself is never supplied by
 * the client; the launcher token, session capability, and optional configured
 * environment arrive over a private one-shot fd (stdio slot 3). Only the
 * host-validated configured environment is passed to the launched command.
 */
import net from "node:net";
import fs from "node:fs";
import { constants as osConstants } from "node:os";

const args = process.argv.slice(1);
if (args.length === 0 || !args[0]) {
  process.stderr.write("pi-desk child launcher: missing command\n");
  process.exit(64);
}
const command = args[0];
const commandArgs = args.slice(1);
const socketPath = process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
let bootstrap = {};
try {
  bootstrap = JSON.parse(fs.readFileSync(3, "utf8"));
} catch {} finally {
  try { fs.closeSync(3); } catch {}
}
const token = typeof bootstrap.token === "string" ? bootstrap.token : "";
const sessionCapability = typeof bootstrap.sessionCapability === "string" ? bootstrap.sessionCapability : "";
const configuredEnv = bootstrap.configuredEnv;
if (!socketPath || !token) {
  process.stderr.write("pi-desk child launcher: host launcher is unavailable\n");
  process.exit(70);
}
if (command.includes("\0") || commandArgs.some((value) => value.includes("\0"))) {
  process.stderr.write("pi-desk child launcher: invalid command arguments\n");
  process.exit(64);
}

const socket = net.createConnection({ path: socketPath });
let buffer = "";
let finished = false;
let connected = false;
let stdinEnded = false;
let exitCode = 1;

function send(value) {
  if (socket.destroyed) return false;
  return socket.write(JSON.stringify(value) + "\n");
}
function sendStdin(chunk) {
  if (!send({ type: "stdin", data: Buffer.from(chunk).toString("base64") })) {
    process.stdin.pause();
    socket.once("drain", () => process.stdin.resume());
  }
}
function finish(code, signal) {
  if (finished) return;
  finished = true;
  exitCode = Number.isInteger(code) ? code : signal ? 128 + (osConstants.signals[signal] ?? 1) : 1;
  process.exitCode = exitCode;
  process.stdin.pause();
  process.stdin.removeAllListeners('data');
  process.stdin.removeAllListeners('end');
  socket.end();
}
function sendStdinEnd() {
  if (stdinEnded) return;
  stdinEnded = true;
  send({ type: "stdin-end" });
}
socket.setEncoding("utf8");
socket.on("connect", () => {
  connected = true;
  send({
    type: "start",
    token,
    ...(sessionCapability ? { sessionCapability } : {}),
    ...(configuredEnv !== undefined ? { configuredEnv } : {}),
    command,
    args: commandArgs,
    cwd: process.cwd(),
    env: process.env,
    stdin: process.stdin.readable && !process.stdin.destroyed,
  });
  if (process.stdin.readable && !process.stdin.destroyed) {
    process.stdin.on("data", sendStdin);
    process.stdin.on("end", sendStdinEnd);
    process.stdin.resume();
  } else {
    sendStdinEnd();
  }
});
socket.on("data", (chunk) => {
  buffer += chunk;
  if (buffer.length > 16 * 1024 * 1024) {
    socket.destroy(new Error("host launcher response exceeded the protocol limit"));
    return;
  }
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let message;
    try { message = JSON.parse(line); } catch {
      socket.destroy(new Error("invalid host launcher response"));
      return;
    }
    if (message.type === "stdout" && typeof message.data === "string") {
      if (!process.stdout.write(Buffer.from(message.data, "base64"))) {
        socket.pause();
        process.stdout.once("drain", () => socket.resume());
      }
    } else if (message.type === "stderr" && typeof message.data === "string") {
      if (!process.stderr.write(Buffer.from(message.data, "base64"))) {
        socket.pause();
        process.stderr.once("drain", () => socket.resume());
      }
    }
    else if (message.type === "error") {
      process.stderr.write("pi-desk child launcher: " + String(message.message || "launch failed") + "\n");
      finish(1);
    } else if (message.type === "exit") finish(message.code, message.signal);
  }
});
socket.on("error", (error) => {
  if (!finished) {
    process.stderr.write("pi-desk child launcher: " + error.message + "\n");
    finish(1);
  }
});
socket.on("close", () => {
  if (!finished) finish(connected ? 1 : 70);
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    send({ type: "signal", signal });
    if (!connected) finish(null, signal);
  });
}
`;
