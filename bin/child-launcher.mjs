#!/usr/bin/env node
/**
 * Trusted host-side child launcher.
 *
 * Started by bin/runtime.mjs before/alongside the sandboxed worker. It is the
 * only process allowed to invoke sandbox-exec for worker-owned Bash and task
 * children, avoiding macOS's rejection of nested sandbox-exec calls.
 *
 * The socket API is deliberately narrow: every request is launched with one
 * immutable child profile chosen by the host. Requests cannot supply a profile,
 * shell mode, executable environment, or alternate working-directory root.
 */
import { spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { timingSafeEqual } from "node:crypto";
import path from "node:path";

const [socketPath, workerPidText, rootsText, childProfileDir, childProfilePathArg] = process.argv.slice(2);
const workerPid = Number(workerPidText);
let roots = [];
try { roots = JSON.parse(rootsText || "[]"); } catch {}
let token = "";
try {
  const bootstrap = JSON.parse(readFileSync(3, "utf8"));
  token = typeof bootstrap.token === "string" ? bootstrap.token : "";
} catch {}
if (!socketPath || !token || !childProfileDir || !childProfilePathArg || !Number.isSafeInteger(workerPid) || workerPid <= 0 || !Array.isArray(roots)) {
  process.stderr.write("pi-desk child launcher: invalid startup configuration\n");
  process.exit(64);
}
if (process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")) {
  process.stderr.write("pi-desk child launcher: restrictive Seatbelt backend is unavailable\n");
  process.exit(70);
}
let canonicalChildProfileDir;
try {
  canonicalChildProfileDir = realpathSync(childProfileDir);
  const profileDirStat = statSync(canonicalChildProfileDir);
  const requestedProfilePath = path.resolve(childProfilePathArg);
  const canonicalProfilePath = realpathSync(requestedProfilePath);
  const profileStat = statSync(canonicalProfilePath);
  if (!profileDirStat.isDirectory() || (profileDirStat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && profileDirStat.uid !== process.getuid())) throw new Error("profile directory ownership or permissions are not private");
  if (canonicalProfilePath !== requestedProfilePath || path.dirname(canonicalProfilePath) !== canonicalChildProfileDir || !profileStat.isFile() || (profileStat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && profileStat.uid !== process.getuid()) || profileStat.size > 1024 * 1024) throw new Error("profile file ownership, location, size, or permissions are invalid");
  const childProfileSource = readFileSync(canonicalProfilePath, "utf8");
  if (!childProfileSource.startsWith("(version 1)") || !childProfileSource.includes("(deny file-read*")) throw new Error("host-only child profile is invalid");
} catch {
  process.stderr.write("pi-desk child launcher: host-only profile directory is unavailable\n");
  process.exit(70);
}
const canonicalRoots = roots.map((root) => {
  try { return realpathSync(root); } catch { return null; }
}).filter(Boolean);
if (canonicalRoots.length === 0) {
  process.stderr.write("pi-desk child launcher: no approved project roots\n");
  process.exit(70);
}
try { if (existsSync(socketPath)) unlinkSync(socketPath); } catch {}
const active = new Set();
const lingeringGroups = new Set();
function cleanupFiles() {
  try { unlinkSync(socketPath); } catch {}
  try { rmSync(canonicalChildProfileDir, { recursive: true, force: true }); } catch {}
}
process.once("exit", () => {
  for (const child of active) if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch {} }
  for (const pid of lingeringGroups) { try { process.kill(-pid, "SIGKILL"); } catch {} }
  cleanupFiles();
});
const MAX_FRAME = 2 * 1024 * 1024;
const SAFE_ENV = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "PWD", "TMPDIR", "TMP", "TEMP",
  "LANG", "TERM", "COLORTERM", "NO_COLOR", "FORCE_COLOR", "CI", "NODE_ENV",
  "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "npm_config_cache", "NPM_CONFIG_CACHE",
  "PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL",
  "PI_RUNTIME_CWD", "PI_RUNTIME_PROJECT_ROOT",
]);
function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
function safeEnvironment(input, cwd) {
  const output = {};
  if (input && typeof input === "object" && !Array.isArray(input)) {
    for (const [key, value] of Object.entries(input)) {
      if (SAFE_ENV.has(key) && typeof value === "string" && value.length <= 16_384 && !key.includes("TOKEN")) {
        output[key] = value;
      }
    }
  }
  // These values are host-selected and cannot be overridden by a request.
  const scratch = path.dirname(socketPath);
  const childHome = path.join(scratch, "home");
  const childTmp = path.join(scratch, "tmp");
  mkdirSync(childHome, { recursive: true, mode: 0o700 });
  mkdirSync(childTmp, { recursive: true, mode: 0o700 });
  output.PATH = output.PATH || "/usr/bin:/bin:/usr/sbin:/sbin";
  output.HOME = childHome;
  output.TMPDIR = childTmp;
  output.TMP = childTmp;
  output.TEMP = childTmp;
  output.XDG_CACHE_HOME = path.join(childHome, ".cache");
  output.XDG_CONFIG_HOME = path.join(childHome, ".config");
  output.XDG_DATA_HOME = path.join(childHome, ".local", "share");
  output.PWD = cwd;
  output.PI_RUNTIME_CWD = cwd;
  output.PI_DESK_SANDBOX_SCRATCH = scratch;
  output.PI_DESK_SANDBOX = "strict";
  delete output.PI_DESK_CHILD_LAUNCH_SOCKET;
  delete output.PI_DESK_CHILD_LAUNCH_TOKEN;
  delete output.PI_DESK_SANDBOX_AGENT_DIR;
  delete output.PI_CODING_AGENT_DIR;
  return output;
}
function writeFrame(socket, value) {
  if (socket.destroyed) return false;
  return socket.write(JSON.stringify(value) + "\n");
}
function forwardOutput(stream, socket, type, onChunk = () => {}) {
  stream.on("data", (data) => {
    onChunk();
    if (!writeFrame(socket, { type, data: Buffer.from(data).toString("base64") })) {
      stream.pause();
      socket.once("drain", () => {
        stream.resume();
        onChunk();
      });
    }
  });
}
function processGroupAlive(pid) {
  try { process.kill(-pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}
function terminateGroup(pid, signal = "SIGTERM") {
  if (!pid) return;
  try { process.kill(-pid, signal); } catch {}
  if (signal !== "SIGKILL") {
    const timer = setTimeout(() => terminateGroup(pid, "SIGKILL"), 1500);
    timer.unref?.();
  }
}
function terminate(child, signal = "SIGTERM") {
  if (!child?.pid) return;
  try { process.kill(-child.pid, signal); } catch {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill(signal); } catch {}
    }
  }
  if (signal !== "SIGKILL") {
    const timer = setTimeout(() => terminateGroup(child.pid, "SIGKILL"), 500);
    timer.unref?.();
  }
}
function authorizeToken(candidate) {
  if (typeof candidate !== "string") return false;
  const left = Buffer.from(candidate);
  const right = Buffer.from(token);
  return left.length === right.length && timingSafeEqual(left, right);
}
function handle(socket) {
  socket.setEncoding("utf8");
  let buffer = "";
  let child = null;
  let started = false;
  let normalCompletion = false;
  let childExited = false;
  let childExitCode = null;
  let childExitSignal = null;
  let exitIdleTimer = null;
  const cleanup = () => {
    if (child && !normalCompletion) terminate(child);
  };
  socket.once("close", cleanup);
  socket.on("error", cleanup);
  const finalizeChild = () => {
    if (normalCompletion || !child) return;
    normalCompletion = true;
    if (exitIdleTimer) clearTimeout(exitIdleTimer);
    active.delete(child);
    if (child.pid && processGroupAlive(child.pid)) {
      lingeringGroups.add(child.pid);
      terminateGroup(child.pid, "SIGTERM");
    }
    writeFrame(socket, { type: "exit", code: childExitCode, signal: childExitSignal });
    socket.end();
  };
  const armExitIdleTimer = () => {
    if (exitIdleTimer) clearTimeout(exitIdleTimer);
    exitIdleTimer = setTimeout(finalizeChild, 100);
    exitIdleTimer.unref?.();
  };
  const onChildOutput = () => {
    if (childExited) armExitIdleTimer();
  };
  socket.on("data", (chunk) => {
    buffer += chunk;
    if (buffer.length > MAX_FRAME) {
      writeFrame(socket, { type: "error", message: "request frame exceeded the limit" });
      socket.destroy();
      return;
    }
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch {
        writeFrame(socket, { type: "error", message: "invalid request frame" });
        socket.destroy();
        return;
      }
      if (!started) {
        started = true;
        if (message.type !== "start" || !authorizeToken(message.token)) {
          writeFrame(socket, { type: "error", message: "unauthorized child-launch request" });
          socket.end();
          return;
        }
        if (typeof message.command !== "string" || !message.command || message.command.includes("\0")
          || !Array.isArray(message.args) || message.args.length > 4096
          || message.args.some((arg) => typeof arg !== "string" || arg.includes("\0") || arg.length > 1_000_000)) {
          writeFrame(socket, { type: "error", message: "invalid command request" });
          socket.end();
          return;
        }
        let cwd;
        try { cwd = realpathSync(message.cwd); } catch {
          writeFrame(socket, { type: "error", message: "working directory does not exist" });
          socket.end();
          return;
        }
        if (!canonicalRoots.some((root) => inside(root, cwd))) {
          writeFrame(socket, { type: "error", message: "working directory is outside approved project roots" });
          socket.end();
          return;
        }
        try {
          const childEnv = safeEnvironment(message.env, cwd);
          const profileDir = mkdtempSync(path.join(canonicalChildProfileDir, "launch-"));
          const profileFile = path.join(profileDir, "child.sb");
          writeFileSync(profileFile, childProfileSource, { mode: 0o400, flag: "wx" });
          try {
            child = spawn("/usr/bin/sandbox-exec", ["-f", canonicalProfilePath, message.command, ...message.args], {
              cwd,
              env: childEnv,
              detached: true,
              shell: false,
              windowsHide: true,
              stdio: ["pipe", "pipe", "pipe"],
            });
          } finally {
            try { rmSync(profileDir, { recursive: true, force: true }); } catch {}
          }
          active.add(child);
          forwardOutput(child.stdout, socket, "stdout", onChildOutput);
          forwardOutput(child.stderr, socket, "stderr", onChildOutput);
          child.stdout.once("end", () => {
            if (childExited && child.stderr.readableEnded) finalizeChild();
          });
          child.stderr.once("end", () => {
            if (childExited && child.stdout.readableEnded) finalizeChild();
          });
          child.once("error", (error) => writeFrame(socket, { type: "error", message: error.message }));
          child.once("exit", (code, signal) => {
            childExited = true;
            childExitCode = code;
            childExitSignal = signal;
            if (child.stdout.readableEnded && child.stderr.readableEnded) finalizeChild();
            else armExitIdleTimer();
          });
          child.once("close", (code, signal) => {
            if (code !== null) childExitCode = code;
            if (signal) childExitSignal = signal;
            finalizeChild();
          });
        } catch (error) {
          writeFrame(socket, { type: "error", message: error instanceof Error ? error.message : String(error) });
          socket.end();
        }
      } else if (message.type === "stdin" && typeof message.data === "string" && child?.stdin && !child.stdin.destroyed) {
        try { child.stdin.write(Buffer.from(message.data, "base64")); } catch {}
      } else if (message.type === "stdin-end") {
        try { child?.stdin?.end(); } catch {}
      } else if (message.type === "signal" && ["SIGINT", "SIGTERM", "SIGHUP"].includes(message.signal)) {
        terminate(child, message.signal);
      }
    }
  });
}
const server = createServer(handle);
server.on("error", (error) => {
  process.stderr.write("pi-desk child launcher: " + error.message + "\n");
  process.exitCode = 1;
});
server.listen(socketPath, () => {
  try { chmodSync(socketPath, 0o600); } catch {}
  process.stdout.write("pi-desk child launcher ready\n");
});
function workerAlive() {
  try { process.kill(workerPid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}
const monitor = setInterval(() => {
  if (workerAlive()) {
    for (const pid of lingeringGroups) {
      if (!processGroupAlive(pid)) lingeringGroups.delete(pid);
    }
    return;
  }
  clearInterval(monitor);
  for (const child of active) terminate(child, "SIGKILL");
  for (const pid of lingeringGroups) terminateGroup(pid, "SIGKILL");
  server.close(() => {
    cleanupFiles();
    process.exit(0);
  });
}, 2000);
monitor.unref?.();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    clearInterval(monitor);
    for (const child of active) terminate(child, "SIGKILL");
    for (const pid of lingeringGroups) terminateGroup(pid, "SIGKILL");
    server.close(() => {
      try { unlinkSync(socketPath); } catch {}
      process.exit(0);
    });
  });
}
