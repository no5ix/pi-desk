// Runtime-side registry of per-session sandbox executors.
//
// Lives in the trusted Pi SDK runtime process (loaded by lib/rpc-manager.ts). It is
// the only client of the session executor sockets, and the only caller that may ask
// the trusted child launcher to launch one. Session identity is bound here, in host
// code, per AgentSession - a model tool argument can never choose an executor.
//
// Lifecycle (single owner, deterministic):
//  - registerSession() records the immutable raw material at session creation; no
//    process starts yet.
//  - The first sandboxed operation lazily launches the executor: ask the launcher
//    (which rebuilds+canonicalizes the context host-side, writes the session profile,
//    creates the 0700 private temp dir, and spawns sandbox-exec), then connect.
//  - release(sessionId) closes the lease; the launcher terminates the executor and
//    its process trees, and the private temp dir is cleaned. releaseAll() runs on
//    runtime shutdown. Nothing here ever touches another session's executor.
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { isSafeSessionId } from './session-protocol.mjs';

const LAUNCH_ACK_TIMEOUT_MS = 15000;
const EXECUTOR_CONNECT_TIMEOUT_MS = 10000;
const EXECUTOR_CONNECT_RETRY_MS = 150;
const CALL_TIMEOUT_MS = 10 * 60 * 1000;

/** True when the per-session sandbox architecture is live for this process. */
export function sessionSandboxActive(env = process.env) {
  return env.PI_DESK_SANDBOX === 'strict'
    && process.platform === 'darwin'
    && typeof env.PI_DESK_CHILD_LAUNCH_SOCKET === 'string'
    && typeof env.PI_DESK_CHILD_LAUNCH_TOKEN === 'string';
}

function writeFrame(socket, value) {
  socket.write(JSON.stringify(value) + String.fromCharCode(10));
}

function attachReader(socket, onLine, onOverflow) {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    buffer += chunk;
    if (buffer.length > 32 * 1024 * 1024) {
      onOverflow?.();
      socket.destroy();
      return;
    }
    let nl;
    while ((nl = buffer.indexOf(String.fromCharCode(10))) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (line) onLine(line);
    }
  });
}

class SessionExecutorRecord {
  constructor(registry, sessionId, material) {
    this.registry = registry;
    this.sessionId = sessionId;
    this.material = material; // { workspace, permissionSettings }
    this.state = 'idle';      // idle | launching | ready | dead | released
    this.launchPromise = null;
    this.leaseSocket = null;  // the launcher connection = the executor's lease
    this.rpcSocket = null;
    this.token = null;
    this.sessionCapability = null;
    this.execSocketPath = null;
    this.tempDir = null;
    this.pending = new Map(); // id -> { resolve, reject, onOutput }
    this.rpcBuffer = [];
  }

  ensure() {
    if (this.state === 'ready') return Promise.resolve();
    if (this.state === 'launching') return this.launchPromise;
    if (this.state === 'released') return Promise.reject(new Error("this session's sandbox executor was released"));
    if (this.state === 'dead') this.resetForRelaunch();
    this.state = 'launching';
    this.launchPromise = this.launch().then(
      () => { this.state = 'ready'; },
      (error) => {
        this.state = 'idle';
        this.cleanupSockets();
        this.sessionCapability = null;
        this.launchPromise = null;
        throw new Error('session sandbox executor unavailable: ' + (error?.message || error));
      },
    );
    return this.launchPromise;
  }

  resetForRelaunch() {
    this.cleanupSockets();
    this.sessionCapability = null;
    this.state = 'idle';
    this.launchPromise = null;
    const error = new Error('the session sandbox executor died; its in-flight commands ended with it');
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
  }

  /**
   * The session's security material changed (Settings -> Permissions, a resumed
   * session with different settings). A running Seatbelt profile is immutable -
   * the running executor is retired with its shell trees and private temp dir,
   * and the next operation launches a new executor under the new policy.
   */
  retireForPolicyChange() {
    const error = new Error('the session sandbox policy changed; the executor was retired');
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
    const tempDir = this.tempDir;
    this.cleanupSockets();
    this.sessionCapability = null;
    this.tempDir = null;
    this.state = 'idle';
    this.launchPromise = null;
    if (tempDir) this.registry.cleanTempDir(tempDir);
  }

  launch() {
    const env = process.env;
    const socketPath = env.PI_DESK_CHILD_LAUNCH_SOCKET;
    const token = env.PI_DESK_CHILD_LAUNCH_TOKEN;
    if (!socketPath || !token) {
      return Promise.reject(new Error('the trusted child launcher is not running (strict sandbox requires it)'));
    }
    const foreignRoots = this.registry.foreignRootsFor(this.sessionId);
    return new Promise((resolve, reject) => {
      const lease = net.connect(socketPath);
      lease.setTimeout(LAUNCH_ACK_TIMEOUT_MS);
      let settled = false;
      lease.once('error', (error) => {
        if (!settled) { settled = true; reject(error); }
        lease.destroy();
      });
      lease.once('timeout', () => {
        if (!settled) { settled = true; reject(new Error('child launcher did not answer the executor request')); }
        lease.destroy();
      });
      attachReader(lease, (line) => {
        let frame;
        try { frame = JSON.parse(line); } catch { return; }
        if (frame.type === 'executor-launched') {
          if (typeof frame.sessionCapability !== 'string' || frame.sessionCapability.length < 32) {
            settled = true;
            reject(new Error('child launcher did not issue a valid session execution capability'));
            lease.destroy();
            return;
          }
          this.sessionCapability = frame.sessionCapability;
          settled = true;
          lease.setTimeout(0);
          this.leaseSocket = lease;
          this.token = frame.token;
          this.execSocketPath = frame.execSocket;
          this.tempDir = frame.tempDir;
          this.connectRpc().then(resolve, (error) => {
            reject(error);
          });
        } else if (frame.type === 'error') {
          settled = true;
          reject(new Error(frame.message || 'executor launch refused'));
          lease.end();
        } else if (frame.type === 'exit') {
          const error = new Error('the session executor ended (code ' + String(frame.code ?? frame.signal) + ')');
          this.markDead(error);
          if (!settled) { settled = true; reject(error); }
        }
      });
      writeFrame(lease, {
        type: 'executor',
        token,
        sessionId: this.sessionId,
        context: {
          workspace: this.material.workspace,
          permissionSettings: this.material.permissionSettings,
          foreignRoots,
        },
      });
    });
  }

  connectRpc() {
    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const attempt = () => {
        const sock = net.connect(this.execSocketPath);
        const fail = (message) => {
          sock.destroy();
          if (Date.now() - startedAt > EXECUTOR_CONNECT_TIMEOUT_MS) reject(new Error(message));
          else setTimeout(attempt, EXECUTOR_CONNECT_RETRY_MS).unref?.();
        };
        sock.setTimeout(4000);
        sock.once('error', () => fail('the session executor socket is not answering'));
        sock.once('timeout', () => fail('the session executor did not answer the handshake'));
        attachReader(sock, (line) => {
          let frame;
          try { frame = JSON.parse(line); } catch { return; }
          if (frame.type === 'ready') {
            sock.setTimeout(0);
            this.rpcSocket = sock;
            sock.on('close', () => {
              if (this.state !== 'released') {
                const error = new Error('the session executor closed its connection');
                this.markDead(error);
              }
            });
            sock.on('error', () => {});
            resolve();
            return;
          }
          if (frame.type === 'output' || frame.type === 'exit' || frame.type === 'result' || frame.type === 'accepted') {
            this.handleFrame(frame);
            return;
          }
          if (frame.type === 'error' || frame.type === 'cancelled' || frame.type === 'killed' || frame.type === 'pong') {
            const entry = frame.id ? this.pending.get(frame.id) : undefined;
            if (frame.type === 'cancelled' || frame.type === 'killed') return; // acks for cancel/kill; the op settles on its own frame
            if (entry) { this.pending.delete(frame.id); entry.reject(new Error(frame.message || 'session executor error')); }
            return;
          }
        });
        writeFrame(sock, { op: 'hello', token: this.token });
      };
      attempt();
    });
  }

  handleFrame(frame) {
    const entry = this.pending.get(frame.id);
    if (!entry) return;
    if (frame.type === 'output') {
      entry.onOutput?.(Buffer.from(frame.data ?? '', 'base64'));
      return;
    }
    if (frame.type === 'accepted') {
      // The spawn was taken; the run stays pending until its exit/result.
      return;
    }
    if (frame.type === 'cancelled' || frame.type === 'killed') {
      // Ack of our cancel/kill for a pending run; the run ends with its own exit frame.
      return;
    }
    this.pending.delete(frame.id);
    if (frame.type === 'exit') {
      if (frame.error) entry.reject(new Error(frame.error));
      else entry.resolve({ exitCode: frame.exitCode });
      return;
    }
    if (frame.type === 'result') {
      if (frame.ok) entry.resolve(frame.result);
      else entry.reject(new Error(frame.error || 'sandboxed tool call failed'));
    }
  }

  markDead(error) {
    if (this.state === 'released' || this.state === 'dead') return;
    this.state = 'dead';
    this.cleanupSockets();
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
  }

  cleanupSockets() {
    for (const sock of [this.rpcSocket, this.leaseSocket]) {
      try { sock?.destroy(); } catch {}
    }
    this.rpcSocket = null;
    this.leaseSocket = null;
  }

  async callTool(tool, args, cwd, opts) {
    await this.ensure();
    const id = randomUUID();
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        try { this.rpcSocket?.write(JSON.stringify({ op: 'cancel', id }) + String.fromCharCode(10)); } catch {}
        reject(new Error('sandboxed ' + tool + ' call timed out'));
      }, CALL_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      writeFrame(this.rpcSocket, { op: 'tool', id, tool, args, cwd, opts });
    });
  }

  async runBash({ command, cwd, env, timeout, onData, signal, stdin }) {
    await this.ensure();
    const id = stdin ? 'stdin-' + randomUUID() : randomUUID();
    return await new Promise((resolve, reject) => {
      const onAbort = () => {
        try { writeFrame(this.rpcSocket, { op: 'bash.kill', id }); } catch {}
      };
      if (signal?.aborted) { resolve({ exitCode: null, cancelled: true }); return; }
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => { signal?.removeEventListener('abort', onAbort); resolve(value); },
        reject: (error) => { signal?.removeEventListener('abort', onAbort); reject(error); },
        onOutput: (buffer) => onData?.(buffer),
      });
      writeFrame(this.rpcSocket, { op: 'bash', id, command, cwd, env, timeout });
    });
  }

  release() {
    this.state = 'released';
    const error = new Error('the session sandbox executor was released');
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
    const tempDir = this.tempDir;
    this.cleanupSockets(); // closing the lease asks the launcher to terminate the executor
    this.sessionCapability = null;
    this.tempDir = null;
    if (tempDir) this.registry.cleanTempDir(tempDir);
  }
}

class SessionExecutorRegistry {
  constructor() {
    this.records = new Map();
  }

  /** Record a live session's sandbox material. Called from session creation (host code). */
  registerSession(sessionId, material) {
    if (!isSafeSessionId(sessionId)) return null;
    const permissionSettings = material.permissionSettings ?? {};
    const existing = this.records.get(sessionId);
    if (existing) {
      const same = existing.material.workspace === material.workspace
        && JSON.stringify(existing.material.permissionSettings) === JSON.stringify(permissionSettings);
      if (!same) {
        // A resumed session with changed settings retires its live executor: the
        // running profile never widens, the next operation rebuilds it.
        existing.retireForPolicyChange();
        existing.material.workspace = material.workspace;
        existing.material.permissionSettings = permissionSettings;
      }
      return existing;
    }
    const record = new SessionExecutorRecord(this, sessionId, {
      workspace: material.workspace,
      permissionSettings,
    });
    this.records.set(sessionId, record);
    return record;
  }

  getSession(sessionId) {
    return this.records.get(sessionId) ?? null;
  }

  /** Return a host-issued capability for child processes using this session's exact profile. */
  async getSessionCapability(sessionId) {
    const record = this.records.get(sessionId);
    if (!record) throw new Error('no sandbox session context for child execution (fail closed: nothing ran)');
    await record.ensure();
    if (typeof record.sessionCapability !== 'string' || record.sessionCapability.length < 32) {
      throw new Error('the session executor did not provide a child execution capability');
    }
    return record.sessionCapability;
  }

  /**
   * Project roots owned by OTHER live sessions: read-denied in a newly launched
   * executor. A running executor's profile never widens, and roots that appear
   * AFTER a launch are not denied for it (documented limitation: process profiles
   * are immutable by OS design).
   */
  foreignRootsFor(sessionId) {
    const out = [];
    for (const [id, record] of this.records) {
      if (id === sessionId) continue;
      const workspace = record.material.workspace;
      if (workspace && !out.includes(workspace)) out.push(workspace);
      for (const root of (record.material.permissionSettings?.writableRoots ?? [])) {
        if (root && !out.includes(root)) out.push(root);
      }
    }
    return out;
  }

  async callTool(sessionId, tool, args, cwd, opts) {
    const record = this.records.get(sessionId);
    if (!record) throw new Error('no sandbox session context for this operation (fail closed: nothing ran)');
    return await record.callTool(tool, args, cwd, opts);
  }

  async runBash(sessionId, options) {
    const record = this.records.get(sessionId);
    if (!record) throw new Error('no sandbox session context for this command (fail closed: nothing ran)');
    return await record.runBash(options);
  }

  cleanTempDir(dir) {
    const send = (attempt) => {
      const env = process.env;
      if (!env.PI_DESK_CHILD_LAUNCH_SOCKET || !env.PI_DESK_CHILD_LAUNCH_TOKEN) return;
      const sock = net.connect(env.PI_DESK_CHILD_LAUNCH_SOCKET);
      sock.setTimeout(5000);
      sock.once('error', () => sock.destroy());
      sock.once('timeout', () => sock.destroy());
      attachReader(sock, (line) => {
        let frame;
        try { frame = JSON.parse(line); } catch { return; }
        if (frame.type === 'error' && attempt === 0) {
          setTimeout(() => send(1), 600).unref?.();
          sock.destroy();
        }
      });
      writeFrame(sock, { type: 'temp-cleanup', token: env.PI_DESK_CHILD_LAUNCH_TOKEN, dir });
    };
    send(0);
  }

  releaseSession(sessionId) {
    const record = this.records.get(sessionId);
    if (!record) return;
    this.records.delete(sessionId);
    record.release();
  }

  releaseAll() {
    for (const sessionId of [...this.records.keys()]) this.releaseSession(sessionId);
  }
}

function registryGlobal() {
  const key = '__piDeskSessionExecutorRegistry';
  if (!globalThis[key]) globalThis[key] = new SessionExecutorRegistry();
  return globalThis[key];
}

export function getSessionExecutorRegistry() {
  return registryGlobal();
}
