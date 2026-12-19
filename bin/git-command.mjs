#!/usr/bin/env node
// Session-scoped Git command client. The trusted child launcher performs the
// actual Git invocation under a host-built profile; this process never receives
// direct .git write access.
import net from "node:net";

const socketPath = process.env.PI_DESK_GIT_COMMAND_SOCKET;
// The broker refuses a request without this session's bearer: the socket path is
// discoverable, so ownership has to be presented, not assumed. Sent as null when
// absent so an executor that predates the bearer fails the broker's check loudly
// instead of silently dropping the field.
const token = process.env.PI_DESK_GIT_COMMAND_TOKEN ?? null;
const args = process.argv.slice(2);
if (!socketPath) {
  process.stderr.write("pi-desk Git broker is unavailable in this session\n");
  process.exit(70);
}
if (args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
  process.stderr.write("pi-desk Git broker: invalid arguments\n");
  process.exit(64);
}
const socket = net.createConnection({ path: socketPath });
let buffer = "";
let finished = false;
let connected = false;
let stdinEnded = false;
function send(value) { return !socket.destroyed && socket.write(JSON.stringify(value) + "\n"); }
function finish(code, signal) {
  if (finished) return;
  finished = true;
  process.stdin.pause();
  process.stdin.removeAllListeners("data");
  process.stdin.removeAllListeners("end");
  process.exitCode = Number.isInteger(code) ? code : signal ? 128 : 1;
  socket.end();
}
function sendStdin(chunk) {
  if (!send({ type: "stdin", data: Buffer.from(chunk).toString("base64") })) {
    process.stdin.pause();
    socket.once("drain", () => process.stdin.resume());
  }
}
function endStdin() {
  if (stdinEnded) return;
  stdinEnded = true;
  send({ type: "stdin-end" });
}
socket.setEncoding("utf8");
socket.once("connect", () => {
  connected = true;
  send({ type: "git-command", args, cwd: process.cwd(), token });
  process.stdin.on("data", sendStdin);
  process.stdin.once("end", endStdin);
  process.stdin.resume();
});
socket.on("data", (chunk) => {
  buffer += chunk;
  if (buffer.length > 2 * 1024 * 1024) {
    socket.destroy(new Error("Git broker response exceeded the protocol limit"));
    return;
  }
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let message;
    try { message = JSON.parse(line); } catch {
      socket.destroy(new Error("invalid Git broker response"));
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
      process.stderr.write(String(message.message || "Git command rejected") + "\n");
      finish(1);
    } else if (message.type === "exit") {
      finish(message.code, message.signal);
    }
  }
});
socket.once("error", (error) => {
  if (!finished) {
    process.stderr.write("pi-desk Git broker: " + error.message + "\n");
    finish(connected ? 1 : 70);
  }
});
socket.once("close", () => { if (!finished) finish(connected ? 1 : 70); });
for (const signal of ["SIGINT","SIGTERM","SIGHUP"]) {
  process.on(signal, () => {
    send({ type: "signal", signal });
    if (!connected) finish(null, signal);
  });
}
