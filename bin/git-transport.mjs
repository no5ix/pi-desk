#!/usr/bin/env node
// Git SSH shim: Git protocol bytes are relayed to a narrowly authorized host transport.
import net from "node:net";
const socketPath = process.env.PI_DESK_GIT_TRANSPORT_SOCKET;
const token = process.env.PI_DESK_GIT_TRANSPORT_TOKEN;
const sessionCapability = process.env.PI_DESK_GIT_TRANSPORT_SESSION_CAPABILITY;
const args = process.argv.slice(2);
if (!socketPath || !token || !sessionCapability) { process.stderr.write("pi-desk Git transport: host broker or session capability is unavailable\n"); process.exit(70); }
if (args.some((value) => typeof value !== "string" || value.includes("\0"))) { process.stderr.write("pi-desk Git transport: invalid SSH arguments\n"); process.exit(64); }
const socket = net.createConnection({ path: socketPath });
let buffer = "", finished = false, connected = false, stdinEnded = false;
function send(value) { return !socket.destroyed && socket.write(JSON.stringify(value) + "\n"); }
function finish(code, signal) {
  if (finished) return;
  finished = true;
  process.stdin.pause(); process.stdin.removeAllListeners("data"); process.stdin.removeAllListeners("end");
  process.exitCode = Number.isInteger(code) ? code : signal ? 128 : 1;
  socket.end();
}
function sendStdin(chunk) {
  if (!send({ type: "stdin", data: Buffer.from(chunk).toString("base64") })) { process.stdin.pause(); socket.once("drain", () => process.stdin.resume()); }
}
function endStdin() { if (stdinEnded) return; stdinEnded = true; send({ type: "stdin-end" }); }
socket.setEncoding("utf8");
socket.once("connect", () => {
  connected = true; send({ type: "git-transport", token, sessionCapability, args, cwd: process.cwd() });
  process.stdin.on("data", sendStdin); process.stdin.once("end", endStdin); process.stdin.resume();
});
socket.on("data", (chunk) => {
  buffer += chunk;
  if (buffer.length > 2 * 1024 * 1024) { socket.destroy(new Error("Git transport response exceeded the protocol limit")); return; }
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let message;
    try { message = JSON.parse(line); } catch { socket.destroy(new Error("invalid Git transport response")); return; }
    if (message.type === "stdout" && typeof message.data === "string") {
      if (!process.stdout.write(Buffer.from(message.data, "base64"))) { socket.pause(); process.stdout.once("drain", () => socket.resume()); }
    } else if (message.type === "stderr" && typeof message.data === "string") {
      if (!process.stderr.write(Buffer.from(message.data, "base64"))) { socket.pause(); process.stderr.once("drain", () => socket.resume()); }
    } else if (message.type === "error") {
      process.stderr.write("pi-desk Git transport: " + String(message.message || "request rejected") + "\n"); finish(1);
    } else if (message.type === "exit") finish(message.code, message.signal);
  }
});
socket.once("error", (error) => { if (!finished) { process.stderr.write("pi-desk Git transport: " + error.message + "\n"); finish(connected ? 1 : 70); } });
socket.once("close", () => { if (!finished) finish(connected ? 1 : 70); });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => { send({ type: "signal", signal }); if (!connected) finish(null, signal); });
