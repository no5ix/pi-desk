#!/usr/bin/env node
/**
 * Per-session sandbox executor.
 *
 * One executor process exists per active worker session. It is spawned by the
 * trusted child launcher (bin/child-launcher.mjs) under /usr/bin/sandbox-exec
 * with the session's immutable Seatbelt profile, so everything it does — file
 * reads/writes and the shell commands it spawns, including whole process trees
 * — runs under that one session's OS-level permissions. Children inherit the
 * profile by OS construction (Seatbelt covers the process tree).
 *
 * The executor is deliberately NOT a Pi runtime: it imports no session, model,
 * provider, auth, extension, or MCP code. It imports only the vendored tool
 * bundle (lib/sandbox/vendor/session-tools.bundle.mjs), which carries pi's
 * built-in read/write/edit/grep/find/ls implementations and the local bash
 * operations, so tool semantics (truncation, line numbers, encoding, ripgrep
 * search, patch application) match pi exactly. The RPC surface is fixed:
 *
 *   {op:'hello', token, lease?}              authenticate the connection; `lease: true`
 *                                            claims the executor's single lease
 *   {op:'tool', id, tool, args, cwd, opts}   run one built-in fs tool
 *   {op:'bash', id, command, cwd, env, timeout}  run a shell command, streaming
 *   {op:'bash.kill', id}                     abort one bash run (kills the tree)
 *   {op:'bash.stdin', id, data}              base64 stdin chunk ('' = stdin end)
 *   {op:'cancel', id}                        abort one running tool call
 *   {op:'ping'}                              liveness
 *
 * Security invariants (do not weaken):
 *  - No profile, path root, session id, or policy is accepted from the wire.
 *    The policy was fixed at spawn; a policy change means a new executor.
 *  - The model never talks to this socket. The connection is authenticated by
 *    a per-executor token handed through fd 3 at spawn (unlinked after) and
 *    held only by the runtime's trusted session registry.
 *  - The executor never executes model-supplied code. The only executable
 *    string is the bash command, exactly as pi's own bash tool spawns it.
 *  - On owner death, lease close, or signal, every live process tree is killed
 *    and the process exits; other sessions' executors are untouched.
 *  - Retirement is explicit: the registry's `lease: true` connection is the
 *    liveness signal, and only its close means "this generation is retired".
 *    Any other authenticated connection is work traffic - closing one is a
 *    client disconnect and must never retire a live executor, tear down its
 *    process group, or let the launcher unlink the profile the session is
 *    still running under.
 */

import { chmodSync, closeSync, readFileSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import { randomUUID, timingSafeEqual } from "node:crypto";
import {
  createFrameReader,
  encodeFrame,
  validateToolRequest,
  SESSION_TOOLS,
} from "../lib/sandbox/session-protocol.mjs";
import {
  createReadTool,
  createWriteTool,
  createEditTool,
  createGrepTool,
  createFindTool,
  createLsTool,
  createLocalBashOperations,
} from "../lib/sandbox/vendor/session-tools.bundle.mjs";
import { createPluginWorkerHost } from "../lib/sandbox/plugin-worker-host.mjs";
import { validatePluginWorkerRequest } from "../lib/sandbox/plugin-worker-protocol.mjs";

const MAX_BASH_RUNS = 32;
const MAX_TOOL_RUNS = 64;

const [socketPath, ownerPidText, tempDir, defaultCwd] = process.argv.slice(2);
const ownerPid = Number(ownerPidText);
let token = "";
try {
  const bootstrap = JSON.parse(readFileSync(3, "utf8"));
  token = typeof bootstrap.token === "string" ? bootstrap.token : "";
} catch {
} finally {
  try { closeSync(3); } catch {}
}
if (!socketPath || !token || !tempDir || !defaultCwd || !Number.isSafeInteger(ownerPid) || ownerPid <= 0) {
  process.stderr.write("pi-desk session executor: invalid startup configuration\n");
  process.exit(64);
}

// Keep the Git broker capability in the executor closure. No shell exists at
// startup, so these credentials leave process.env here; every execution path
// re-arms them beside the command it starts (the Bash op below, and the hosted
// plugin worker through armGitBrokerForPluginWorker, which is the only way a
// plugin-spawned shell receives them).
const gitBrokerEnv = {};
for (const key of [
  "PI_DESK_GIT_COMMAND_SOCKET",
  "PI_DESK_GIT_COMMAND_TOKEN",
  "PI_DESK_GIT_COMMAND_SCRIPT",
  "PI_DESK_GIT_COMMAND_NODE",
  "PI_DESK_GIT_COMMAND_SHIM_DIR",
]) {
  if (typeof process.env[key] === "string") gitBrokerEnv[key] = process.env[key];
  delete process.env[key];
}

/**
 * The hosted plugin worker (codemode, ctx_execute, installed extensions) runs
 * in this process and spawns its own shell children, and those children
 * inherit THIS process's environment. Every execution path of this session
 * follows the same security policy: `git` uses the host Git broker (the
 * launcher states the rule for task children, bin/child-launcher.mjs). So the
 * broker coordinates and the shim directory are armed on process.env before
 * the extension set loads, and `git` resolves to bin/git, the only Git this
 * session's profile may exec.
 *
 * This grants no new capability. The bearer names THIS session's broker socket,
 * and every Bash child of this session already inherits the same value (the
 * launcher's own comment: "it is in the executor's environment and every Bash
 * child inherits it"); a foreign session still cannot read it, which is the
 * kernel's process-env privacy, asserted by the launcher integration test.
 * Direct Git binaries stay exec-denied and unreadable, so nothing bypasses the
 * broker's command policy, push preflight, and protected-ref checks.
 */
function armGitBrokerForPluginWorker() {
  const {
    PI_DESK_GIT_COMMAND_SOCKET: socket,
    PI_DESK_GIT_COMMAND_TOKEN: token,
    PI_DESK_GIT_COMMAND_SCRIPT: script,
    PI_DESK_GIT_COMMAND_NODE: node,
    PI_DESK_GIT_COMMAND_SHIM_DIR: shimDir,
  } = gitBrokerEnv;
  if (!socket || !token || !script || !node || !shimDir) return;
  process.env.PI_DESK_GIT_COMMAND_SOCKET = socket;
  process.env.PI_DESK_GIT_COMMAND_TOKEN = token;
  process.env.PI_DESK_GIT_COMMAND_SCRIPT = script;
  process.env.PI_DESK_GIT_COMMAND_NODE = node;
  process.env.PI_DESK_GIT_COMMAND_SHIM_DIR = shimDir;
  const entries = String(process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin").split(":");
  if (!entries.includes(shimDir)) process.env.PATH = [shimDir, ...entries].join(":");
}

const bashOperations = createLocalBashOperations();
const toolFactories = {
  read: (cwd, opts) => createReadTool(cwd, { read: { autoResizeImages: opts?.autoResizeImages === true, resizeOptions: opts?.resizeOptions } }),
  write: (cwd) => createWriteTool(cwd),
  edit: (cwd) => createEditTool(cwd),
  grep: (cwd) => createGrepTool(cwd),
  find: (cwd) => createFindTool(cwd),
  ls: (cwd) => createLsTool(cwd),
};

const toolCache = new Map();
function getTool(name, cwd, opts) {
  const resizeKey = opts ? JSON.stringify(opts) : "";
  const key = name + "\u0000" + cwd + "\u0000" + resizeKey;
  let tool = toolCache.get(key);
  if (!tool) {
    const factory = toolFactories[name];
    if (!factory) throw new Error("unsupported session tool");
    tool = factory(cwd, opts ?? {});
    toolCache.set(key, tool);
  }
  return tool;
}

/** Live work, keyed so kill/cancel reach exactly one run of THIS session. */
const active = {
  tools: new Map(), // id -> AbortController
  pluginTools: new Map(), // id -> { controller, hostRequests }
  bash: new Map(),  // id -> { controller }
};
let shuttingDown = false;
const pluginHostRequests = new Map();
const pluginWorker = createPluginWorkerHost({
  sendEvent: (frame) => {
    if (!leaseSocket || leaseSocket.destroyed) throw new Error("session executor lease is unavailable for plugin events");
    leaseSocket.write(encodeFrame({ type: "plugin-event", ...frame }));
  },
  executeTool: async (name, args, options = {}) => {
    const factory = toolFactories[name];
    if (!factory) throw new Error("nested tool is not available inside the session executor: " + name);
    const tool = getTool(name, typeof options.cwd === "string" ? options.cwd : defaultCwd, {});
    return tool.execute("plugin-nested:" + randomUUID(), args, options.signal, options.onUpdate, {});
  },
});
// The registry's lease: exactly one authenticated connection that declared
// `lease: true` at hello. Its close is the runtime's retirement signal.
// Every other authenticated connection is work traffic and never retires
// the executor; a second lease claim over a live lease is refused.
let leaseSocket = null;

function authorizeToken(candidate) {
  if (typeof candidate !== "string") return false;
  const left = Buffer.from(candidate);
  const right = Buffer.from(token);
  return left.length === right.length && timingSafeEqual(left, right);
}

function handle(socket) {
  let authenticated = false;
  const finish = () => {
    // Only the lease carries retirement. Closing a non-lease connection (an
    // extra RPC client that connects, works, and disconnects) leaves a live
    // executor and its launcher-owned profile untouched.
    if (socket === leaseSocket) {
      leaseSocket = null;
      shutdown("lease closed");
    }
  };
  socket.on("close", finish);
  socket.on("error", () => {});
  createFrameReader(socket, (line) => {
    let message;
    try { message = JSON.parse(line); } catch {
      socket.write(encodeFrame({ type: "error", message: "invalid request frame" }));
      socket.destroy();
      return;
    }
    if (!authenticated) {
      if (message?.op !== "hello" || !authorizeToken(message.token)) {
        socket.write(encodeFrame({ type: "error", message: "unauthorized session-executor request" }));
        socket.end();
        return;
      }
      authenticated = true;
      if (message.lease === true && leaseSocket !== socket) {
        if (leaseSocket) {
          // Exactly one lease per executor. The registry opens one RPC
          // connection per executor, so a second claim is a client bug; refuse
          // it loudly rather than let it hand the retirement signal to a
          // throwaway connection.
          socket.write(encodeFrame({ type: "error", message: "the session executor already has a lease connection" }));
          socket.end();
          return;
        }
        leaseSocket = socket;
      }
      socket.write(encodeFrame({ type: "ready", tools: SESSION_TOOLS, lease: leaseSocket === socket }));
      return;
    }
    if (shuttingDown) {
      socket.write(encodeFrame({ type: "error", id: message?.id, message: "session executor is shutting down" }));
      return;
    }
    void dispatch(socket, message);
  }, () => {
    socket.write(encodeFrame({ type: "error", message: "request frame exceeded the limit" }));
  });
}

// The Resource dashboard's read of this process. The numbers are the executor's
// own counters (process.pid/ppid, uptime, cpuUsage, memoryUsage) and the counts
// of its live work; the CPU percent is a delta over the executor's own clock
// between consecutive status calls, so the first answer says "unknown" and never
// a made-up figure. Nothing on this path reads a transcript, a path, a token, or
// any other session's state.
const bootedAt = Date.now();
let lastCpu = null;
function selfCpuPercent() {
  const now = Date.now();
  const usage = process.cpuUsage();
  const previous = lastCpu;
  lastCpu = { at: now, user: usage.user, system: usage.system };
  if (!previous || now <= previous.at) return null;
  const cpuMicros = (usage.user - previous.user) + (usage.system - previous.system);
  if (cpuMicros < 0) return null;
  return Math.round((cpuMicros / ((now - previous.at) * 10)) * 10) / 10;
}

async function dispatch(socket, message) {
  if (!message || typeof message !== "object") return;
  if (message.op === "ping") {
    socket.write(encodeFrame({ type: "pong", id: message.id }));
    return;
  }
  if (message.op === "status") {
    const memory = process.memoryUsage();
    socket.write(encodeFrame({
      type: "status",
      id: message.id,
      pid: process.pid,
      ppid: process.ppid,
      uptimeMs: Math.max(0, Date.now() - bootedAt),
      cpuPct: selfCpuPercent(),
      rss: memory.rss,
      heapUsed: memory.heapUsed,
      bashRuns: active.bash.size,
      toolRuns: active.tools.size + active.pluginTools.size,
      shuttingDown,
    }));
    return;
  }
  if (message.op === "plugin.host-response") {
    const pending = pluginHostRequests.get(message.requestId);
    if (pending) {
      clearTimeout(pending.timer);
      pluginHostRequests.delete(message.requestId);
      pending.run?.hostRequests?.delete(message.requestId);
      if (message.ok === true) pending.resolve(message.result);
      else pending.reject(new Error(String(message.error ?? "plugin host request failed")));
    }
    return;
  }
  if (message.op === "cancel") {
    const controller = active.tools.get(message.id) ?? active.pluginTools.get(message.id)?.controller;
    if (controller) controller.abort();
    socket.write(encodeFrame({ type: "cancelled", id: message.id }));
    return;
  }
  if (message.op === "bash.kill") {
    const run = active.bash.get(message.id);
    if (run) run.controller.abort();
    socket.write(encodeFrame({ type: "killed", id: message.id }));
    return;
  }
  if (message.op === "bash.stdin") {
    // pi's bash tool has no stdin channel; accepted and ignored so the
    // protocol stays a fixed, closed set.
    return;
  }
  if (message.op === "plugins.init" || message.op === "plugins.call"
    || message.op === "plugins.event" || message.op === "plugins.bus" || message.op === "plugins.settings"
    || message.op === "plugins.shutdown") {
    const check = validatePluginWorkerRequest(message);
    if (!check.ok) {
      socket.write(encodeFrame({ type: "result", id: message.id, ok: false, error: check.error }));
      return;
    }
    if (message.op === "plugins.init") {
      try {
        // Plugin-spawned shells (a ctx_execute `sh`, a codemode script's child)
        // build their environment from process.env; arm this session's Git
        // broker before the extensions load so `git` reaches the broker there.
        armGitBrokerForPluginWorker();
        const result = await pluginWorker.initialize(message);
        socket.write(encodeFrame({ type: "result", id: message.id, ok: true, result }));
      } catch (error) {
        try { await pluginWorker.shutdown(); } catch {}
        socket.write(encodeFrame({ type: "result", id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }
    if (message.op === "plugins.shutdown") {
      try {
        await pluginWorker.shutdown();
        socket.write(encodeFrame({ type: "result", id: message.id, ok: true, result: { stopped: true } }));
      } catch (error) {
        socket.write(encodeFrame({ type: "result", id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }
    if (message.op === "plugins.settings") {
      try {
        await pluginWorker.setSettings(message.settings ?? {});
        socket.write(encodeFrame({ type: "result", id: message.id, ok: true, result: { synced: true } }));
      } catch (error) {
        socket.write(encodeFrame({ type: "result", id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }
    if (message.op === "plugins.call") {
      if (active.pluginTools.size >= MAX_TOOL_RUNS) {
        socket.write(encodeFrame({ type: "result", id: message.id, ok: false, error: "session plugin worker is at its concurrent-call limit" }));
        return;
      }
      const controller = new AbortController();
      const hostRequests = new Map();
      const run = { controller, hostRequests };
      active.pluginTools.set(message.id, run);
      const requestHost = (method, args) => new Promise((resolve, reject) => {
        const requestId = randomUUID();
        const timeoutMs = method.startsWith("ui.") || method.startsWith("model.") ? 300000 : 30000;
        const timer = setTimeout(() => {
          hostRequests.delete(requestId);
          pluginHostRequests.delete(requestId);
          reject(new Error("plugin host request timed out"));
        }, timeoutMs);
        timer.unref?.();
        const pending = { resolve, reject, timer, run, method };
        hostRequests.set(requestId, pending);
        pluginHostRequests.set(requestId, pending);
        socket.write(encodeFrame({ type: "plugin-request", id: message.id, requestId, method, args }));
      });
      try {
        const result = await pluginWorker.call(message, controller.signal, (partial) => {
          socket.write(encodeFrame({ type: "plugin-output", id: message.id, partial }));
        }, requestHost);
        socket.write(encodeFrame({ type: "result", id: message.id, ok: true, result }));
      } catch (error) {
        socket.write(encodeFrame({ type: "result", id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) }));
      } finally {
        active.pluginTools.delete(message.id);
      }
      return;
    }
    const controller = new AbortController();
    const hostRequests = new Map();
    const run = { controller, hostRequests };
    active.pluginTools.set(message.id, run);
    const requestHost = (method, args) => new Promise((resolve, reject) => {
      const requestId = randomUUID();
      const timeoutMs = method.startsWith("ui.") || method.startsWith("model.") ? 300000 : 30000;
      const timer = setTimeout(() => {
        hostRequests.delete(requestId);
        pluginHostRequests.delete(requestId);
        reject(new Error("plugin host request timed out"));
      }, timeoutMs);
      timer.unref?.();
      const pending = { resolve, reject, timer, run, method };
      hostRequests.set(requestId, pending);
      pluginHostRequests.set(requestId, pending);
      socket.write(encodeFrame({ type: "plugin-request", id: message.id, requestId, method, args }));
    });
    try {
      const result = message.op === "plugins.bus"
        ? await pluginWorker.emitBus(message, controller.signal, requestHost)
        : await pluginWorker.emit(message, controller.signal, requestHost);
      socket.write(encodeFrame({ type: "result", id: message.id, ok: true, result }));
    } catch (error) {
      socket.write(encodeFrame({ type: "result", id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) }));
    } finally {
      active.pluginTools.delete(message.id);
    }
    return;
  }
  if (message.op === "tool") {
    const check = validateToolRequest(message);
    if (!check.ok) {
      socket.write(encodeFrame({ type: "result", id: message.id, ok: false, error: check.error }));
      return;
    }
    if (active.tools.size >= MAX_TOOL_RUNS) {
      socket.write(encodeFrame({ type: "result", id: message.id, ok: false, error: "session executor is at its tool-call limit" }));
      return;
    }
    const controller = new AbortController();
    active.tools.set(message.id, controller);
    try {
      const tool = getTool(message.tool, message.cwd, message.opts);
      // ctx is an intentional empty stub: pi's fs tools do not need session state;
      // the runtime-side relay applies the only ctx-dependent display detail
      // (imageUnsupportedByModel) with the real model in hand.
      const result = await tool.execute(message.id, message.args, controller.signal, undefined, {});
      socket.write(encodeFrame({ type: "result", id: message.id, ok: true, result }));
    } catch (error) {
      socket.write(encodeFrame({ type: "result", id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) }));
    } finally {
      active.tools.delete(message.id);
    }
    return;
  }
  if (message.op === "bash") {
    const check = validateToolRequest(message);
    if (!check.ok) {
      socket.write(encodeFrame({ type: "result", id: message.id, ok: false, error: check.error }));
      return;
    }
    if (active.bash.size >= MAX_BASH_RUNS) {
      socket.write(encodeFrame({ type: "result", id: message.id, ok: false, error: "session executor is at its concurrent-command limit" }));
      return;
    }
    const controller = new AbortController();
    // TMPDIR and HOME are enforced by the host, never by the request: a
    // session's shell writes temp data and dotfiles only into its own private
    // directory (the profile denies the shared scratch home to this executor).
    const env = { ...(message.env ?? {}) };
    for (const key of Object.keys(env)) {
      if (typeof env[key] !== "string") delete env[key];
    }
    env.TMPDIR = tempDir;
    env.TMP = tempDir;
    env.TEMP = tempDir;
    env.HOME = tempDir;
    // Ordinary Git commands use the authenticated host broker. The actual Git
    // process receives a separate host-built profile with the linked worktree's
    // common metadata directory; this executor itself never gets that allowance.
    const gitShimDir = gitBrokerEnv.PI_DESK_GIT_COMMAND_SHIM_DIR;
    if (typeof gitShimDir === "string" && gitShimDir) {
      env.PATH = gitShimDir + ":" + (env.PATH || process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin");
      for (const key of [
        "PI_DESK_GIT_COMMAND_SOCKET",
        "PI_DESK_GIT_COMMAND_TOKEN",
        "PI_DESK_GIT_COMMAND_SCRIPT",
        "PI_DESK_GIT_COMMAND_NODE",
      ]) {
        if (typeof gitBrokerEnv[key] === "string") env[key] = gitBrokerEnv[key];
      }
    }
    const run = { controller };
    active.bash.set(message.id, run);
    socket.write(encodeFrame({ type: "accepted", id: message.id }));
    try {
      const result = await bashOperations.exec(message.command, message.cwd, {
        onData: (data) => {
          socket.write(encodeFrame({ type: "output", id: message.id, data: data.toString("base64") }));
        },
        signal: controller.signal,
        timeout: message.timeout,
        env,
        stdin: true,
      });
      socket.write(encodeFrame({ type: "exit", id: message.id, exitCode: result?.exitCode ?? null }));
    } catch (error) {
      socket.write(encodeFrame({ type: "exit", id: message.id, exitCode: null, error: error instanceof Error ? error.message : String(error) }));
    } finally {
      active.bash.delete(message.id);
    }
    return;
  }
  socket.write(encodeFrame({ type: "error", id: message.id, message: "unsupported session op" }));
}

function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const controller of active.tools.values()) controller.abort();
  for (const run of active.pluginTools.values()) run.controller.abort();
  for (const pending of pluginHostRequests.values()) {
    clearTimeout(pending.timer);
    pending.reject(new Error("session executor is shutting down"));
  }
  pluginHostRequests.clear();
  for (const run of active.bash.values()) run.controller.abort();
  try { server.close(); } catch {}
  try { unlinkSync(socketPath); } catch {}
  process.stdout.write("pi-desk session executor exiting: " + reason + "\n");
  // Let plugin shutdown hooks release resources, but never keep a dead session
  // process alive indefinitely if an extension fails to settle.
  void Promise.race([
    pluginWorker.shutdown(),
    new Promise((resolve) => setTimeout(resolve, 1500)),
  ]).finally(() => {
    // Give aborted process trees a beat to die; the launcher's monitor is the backstop.
    setTimeout(() => process.exit(0), 200).unref?.();
  });
}

const server = createServer(handle);
server.on("error", (error) => {
  process.stderr.write("pi-desk session executor: " + error.message + "\n");
  process.exitCode = 1;
});
server.listen(socketPath, () => {
  try { chmodSync(socketPath, 0o600); } catch {}
  process.stdout.write("pi-desk session executor ready\n");
});

function ownerAlive() {
  try { process.kill(ownerPid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}
const monitor = setInterval(() => {
  if (ownerAlive()) return;
  shutdown("owner runtime is gone");
}, 2000);
monitor.unref?.();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => shutdown(signal));
}
