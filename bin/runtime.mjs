#!/usr/bin/env node
// The Pi SDK runtime supervisor: start, stop, adopt, report.
//
// This file is plain JavaScript on purpose. The runtime is TypeScript, and a launcher written in
// TypeScript cannot start the thing that runs TypeScript: the supervisor has to be loadable by a
// bare `node`, including in the one moment that matters most - when the runtime is not running
// and the app is being started from a shell.
//
// The contract this enforces:
//
//   - **One runtime per checkout.** The endpoint record is probed first. If a live runtime
//     answers, it is adopted - never killed, never duplicated. That is what makes `npm run dev`
//     safe to press twice, and what lets a second web process share a runtime.
//   - **Detached by default.** A detached runtime is not in the web process's process group, so
//     Ctrl-C in a terminal, a Next config restart, `next build`, and a dev-server exit do not
//     reach it. A detached process has no terminal, so its log is a file.
//   - **Only this tool stops a runtime.** `stop` asks the runtime itself, over its socket, with
//     the endpoint token. There is no kill-by-name, no sweep of a temp directory, and nothing that
//     can stop a runtime a terminal in another checkout started.
//   - **Stale is computed, never assumed.** A runtime that no longer answers is a stale record,
//     and the runtime removes its own record when it exits; the supervisor's probe decides.
//
// Logs are files under the runtime state directory, not a pipe: a detached process's pipe is a
// broken-pipe death sentence the moment its parent goes away.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import runtimeLog from "./runtime-log.js";

const { createRuntimeLogManager } = runtimeLog;

import { formatInstallStamp, installStampDrift, isInstallDriftActionable, readInstallStamp } from "../lib/runtime-install-stamp.mjs";
import { formatBytes, formatDuration, memoryEnvSummary } from "../lib/runtime-memory-settings.mjs";
import { buildWorkerPlan, materializeBrokerSnapshotFiles, openCredentialSnapshot, readWorkerSandboxStatus } from "../lib/sandbox/launch.mjs";
import { defaultHome, expandHome } from "../lib/sandbox/core.mjs";

export const RUNTIME_SUBDIR = "pi-desk";
export const RUNTIME_DIR_NAME = "runtime";
const SUPERVISOR_FILE = "supervisor.json";
export const LOG_MAX_BYTES = 2 * 1024 * 1024;
export const LOG_KEEP_BYTES = 1024 * 1024;

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
export { REPO_ROOT };

/** The state directory, shared with lib/runtime-endpoint.ts (pinned by lib/runtime-endpoint.test.mjs). */
export function runtimeStateDir(env = process.env) {
  const explicit = env.PI_RUNTIME_STATE_DIR;
  if (explicit) return resolve(explicit);
  const agentDir = env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(agentDir, RUNTIME_SUBDIR, RUNTIME_DIR_NAME);
}

/** The per-checkout key, shared with lib/runtime-endpoint.ts. */
export function runtimeKeyFor(cwd) {
  let real = resolve(cwd);
  try {
    real = realpathSync(cwd);
  } catch {
    // The checkout may not exist yet in a test; the resolved path still keys it consistently.
  }
  return createHash("sha256").update(real).digest("hex").slice(0, 16);
}

export function runtimeEndpointPath(cwd, env = process.env) {
  return join(runtimeStateDir(env), `endpoint-${runtimeKeyFor(cwd)}.json`);
}

/** The socket directory, shared with lib/runtime-endpoint.ts: the shortest one that fits `sun_path`. */
export function runtimeSocketDir(env = process.env) {
  if (env.PI_RUNTIME_SOCKET_DIR) return resolve(env.PI_RUNTIME_SOCKET_DIR);
  const root = existsSync("/tmp") ? "/tmp" : resolve(tmpdir());
  const uid = typeof process.getuid === "function"
    ? String(process.getuid())
    : createHash("sha256").update(env.USER || env.USERNAME || homedir()).digest("hex").slice(0, 8);
  return join(root, "pi-desk", uid);
}

/**
 * The socket path, shared with lib/runtime-endpoint.ts.
 *
 * The name carries the state directory as well as the project root, because the endpoint record -
 * the only thing that proves a runtime is *this* checkout's - lives in the state directory. Keyed by
 * the project root alone, two checkouts with different `PI_CODING_AGENT_DIR` compute one socket path
 * and cannot see each other's record, so both conclude "nothing is running" and the second bind
 * steals the first one's address.
 */
export function runtimeSocketPath(cwd, env = process.env) {
  if (env.PI_RUNTIME_TRANSPORT === "tcp") return null;
  if (process.platform === "win32" && env.PI_RUNTIME_TRANSPORT !== "unix") return null;
  const namespace = createHash("sha256").update(resolve(runtimeStateDir(env))).digest("hex").slice(0, 8);
  return join(runtimeSocketDir(env), `r${runtimeKeyFor(cwd)}-${namespace}.sock`);
}

function supervisorPath(env) {
  return join(runtimeStateDir(env), SUPERVISOR_FILE);
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, path);
  return value;
}

/** One runtime's log file. Every runtime has its own; nothing shares a log. */
export function runtimeLogPath(cwd, env = process.env) {
  return join(runtimeStateDir(env), `runtime-${runtimeKeyFor(cwd)}.log`);
}

export function combinedRuntimeLogPath(cwd, env = process.env) {
  return join(runtimeStateDir(env), `combined-${runtimeKeyFor(cwd)}.log`);
}

export function gatewayLogPath(cwd, env = process.env) {
  return join(runtimeStateDir(env), `gateway-${runtimeKeyFor(cwd)}.log`);
}

export function childLauncherLogPath(cwd, env = process.env) {
  return join(runtimeStateDir(env), `child-launcher-${runtimeKeyFor(cwd)}.log`);
}

/**
 * The Next.js server's own log, keyed by the same checkout as the runtime's.
 *
 * The gateway starts a web launcher (`scripts/dev-server.mjs` / `scripts/start-server.mjs`) and
 * the launcher starts `next` with inherited stdio (runtime/gateway.ts's `nextLauncherSpawn`). A
 * foreground runtime's stdio is the terminal, so the server's words went to the terminal; a
 * `--bg` runtime's stdio is `runtimeLogPath`, so every Next.js line landed in the runtime's log
 * beside its own, with nothing naming it. The server gets a file of its own,
 * `next-<checkout key>.log`, in the same state directory.
 *
 * `PI_WEB_NEXT_LOG` moves the file; `PI_WEB_NEXT_LOG=off` declines it and the server's stdio
 * stays inherited exactly as before.
 */
export function nextServerLogPath(cwd, env = process.env) {
  const explicit = env.PI_WEB_NEXT_LOG;
  if (explicit === "off" || explicit === "0") return null;
  if (explicit) return resolve(explicit);
  return join(runtimeStateDir(env), `next-${runtimeKeyFor(cwd)}.log`);
}

/**
 * Open the server's log for append at the runtime log's rotation bound, returning
 * `{ path, fd }` (null when the log is declined). A launcher with no terminal hands the fd
 * straight to `next`; a launcher attached to one streams into it and forwards the same bytes
 * to the terminal (bin/server-log.js).
 */
export function openNextServerLog(cwd, env = process.env) {
  const logPath = nextServerLogPath(cwd, env);
  if (!logPath) return null;
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
  rotateLogFile(logPath);
  return { path: logPath, fd: openSync(logPath, "a"), combinedPath: combinedRuntimeLogPath(cwd, env) };
}

export function readEndpointRecord(cwd, env = process.env) {
  return readJson(runtimeEndpointPath(cwd, env));
}

export function readSupervisorState(env = process.env) {
  return readJson(supervisorPath(env));
}

export function writeSupervisorState(value, env = process.env) {
  return writeJson(supervisorPath(env), value, env);
}

/** Live means: the pid exists and the endpoint's socket answers `/health`. */
export async function probeEndpoint(record, timeoutMs = 1500) {
  if (!record) return { live: false, reason: "no endpoint record" };
  if (record.pid && !pidAlive(record.pid)) return { live: false, reason: `pid ${record.pid} is not running` };
  try {
    const info = await requestRuntime(record, "GET", "/health", null, timeoutMs);
    return { live: true, info };
  } catch (error) {
    return { live: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Why this live runtime is not built from the install tree that is on disk now, or null.
 *
 * `/health` is an in-memory answer: a runtime whose `node_modules` was replaced answers it perfectly,
 * because a live Node process holds no fd on a module source it has already compiled. The install
 * fingerprint is the fact `/health` cannot fake, so the supervisor can state it - in `status`, on the
 * launcher's adopted line, and in the runtime's own log.
 *
 * This is a **report**, and it has always been a report on this side of the wire: a live runtime is
 * never replaced by the supervisor. An identical rewrite (`npm ci` from an unchanged lockfile) is not
 * even news, because the installed set did not move; a real change is news, phrased as what the user
 * can do about it.
 *
 * A runtime that reports no fingerprint (one started by an older build) is *unknown*, and unknown is
 * never a reason to distrust a working runtime.
 */
export function installDriftReason(record, health, cwd) {
  if (!record) return null;
  const claimed = health?.installStamp ?? record.installStamp ?? null;
  if (!claimed) return null;
  const treeRoot = record.cwd || cwd;
  const found = installStampDrift(claimed, readInstallStamp(treeRoot, { readFile: (path) => readFileSync(path, "utf8") }));
  if (!isInstallDriftActionable(found)) return null;
  return found ? `${found.reason} (runtime pid ${String(record.pid)} booted from ${formatInstallStamp(found.from)}; this checkout's tree is ${formatInstallStamp(found.to)})` : null;
}

/**
 * Is a live process listening on this Unix socket path?
 *
 * A connect to a listener succeeds; a leftover socket file answers `ECONNREFUSED`. This asks the
 * operating system, so it is the only way to see a runtime this state directory has no record of -
 * which is the case the stale-record rules are blind to, and the case a naive start used to steal.
 */
export function socketIsLive(socketPath, timeoutMs = 1500) {
  if (!socketPath || process.platform === "win32" || !existsSync(socketPath)) return Promise.resolve(false);
  return new Promise((resolvePromise) => {
    const socket = net.createConnection({ path: socketPath });
    let settled = false;
    const finish = (live) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolvePromise(live);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists and belongs to someone else.
    return typeof error?.code === "string" && error.code === "EPERM";
  }
}

/** One request over the endpoint's transport, with the endpoint token. */
export function requestRuntime(record, method, path, body, timeoutMs = 5000) {
  return new Promise((resolvePromise, reject) => {
    const payload = body === null || body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
    const options = record.transport === "unix"
      ? { socketPath: record.socketPath, path, method, headers: headers(record, payload) }
      : { host: record.host || "127.0.0.1", port: record.port, path, method, headers: headers(record, payload) };
    const req = http.request(options, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          // A non-JSON answer is the "something else owns this address" case; report it raw.
        }
        if ((res.statusCode ?? 0) >= 400) {
          reject(new Error(`${method} ${path} -> ${String(res.statusCode)} ${text.slice(0, 200)}`));
          return;
        }
        resolvePromise(parsed ?? text);
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`runtime ${method} ${path} timed out after ${String(timeoutMs)}ms`)));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();

    function headers(record, payload) {
      const out = { "x-pi-runtime-token": record.token, "x-pi-protocol": String(record.protocol ?? 1) };
      if (payload) {
        out["content-type"] = "application/json";
        out["content-length"] = String(payload.length);
      }
      return out;
    }
  });
}

const START_ARGS = [
  "--import",
  join(REPO_ROOT, "runtime", "register-hook.mjs"),
  "--expose-gc",
  join(REPO_ROOT, "runtime", "start.mjs"),
];
/**
 * The exact argv every runtime process is started with, in one place.
 *
 * Every launcher and the supervisor use it, and the login-time service does too
 * (`bin/runtime-service.mjs`: `scripts/runtime-service-entry.mjs` spawns with these arguments). A
 * second copy of this list is a service that boots a runtime missing a flag - which fails in a way
 * the user sees only at 03:00, in a log file, for a task that never fired.
 *
 * There is no `--experimental-transform-types` here on purpose. The runtime process loads the app's
 * own TypeScript through Node's built-in **type stripping**, which is stable and warning-free on the
 * engines floor (Node >= 22.19). Transform types is a separate, still-experimental mode that prints
 * `ExperimentalWarning: Transform Types ...` on every boot, and it is only needed for syntax
 * stripping refuses - parameter properties, enums, namespaces, decorators. The app uses none of
 * those, so the flag is dead weight and a permanent startup warning; `runtime/type-stripping.test.mjs`
 * fails the tree the moment any first-party TypeScript reintroduces one, and asserts this argv
 * and the gateway spawn carry no transform flag.
 */
export const RUNTIME_START_ARGS = START_ARGS;

/** The brokered credential snapshot travels on this fd slot; the worker reads it once and closes it. */
export const BROKER_FD_SLOT = 5;

function sandboxAgentDir(env) {
  const raw = env.PI_CODING_AGENT_DIR;
  return raw ? expandHome(raw) : join(homedir(), ".pi", "agent");
}

/**
 * Spawn the Pi SDK runtime as a normal host process. On macOS, prepare the
 * trusted sibling launcher and credential snapshot first; that launcher applies
 * Seatbelt only to per-session executors and their session-owned subprocesses.
 * The runtime itself and its integrations are never launched through sandbox-exec.
 */
function workerSafeEnvironment(source) {
  const safe = {};
  for (const [key, value] of Object.entries(source)) {
    // Provider credentials belong in the brokered agent files, not inherited environment.
    // NODE_OPTIONS can inject arbitrary preload code before the runtime bootstrap.
    // Match complete underscore-delimited credential markers. A substring match for
    // `PAT` also matches `PATH`, which strips the executable search path from the
    // runtime and makes Turbopack's process pool panic when it spawns workers.
    if (/(?:^|_)(?:API_KEY|ACCESS_KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIALS?|PRIVATE_KEY|CLIENT_SECRET|COOKIE|PAT)(?:$|_)/i.test(key)) continue;
    if (/^(?:PI_AGENT_HOME|SSH_AUTH_SOCK|GPG_AGENT_INFO|AWS_PROFILE|KUBECONFIG|DOCKER_CONFIG|AZURE_CONFIG_DIR|CLOUDSDK_CONFIG|GOOGLE_APPLICATION_CREDENTIALS|GIT_ASKPASS|SSH_ASKPASS)$/i.test(key)) continue;
    if (key === "NODE_OPTIONS" || key === "PI_DESK_BROKER_FD" || key === "PI_DESK_BROKER_REQUIRED" || key === "PI_DESK_SESSION_SANDBOX_ACTIVE" || key === "PI_DESK_SANDBOX_PROFILE" || key === "PI_DESK_CHILD_LAUNCH_SOCKET" || key === "PI_DESK_GIT_COMMAND_SOCKET" || key === "PI_DESK_GIT_COMMAND_SCRIPT" || key === "PI_DESK_GIT_COMMAND_NODE" || key === "PI_DESK_GIT_COMMAND_SHIM_DIR" || key === "PI_DESK_GIT_TRANSPORT_SOCKET" || key === "PI_DESK_GIT_TRANSPORT_SESSION_CAPABILITY") continue;
    if (typeof value === "string") safe[key] = value;
  }
  return safe;
}

/**
 * Environment for the trusted child launcher. The launcher builds every session
 * executor's Seatbelt layer from process.env.PI_DESK_SANDBOX_AGENT_DIR
 * (shared-session-storage denials, the agent-dir overlap check, broker delegate
 * denials — bin/child-launcher.mjs reads that variable). workerSafeEnvironment
 * alone never carries it: the variable is minted only in buildWorkerPlan's
 * worker env, and the launcher is spawned from this process, not the worker.
 * Without it the session layer silently lost every agent-dir protection
 * (measured: an executor wrote into ~/.pi/agent/sessions).
 */
export function launcherEnvironment(env = process.env, agentDir = sandboxAgentDir(env)) {
  const safe = workerSafeEnvironment(env);
  // The trusted launcher owns per-session policy only; it does not inherit or
  // advertise a runtime Seatbelt mode/profile.
  delete safe.PI_DESK_SANDBOX;
  delete safe.PI_DESK_SANDBOX_PROFILE;
  delete safe.PI_DESK_SESSION_SANDBOX_ACTIVE;
  return {
    ...safe,
    ...(typeof env.SSH_AUTH_SOCK === "string" && env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: env.SSH_AUTH_SOCK } : {}),
    ...(typeof env.PI_WEB_WORKTREE_BASE_SUFFIX === "string" ? { PI_WEB_WORKTREE_BASE_SUFFIX: env.PI_WEB_WORKTREE_BASE_SUFFIX } : {}),
    PI_DESK_SANDBOX_AGENT_DIR: agentDir,
  };
}

export function spawnRuntimeWorker({ cwd, env = process.env, stdio, detached = false, logPath, logManager }) {
  const agentDir = sandboxAgentDir(env);
  const foregroundOutput = Array.isArray(stdio) && stdio[1] === "pipe" && stdio[2] === "pipe";
  const runtimeEnv = {
    ...workerSafeEnvironment(env),
    PI_RUNTIME_CWD: cwd,
    ...(logPath ? { PI_RUNTIME_LOG: logPath } : {}),
    PI_RUNTIME_PROJECT_ROOT: REPO_ROOT,
    // SSH_AUTH_SOCK is a local agent endpoint, not a provider secret. Runtime
    // integrations run as normal host processes and may legitimately use it;
    // session-owned children receive a strict allowlist that omits this socket.
    ...(typeof env.SSH_AUTH_SOCK === "string" && env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: env.SSH_AUTH_SOCK } : {}),
  };
  // Host marker for background-task storage and fail-closed environment cleanup;
  // it does not enable or imply a runtime Seatbelt profile.
  runtimeEnv.PI_DESK_SANDBOX_AGENT_DIR = agentDir;
  delete runtimeEnv.PI_DESK_SANDBOX;
  delete runtimeEnv.PI_DESK_SANDBOX_PROFILE;
  delete runtimeEnv.PI_DESK_SESSION_SANDBOX_ACTIVE;
  const stdioBase = Array.isArray(stdio)
    ? [...stdio]
    : stdio === "inherit"
      ? ["inherit", "inherit", "inherit"]
      : ["ignore", "pipe", "pipe"];
  const plan = buildWorkerPlan({ cwd, env: runtimeEnv, agentDir, baseStdio: stdioBase });
  if (!plan.ok) {
    return { ok: false, reason: plan.reason, status: plan.status };
  }
  if (!plan.plan) {
    const child = spawn(process.execPath, START_ARGS, { cwd, env: runtimeEnv, stdio, detached });
    return { ok: true, child, sandboxed: false, sessionSandboxLauncher: false, profilePath: null };
  }
  if (plan.status && plan.status.inheritedContainer) {
    const probe = plan.status.inheritedContainerProbe ?? {};
    console.warn("[pi-web] session launcher: the host process cannot write atomic temps in the agent dir ("
      + String(probe.code ?? "unknown")
      + "): this host launcher inherits an outer macOS container, and a session executor cannot widen what the parent denies."
      + " Restart the app from a normal terminal after `npm run dev:stop`.");
  }
  let childProfileBootstrapFd;
  const childProfileBootstrapPath = join(plan.plan.childProfileDir, "launcher-bootstrap.json");
  try {
    writeFileSync(childProfileBootstrapPath, JSON.stringify({ token: plan.plan.childLaunchToken }), { mode: 0o600, flag: "wx" });
    childProfileBootstrapFd = openSync(childProfileBootstrapPath, "r");
    unlinkSync(childProfileBootstrapPath);
  } catch (error) {
    if (childProfileBootstrapFd !== undefined) {
      try { closeSync(childProfileBootstrapFd); } catch {}
    }
    try { unlinkSync(childProfileBootstrapPath); } catch {}
    try { rmSync(plan.plan.childProfileDir, { recursive: true, force: true }); } catch {}
    try { rmSync(plan.plan.gitHookDir, { recursive: true, force: true }); } catch {}
    return {
      ok: false,
      reason: "could not secure the host child profile: " + (error instanceof Error ? error.message : String(error)),
      status: plan.status,
    };
  }
  let snap = null;
  try {
    snap = openCredentialSnapshot(sandboxAgentDir(env));
  } catch {
    snap = null;
  }
  if (snap) {
    // The brokered copies under <agentDir>/pi-web/sandbox-broker/ are minted HERE,
    // by the trusted host, from the same snapshot that travels on the fd. Runtime
    // consumers read these owner-only copies; session executors and ordinary child
    // processes do not receive the broker fd or private host capabilities. A copy
    // that cannot be written means the runtime cannot initialize its model/config
    // consumers, so fail closed before spawning it.
    try {
      materializeBrokerSnapshotFiles(sandboxAgentDir(env), snap.parts);
    } catch (error) {
      try { closeSync(snap.fd); } catch {}
      try { closeSync(childProfileBootstrapFd); } catch {}
      try { rmSync(plan.plan.childProfileDir, { recursive: true, force: true }); } catch {}
      try { rmSync(plan.plan.gitHookDir, { recursive: true, force: true }); } catch {}
      return {
        ok: false,
        reason: "cannot materialize the brokered configuration: " + (error instanceof Error ? error.message : String(error)),
        status: plan.status,
      };
    }
  }
  const spawnStdio = [...plan.plan.stdio];
  while (spawnStdio.length < BROKER_FD_SLOT) spawnStdio.push("ignore");
  if (snap) spawnStdio[BROKER_FD_SLOT] = snap.fd;
  let child;
  try {
    // The runtime is deliberately unsandboxed. The trusted child launcher is
    // started as its sibling below; only session executors it creates receive
    // their own Seatbelt profiles.
    child = spawn(process.execPath, START_ARGS, {
      cwd,
      env: { ...plan.plan.env, PI_DESK_BROKER_FD: snap ? String(BROKER_FD_SLOT) : "" },
      stdio: spawnStdio,
      detached,
    });
  } catch (error) {
    if (snap) {
      try { closeSync(snap.fd); } catch {}
    }
    try { closeSync(childProfileBootstrapFd); } catch {}
    try { rmSync(plan.plan.childProfileDir, { recursive: true, force: true }); } catch {}
    try { rmSync(plan.plan.gitHookDir, { recursive: true, force: true }); } catch {}
    return { ok: false, reason: "could not spawn the Pi runtime: " + (error instanceof Error ? error.message : String(error)), status: plan.status };
  }
  if (snap) {
    try { closeSync(snap.fd); } catch {}
  }
  if (!child.pid) {
    try { closeSync(childProfileBootstrapFd); } catch {}
    try { rmSync(plan.plan.childProfileDir, { recursive: true, force: true }); } catch {}
    try { rmSync(plan.plan.gitHookDir, { recursive: true, force: true }); } catch {}
    return { ok: false, reason: "Pi runtime process did not start", status: plan.status };
  }
  // Start the trusted session launcher as a sibling of the normal runtime,
  // never from inside a session executor. It uses the immutable session base
  // profile plus explicit broker-directory denials.
  let childLauncher = null;
  let childLauncherLogFd;
  try {
    // Keep the trusted launcher's startup diagnostics in the runtime log. Its
    // readiness handshake happens in the runtime, so discarded stderr would make
    // bootstrap, profile-validation, and socket-bind failures indistinguishable.
    if (logPath && !foregroundOutput) childLauncherLogFd = openSync(logPath, "a");
    const launcherStartMessage = "starting trusted child launcher pid-parent=" + String(child.pid) + " socket=" + plan.plan.childLaunchSocket;
    if (foregroundOutput && logManager) logManager.write("Runtime", "stdout", launcherStartMessage, logPath);
    else if (logPath) appendFileSync(logPath, "\n[runtime] " + launcherStartMessage + "\n", "utf8");
    childLauncher = spawn(process.execPath, [
      join(REPO_ROOT, "bin", "child-launcher.mjs"),
      plan.plan.childLaunchSocket,
      String(child.pid),
      plan.plan.childProfileDir,
      plan.plan.childProfilePath,
      plan.plan.gitHookDir,
      plan.plan.scratch,
    ], {
      cwd,
      env: launcherEnvironment(env, agentDir),
      detached: true,
      stdio: foregroundOutput
        ? ["ignore", "pipe", "pipe", childProfileBootstrapFd]
        : ["ignore", childLauncherLogFd ?? "ignore", childLauncherLogFd ?? "ignore", childProfileBootstrapFd],
    });
    closeSync(childProfileBootstrapFd);
    if (childLauncherLogFd !== undefined) {
      closeSync(childLauncherLogFd);
      childLauncherLogFd = undefined;
    }
    if (foregroundOutput && logManager) logManager.attach(childLauncher, { source: "ChildLauncher", logPath: childLauncherLogPath(cwd, env) });
    childLauncher.on("error", (error) => {
      if (foregroundOutput && logManager) logManager.write("ChildLauncher", "stderr", "spawn error: " + String(error?.stack || error?.message || error), childLauncherLogPath(cwd, env));
      else try { appendFileSync(logPath, "\n[runtime] trusted child launcher spawn error: " + String(error?.stack || error?.message || error) + "\n", "utf8"); } catch {}
      try { rmSync(plan.plan.childProfileDir, { recursive: true, force: true }); } catch {}
    try { rmSync(plan.plan.gitHookDir, { recursive: true, force: true }); } catch {}
    });
    childLauncher.once("exit", (code, signal) => {
      if (foregroundOutput && logManager) logManager.write("ChildLauncher", "stdout", "exited code=" + String(code) + " signal=" + String(signal), childLauncherLogPath(cwd, env));
      else try { appendFileSync(logPath, "\n[runtime] trusted child launcher exited code=" + String(code) + " signal=" + String(signal) + "\n", "utf8"); } catch {}
      if (code !== 0 || signal) {
        try { rmSync(plan.plan.childProfileDir, { recursive: true, force: true }); } catch {}
    try { rmSync(plan.plan.gitHookDir, { recursive: true, force: true }); } catch {}
      }
    });
    childLauncher.unref();
  } catch (error) {
    if (childLauncherLogFd !== undefined) {
      try { closeSync(childLauncherLogFd); } catch {}
    }
    try { closeSync(childProfileBootstrapFd); } catch {}
    if (foregroundOutput && logManager) logManager.write("ChildLauncher", "stderr", "could not start: " + String(error?.stack || error?.message || error), childLauncherLogPath(cwd, env));
    else try { appendFileSync(logPath, "\n[runtime] could not start trusted child launcher: " + String(error?.stack || error?.message || error) + "\n", "utf8"); } catch {}
    try { rmSync(plan.plan.childProfileDir, { recursive: true, force: true }); } catch {}
    try { rmSync(plan.plan.gitHookDir, { recursive: true, force: true }); } catch {}
    try { child.kill("SIGTERM"); } catch {}
    return { ok: false, reason: "could not start the trusted child launcher: " + (error instanceof Error ? error.message : String(error)), status: plan.status };
  }
  return {
    ok: true,
    child,
    childLauncher,
    sandboxed: false,
    sessionSandboxLauncher: true,
    profilePath: null,
    status: plan.status,
  };
}

/** Check whether a loopback TCP port already has a listener. */
function gatewayPortOpen(port, timeoutMs = 300) {
  return new Promise((resolvePromise) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (open) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolvePromise(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

/**
 * Start the gateway as a detached host-side sibling of the normal runtime.
 * The gateway owns Next.js and is not a session executor; it runs with normal host permissions.
 */
export async function ensureHostGateway({ cwd, env = process.env, logPath, foregroundOutput = false, logManager }) {
  if (env.PI_WEB_DISABLE_GATEWAY === "1") return { started: false, disabled: true };
  const rawPort = Number(env.PI_WEB_GATEWAY_PORT);
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65_535 ? rawPort : 30141;
  if (await gatewayPortOpen(port)) return { started: false, adopted: true, port };

  const logFd = foregroundOutput ? undefined : openSync(logPath, "a");
  let child;
  try {
    child = spawn(process.execPath, [
      "--import",
      join(REPO_ROOT, "runtime", "register-hook.mjs"),
      join(REPO_ROOT, "bin", "gateway.mjs"),
    ], {
      cwd,
      env: {
        ...env,
        PI_RUNTIME_CWD: cwd,
        PI_RUNTIME_LOG: logPath,
        PI_RUNTIME_COMBINED_LOG: combinedRuntimeLogPath(cwd, env),
        PI_RUNTIME_GATEWAY_LOG: gatewayLogPath(cwd, env),
        ...(foregroundOutput && env.NO_COLOR === undefined && env.FORCE_COLOR === undefined ? { FORCE_COLOR: "1" } : {}),
      },
      detached: true,
      stdio: foregroundOutput ? ["ignore", "inherit", "inherit"] : ["ignore", logFd, logFd],
    });
  } finally {
    if (logFd !== undefined) closeSync(logFd);
  }
  child.unref();
  child.once("error", (error) => {
    if (foregroundOutput && logManager) logManager.write("Gateway", "stderr", "spawn error: " + String(error?.stack || error?.message || error), gatewayLogPath(cwd, env));
    else try { appendFileSync(logPath, "\n[gateway-host] spawn error: " + String(error?.stack || error?.message || error) + "\n", "utf8"); } catch {}
  });

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await gatewayPortOpen(port)) return { started: true, pid: child.pid, port };
    if (child.exitCode !== null || child.signalCode !== null) break;
    await sleep(150);
  }
  throw new Error("the host-side gateway did not claim 127.0.0.1:" + String(port)
    + " within 10000ms; see " + logPath);
}

/**
 * Ensure a runtime is running for `cwd`, starting one detached when none answers.
 *
 * The readiness probe is a real `/health` over the socket, not the existence of a file: a record is
 * adopted when a runtime answers it, and **a runtime that answers is never replaced.** It is the
 * user's daemon: it owns the agent sessions that are running, and it outlives a web restart, a
 * Ctrl-C, and every `npm ci` the user runs. Nothing here ends it. The only ways a runtime stops are
 * the user's own (`npm run dev:stop`, `node bin/runtime.mjs stop`, `restart`, the runtime's
 * `runtime.shutdown`) and the process's own crash.
 *
 * An install that moved the tree is reported, not acted on: the launchers print it on the adopted
 * line, `npm run runtime:status` carries it, and the runtime's log gets the sentence. Moving the
 * daemon to the new tree is a user decision - `npm run dev:stop`, or `npm run ci:safe --
 * --stop-runtime` when the install itself should do it.
 */
export async function ensureRuntime(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 45_000;
  const logPath = options.logPath ?? runtimeLogPath(cwd, env);
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
  const record = readEndpointRecord(cwd, env);
  const probe = await probeEndpoint(record);
  let runtime;
  if (probe.live) {
    const installDrift = installDriftReason(record, probe.info, cwd);
    if (installDrift) {
      appendFileSync(logPath, `\n--- runtime adopted with a moved install tree ${new Date().toISOString()} `
        + `(pid ${String(record?.pid)}, ${String(record?.runtimeId)}): ${installDrift} ---\n`, "utf8");
    }
    runtime = { started: false, adopted: true, record, info: probe.info, ...(installDrift ? { installDrift } : {}) };
  } else {
    runtime = await startDetachedRuntime({ cwd, env, logPath, timeoutMs, probe, detached: options.detached !== false });
  }
  if (runtime?.record && !runtime.sandboxFailed) {
    try {
      const gateway = await ensureHostGateway({ cwd, env, logPath });
      if (gateway.started) {
        appendFileSync(logPath, `\n[gateway-host] started pid=${String(gateway.pid)} port=${String(gateway.port)} outside the worker sandbox\n`, "utf8");
      }
    } catch (error) {
      appendFileSync(logPath, `\n[gateway-host] could not start: ${error instanceof Error ? error.message : String(error)}\n`, "utf8");
    }
  }
  return runtime;
}

/**
 * The launcher's one line about the runtime it just made sure exists, shared by every launcher
 * (`dev`, `web`, `start`, `lan`) so the sentence - and the install-drift notice - is never left out
 * of one launcher by omission.
 *
 * The drift sentence says what the runtime does about it (nothing: it keeps serving the tree it
 * booted from) and the user's own command for moving it (`npm run runtime:stop`). A runtime is never
 * restarted, replaced or stopped by a launcher, an install, or the runtime's own install guard.
 *
 * @param {{ adopted?: boolean, record?: { pid?: number, transport?: string, cwd?: string }, installDrift?: string }} runtime
 * @param {{ cwd?: string, scope?: string, tail?: string }} [options] `scope` extends the parenthetical
 *   ("; local only"), `tail` appends a launcher's own sentence.
 */
export function runtimeLaunchLine(runtime, options = {}) {
  const verb = runtime?.adopted ? "adopted the runtime already running for this checkout" : "started";
  const cwd = options.cwd ?? runtime?.record?.cwd ?? process.cwd();
  const scope = options.scope ? `; ${options.scope.replace(/^;\s*/, "")}` : "";
  const tail = options.tail ?? "";
  const line = `[pi-web] Pi SDK runtime: ${verb} (pid ${String(runtime?.record?.pid)}, ${String(runtime?.record?.transport)}${scope})`
    + ` · log ${runtimeLogPath(cwd)}${tail}`;
  const sandboxStatus = readWorkerSandboxStatus(sandboxAgentDir(process.env), process.env);
  const withSandbox = sandboxStatus.sessionSandbox === "host-launcher-ready"
    ? line + " · per-session Seatbelt ready"
    : sandboxStatus.sessionSandbox === "unavailable"
      ? line + " · per-session Seatbelt unavailable"
      : line;
  if (!runtime?.installDrift) return withSandbox;
  return `${withSandbox}\n[pi-web] Pi SDK runtime: an install changed this checkout's tree under the running runtime.`
    + ` It keeps serving the tree it booted from - restart it when you want the new tree: \`npm run runtime:stop\`.`;
}

/**
 * The spawn half of `ensureRuntime`: start one detached runtime and wait for it to answer.
 *
 * Reached when nothing answers on this checkout's endpoint, and it ends in the readiness probe, the
 * refusal to bind over a live listener, and the supervisor record.
 */
async function startDetachedRuntime({ cwd, env, logPath, timeoutMs, probe, detached = true }) {
  const socketPath = runtimeSocketPath(cwd, env);
  // A live listener on this checkout's socket path, with no record of ours to explain it, is a
  // runtime from another state directory. Spawning over it is how one runtime steals another's
  // socket: the older process keeps running with its clients connected to an inode that is no
  // longer bound, every one of their calls is answered `unauthorized`, and nothing can say why.
  // Refuse, and name both state directories.
  if (await socketIsLive(socketPath)) {
    const reason = `a live runtime is listening on ${socketPath} and this checkout's record (${runtimeEndpointPath(cwd, env)}) does not name it. That runtime belongs to another state directory; this one is ${runtimeStateDir(env)}. Give this checkout its own PI_RUNTIME_STATE_DIR / PI_RUNTIME_SOCKET_DIR, or stop that runtime from the checkout that owns it.`;
    appendFileSync(logPath, `\n--- runtime start refused ${new Date().toISOString()} (${reason}) ---\n`, "utf8");
    throw new Error(reason);
  }
  appendFileSync(logPath, `\n--- runtime start requested ${new Date().toISOString()} (previous: ${probe.reason}) ---\n`, "utf8");
  rotateLogFile(logPath);

  // The app's own provider/auth environment travels with it: the runtime signs into models
  // and starts MCP servers exactly as the integrated process did.
  // Detached: no terminal, no process group shared with the web process. stdio goes to the log
  // file, because a detached process whose pipe closes dies on its next write.
  const started = spawnRuntimeWorker({
    cwd,
    env,
    logPath,
    detached,
    stdio: detached ? ["ignore", openSync(logPath, "a"), openSync(logPath, "a")] : "inherit",
  });
  if (!started.ok) {
    const reason = "per-session sandbox setup refused this runtime start: " + started.reason;
    appendFileSync(logPath, String.fromCharCode(10) + "--- runtime start refused (per-session sandbox setup) " + new Date().toISOString() + " (" + reason + ") ---" + String.fromCharCode(10), "utf8");
    process.stderr.write(reason + String.fromCharCode(10));
    return { started: false, adopted: false, sandboxFailed: started.reason };
  }
  const child = started.child;
  child.unref();

  const deadline = Date.now() + timeoutMs;
  let lastReason = probe.reason;
  while (Date.now() < deadline) {
    await sleep(150);
    const fresh = readEndpointRecord(cwd, env);
    if (fresh) {
      const ready = await probeEndpoint(fresh, 1500);
      if (ready.live) {
        const state = readSupervisorState(env) ?? {};
        state[runtimeKeyFor(cwd)] = {
          cwd,
          runtimePid: fresh.pid,
          runtimeStartedAt: fresh.startedAt,
          runtimeId: fresh.runtimeId,
          transport: fresh.transport,
          logPath,
          supervisorPid: process.pid,
          updatedAt: Date.now(),
        };
        writeSupervisorState(state, env);
        return {
          started: true,
          adopted: false,
          record: fresh,
          pid: child.pid,
          sandboxed: started.sandboxed === true,
          sessionSandboxLauncher: started.sessionSandboxLauncher === true,
        };
      }
      lastReason = ready.reason;
    }
    if (child.pid && !pidAlive(child.pid)) {
      // The child exited before it was ready. Its log says why; say it here and stop early
      // instead of burning the whole timeout.
      throw new Error(`the runtime exited before it was ready (${lastReason}). Its log: ${logPath}`);
    }
  }
  throw new Error(`the runtime did not become ready within ${String(timeoutMs)}ms (${lastReason}). Its log: ${logPath}`);
}

/**
 * Keep a log bounded in place: past `maxBytes`, the file becomes a marker plus its last
 * `keepBytes`. The runtime's log and the Next.js server's log (bin/server-log.js) share this
 * one rule, and a writer that holds the file open keeps appending after the rewrite.
 */
export function rotateLogFile(logPath, options = {}) {
  const maxBytes = options.maxBytes ?? LOG_MAX_BYTES;
  const keepBytes = options.keepBytes ?? LOG_KEEP_BYTES;
  try {
    if (statSync(logPath).size <= maxBytes) return;
    const tail = readFileSync(logPath, "utf8").slice(-keepBytes);
    writeFileSync(logPath, `… rotated …\n${tail}`, "utf8");
  } catch {
    // A log that cannot be rotated is not a reason to refuse to start.
  }
}

/** Ask the runtime to stop, in its own words: `/shutdown` runs its shutdown sequence. */
export async function stopRuntime(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const record = readEndpointRecord(cwd, env);
  if (!record) return { stopped: false, reason: "no runtime endpoint record for this project" };
  const probe = await probeEndpoint(record);
  if (!probe.live) {
    // The record is stale: the runtime is gone (its own exit removes the record; a kill -9 does
    // not). Clean the record so the next start is not gated on a phantom.
    await removeEndpointFiles(record, env, cwd);
    return { stopped: false, reason: `no live runtime (was: ${probe.reason}); removed the stale record` };
  }
  try {
    const answer = await requestRuntime(record, "POST", "/shutdown", { reason: options.reason ?? "supervisor stop" }, 20_000);
    return { stopped: true, runtimeId: answer?.runtimeId, pid: answer?.pid };
  } catch (error) {
    return { stopped: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

async function removeEndpointFiles(record, env, cwd = process.cwd()) {
  const key = runtimeKeyFor(cwd);
  const path = runtimeEndpointPath(cwd, env);
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
  if (record.socketPath) {
    // A socket a live process listens on is never unlinked, whoever wrote the record: removing it
    // takes the address away from a working runtime and strands every client connected to it.
    const ownerGone = !record.pid || !pidAlive(record.pid);
    try {
      if (ownerGone
        && existsSync(record.socketPath)
        && statSync(record.socketPath).isSocket()
        && !(await socketIsLive(record.socketPath))) {
        unlinkSync(record.socketPath);
      }
    } catch {
      // best effort
    }
  }
  const state = readSupervisorState(env);
  if (state && state[key]) {
    delete state[key];
    writeSupervisorState(state, env);
  }
}

/** The answer to "what is running, and where is its log". */
export async function runtimeStatus(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const record = readEndpointRecord(cwd, env);
  const probe = await probeEndpoint(record);
  const state = readSupervisorState(env);
  const entry = state?.[runtimeKeyFor(cwd)] ?? null;
  if (!record) {
    const foreign = await socketIsLive(runtimeSocketPath(cwd, env));
    return {
      running: false,
      reason: foreign
        ? `no record in ${runtimeStateDir(env)}, but a live runtime is listening on ${runtimeSocketPath(cwd, env)}: it belongs to another state directory`
        : "no runtime endpoint record",
      socketPath: runtimeSocketPath(cwd, env),
      logPath: runtimeLogPath(cwd, env),
      nextLogPath: nextServerLogPath(cwd, env),
    };
  }
  if (!probe.live) {
    // A `401` from an open socket is not an outage: the socket is answered by a runtime this record
    // does not name, so its address was taken by a runtime of another state directory.
    const taken = /401/.test(probe.reason ?? "") && await socketIsLive(record.socketPath ?? null);
    return {
      running: false,
      reason: taken
        ? `${probe.reason} - the socket ${record.socketPath} is answered by a runtime this record does not name (it belongs to another state directory than ${runtimeStateDir(env)})`
        : probe.reason,
      record,
      logPath: runtimeLogPath(cwd, env),
      nextLogPath: nextServerLogPath(cwd, env),
      supervisor: entry,
    };
  }
  const status = await requestRuntime(record, "GET", "/info", null, 3000).catch(() => null);
  // The install fingerprint is what turns "running" into "running on the tree it booted from, and
  // the tree on disk moved under it" - reported, never acted on. `/health` is answered from memory,
  // so a runtime whose dependencies were replaced answers `ok`; the fingerprint is the fact it cannot
  // fake. An install that rewrote the same content reports nothing at all.
  const drift = installDriftReason(record, status?.installStamp ? { installStamp: status.installStamp } : probe.info, cwd);
  // `--json` also asks the runtime for its memory report. The human branch does not: `status` is
  // polled by scripts and by the launcher, and the memory report is the command you run when you
  // have a question about this process, which is `npm run runtime:memory`.
  const memory = options.json
    ? await requestRuntime(record, "POST", "/rpc", { method: "runtime.memory", params: { limit: 12, samples: 0 } }, 4000)
      .then((answer) => (answer && answer.ok === false ? null : answer?.value ?? answer))
      .catch(() => null)
    : null;
  return {
    running: true,
    ...(drift ? { installDrift: drift } : {}),
    record,
    info: status,
    ...(memory ? { memory } : {}),
    supervisor: entry,
    sandbox: readWorkerSandboxStatus(sandboxAgentDir(env), env),
    logPath: runtimeLogPath(cwd, env),
    nextLogPath: nextServerLogPath(cwd, env),
    endpointPath: runtimeEndpointPath(cwd, env),
  };
}

/**
 * Ask the runtime for its memory report, for `npm run runtime:memory`.
 *
 * The report is served by the runtime over its authenticated socket, so this command is local by
 * construction: the token is in the endpoint record, the socket is 0600, and the answer carries no
 * transcript - counters, one `stat` per session, and the bounded sample ring. `--json` prints the
 * report verbatim (the file to diff against tomorrow); the human branch prints the four sections a
 * person reading this at a terminal needs, in the order they ask the question: what is the process
 * holding, which sessions are loaded, why they are loaded, and what the limits are.
 */
export async function runtimeMemory(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const limit = Number.isFinite(options.limit) ? options.limit : 20;
  const samples = Number.isFinite(options.samples) ? options.samples : 0;
  const record = readEndpointRecord(cwd, env);
  if (!record) {
    return {
      available: false,
      reason: "no runtime endpoint record: no runtime is running for this checkout",
      cwd,
      env: memoryEnvSummary(env),
    };
  }
  const probe = await probeEndpoint(record);
  if (!probe.live) {
    return {
      available: false,
      reason: probe.reason ?? "the runtime is not answering",
      cwd,
      record,
      env: memoryEnvSummary(env),
    };
  }
  const answer = await requestRuntime(record, "POST", "/rpc", { method: "runtime.memory", params: { limit, samples } }, 6000)
    .catch((error) => ({ ok: false, error: { message: error instanceof Error ? error.message : String(error) } }));
  if (answer && answer.ok === false) {
    return {
      available: false,
      reason: answer.error?.message ?? "the runtime refused the report",
      cwd,
      record,
      env: memoryEnvSummary(env),
    };
  }
  const report = answer?.value ?? answer;
  return { available: true, cwd, record, report };
}

/**
 * The memory report as a person reads it at a terminal.
 *
 * Sizes come first, then the trend, then the sessions with the reason each one is loaded. The
 * reason codes are the point of the whole diagnostic: "the runtime is 4 GB" is a symptom, and
 * `retained_by: { browser_listener: 3, pending_extension_request: 1 }` is the sentence that names
 * what to go and look at.
 */
export function formatMemoryReport(result) {
  if (!result.available) {
    return `runtime memory: unavailable - ${result.reason}\n`
      + `  the report is answered by a live runtime over its own socket; start it with \`npm run dev\`\n`;
  }
  const report = result.report;
  const lines = [];
  const push = (line = "") => lines.push(line);
  push(`Pi SDK runtime memory - ${report.runtimeId} (pid ${report.pid})`);
  push(`  cwd           ${result.cwd}`);
  push(`  uptime        ${formatDuration(report.uptimeMs)}   node ${report.nodeVersion}`);
  push("");
  push("process");
  push(`  rss               ${formatBytes(report.process.rss)}   resident set; includes allocator pages and native memory a session release cannot hand back`);
  push(`  heap              ${formatBytes(report.process.heapUsed)} of ${formatBytes(report.process.heapTotal)}   ${report.process.heapUtilization}% of the heap V8 is holding`);
  push(`  external / abuf   ${formatBytes(report.process.external)} / ${formatBytes(report.process.arrayBuffers)}   buffers and native handles, not transcripts`);
  push("");
  push("where the bytes are (largest first)");
  for (const entry of report.largest) {
    push(`  ${formatBytes(entry.bytes).padStart(10)}  ${entry.category}`);
    push(`              ${entry.note}`);
  }
  push("");
  push("sessions");
  const sessions = report.sessions;
  push(`  ${sessions.total} loaded   ${sessions.running} running   ${sessions.idle} idle   ${sessions.evictable} releasable now   ${sessions.viewerOnly} open in a page`);
  push(`  transcripts on disk: ${formatBytes(sessions.loadedBytes)}`);
  const reasons = Object.entries(sessions.retainedBy ?? {})
    .sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => `${reason}=${count}`);
  push(`  retained by     ${reasons.length > 0 ? reasons.join("  ") : "(none)"}`);
  push("");
  if (report.retention.sessions.length > 0) {
    push(`the ${report.retention.sessions.length} largest loaded sessions${report.retention.covered > report.retention.limit ? ` (of ${report.retention.covered})` : ""}`);
    for (const row of report.retention.sessions) {
      const flags = [];
      if (row.state === "running") flags.push("running");
      if (row.viewer) flags.push("page open");
      if (row.queuedComposer) flags.push("composer queue");
      if (row.hasActiveTools) flags.push("tools");
      if (row.listeners > 0) flags.push(`${row.listeners} listener${row.listeners > 1 ? "s" : ""}`);
      if (row.pendingExtensionRequests > 0) flags.push(`${row.pendingExtensionRequests} dialog${row.pendingExtensionRequests > 1 ? "s" : ""}`);
      if (row.activeCustomUis > 0) flags.push(`${row.activeCustomUis} custom UI`);
      push(`  ${formatBytes(row.bytes).padStart(10)}  ${row.sessionLabel}  ${row.retentionReason}`);
      push(`              loaded ${formatDuration(row.loadedForMs)}   idle ${row.idleForMs === null ? "-" : formatDuration(row.idleForMs)}${flags.length > 0 ? `   ${flags.join(", ")}` : ""}`);
    }
    push("");
  }
  push("resources");
  const resources = report.resources;
  push(`  streams ${resources.streams}   rpc ${resources.pendingRpc}   tool calls ${resources.toolCalls}   MCP processes ${resources.mcpProcesses}`);
  push(`  event listeners ${resources.eventListeners}   watched sessions ${resources.watchedSessions}   task feeds ${resources.backgroundTaskFeeds}   composer queues ${resources.composerQueues}`);
  push("");
  push("bounds and what they did");
  const replay = report.replay;
  push(`  replay window   ${replay.events} events, ${formatBytes(replay.bytes)} of ${formatBytes(replay.maxBytes)}; one event's ceiling is ${formatBytes(replay.maxFrameBytes)}`);
  push(`                  ${replay.published} published, ${replay.dropped} trimmed, ${replay.unretained} oversized events delivered and not retained (${formatBytes(replay.unretainedBytes)})`);
  push(`  idempotency     ${report.idempotency.entries} keys of ${report.idempotency.maxKeys}, ${formatBytes(report.idempotency.bytes)} of ${formatBytes(report.idempotency.maxBytes)}; ${report.idempotency.hits} replays answered, ${report.idempotency.oversizedSkipped} answers over ${formatBytes(report.idempotency.maxValueBytes)} not cached, ${report.idempotency.evicted} evicted`);
  const valve = report.idleValve;
  push(`  idle valve      timeout ${formatDuration(valve.idleTimeoutMs)}, byte cap ${formatBytes(valve.capBytes)}, sweep ${formatDuration(valve.sweepIntervalMs)}, released ${valve.totalReleased} in total${valve.lastSweepAt ? `, last sweep ${formatDuration(Date.now() - valve.lastSweepAt)} ago (${valve.lastSweepReleased})` : ""}`);
  push(`  heap pressure   ${valve.pressureEnabled ? `on: trigger ${formatBytes(valve.pressureHighWaterBytes)}, clear below ${formatBytes(valve.pressureRecoverBytes)}, released ${valve.pressureReleased}${valve.pressureActive ? " (active now)" : ""}` : "off (PI_RUNTIME_HEAP_PRESSURE_MB)"}`);
  push("");
  if (report.samples.count > 0) {
    push("trend");
    push(`  ${report.samples.count} samples, every ${formatDuration(report.samples.intervalMs)}, from ${formatDuration(Date.now() - report.samples.oldestAt)} ago`);
    if (report.samples.delta) {
      const delta = report.samples.delta;
      const signed = (value, bytes = true) => `${value > 0 ? "+" : ""}${bytes ? formatBytes(value) : value} over ${formatDuration(delta.overMs)}`;
      push(`  heap ${signed(delta.heapUsed)}   rss ${signed(delta.rss)}   external ${signed(delta.external)}   sessions ${signed(delta.sessions, false)}`);
    }
    push("");
  }
  push("limits (env)");
  for (const [name, value] of Object.entries(report.limits.env)) {
    push(`  ${name.padEnd(34)} ${value}`);
  }
  push("");
  push("RSS is not the target. The heap is what a session release moves; the resident set");
  push("lags it because the allocator keeps its pages. A large process with a modest heap is");
  push("not leaking sessions. `--json` writes this report to a file to diff against tomorrow.");
  return `${lines.join("\n")}\n`;
}

const GATEWAY_PORT = 30141;

/** Ask the local runtime-owned gateway to stop only the Next.js child it launched. */
function stopNextServer(timeoutMs = 5000) {
  return new Promise((resolvePromise, reject) => {
    const request = http.request({
      host: "127.0.0.1",
      port: GATEWAY_PORT,
      path: "/__gateway/stop-next",
      method: "POST",
      headers: { connection: "close" },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        try {
          parsed = JSON.parse(body);
        } catch {
          // Preserve a useful error if the gateway did not return JSON.
        }
        if ((response.statusCode ?? 0) >= 400) {
          reject(new Error(parsed?.error ?? body ?? ("gateway returned HTTP " + String(response.statusCode))));
          return;
        }
        resolvePromise(parsed ?? { stopped: false });
      });
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error("gateway request timed out")));
    request.once("error", (error) => {
      reject(new Error("could not reach the local Pi gateway on port " + String(GATEWAY_PORT)
        + "; is the runtime running? (" + error.message + ")"));
    });
    request.end();
  });
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--cwd") args.cwd = argv[++i];
    else if (token === "--foreground") args.foreground = true;
    else if (token === "--bg") args.background = true;
    else if (token === "--mode") args.mode = argv[++i];
    else if (token === "--json") args.json = true;
    else if (token === "--reason") args.reason = argv[++i];
    else if (token === "--limit") args.limit = Number(argv[++i]);
    else if (token === "--samples") args.samples = Number(argv[++i]);
    else args._.push(token);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0] ?? "status";
  const cwd = resolve(args.cwd ?? process.cwd());
  if (command === "start") {
    if (args.mode !== undefined && args.mode !== "dev" && args.mode !== "prod") {
      process.stderr.write('invalid --mode; expected "dev" or "prod"\n');
      process.exit(2);
    }
    const env = args.mode
      ? { ...process.env, PI_WEB_GATEWAY_NEXT_MODE: args.mode === "prod" ? "start" : "dev" }
      : process.env;
    // --bg deliberately overrides the command's default --foreground so the same
    // npm script supports both terminal-attached and detached operation.
    const foreground = args.background ? false : Boolean(args.foreground);
    const result = foreground
      ? await startForeground(cwd, env)
      : await ensureRuntime({ cwd, env });
    if (result?.adopted && args.mode) {
      process.stderr.write("Pi SDK runtime: adopted an existing runtime; its gateway mode is unchanged. "
        + "Run npm run runtime:stop first, then start the desired mode.\n");
    }
    report(args, result);
    return;
  }
  if (command === "ns-stop") {
    try {
      const result = await stopNextServer();
      const interrupted = Number(result.interruptedRequests) || 0;
      process.stdout.write(result.stopped
        ? "Next.js server: stopped; Pi runtime and gateway are still running."
          + (interrupted > 0 ? " Interrupted " + String(interrupted) + " active request(s)/stream(s)." : "")
          + "\n"
        : "Next.js server: already stopped; Pi runtime and gateway are still running.\n");
    } catch (error) {
      process.stderr.write("Next.js server: " + (error instanceof Error ? error.message : String(error)) + "\n");
      process.exitCode = 1;
    }
    return;
  }
  if (command === "stop") {
    report(args, await stopRuntime({ cwd, reason: args.reason }));
    return;
  }
  if (command === "status") {
    report(args, await runtimeStatus({ cwd, json: args.json }));
    return;
  }
  if (command === "memory") {
    const result = await runtimeMemory({ cwd, limit: args.limit, samples: args.samples });
    if (args.json) report(args, result);
    else process.stdout.write(formatMemoryReport(result));
    return;
  }
  if (command === "restart") {
    const stopped = await stopRuntime({ cwd, reason: "supervisor restart" });
    const started = await ensureRuntime({ cwd });
    report(args, { stopped, started });
    return;
  }
  process.stderr.write(
    "usage: node bin/runtime.mjs <start|stop|status|memory|restart> [--cwd path] [--mode dev|prod] [--foreground|--bg] [--json]\n"
    + "  status   whether the runtime is live, its record, and with --json its memory report\n"
    + "  memory   the runtime's memory report: heap/RSS, the loaded sessions and why each is\n"
    + "           retained, the replay window, the idempotency cache, the trend. --limit N rows,\n"
    + "           --samples N trend rows, --json for the report verbatim\n",
  );
  process.exit(2);
}

/** `--foreground` is the terminal's view of the runtime: logs on the terminal, Ctrl-C stops it. */
async function startForeground(cwd, env = process.env) {
  const existing = await probeEndpoint(readEndpointRecord(cwd));
  if (existing.live) {
    process.stderr.write(`a Pi SDK runtime is already running for ${cwd} (pid ${String(readEndpointRecord(cwd).pid)}); this process is not needed.\n`);
    process.exit(3);
  }
  const socketPath = runtimeSocketPath(cwd);
  if (await socketIsLive(socketPath)) {
    process.stderr.write(`the socket ${socketPath} is answered by a live runtime this checkout's record does not name; refusing to bind over it. Stop that runtime from its own checkout, or start this one with its own PI_RUNTIME_STATE_DIR / PI_RUNTIME_SOCKET_DIR.\n`);
    process.exit(3);
  }
  const logPath = runtimeLogPath(cwd);
  const logManager = createRuntimeLogManager({ combinedLogPath: combinedRuntimeLogPath(cwd, env), env });
  logManager.write("Runtime", "stdout", "logging enabled: combined=" + combinedRuntimeLogPath(cwd, env)
    + " runtime=" + logPath + " gateway=" + gatewayLogPath(cwd, env)
    + " child-launcher=" + childLauncherLogPath(cwd, env)
    + " next=" + (nextServerLogPath(cwd, env) || "off"), logPath);
  const started = spawnRuntimeWorker({ cwd, env, logPath, stdio: ["inherit", "pipe", "pipe"], logManager });
  if (!started.ok) {
    logManager.write("Runtime", "stderr", "strict sandbox refused this runtime start: " + started.reason, logPath);
    logManager.close();
    process.exit(4);
  }
  const child = started.child;
  logManager.attach(child, { source: "Runtime", logPath });
  let shutdownRequested = false;
  const signalForwarders = new Map();
  for (const signal of ["SIGINT", "SIGTERM"]) {
    const handler = () => {
      if (shutdownRequested) return;
      shutdownRequested = true;
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill(signal); } catch {}
        }
      }, 1_000);
      signalForwarders.set(signal, { handler, timer });
    };
    process.on(signal, handler);
    signalForwarders.set(signal, { handler, timer: null });
  }
  const deadline = Date.now() + 45_000;
  let readyRecord = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) break;
    const record = readEndpointRecord(cwd);
    if (record) {
      const ready = await probeEndpoint(record, 1_500);
      if (ready.live) { readyRecord = record; break; }
    }
    await sleep(150);
  }
  if (readyRecord) {
    try {
      await ensureHostGateway({ cwd, env, logPath, foregroundOutput: true, logManager });
    } catch (error) {
      logManager.write("Runtime", "stderr", "host-side gateway could not start: " + (error instanceof Error ? error.message : String(error)), logPath);
    }
  }
  const exit = child.exitCode !== null || child.signalCode !== null
    ? child.exitCode ?? child.signalCode
    : await new Promise((resolveExit) => child.once("exit", (code, signal) => resolveExit(code ?? signal)));
  if (started.childLauncher) {
    await new Promise((resolveClose) => {
      if (started.childLauncher.exitCode !== null || started.childLauncher.signalCode !== null) return resolveClose();
      started.childLauncher.once("close", resolveClose);
    });
  }
  for (const [signal, entry] of signalForwarders) {
    process.removeListener(signal, entry.handler);
    if (entry.timer) clearTimeout(entry.timer);
  }
  logManager.close();
  return { started: true, foreground: true, code: exit };
}

/** One line naming the independent per-session Seatbelt launcher state. */
function sandboxLine(sandbox) {
  if (sandbox?.sessionSandbox === "host-launcher-ready") return "ready (per-session Seatbelt)";
  if (sandbox?.sessionSandbox === "unavailable") return "unavailable";
  return "not initialized";
}

function report(args, value) {
  if (args.json) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
    return;
  }
  if (value?.running === false) {
    process.stdout.write(`Pi SDK runtime: not running (${value.reason})\n  log: ${value.logPath}\n  next log: ${value.nextLogPath ?? "off (PI_WEB_NEXT_LOG=off)"}\n`);
    return;
  }
  if (value?.running) {
    const info = value.info ?? {};
    process.stdout.write([
      `Pi SDK runtime: running (${value.record.transport})`,
      `  pid          ${String(value.record.pid)}`,
      `  runtime id   ${value.record.runtimeId}`,
      `  protocol     ${String(value.record.protocol)}`,
      `  endpoint     ${value.endpointPath}`,
      `  log          ${value.logPath}`,
      `  next log     ${value.nextLogPath ?? "off (PI_WEB_NEXT_LOG=off)"}`,
      `  sandbox      ${sandboxLine(value.sandbox)}`,
      `  sessions     ${String(info.sessions ?? 0)} running, ${String(info.agentSessions ?? 0)} loaded`,
      `  mcp children ${String(info.mcpProcesses ?? 0)}, tool calls ${String(info.activeToolCalls ?? 0)}`,
      ...(value.installDrift
        ? [`  INSTALL TREE ${value.installDrift}`,
           `  fix          npm run ci:safe   (it stops this checkout's dev server and runtime, then installs from the lockfile)`]
        : []),
    ].join("\n") + "\n");
    return;
  }
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

// Only run the CLI when executed directly (scripts/dev-server.mjs imports these functions).
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    process.stderr.write(`runtime supervisor failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exit(1);
  });
}