// Finding the runtime process, and only the right one.
//
// The web process must be able to start, restart, and crash without owning the runtime, so it
// discovers the runtime through a file on disk: `runtime/endpoint-<key>.json` in the agent
// directory, written by the runtime itself (mode 0600, atomically) and read by the web process
// and by the supervisor's scripts.
//
// Three failures are designed out here:
//
//   - **Connecting to the wrong runtime.** The endpoint is keyed by the project root, so a
//     second checkout (a git worktree, a second `npm run dev`) never adopts the first
//     checkout's runtime; and every connect is verified against `runtimeId` and
//     `protocol` before a session call is made.
//
//     The socket is keyed the same way, and by the state directory too. The endpoint record sits
//     in the state directory, so two checkouts with different `PI_CODING_AGENT_DIR` / `PI_RUNTIME_STATE_DIR`
//     cannot see each other's record: keyed by the project root alone they both conclude "nothing
//     is running" and bind the same socket, and the second one steals the first one's address
//     (measured: two `pi-desk-runtime` processes, one socket, every web call answered
//     `unauthorized`). `socketNameFor` puts a tag for the state directory in the file name, so the
//     socket namespace is exactly as wide as the record namespace.
//   - **Stale files.** A machine reboot, a `kill -9`, or a crash leaves an endpoint naming a
//     process that is gone. `staleRuntimeEndpointReason()` says why a record cannot be used,
//     and `removeStaleRuntimeEndpoint()` deletes the record and the socket *it* owned, and
//     nothing else: an endpoint whose process answers is never removed.
//   - **A file that is world-readable with a secret in it.** Written with mode 0600 through a
//     temp file and `rename()`, so a reader never sees a half-written record and never sees a
//     token it should not have.
//
// A Unix domain socket path is bounded (104 bytes on macOS/BSD, 108 on Linux) and `TMPDIR`
// inside the packaged desktop app is long, so the socket path is built in the shortest
// directory available and measured; a path that does not fit means loopback TCP with a token.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  RUNTIME_ENDPOINT_STALE_MS,
  RUNTIME_PROTOCOL_VERSION,
  type RuntimeEndpointRecord,
} from "./runtime-protocol.ts";

/** The endpoint record's schema version. Not the protocol: this is the file's shape. */
export const RUNTIME_ENDPOINT_FILE_VERSION = 1;

/** A socket path longer than this cannot bind on macOS/BSD (the `sun_path` field is 104). */
export const MAX_SOCKET_PATH_LENGTH = 100;

export interface RuntimePaths {
  /** `<agentDir>/pi-desk/runtime` (or `PI_RUNTIME_STATE_DIR`): endpoints and logs. */
  stateDir: string;
  /** Where sockets are created: the shortest directory available, for the `sun_path` limit. */
  socketDir: string;
}

/** pi's agent directory, mirrored without importing the SDK (this file runs in the web bundle). */
export function agentDirFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.PI_CODING_AGENT_DIR;
  if (fromEnv) return fromEnv.startsWith("~") ? join(homedir(), fromEnv.slice(1)) : resolve(fromEnv);
  return join(homedir(), ".pi", "agent");
}

export function runtimePaths(env: NodeJS.ProcessEnv = process.env): RuntimePaths {
  const stateDir = env.PI_RUNTIME_STATE_DIR
    ? resolve(env.PI_RUNTIME_STATE_DIR)
    : join(agentDirFromEnv(env), "pi-desk", "runtime");
  // A uid-suffixed directory under the shortest tmp root there is: on macOS `/tmp` is a link to
  // `/private/tmp`, so the bound path is the short one, and the mode keeps other users out.
  const socketDir = env.PI_RUNTIME_SOCKET_DIR
    ? resolve(env.PI_RUNTIME_SOCKET_DIR)
    : join(shortTmpRoot(), "pi-desk", uidSuffix(env));
  return { stateDir, socketDir };
}

function shortTmpRoot(): string {
  if (process.platform === "win32") return resolve(tmpdir());
  // `/tmp` is world-writable and sticky on every POSIX system, and always short.
  return existsSync("/tmp") ? "/tmp" : resolve(tmpdir());
}

function uidSuffix(env: NodeJS.ProcessEnv): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid !== undefined) return String(uid);
  return createHash("sha256").update(env.USER ?? env.USERNAME ?? homedir()).digest("hex").slice(0, 8);
}

/**
 * The instance key: a project root, resolved (symlinks and case are the two ways the same
 * folder gets two keys). Two checkouts of the same repository get two runtimes, because each
 * one holds its own sessions, its own MCP children, and its own project trust.
 */
export function runtimeInstanceKey(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.PI_RUNTIME_INSTANCE_KEY;
  if (explicit) return sanitizeKey(explicit);
  return createHash("sha256").update(resolveRootForKey(cwd)).digest("hex").slice(0, 16);
}

function resolveRootForKey(cwd: string): string {
  const absolute = resolve(cwd);
  // Only the existing prefix is real; a deleted folder keeps what it was written as.
  const real = realpathIfExists(absolute) ?? absolute;
  return process.platform === "win32" ? real.toLowerCase() : real;
}

function sanitizeKey(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 48) || "runtime";
}

export function runtimeLogFile(env: NodeJS.ProcessEnv = process.env): string {
  const { stateDir } = runtimePaths(env);
  return join(stateDir, "runtime.log");
}

export function endpointPathFor(key: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(runtimePaths(env).stateDir, `endpoint-${sanitizeKey(key)}.json`);
}

export function lockPathFor(key: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(runtimePaths(env).stateDir, `start-${sanitizeKey(key)}.lock`);
}

/**
 * A short tag for the state directory, so a socket is only ever shared by the processes that share
 * the endpoint record. The tag is of the directory's resolved path: moving the agent directory
 * gives a checkout a new socket, which is the same thing that happens to its record.
 */
export function socketNamespaceTag(stateDir: string): string {
  return createHash("sha256").update(resolve(stateDir)).digest("hex").slice(0, 8);
}

/** The socket's file name: the checkout's key, and the state directory that owns the record. */
export function socketNameFor(key: string, env: NodeJS.ProcessEnv = process.env): string {
  const { stateDir } = runtimePaths(env);
  return `r${sanitizeKey(key).slice(0, 16)}-${socketNamespaceTag(stateDir)}.sock`;
}

/** A socket path that fits the `sun_path` limit; null when the environment forces TCP. */
export function socketPathFor(key: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const transport = env.PI_RUNTIME_TRANSPORT;
  if (transport === "tcp") return null;
  if (process.platform === "win32" && transport !== "unix") return null;
  const { socketDir } = runtimePaths(env);
  mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  const name = socketNameFor(key, env);
  const candidate = join(socketDir, name);
  // The bound path is what matters on macOS (`/tmp` is a link to `/private/tmp`), so the
  // directory is resolved and the file name measured against it.
  const realDir = realpathIfExists(socketDir) ?? socketDir;
  if (join(realDir, name).length > MAX_SOCKET_PATH_LENGTH) return null;
  return candidate;
}

function realpathIfExists(target: string): string | null {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

export function generateRuntimeToken(): string {
  return randomBytes(32).toString("hex");
}

export function generateRuntimeId(): string {
  return `rt-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
}

/** Write the endpoint atomically with mode 0600. Only the runtime that owns a key writes it. */
export function writeRuntimeEndpoint(record: RuntimeEndpointRecord, env: NodeJS.ProcessEnv = process.env): string {
  const path = endpointPathFor(record.key, env);
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(record, null, 1)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temp, path);
  return path;
}

export function readRuntimeEndpoint(key: string, env: NodeJS.ProcessEnv = process.env): RuntimeEndpointRecord | null {
  let text: string;
  try {
    text = readFileSync(endpointPathFor(key, env), "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(text) as RuntimeEndpointRecord;
    return isEndpointRecord(parsed) ? parsed : null;
  } catch {
    // A torn file: treat it as absent. The runtime that wrote it will write it again.
    return null;
  }
}

export function isEndpointRecord(value: unknown): value is RuntimeEndpointRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<RuntimeEndpointRecord>;
  return record.version === RUNTIME_ENDPOINT_FILE_VERSION
    && typeof record.protocol === "number"
    && typeof record.runtimeId === "string"
    && typeof record.pid === "number"
    && typeof record.key === "string"
    && typeof record.token === "string"
    && (record.transport === "unix" || record.transport === "tcp")
    && (record.transport === "unix" ? typeof record.socketPath === "string" : typeof record.port === "number");
}

/**
 * Why an endpoint record cannot be used, or null when it can. Cheap checks first (a dead pid,
 * a stale heartbeat, a socket file that is gone); the caller still verifies `protocol` and
 * `runtimeId` against the live `/info` answer, because a pid can be reused and a socket can be
 * somebody else's.
 */
export function staleRuntimeEndpointReason(
  record: RuntimeEndpointRecord,
  options: { now?: number } = {},
): string | null {
  const now = options.now ?? Date.now();
  if (record.version !== RUNTIME_ENDPOINT_FILE_VERSION) return `endpoint version ${String(record.version)}`;
  if (record.protocol > RUNTIME_PROTOCOL_VERSION) return `protocol ${record.protocol} is newer than this app's ${RUNTIME_PROTOCOL_VERSION}`;
  if (!isProcessAlive(record.pid)) return `pid ${record.pid} is not running`;
  if (existsSync(record.socketPath ?? "") === false && record.transport === "unix") {
    return `the socket ${String(record.socketPath)} is gone`;
  }
  const heartbeatAge = now - record.heartbeatAt;
  if (heartbeatAge > RUNTIME_ENDPOINT_STALE_MS && now - record.startedAt > RUNTIME_ENDPOINT_STALE_MS) {
    return `its last heartbeat is ${Math.round(heartbeatAge / 1000)}s old`;
  }
  return null;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists and belongs to somebody else: it is alive.
    return (error as { code?: string }).code === "EPERM";
  }
}

/**
 * Remove the endpoint this runtime owns, and only that one: a record written by a later runtime
 * (after a restart) is left alone, so a stopping process never deletes its replacement's file.
 */
export function removeRuntimeEndpointForRecord(
  key: string,
  record: RuntimeEndpointRecord,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const current = readRuntimeEndpoint(key, env);
  if (current && current.runtimeId !== record.runtimeId) return [];
  const removed: string[] = [];
  try {
    unlinkSync(endpointPathFor(key, env));
    removed.push(endpointPathFor(key, env));
  } catch {
    // Already gone.
  }
  if (record.transport === "unix" && record.socketPath) {
    try {
      unlinkSync(record.socketPath);
      removed.push(record.socketPath);
    } catch {
      // Nothing bound, or already removed.
    }
  }
  return removed;
}

/**
 * Remove an endpoint that names a runtime which cannot be reached, with its socket file.
 * The socket file is removed only when the record's process is gone: a live runtime owns its
 * own socket, and unlinking a live socket strands every client already connected to it.
 */
export function removeStaleRuntimeEndpoint(
  key: string,
  record: RuntimeEndpointRecord,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const removed: string[] = [];
  const path = endpointPathFor(key, env);
  if (readRuntimeEndpoint(key, env)?.runtimeId === record.runtimeId) {
    try {
      unlinkSync(path);
      removed.push(path);
    } catch {
      // Already gone: the point is that it is gone.
    }
  }
  if (record.transport === "unix" && record.socketPath && !isProcessAlive(record.pid)) {
    try {
      const owner = statSync(record.socketPath);
      // Only a socket this uid owns, and only when the record's process is gone.
      if (owner.isSocket() && (typeof process.getuid !== "function" || owner.uid === process.getuid())) {
        unlinkSync(record.socketPath);
        removed.push(record.socketPath);
      }
    } catch {
      // Nothing to clean.
    }
  }
  return removed;
}

/**
 * Is something listening on this socket path right now? A connect to a live listener succeeds; a
 * leftover socket file (its process gone) answers `ECONNREFUSED`. This asks the operating system,
 * so it works for a socket this process has no record of - which is exactly the case a stale-file
 * rule gets wrong.
 */
export function socketHasLiveListener(socketPath: string, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const socket = createConnection({ path: socketPath });
    const finish = (live: boolean) => {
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

/**
 * Why a socket path cannot be bound, or null when it is free.
 *
 * A live listener is never "stale", even when this state directory holds no record that explains
 * it: the record of a runtime started from another `PI_CODING_AGENT_DIR` lives in that other
 * directory, and a process that answers is a working runtime whose clients are already connected
 * to it. Naming that case is the point - it is what a per-state-dir rule alone cannot see.
 */
export async function socketOccupantReason(
  socketPath: string | null,
  env: NodeJS.ProcessEnv = process.env,
  options: { timeoutMs?: number } = {},
): Promise<string | null> {
  if (!socketPath || process.platform === "win32") return null;
  if (!existsSync(socketPath)) return null;
  const key = keyFromSocketPath(socketPath, env);
  const record = key ? readRuntimeEndpoint(key, env) : null;
  if (record?.socketPath === socketPath && isProcessAlive(record.pid) && key) {
    return `pid ${record.pid} (runtimeId ${record.runtimeId}) owns it; its record is ${endpointPathFor(key, env)}`;
  }
  if (await socketHasLiveListener(socketPath, options.timeoutMs ?? 500)) {
    return record && key
      ? `a live listener answers it, and this state dir's record for key ${key} names pid ${record.pid} (runtimeId ${record.runtimeId}) - the socket and the record do not agree`
      : "a live listener answers it and no record in this state dir names it: it belongs to a runtime started from another state directory";
  }
  return null;
}

/**
 * Delete a socket file left by a runtime that is not running, so a fresh runtime can bind.
 * A socket a live listener answers is never touched, whoever owns it.
 */
export async function cleanStaleSocket(
  socketPath: string | null,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  if (!socketPath || !existsSync(socketPath)) return [];
  if (await socketOccupantReason(socketPath, env)) return [];
  try {
    unlinkSync(socketPath);
    return [socketPath];
  } catch {
    return [];
  }
}

function keyFromSocketPath(socketPath: string, env: NodeJS.ProcessEnv): string | null {
  const { socketDir } = runtimePaths(env);
  if (!socketPath.startsWith(`${socketDir}/`)) return null;
  const base = socketPath.slice(socketDir.length + 1);
  if (!base.startsWith("r") || !base.endsWith(".sock")) return null;
  // `r<key>-<state dir tag>.sock`. A key of its own may contain a dash (`PI_RUNTIME_INSTANCE_KEY`),
  // so the tag is the last dash-separated field and the key is everything before it.
  const stem = base.slice(1, -".sock".length);
  const dash = stem.lastIndexOf("-");
  const key = dash > 0 ? stem.slice(0, dash) : stem;
  return key || null;
}
