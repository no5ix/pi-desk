#!/usr/bin/env node
// Session-scoped process-inspection client (ps/top). macOS refuses execve of
// entitlement-gated binaries (/bin/ps, /usr/bin/top) from any sandboxed process
// (AMFI: EPERM), so the PATH shims bin/ps and bin/top route the invocation here
// and the trusted child launcher runs the fixed binary on the host side, under
// the session-scoped bearer, with a strict read-only argument grammar
// (lib/sandbox/inspect-command-policy.mjs). This process receives no
// unsandboxed capability of its own: the socket carries one validated command.
import net from "node:net";

const socketPath = process.env.PI_DESK_GIT_COMMAND_SOCKET;
// The same per-session bearer the Git broker requires: ownership of the session
// has to be presented, not assumed from socket-path reachability.
const token = process.env.PI_DESK_GIT_COMMAND_TOKEN ?? null;
const name = process.argv[2];
const args = process.argv.slice(3);
if (!socketPath) {
  process.stderr.write("pi-desk inspect broker is unavailable in this session\n");
  process.exit(70);
}
if (args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
  process.stderr.write("pi-desk inspect broker: invalid arguments\n");
  process.exit(64);
}
const socket = net.createConnection({ path: socketPath });
let buffer = "";
let finished = false;
let connected = false;
function send(value) { return !socket.destroyed && socket.write(JSON.stringify(value) + "\n"); }
function finish(code, signal) {
  if (finished) return;
  finished = true;
  process.exitCode = Number.isInteger(code) ? code : signal ? 128 : 1;
  socket.end();
}
socket.setEncoding("utf8");
socket.once("connect", () => {
  connected = true;
  send({ type: "inspect", name, args, token });
});
socket.on("data", (chunk) => {
  buffer += chunk;
  if (buffer.length > 4 * 1024 * 1024) {
    socket.destroy(new Error("inspect broker response exceeded the protocol limit"));
    return;
  }
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let message;
    try { message = JSON.parse(line); } catch {
      socket.destroy(new Error("invalid inspect broker response"));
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
    } else if (message.type === "error") {
      process.stderr.write(String(message.message || "inspect command rejected") + "\n");
      finish(1);
    } else if (message.type === "exit") {
      finish(message.code, message.signal);
    }
  }
});
socket.once("error", (error) => {
  if (!finished) {
    process.stderr.write("pi-desk inspect broker: " + error.message + "\n");
    finish(connected ? 1 : 70);
  }
});
socket.once("close", () => { if (!finished) finish(connected ? 1 : 70); });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    send({ type: "signal", signal });
    if (!connected) finish(null, signal);
  });
}
