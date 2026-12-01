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
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const RUNTIME_SUBDIR = "pi-desk";
export const RUNTIME_DIR_NAME = "runtime";
const SUPERVISOR_FILE = "supervisor.json";
const LOG_MAX_BYTES = 2 * 1024 * 1024;
const LOG_KEEP_BYTES = 1024 * 1024;

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");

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
  "--experimental-transform-types",
  "--import",
  join(REPO_ROOT, "runtime", "register-hook.mjs"),
  "--expose-gc",
  join(REPO_ROOT, "runtime", "start.mjs"),
];

/**
 * Ensure a runtime is running for `cwd`, starting one detached when none answers.
 *
 * The readiness probe is a real `/health` over the socket, not the existence of a file: a record
 * is only adopted when a runtime answers it. A runtime that answers is never replaced.
 */
export async function ensureRuntime(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 45_000;
  const record = readEndpointRecord(cwd, env);
  const probe = await probeEndpoint(record);
  if (probe.live) {
    return { started: false, adopted: true, record, info: probe.info };
  }
  const logPath = options.logPath ?? runtimeLogPath(cwd, env);
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
  // A live listener on this checkout's socket path, with no record of ours to explain it, is a
  // runtime from another state directory. Spawning over it is how one runtime steals another's
  // socket: the older process keeps running with its clients connected to an inode that is no
  // longer bound, every one of their calls is answered `unauthorized`, and nothing can say why.
  // Refuse, and name both state directories.
  const socketPath = runtimeSocketPath(cwd, env);
  if (await socketIsLive(socketPath)) {
    const reason = `a live runtime is listening on ${socketPath} and this checkout's record (${runtimeEndpointPath(cwd, env)}) does not name it. That runtime belongs to another state directory; this one is ${runtimeStateDir(env)}. Give this checkout its own PI_RUNTIME_STATE_DIR / PI_RUNTIME_SOCKET_DIR, or stop that runtime from the checkout that owns it.`;
    appendFileSync(logPath, `\n--- runtime start refused ${new Date().toISOString()} (${reason}) ---\n`, "utf8");
    throw new Error(reason);
  }
  appendFileSync(logPath, `\n--- runtime start requested ${new Date().toISOString()} (previous: ${probe.reason}) ---\n`, "utf8");
  rotateLogFile(logPath);

  const child = spawn(process.execPath, START_ARGS, {
    cwd,
    env: {
      ...env,
      // The app's own provider/auth environment travels with it: the runtime signs into models
      // and starts MCP servers exactly as the integrated process did.
      PI_RUNTIME_CWD: cwd,
      PI_RUNTIME_LOG: logPath,
      PI_RUNTIME_PROJECT_ROOT: REPO_ROOT,
    },
    // Detached: no terminal, no process group shared with the web process. stdio goes to the log
    // file, because a detached process whose pipe closes dies on its next write.
    detached: options.detached !== false,
    stdio: options.detached === false ? "inherit" : ["ignore", openSync(logPath, "a"), openSync(logPath, "a")],
  });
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
        return { started: true, adopted: false, record: fresh, pid: child.pid };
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

function rotateLogFile(logPath) {
  try {
    if (statSync(logPath).size <= LOG_MAX_BYTES) return;
    const tail = readFileSync(logPath, "utf8").slice(-LOG_KEEP_BYTES);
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
    await removeEndpointFiles(record, env);
    return { stopped: false, reason: `no live runtime (was: ${probe.reason}); removed the stale record` };
  }
  try {
    const answer = await requestRuntime(record, "POST", "/shutdown", { reason: options.reason ?? "supervisor stop" }, 20_000);
    return { stopped: true, runtimeId: answer?.runtimeId, pid: answer?.pid };
  } catch (error) {
    return { stopped: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

async function removeEndpointFiles(record, env) {
  const key = runtimeKeyFor(process.cwd());
  const path = runtimeEndpointPath(process.cwd(), env);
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
      supervisor: entry,
    };
  }
  const status = await requestRuntime(record, "GET", "/info", null, 3000).catch(() => null);
  return {
    running: true,
    record,
    info: status,
    supervisor: entry,
    logPath: runtimeLogPath(cwd, env),
    endpointPath: runtimeEndpointPath(cwd, env),
  };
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
    else if (token === "--json") args.json = true;
    else if (token === "--reason") args.reason = argv[++i];
    else args._.push(token);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0] ?? "status";
  const cwd = resolve(args.cwd ?? process.cwd());
  if (command === "start") {
    const result = args.foreground
      ? await startForeground(cwd)
      : await ensureRuntime({ cwd });
    report(args, result);
    return;
  }
  if (command === "stop") {
    report(args, await stopRuntime({ cwd, reason: args.reason }));
    return;
  }
  if (command === "status") {
    report(args, await runtimeStatus({ cwd }));
    return;
  }
  if (command === "restart") {
    const stopped = await stopRuntime({ cwd, reason: "supervisor restart" });
    const started = await ensureRuntime({ cwd });
    report(args, { stopped, started });
    return;
  }
  process.stderr.write(`usage: node bin/runtime.mjs <start|stop|status|restart> [--cwd path] [--foreground] [--json]\n`);
  process.exit(2);
}

/** `--foreground` is the terminal's view of the runtime: logs on the terminal, Ctrl-C stops it. */
async function startForeground(cwd) {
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
  const child = spawn(process.execPath, START_ARGS, {
    cwd,
    stdio: "inherit",
    env: { ...process.env, PI_RUNTIME_CWD: cwd, PI_RUNTIME_LOG: logPath, PI_RUNTIME_PROJECT_ROOT: REPO_ROOT },
  });
  const exit = await new Promise((resolveExit) => child.on("exit", resolveExit));
  return { started: true, foreground: true, code: exit };
}

function report(args, value) {
  if (args.json) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
    return;
  }
  if (value?.running === false) {
    process.stdout.write(`Pi SDK runtime: not running (${value.reason})\n  log: ${value.logPath}\n`);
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
      `  sessions     ${String(info.sessions ?? 0)} running, ${String(info.agentSessions ?? 0)} loaded`,
      `  mcp children ${String(info.mcpProcesses ?? 0)}, tool calls ${String(info.activeToolCalls ?? 0)}`,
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
