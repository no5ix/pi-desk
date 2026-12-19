#!/usr/bin/env node
/**
 * Trusted host-side child launcher.
 *
 * Started by bin/runtime.mjs before/alongside the sandboxed worker. It is the
 * only process allowed to invoke sandbox-exec for worker-owned Bash and task
 * children, avoiding macOS's rejection of nested sandbox-exec calls.
 *
 * The socket API is deliberately narrow: requests can select only a profile
 * previously registered by this host, using its private capability. Requests
 * cannot supply a profile, writable roots, executable wrapper, or host environment.
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import { randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizePolicy, canonicalPath } from "../lib/sandbox/core.mjs";
import { buildSeatbeltProfile } from "../lib/sandbox/seatbelt.mjs";
import { parseGitSshArguments, buildGitHubSshArguments } from "../lib/sandbox/git-transport-policy.mjs";

const [socketPath, workerPidText, rootsText, childProfileDir, childProfilePathArg, gitHookDirArg] = process.argv.slice(2);
const workerPid = Number(workerPidText);
const sessionScratchRoot = path.join(path.dirname(path.dirname(socketPath)), "session-executors", String(workerPid));
let roots = [];
try { roots = JSON.parse(rootsText || "[]"); } catch {}
let token = "";
let configuredWritableRoots = [];
let configuredDenyRead = [];
let configuredHome = process.env.HOME || "";
let configuredAgentDir = "";
try {
  const bootstrap = JSON.parse(readFileSync(3, "utf8"));
  token = typeof bootstrap.token === "string" ? bootstrap.token : "";
  configuredWritableRoots = Array.isArray(bootstrap.writableRoots) ? bootstrap.writableRoots.filter((value) => typeof value === "string") : [];
  configuredDenyRead = Array.isArray(bootstrap.denyRead) ? bootstrap.denyRead.filter((value) => typeof value === "string") : [];
  configuredHome = typeof bootstrap.home === "string" && bootstrap.home ? bootstrap.home : configuredHome;
  configuredAgentDir = typeof bootstrap.agentDir === "string" ? bootstrap.agentDir : "";
} catch {} finally {
  try { closeSync(3); } catch {}
}
if (!socketPath || !token || !childProfileDir || !childProfilePathArg || !Number.isSafeInteger(workerPid) || workerPid <= 0 || !Array.isArray(roots)) {
  process.stderr.write("pi-desk child launcher: invalid startup configuration\n");
  process.exit(64);
}
if (process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")) {
  process.stderr.write("pi-desk child launcher: restrictive Seatbelt backend is unavailable\n");
  process.exit(70);
}
let canonicalChildProfileDir;
let canonicalProfilePath;
let canonicalGitHookDir;
try {
  canonicalChildProfileDir = realpathSync(childProfileDir);
  if (canonicalChildProfileDir !== path.resolve(childProfileDir)) throw new Error("profile directory path must not traverse symlinks");
  const profileDirStat = statSync(canonicalChildProfileDir);
  const requestedProfilePath = path.resolve(childProfilePathArg);
  canonicalProfilePath = realpathSync(requestedProfilePath);
  const profileStat = statSync(canonicalProfilePath);
  if (!profileDirStat.isDirectory() || (profileDirStat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && profileDirStat.uid !== process.getuid())) throw new Error("profile directory ownership or permissions are not private");
  if (canonicalProfilePath !== requestedProfilePath || path.dirname(canonicalProfilePath) !== canonicalChildProfileDir || !profileStat.isFile() || (profileStat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && profileStat.uid !== process.getuid()) || profileStat.size > 1024 * 1024) throw new Error("profile file ownership, location, size, or permissions are invalid");
  const profileSource = readFileSync(canonicalProfilePath, "utf8");
  if (!profileSource.startsWith("(version 1)") || !profileSource.includes("(deny file-read*")) throw new Error("host-only child profile is invalid");
  const requestedHookDir = path.resolve(gitHookDirArg);
  canonicalGitHookDir = realpathSync(requestedHookDir);
  const hookDirStat = statSync(canonicalGitHookDir);
  const hookStat = statSync(path.join(canonicalGitHookDir, "pre-push"));
  if (canonicalGitHookDir !== requestedHookDir || !hookDirStat.isDirectory() || (hookDirStat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && hookDirStat.uid !== process.getuid()) || !hookStat.isFile() || (hookStat.mode & 0o222) !== 0 || (typeof process.getuid === "function" && hookStat.uid !== process.getuid())) throw new Error("Git hook directory ownership or permissions are invalid");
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
const sessionsByCapability = new Map();
const sessionsById = new Map();
const SESSION_EXECUTOR_SCRIPT = fileURLToPath(new URL("../lib/sandbox/session-executor-worker.mjs", import.meta.url));
function cleanupSession(session) {
  if (!session) return;
  for (const pending of session.pending?.values?.() ?? []) writeSessionResult(pending, { type: "filesystem-result", error: "session executor closed" });
  session.pending?.clear?.();
  sessionsByCapability.delete(session.capability);
  sessionsById.delete(session.id);
  if (session.worker?.pid) {
    try { process.kill(-session.worker.pid, "SIGKILL"); } catch { try { session.worker.kill("SIGKILL"); } catch {} }
    active.delete(session.worker);
  }
  try { unlinkSync(session.profilePath); } catch {}
  try { rmSync(session.scratch, { recursive: true, force: true }); } catch {}
}
function cleanupFiles() {
  for (const session of [...sessionsByCapability.values()]) cleanupSession(session);
  try { unlinkSync(socketPath); } catch {}
  try { rmSync(canonicalChildProfileDir, { recursive: true, force: true }); } catch {}
  try { rmSync(canonicalGitHookDir, { recursive: true, force: true }); } catch {}
  try { rmSync(sessionScratchRoot, { recursive: true, force: true }); } catch {}
}
process.once("exit", () => {
  for (const child of active) if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch {} }
  for (const pid of lingeringGroups) { try { process.kill(-pid, "SIGKILL"); } catch {} }
  cleanupFiles();
});
const MAX_FRAME = 16 * 1024 * 1024;
const SAFE_ENV = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "PWD", "TMPDIR", "TMP", "TEMP",
  "LANG", "TERM", "COLORTERM", "NO_COLOR", "FORCE_COLOR", "CI", "NODE_ENV",
  "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "npm_config_cache", "NPM_CONFIG_CACHE",
  "PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL",
  "PI_RUNTIME_CWD", "PI_RUNTIME_PROJECT_ROOT",
  "PI_DESK_GIT_TRANSPORT_SOCKET", "GIT_SSH_COMMAND", "GIT_SSH_VARIANT", "GIT_TERMINAL_PROMPT",
  "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0",
]);
function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
function safeEnvironment(input, cwd) {
  const output = {};
  if (input && typeof input === "object" && !Array.isArray(input)) {
    for (const [key, value] of Object.entries(input)) {
      const gitTransportToken = key === "PI_DESK_GIT_TRANSPORT_TOKEN";
      if ((SAFE_ENV.has(key) || gitTransportToken) && typeof value === "string" && value.length <= 16_384 && (!key.includes("TOKEN") || gitTransportToken)) {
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
function writeSessionResult(socket, value) {
  if (!socket.destroyed) {
    writeFrame(socket, value);
    socket.end();
  }
}
function registerSession(message, socket) {
  if (typeof message.sessionId !== "string" || !/^[0-9a-f-]{36}$/i.test(message.sessionId) || typeof message.cwd !== "string") {
    return writeSessionResult(socket, { type: "error", message: "invalid session registration" });
  }
  if (sessionsById.has(message.sessionId)) {
    return writeSessionResult(socket, { type: "error", message: "session executor is already registered" });
  }
  let cwd;
  try { cwd = realpathSync(message.cwd); } catch {
    return writeSessionResult(socket, { type: "error", message: "session working directory does not exist" });
  }
  const agentChatsRoot = configuredAgentDir
    ? canonicalPath(path.join(configuredAgentDir, "chats"))
    : null;
  const approvedProject = canonicalRoots.some((root) => inside(root, cwd));
  const approvedChat = Boolean(agentChatsRoot && inside(agentChatsRoot, cwd));
  if (!approvedProject && !approvedChat) {
    return writeSessionResult(socket, { type: "error", message: "session working directory is outside approved project and chat roots" });
  }
  const scratch = path.join(sessionScratchRoot, message.sessionId);
  const tmp = path.join(scratch, "tmp");
  const home = path.join(scratch, "home");
  const normalized = normalizePolicy({
    mode: "strict",
    home: configuredHome || process.env.HOME,
    workspace: cwd,
    writableRoots: [cwd, ...configuredWritableRoots, scratch],
    extraSensitiveReads: [
      ...configuredDenyRead,
      ...(configuredAgentDir
        ? ["auth.json", "oauth.json", "models.json", "mcp.json", "mcp-auth.json"].map((name) => path.join(configuredAgentDir, name))
        : []),
    ],
  });
  if (!normalized.ok) {
    return writeSessionResult(socket, { type: "error", message: "session sandbox policy refused: " + normalized.errors.join("; ") });
  }
  const capability = randomBytes(32).toString("hex");
  const profilePath = path.join(canonicalChildProfileDir, "session-" + message.sessionId + ".sb");
  let worker;
  try {
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const policy = normalized.policy;
    policy.tmpRoot = canonicalPath(tmp);
    const brokerDir = configuredAgentDir
      ? canonicalPath(path.join(configuredAgentDir, "pi-web", "sandbox-broker"))
      : null;
    const delegateAgentDir = path.join(path.dirname(socketPath), "delegate-agent");
    const sessionProfilePolicy = {
      ...policy,
      agentWritePaths: [],
      extraWritablePaths: [],
      extraWritableRegexes: [],
    };
    const profile = buildSeatbeltProfile(sessionProfilePolicy, {
      deniedWritePaths: [canonicalChildProfileDir, canonicalGitHookDir, ...(brokerDir ? [brokerDir] : []), delegateAgentDir],
      deniedReadPaths: [canonicalChildProfileDir, ...(brokerDir ? [brokerDir] : []), delegateAgentDir],
    });
    writeFileSync(profilePath, profile, { encoding: "utf8", mode: 0o400, flag: "wx" });
    chmodSync(profilePath, 0o400);
    const syntax = spawnSync("/usr/bin/sandbox-exec", ["-f", profilePath, "/usr/bin/true"], {
      encoding: "utf8",
      stdio: "pipe",
      timeout: 5000,
    });
    if (syntax.error || syntax.status !== 0) {
      throw new Error("session Seatbelt profile failed validation: " + String(syntax.error?.message || syntax.stderr || syntax.status));
    }
    const executorEnv = {
      PATH: process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin",
      HOME: home,
      TMPDIR: tmp,
      TMP: tmp,
      TEMP: tmp,
      LANG: process.env.LANG || "en_US.UTF-8",
      PI_DESK_SESSION_CWD: cwd,
    };
    worker = spawn("/usr/bin/sandbox-exec", ["-f", profilePath, process.execPath, SESSION_EXECUTOR_SCRIPT], {
      cwd,
      env: executorEnv,
      detached: true,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const session = {
      id: message.sessionId,
      capability,
      cwd,
      roots: [...policy.projectRoots],
      profilePath,
      scratch,
      tmp,
      home,
      worker,
      pending: new Map(),
      outputBuffer: "",
      lastUsedAt: Date.now(),
    };
    sessionsByCapability.set(capability, session);
    sessionsById.set(session.id, session);
    active.add(worker);
    worker.stdout.setEncoding("utf8");
    worker.stdout.on("data", (chunk) => {
      session.outputBuffer += chunk;
      if (session.outputBuffer.length > MAX_FRAME * 2) return cleanupSession(session);
      let newline;
      while ((newline = session.outputBuffer.indexOf("\n")) >= 0) {
        const line = session.outputBuffer.slice(0, newline);
        session.outputBuffer = session.outputBuffer.slice(newline + 1);
        if (!line) continue;
        let response;
        try { response = JSON.parse(line); } catch { cleanupSession(session); return; }
        const pending = session.pending.get(response.id);
        if (!pending) continue;
        session.pending.delete(response.id);
        writeSessionResult(pending, {
          type: "filesystem-result",
          id: response.id,
          ...(typeof response.error === "string"
            ? { error: response.error, ...(typeof response.code === "string" ? { code: response.code } : {}) }
            : { result: response.result }),
        });
      }
    });
    worker.stderr.on("data", (chunk) => process.stderr.write("[pi-desk session executor] " + String(chunk)));
    worker.once("error", () => cleanupSession(session));
    worker.once("exit", () => cleanupSession(session));
    writeSessionResult(socket, { type: "session-registered", capability });
  } catch (error) {
    if (worker?.pid) { try { process.kill(-worker.pid, "SIGKILL"); } catch {} }
    try { unlinkSync(profilePath); } catch {}
    try { rmSync(scratch, { recursive: true, force: true }); } catch {}
    writeSessionResult(socket, { type: "error", message: "could not start session executor: " + (error instanceof Error ? error.message : String(error)) });
  }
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
        if (!authorizeToken(message.token)) {
          writeFrame(socket, { type: "error", message: "unauthorized child-launch request" });
          socket.end();
          return;
        }
        if (message.type === "register-session") {
          registerSession(message, socket);
          return;
        }
        if (message.type === "close-session") {
          const session = sessionsByCapability.get(message.capability);
          if (session) cleanupSession(session);
          return writeSessionResult(socket, { type: "session-closed" });
        }
        if (message.type === "filesystem") {
          const session = sessionsByCapability.get(message.capability);
          if (!session || typeof message.requestId !== "string" || !/^[0-9a-f-]{36}$/i.test(message.requestId)
            || !["read-buffer", "read-chunk", "access", "detect-image", "write-file", "mkdir", "exists", "stat", "readdir", "glob", "grep"].includes(message.operation)
            || !message.params || typeof message.params !== "object" || Array.isArray(message.params)) {
            return writeSessionResult(socket, { type: "error", message: "invalid or unauthorized filesystem request" });
          }
          if (session.pending.has(message.requestId)) {
            return writeSessionResult(socket, { type: "error", message: "duplicate filesystem request id" });
          }
          session.lastUsedAt = Date.now();
          session.pending.set(message.requestId, socket);
          socket.once("close", () => session.pending.delete(message.requestId));
          session.worker.stdin.write(JSON.stringify({
            id: message.requestId,
            operation: message.operation,
            params: message.params,
            cwd: session.cwd,
          }) + "\n");
          return;
        }
        if (message.type === "git-transport") {
          let cwd;
          try { cwd = realpathSync(message.cwd); } catch {
            writeFrame(socket, { type: "error", message: "Git working directory does not exist" }); socket.end(); return;
          }
          if (!canonicalRoots.some((root) => inside(root, cwd))) {
            writeFrame(socket, { type: "error", message: "Git working directory is outside approved project roots" }); socket.end(); return;
          }
          try {
            if (!process.env.HOME) throw new Error("host HOME is unavailable for SSH host-key verification");
            const request = parseGitSshArguments(message.args);
            const sshArgs = buildGitHubSshArguments(request, process.env.HOME);
            const sshEnv = {
              PATH: process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin", HOME: process.env.HOME,
              ...(process.env.USER ? { USER: process.env.USER } : {}),
              ...(process.env.LOGNAME ? { LOGNAME: process.env.LOGNAME } : {}),
              ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
              ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}),
            };
            child = spawn("/usr/bin/ssh", sshArgs, { cwd, env: sshEnv, detached: true, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
            active.add(child);
            forwardOutput(child.stdout, socket, "stdout");
            forwardOutput(child.stderr, socket, "stderr");
            child.once("error", (error) => writeFrame(socket, { type: "error", message: error.message }));
            child.once("close", (code, signal) => { active.delete(child); writeFrame(socket, { type: "exit", code, signal }); socket.end(); });
          } catch (error) {
            writeFrame(socket, { type: "error", message: error instanceof Error ? error.message : String(error) }); socket.end();
          }
          continue;
        }
        if (message.type !== "start") {
          writeFrame(socket, { type: "error", message: "unsupported child-launch request" }); socket.end(); return;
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
        const session = typeof message.sessionCapability === "string" ? sessionsByCapability.get(message.sessionCapability) : null;
        if (typeof message.sessionCapability === "string" && !session) {
          writeFrame(socket, { type: "error", message: "unauthorized session execution capability" });
          socket.end();
          return;
        }
        const approvedRoots = session ? session.roots : canonicalRoots;
        if (!approvedRoots.some((root) => inside(root, cwd))) {
          writeFrame(socket, { type: "error", message: "working directory is outside approved session roots" });
          socket.end();
          return;
        }
        try {
          const childEnv = safeEnvironment(message.env, cwd);
          if (session) {
            childEnv.HOME = session.home;
            childEnv.TMPDIR = session.tmp;
            childEnv.TMP = childEnv.TMPDIR;
            childEnv.TEMP = childEnv.TMPDIR;
            childEnv.PI_DESK_SANDBOX_SCRATCH = session.scratch;
            session.lastUsedAt = Date.now();
          }
          child = spawn("/usr/bin/sandbox-exec", ["-f", session ? session.profilePath : canonicalProfilePath, message.command, ...message.args], {
            cwd,
            env: childEnv,
            detached: true,
            shell: false,
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe"],
          });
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
