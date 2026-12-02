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

import { formatInstallStamp, installStampDrift, isInstallDriftActionable, readInstallStamp } from "../lib/runtime-install-stamp.mjs";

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
  "--experimental-transform-types",
  "--import",
  join(REPO_ROOT, "runtime", "register-hook.mjs"),
  "--expose-gc",
  join(REPO_ROOT, "runtime", "start.mjs"),
];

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
  if (probe.live) {
    const installDrift = installDriftReason(record, probe.info, cwd);
    if (installDrift) {
      appendFileSync(logPath, `\n--- runtime adopted with a moved install tree ${new Date().toISOString()} `
        + `(pid ${String(record?.pid)}, ${String(record?.runtimeId)}): ${installDrift} ---\n`, "utf8");
    }
    return { started: false, adopted: true, record, info: probe.info, ...(installDrift ? { installDrift } : {}) };
  }
  return startDetachedRuntime({ cwd, env, logPath, timeoutMs, probe, detached: options.detached !== false });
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
  if (!runtime?.installDrift) return line;
  return `${line}\n[pi-web] Pi SDK runtime: an install changed this checkout's tree under the running runtime.`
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
    detached,
    stdio: detached ? ["ignore", openSync(logPath, "a"), openSync(logPath, "a")] : "inherit",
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
  // The one thing a live runtime can hide: `/health` is answered from memory, so a runtime whose
  // dependencies were replaced answers `ok`. The install fingerprint is what turns "running" into
  // "running on the tree it booted from, and the tree on disk moved under it" - reported, never
  // acted on. An install that rewrote the same content reports nothing at all.
  const drift = installDriftReason(record, status?.installStamp ? { installStamp: status.installStamp } : probe.info, cwd);
  return {
    running: true,
    ...(drift ? { installDrift: drift } : {}),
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
