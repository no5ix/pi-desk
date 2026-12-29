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
import fs from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { normalizeSentinelEnvironment, signSentinelAuthorization, sentinelTimeoutMilliseconds } from './sentinel-authorization.mjs';
import { isSafeSessionId } from './session-protocol.mjs';
import { getChildLauncherToken, SANDBOX_EXEC_PATH } from './launch.mjs';
import { canonicalPath, isPathInside } from './core.mjs';
import { PLUGIN_SUBSCRIPTION_EVENT, validatePluginSubscriptionFrame } from './plugin-worker-protocol.mjs';

const LAUNCH_ACK_TIMEOUT_MS = 15000;
const EXECUTOR_CONNECT_TIMEOUT_MS = 10000;
const EXECUTOR_CONNECT_RETRY_MS = 150;
const CALL_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * True when the per-session sandbox architecture is live for this process.
 *
 * Independent of any runtime sandbox (the runtime is unsandboxed): the session
 * sandbox is live when the platform supports Seatbelt, the host started the
 * trusted child launcher (socket + token present), and the launcher initialized
 * the session base profile. The per-session policy switch (Settings ->
 * Permissions strict mode) is checked at session registration in lib/rpc-manager.ts.
 */
export function sessionSandboxActive(env = process.env) {
  // The launcher token is captured at launch.mjs import and stripped from
  // process.env; the accessor is the only way the trusted runtime reads it.
  return process.platform === 'darwin'
    && fs.existsSync(SANDBOX_EXEC_PATH)
    && typeof env.PI_DESK_CHILD_LAUNCH_SOCKET === 'string'
    && Boolean(getChildLauncherToken());
}

function writeFrame(socket, value) {
  socket.write(JSON.stringify(value) + String.fromCharCode(10));
}

/**
 * The executor's generation id, read back from its generation-owned socket name
 * (`sess-<sessionId>-<generation>.sock`). The generation is a rotation identity,
 * never a bearer: it is what lets a report name *which* generation of a
 * session's executor is on screen, and it is the only shape the socket path is
 * ever reported in — the path itself never leaves the host.
 */
export function generationFromExecSocket(execSocketPath) {
  const match = /-([0-9a-f]{16})\.sock$/.exec(String(execSocketPath ?? ''));
  return match ? match[1] : null;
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
    this.generation = 0;       // invalidates callbacks from retired launches
    this.launchPromise = null;
    this.leaseSocket = null;  // the launcher connection = the executor's lease
    this.launchRequestSocket = null;
    this.connectingSocket = null;
    this.rpcSocket = null;
    this.token = null;
    // The launcher-side capability of the running executor: proves a task child
    // was asked for by THIS session and selects the session's OS profile at the
    // launcher. Never enters process.env; only this record and the launcher hold it.
    this.sessionCapability = null;
    this.execSocketPath = null;
    this.tempDir = null;
    this.pending = new Map(); // id -> { resolve, reject, onOutput }
    this.pluginActionHandler = null;
    this.rpcBuffer = [];
  }

  ensure() {
    if (this.state === 'ready') return Promise.resolve();
    if (this.state === 'launching') return this.launchPromise;
    if (this.state === 'released') return Promise.reject(new Error("this session's sandbox executor was released"));
    if (this.state === 'dead') this.resetForRelaunch();
    this.state = 'launching';
    const generation = ++this.generation;
    const launchPromise = this.launch(generation).then(
      () => {
        if (this.generation !== generation || this.state !== 'launching') {
          throw new Error('the session sandbox executor launch was retired before it became ready');
        }
        this.state = 'ready';
      },
      (error) => {
        // A retired generation must never mutate the replacement generation's state.
        if (this.generation === generation && this.state === 'launching') {
          this.state = 'idle';
          this.cleanupSockets();
          this.sessionCapability = null;
          this.launchPromise = null;
        }
        throw new Error('session sandbox executor unavailable: ' + (error?.message || error));
      },
    );
    this.launchPromise = launchPromise;
    return launchPromise;
  }

  resetForRelaunch() {
    this.cleanupSockets();
    this.state = 'idle';
    this.sessionCapability = null;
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
    // Invalidate callbacks before closing sockets: close/ack/ready events from the
    // old launch may still be queued on the event loop after retirement.
    this.generation += 1;
    this.sessionCapability = null;
    const error = new Error('the session sandbox policy changed; the executor was retired');
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
    const tempDir = this.tempDir;
    this.cleanupSockets();
    this.tempDir = null;
    this.state = 'idle';
    this.launchPromise = null;
    if (tempDir) this.registry.cleanTempDir(tempDir);
  }

  launch(generation) {
    const env = process.env;
    const socketPath = env.PI_DESK_CHILD_LAUNCH_SOCKET;
    const token = getChildLauncherToken();
    if (!socketPath || !token) {
      return Promise.reject(new Error('the trusted child launcher is not running (the per-session sandbox requires it)'));
    }
    const foreignRoots = this.registry.foreignRootsFor(this.sessionId);
    return new Promise((resolve, reject) => {
      const lease = net.connect(socketPath);
      this.launchRequestSocket = lease;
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
      // A closed lease means the trusted launcher is gone. It is the process that
      // supervises this executor and authenticates the Git broker's bearer, so a
      // record left 'ready' over a dead lease is a stale generation: its bearer
      // points at a broker that no longer exists, and its env lives in a process
      // nobody supervises any more. Mark the record dead; the next operation
      // relaunches under a fresh executor, a fresh broker, and a fresh bearer.
      //
      // Only the record's CURRENT lease retires the record. `cleanupSockets()`
      // destroys a retired generation's lease, and a destroyed socket emits
      // 'close' too: without this guard the old lease's close marked a record
      // 'launching' on its new generation 'dead' mid-relaunch, destroyed the
      // fresh lease and rejected the in-flight launch — a relaunch that raced
      // the old socket's close was a coin flip, which is the "executor
      // initialization is not stable" report.
      lease.on('close', () => {
        if (this.launchRequestSocket === lease) this.launchRequestSocket = null;
        if (this.leaseSocket === lease) {
          this.markDead(new Error('the trusted child launcher closed the executor lease'));
          return;
        }
        // A launching lease closing before the 'executor-launched' ack is the
        // launch itself failing: the launcher is gone and will never answer.
        // Reject now instead of making every caller sit through the 15s ack
        // timeout, and leave the record 'idle' for the next ensure() to retry.
        if (!settled) {
          settled = true;
          reject(new Error('the trusted child launcher closed the executor request'));
        }
      });
      attachReader(lease, (line) => {
        let frame;
        try { frame = JSON.parse(line); } catch { return; }
        if (frame.type === 'executor-launched') {
          settled = true;
          lease.setTimeout(0);
          if (this.generation !== generation || this.state !== 'launching') {
            // The launcher may acknowledge after policy retirement. Never adopt
            // that executor; closing its lease terminates it and its process tree.
            lease.destroy();
            if (typeof frame.tempDir === 'string') this.registry.cleanTempDir(frame.tempDir);
            reject(new Error('the session sandbox policy changed while the executor was launching'));
            return;
          }
          this.launchRequestSocket = null;
          this.leaseSocket = lease;
          this.token = frame.token;
          this.sessionCapability = typeof frame.sessionCapability === 'string' ? frame.sessionCapability : null;
          this.execSocketPath = frame.execSocket;
          this.tempDir = frame.tempDir;
          this.connectRpc(generation, lease, frame.token, frame.execSocket).then(resolve, reject);
        } else if (frame.type === 'error') {
          settled = true;
          reject(new Error(frame.message || 'executor launch refused'));
          lease.end();
        } else if (frame.type === 'exit') {
          const error = new Error('the session executor ended (code ' + String(frame.code ?? frame.signal) + ')');
          // An exit frame from an older launch must not mark a replacement
          // generation dead.
          if (this.generation === generation && this.leaseSocket === lease) this.markDead(error);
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
          sharedWritableFiles: this.material.sharedWritableFiles,
          foreignRoots,
        },
      });
    });
  }

  connectRpc(generation, lease, token, execSocketPath) {
    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      let settled = false;
      // `stale` is only for the connecting phase: the record is 'launching'
      // until the launch promise resolves, then 'ready'. The RPC reader below
      // stays attached for the life of the socket, so frames after 'ready'
      // must be judged by generation + lease alone - judging them by
      // state === 'launching' drops every result/output/exit frame and
      // leaves every call pending until CALL_TIMEOUT_MS.
      const stale = () => this.generation !== generation || this.state !== 'launching' || this.leaseSocket !== lease;
      const frameStale = () => this.generation !== generation || this.leaseSocket !== lease;
      const fail = (message, sock) => {
        sock?.destroy();
        if (this.connectingSocket === sock) this.connectingSocket = null;
        if (settled) return;
        if (stale()) {
          settled = true;
          reject(new Error('the session sandbox policy changed while the executor was connecting'));
        } else if (Date.now() - startedAt > EXECUTOR_CONNECT_TIMEOUT_MS) {
          settled = true;
          reject(new Error(message));
        } else {
          setTimeout(attempt, EXECUTOR_CONNECT_RETRY_MS).unref?.();
        }
      };
      const attempt = () => {
        if (stale()) {
          if (!settled) { settled = true; reject(new Error('the session sandbox policy changed while the executor was connecting')); }
          return;
        }
        const sock = net.connect(execSocketPath);
        this.connectingSocket = sock;
        sock.setTimeout(4000);
        const onSocketError = () => fail('the session executor socket is not answering', sock);
        const onSocketTimeout = () => fail('the session executor did not answer the handshake', sock);
        // cleanupSockets() destroys a connecting socket on retirement; a
        // destroyed socket emits 'close', not 'error', so without this the
        // connect promise would pend forever waiting for a 'ready' frame
        // that can never arrive on a dead socket.
        const onSocketClose = () => fail('the session executor socket closed before ready', sock);
        sock.once('error', onSocketError);
        sock.once('timeout', onSocketTimeout);
        sock.once('close', onSocketClose);
        attachReader(sock, (line) => {
          let frame;
          try { frame = JSON.parse(line); } catch { return; }
          if (frame.type === 'ready') {
            if (stale()) {
              sock.destroy();
              if (this.connectingSocket === sock) this.connectingSocket = null;
              if (!settled) { settled = true; reject(new Error('the session sandbox policy changed before the executor became ready')); }
              return;
            }
            settled = true;
            if (this.connectingSocket === sock) this.connectingSocket = null;
            sock.removeListener('error', onSocketError);
            sock.removeListener('timeout', onSocketTimeout);
            sock.removeListener('close', onSocketClose);
            sock.setTimeout(0);
            this.rpcSocket = sock;
            sock.on('close', () => {
              if (this.generation === generation && this.rpcSocket === sock && this.state !== 'released') {
                this.markDead(new Error('the session executor closed its connection'));
              }
            });
            sock.on('error', () => {});
            resolve();
            return;
          }
          if (frame.type === 'output' || frame.type === 'exit' || frame.type === 'result' || frame.type === 'accepted' || frame.type === 'status' || frame.type === 'plugin-output' || frame.type === 'plugin-request' || frame.type === 'plugin-event') {
            if (!frameStale()) this.handleFrame(frame);
            return;
          }
          if (frame.type === 'error' || frame.type === 'cancelled' || frame.type === 'killed' || frame.type === 'pong') {
            const entry = !frameStale() && frame.id ? this.pending.get(frame.id) : undefined;
            if (frame.type === 'cancelled' || frame.type === 'killed') return;
            if (entry) { this.pending.delete(frame.id); entry.reject(new Error(frame.message || 'session executor error')); }
          }
        });
        writeFrame(sock, { op: 'hello', token, lease: true });
      };
      attempt();
    });
  }

  setPluginActionHandler(handler) {
    this.pluginActionHandler = typeof handler === 'function' ? handler : null;
  }

  handleFrame(frame) {
    if (frame.type === 'plugin-event') {
      if (frame.event === PLUGIN_SUBSCRIPTION_EVENT) {
        const check = validatePluginSubscriptionFrame(frame);
        if (!check.ok) {
          console.error('invalid plugin subscription frame:', check.error);
          return;
        }
      }
      const handler = this.pluginActionHandler;
      if (typeof handler === 'function' && typeof frame.event === 'string') {
        Promise.resolve().then(() => handler({ method: 'host.event', args: { event: frame.event, payload: frame.payload } })).catch((error) => {
          console.error('sandboxed plugin event delivery failed:', error);
        });
      }
      return;
    }
    if (frame.type === 'plugin-request') {
      const entry = this.pending.get(frame.id);
      const handler = typeof entry?.onHostRequest === 'function' ? entry.onHostRequest : this.pluginActionHandler;
      const reply = (ok, value) => {
        if (!this.rpcSocket || this.state !== 'ready') return;
        try {
          writeFrame(this.rpcSocket, {
            op: 'plugin.host-response', id: frame.id, requestId: frame.requestId,
            ok, ...(ok ? { result: value } : { error: value instanceof Error ? value.message : String(value) }),
          });
        } catch {}
      };
      if (typeof handler !== 'function' || typeof frame.requestId !== 'string' || typeof frame.method !== 'string') {
        reply(false, new Error('plugin host request is not supported'));
      } else {
        Promise.resolve().then(() => handler(frame)).then(
          (value) => reply(true, value),
          (error) => reply(false, error),
        );
      }
      return;
    }
    const entry = this.pending.get(frame.id);
    if (!entry) return;
    if (frame.type === 'status') {
      this.pending.delete(frame.id);
      entry.resolve(frame);
      return;
    }
    if (frame.type === 'output') {
      entry.onOutput?.(Buffer.from(frame.data ?? '', 'base64'));
      return;
    }
    if (frame.type === 'plugin-output') {
      entry.onUpdate?.(frame.partial);
      return;
    }
    if (frame.type === 'accepted') return;
    if (frame.type === 'cancelled' || frame.type === 'killed') return;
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
    this.generation += 1;
    this.state = 'dead';
    this.launchPromise = null;
    this.cleanupSockets();
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
  }

  cleanupSockets() {
    // Keep an unacknowledged launcher request alive until it either returns
    // its temp-dir identity (so we can clean it) or times out. Its generation is
    // already invalidated, so a late acknowledgement can only be rejected.
    for (const sock of [this.rpcSocket, this.connectingSocket, this.leaseSocket]) {
      try { sock?.destroy(); } catch {}
    }
    this.rpcSocket = null;
    this.connectingSocket = null;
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

  async callPluginWorker(op, payload = {}, options = {}) {
    const allowed = new Set(['plugins.init', 'plugins.call', 'plugins.event', 'plugins.bus', 'plugins.settings', 'plugins.shutdown']);
    if (!allowed.has(op)) throw new Error('unsupported plugin-worker operation');
    await this.ensure();
    const id = randomUUID();
    return await new Promise((resolve, reject) => {
      const finish = (error, value) => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(value);
      };
      const onAbort = () => {
        try { this.rpcSocket?.write(JSON.stringify({ op: 'cancel', id }) + String.fromCharCode(10)); } catch {}
        finish(new Error('sandboxed plugin-worker request was cancelled'));
      };
      const timer = setTimeout(() => {
        try { this.rpcSocket?.write(JSON.stringify({ op: 'cancel', id }) + String.fromCharCode(10)); } catch {}
        finish(new Error('sandboxed plugin-worker request timed out'));
      }, options.timeoutMs ?? CALL_TIMEOUT_MS);
      timer.unref?.();
      if (options.signal?.aborted) {
        clearTimeout(timer);
        reject(new Error('sandboxed plugin-worker request was cancelled'));
        return;
      }
      this.pending.set(id, {
        resolve: (value) => finish(null, value),
        reject: (error) => finish(error),
        ...(typeof options.onUpdate === 'function' ? { onUpdate: options.onUpdate } : {}),
        ...(typeof options.onHostRequest === 'function' ? { onHostRequest: options.onHostRequest } : {}),
      });
      options.signal?.addEventListener('abort', onAbort, { once: true });
      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      try {
        writeFrame(this.rpcSocket, { ...payload, op, id });
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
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

  /**
   * Execute one Sentinel-approved Bash invocation through the trusted host launcher.
   * The worker's executor never receives the launcher token or this capability.
   * The HMAC binds the exact command payload; the launcher consumes its nonce once.
   */
  async runApprovedBash({ command, cwd, env, timeout, onData, signal, shellPath, requestId }) {
    await this.ensure();
    if (signal?.aborted) return { exitCode: null, cancelled: true };
    const socketPath = process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
    const launcherToken = getChildLauncherToken();
    if (!socketPath || !launcherToken || !this.sessionCapability) {
      throw new Error('trusted launcher authorization is unavailable; refusing unsandboxed execution');
    }
    // Pi's BashOperations timeout is expressed in seconds. The trusted
    // launcher owns a native timer in milliseconds, so convert exactly once
    // before signing the authorization payload.
    const timeoutMs = sentinelTimeoutMilliseconds(timeout);
    const payload = {
      decision: "approve",
      requestId: typeof requestId === "string" && requestId.length > 0 && requestId.length <= 128
        ? requestId
        : (() => { throw new Error("Sentinel decision request id is missing; refusing unsandboxed execution"); })(),
      sessionId: this.sessionId,
      command,
      cwd: canonicalPath(cwd),
      shellPath: shellPath || '/bin/bash',
      // The launcher's transport accepts only POSIX-identifier keys with bounded
      // string values; npm-exported keys (npm_package_bin_pi-web) and oversized
      // host values are not part of the command's environment (the launcher
      // spawns from its own SAFE_ENV allowlist), so drop them before signing.
      env: normalizeSentinelEnvironment(env),
      timeout: timeoutMs,
      expiresAt: Date.now() + 30_000,
      nonce: randomBytes(32).toString('hex'),
    };
    const signature = signSentinelAuthorization(launcherToken, payload);
    const sendOnce = () => new Promise((resolve, reject) => {
      const socket = net.connect(socketPath);
      let settled = false;
      let timer;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        try { socket.destroy(); } catch {}
        if (error) reject(error);
        else resolve(value);
      };
      const abort = () => finish(new Error('Sentinel-approved Bash was cancelled'));
      if (signal?.aborted) { abort(); return; }
      signal?.addEventListener('abort', abort, { once: true });
      // Match normal Bash semantics: an omitted timeout is genuinely
      // unbounded. A bounded command gets a small transport grace period after
      // its launcher-side process timeout.
      if (timeoutMs !== null) {
        const deadline = Math.min(2_147_483_647, Math.max(10_000, timeoutMs + 10_000));
        timer = setTimeout(() => finish(new Error('Sentinel-approved Bash timed out')), deadline);
        timer.unref?.();
      }
      socket.once('error', (error) => finish(error));
      socket.once('close', () => {
        if (!settled) finish(new Error('trusted launcher closed before returning Sentinel-approved Bash result'));
      });
      attachReader(socket, (line) => {
        let frame;
        try { frame = JSON.parse(line); } catch { finish(new Error('invalid trusted launcher response')); return; }
        if (frame.type === 'stdout' || frame.type === 'stderr') {
          const output = Buffer.from(frame.data ?? '', 'base64');
          onData?.(output);
        } else if (frame.type === 'error') {
          const refusal = new Error(frame.message || 'trusted launcher refused Sentinel authorization');
          if (frame.code === 'sentinel-session-gone') refusal.sentinelSessionGone = true;
          finish(refusal);
        } else if (frame.type === 'exit') {
          finish(null, { exitCode: Number.isInteger(frame.code) ? frame.code : null, signal: frame.signal ?? null });
        }
      });
      socket.once('connect', () => writeFrame(socket, {
        type: 'sentinel-approved-bash',
        token: launcherToken,
        sessionCapability: this.sessionCapability,
        ...payload,
        signature,
      }));
    });

    // The worker's session executor can die while the Sentinel is reviewing
    // (a release, a lease close, a crash): the launcher then knows no session
    // for this capability and refuses the approval with sentinel-session-gone
    // BEFORE consuming the nonce. The signed approval is therefore unspent, so
    // relaunch this session's executor and replay it once - the approval the
    // reviewer gave is not lost to that race, and the command runs exactly
    // once because the nonce is consumed only at a real spawn.
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await sendOnce();
      } catch (error) {
        if (attempt === 0 && error?.sentinelSessionGone === true
          && !signal?.aborted && this.state !== 'released') {
          this.state = 'dead';
          await this.ensure();
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * The record's identity and liveness, for a read-only report. No token, no
   * socket path, no temp dir: the state, the generation, and the counts.
   */
  summarize() {
    return {
      sessionId: this.sessionId,
      state: this.state, // idle | launching | ready | dead | released
      hasLease: Boolean(this.leaseSocket),
      hasRpc: Boolean(this.rpcSocket),
      pending: this.pending.size,
      generation: generationFromExecSocket(this.execSocketPath),
    };
  }

  /** Ask a ready executor for its own counters; null when it is not there to answer. */
  requestStatus(timeoutMs = 1500) {
    if (this.state !== 'ready' || !this.rpcSocket) return Promise.resolve(null);
    const id = randomUUID();
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        this.pending.delete(id);
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: (frame) => { clearTimeout(timer); finish(frame); }, reject: () => { clearTimeout(timer); finish(null); } });
      try {
        writeFrame(this.rpcSocket, { op: 'status', id });
      } catch {
        clearTimeout(timer);
        finish(null);
      }
    });
  }

  release() {
    this.generation += 1;
    this.state = 'released';
    this.sessionCapability = null;
    const error = new Error('the session sandbox executor was released');
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
    const tempDir = this.tempDir;
    this.cleanupSockets(); // closing the lease asks the launcher to terminate the executor
    this.tempDir = null;
    if (tempDir) this.registry.cleanTempDir(tempDir);
  }
}

class SessionExecutorRegistry {
  constructor() {
    this.records = new Map();
    // Session policy is explicit even when no executor is needed. This lets the
    // host spawn bridge distinguish a deliberately unsandboxed session from a
    // strict session whose executor was never registered or has been released.
    this.unrestrictedSessionIds = new Set();
    // Subagents use their root worker's executor. The alias is host-registered
    // at session creation and cannot be supplied by a tool argument.
    this.sessionAliases = new Map();
    this.releasedSessionIds = new Set();
  }

  /** Record a live session's sandbox material. Called from session creation (host code). */
  registerSession(sessionId, material) {
    if (!isSafeSessionId(sessionId)) return null;
    const permissionSettings = material.permissionSettings ?? {};
    const sharedWritableFiles = Array.isArray(material.sharedWritableFiles) ? material.sharedWritableFiles : [];
    this.unrestrictedSessionIds.delete(sessionId);
    const existing = this.records.get(sessionId);
    if (existing) {
      const same = existing.material.workspace === material.workspace
        && JSON.stringify(existing.material.permissionSettings) === JSON.stringify(permissionSettings)
        && JSON.stringify(existing.material.sharedWritableFiles ?? []) === JSON.stringify(sharedWritableFiles);
      if (!same) {
        // A resumed session with changed settings retires its live executor: the
        // running profile never widens, the next operation rebuilds it.
        existing.retireForPolicyChange();
        existing.material.workspace = material.workspace;
        existing.material.permissionSettings = permissionSettings;
        existing.material.sharedWritableFiles = sharedWritableFiles;
      }
      return existing;
    }
    // A Seatbelt profile is immutable after launch. A newly registered root
    // matters to an existing executor when either root contains the other: the
    // existing profile may otherwise retain write access somewhere inside the
    // new session's workspace. Refresh only overlapping profiles, not unrelated
    // sessions whose roots are disjoint.
    const newRoots = [material.workspace, ...(permissionSettings.writableRoots ?? [])]
      .filter((root) => typeof root === 'string' && root.length > 0)
      .map((root) => canonicalPath(root));
    for (const live of this.records.values()) {
      const oldWorkspace = live.material.workspace ? canonicalPath(live.material.workspace) : null;
      const newWorkspace = material.workspace ? canonicalPath(material.workspace) : null;
      // Sessions intentionally opened in the exact same workspace share that
      // workspace. There is no narrower OS boundary to apply: any root inside
      // the shared workspace is already writable by both profiles, and a root
      // outside it belongs only to its own fresh executor. Retiring the first
      // session here would needlessly kill its running commands - and the
      // per-pair exemption would still retire it when either side
      // carries a nested writable root, because isPathInside() is true for
      // containment in either direction.
      if (newWorkspace && newWorkspace === oldWorkspace) continue;
      const oldRoots = [live.material.workspace, ...(live.material.permissionSettings?.writableRoots ?? [])]
        .filter((root) => typeof root === 'string' && root.length > 0);
      const needsRefresh = newRoots.some((newRoot) => oldRoots.some((oldRoot) => {
        const canonicalOldRoot = canonicalPath(oldRoot);
        return isPathInside(canonicalOldRoot, newRoot) || isPathInside(newRoot, canonicalOldRoot);
      }));
      if (needsRefresh) live.retireForPolicyChange();
    }
    const record = new SessionExecutorRecord(this, sessionId, {
      workspace: material.workspace,
      permissionSettings,
      sharedWritableFiles,
    });
    this.records.set(sessionId, record);
    this.releasedSessionIds.delete(sessionId);
    return record;
  }

  /**
   * Record a session that is intentionally not subject to per-session Seatbelt.
   * This is separate from an absent record: absence in strict mode is an error,
   * not implicit permission to spawn on the host.
   */
  registerUnrestrictedSession(sessionId) {
    if (!isSafeSessionId(sessionId)) return false;
    if (this.records.has(sessionId)) {
      throw new Error("cannot mark a session unrestricted while it has a strict sandbox executor");
    }
    this.sessionAliases.delete(sessionId);
    this.releasedSessionIds.delete(sessionId);
    this.unrestrictedSessionIds.add(sessionId);
    return true;
  }

  /** Bind a subagent's host invocation identity to its trusted root executor. */
  registerSessionAlias(sessionId, ownerSessionId) {
    if (!isSafeSessionId(sessionId) || !isSafeSessionId(ownerSessionId) || sessionId === ownerSessionId) {
      throw new Error("invalid trusted session executor alias");
    }
    if (!this.records.has(ownerSessionId)) {
      throw new Error("cannot alias a session to an unregistered sandbox executor");
    }
    this.unrestrictedSessionIds.delete(sessionId);
    this.releasedSessionIds.delete(sessionId);
    // A subagent can also own a separate plugin-worker executor under its own
    // ID. Keep that record for plugin RPC, but route host task spawns through
    // the root executor that owns the subagent's shell/filesystem boundary.
    this.sessionAliases.set(sessionId, ownerSessionId);
    return true;
  }

  /** Resolve only host-registered session policy; never infer policy from a missing record. */
  resolveSessionSpawnTarget(sessionId) {
    if (this.releasedSessionIds.has(sessionId)) return { mode: "released" };
    const ownerSessionId = this.sessionAliases.get(sessionId);
    if (ownerSessionId) {
      if (this.releasedSessionIds.has(ownerSessionId)) return { mode: "released" };
      if (this.records.has(ownerSessionId)) return { mode: "strict", executorSessionId: ownerSessionId };
      return { mode: "unknown" };
    }
    if (this.records.has(sessionId)) return { mode: "strict", executorSessionId: sessionId };
    if (this.unrestrictedSessionIds.has(sessionId)) return { mode: "off" };
    return { mode: "unknown" };
  }

  getSession(sessionId) {
    return this.records.get(sessionId) ?? null;
  }

  wasSessionReleased(sessionId) {
    return this.releasedSessionIds.has(sessionId);
  }

  /**
   * Project roots owned by OTHER live sessions: write-denied in a newly launched
   * executor. Identical workspace paths are intentionally shared (there is no
   * narrower OS boundary to apply); distinct overlapping roots are still denied.
   * registerSession() retires an existing executor only when a newly admitted
   * root overlaps one of its writable roots in either containment direction.
   */
  foreignRootsFor(sessionId) {
    const out = [];
    const ownWorkspace = this.records.get(sessionId)?.material.workspace;
    const ownWorkspaceCanonical = ownWorkspace ? canonicalPath(ownWorkspace) : null;
    for (const [id, record] of this.records) {
      if (id === sessionId) continue;
      const workspace = record.material.workspace;
      const workspaceCanonical = workspace ? canonicalPath(workspace) : null;
      // An identical-workspace sibling shares this session's workspace: its
      // roots inside the shared workspace are already writable here, so
      // denying them as foreign would carve a hole in this session's own
      // workspace. Roots outside the shared workspace still count.
      const sharedWorkspace = Boolean(ownWorkspaceCanonical && workspaceCanonical === ownWorkspaceCanonical);
      if (workspace && workspaceCanonical !== ownWorkspaceCanonical && !out.includes(workspace)) out.push(workspace);
      for (const root of (record.material.permissionSettings?.writableRoots ?? [])) {
        if (!root) continue;
        if (sharedWorkspace && ownWorkspaceCanonical && isPathInside(ownWorkspaceCanonical, canonicalPath(root))) continue;
        if (canonicalPath(root) !== ownWorkspaceCanonical && !out.includes(root)) out.push(root);
      }
    }
    return out;
  }

  async callTool(sessionId, tool, args, cwd, opts) {
    const record = this.records.get(sessionId);
    if (!record) throw new Error('no sandbox session context for this operation (fail closed: nothing ran)');
    return await record.callTool(tool, args, cwd, opts);
  }

  async callPluginWorker(sessionId, op, payload = {}, options = {}) {
    const record = this.records.get(sessionId);
    if (!record) throw new Error('no sandbox session context for this plugin-worker operation (fail closed: nothing ran)');
    return await record.callPluginWorker(op, payload, options);
  }

  setPluginActionHandler(sessionId, handler) {
    const record = this.records.get(sessionId);
    if (record) record.setPluginActionHandler(handler);
  }

  getGeneration(sessionId) {
    const record = this.records.get(sessionId);
    return record?.state === 'ready' ? record.generation : -1;
  }

  async runBash(sessionId, options) {
    const record = this.records.get(sessionId);
    if (!record) throw new Error('no sandbox session context for this command (fail closed: nothing ran)');
    return await record.runBash(options);
  }

  async runApprovedBash(sessionId, options) {
    const record = this.records.get(sessionId);
    if (!record) throw new Error('no sandbox session context for this approved command (fail closed: nothing ran)');
    return await record.runApprovedBash(options);
  }

  cleanTempDir(dir) {
    const send = (attempt) => {
      const env = process.env;
      const token = getChildLauncherToken();
      if (!env.PI_DESK_CHILD_LAUNCH_SOCKET || !token) return;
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
      writeFrame(sock, { type: 'temp-cleanup', token, dir });
    };
    send(0);
  }

  /**
   * Launch the session's executor now (idempotent). Used when a session will
   * certainly need it (a background-task extension wants the executor's
   * capability at spawn time); ordinary sessions launch lazily on first use.
   */
  async ensureSession(sessionId) {
    const record = this.records.get(sessionId);
    if (!record) throw new Error('no sandbox session context for this operation (fail closed: nothing ran)');
    await record.ensure();
  }

  /**
   * The launcher capability of a READY executor, synchronously. Null while the
   * executor is idle, launching, dead, or released: callers must fail closed,
   * never launch a task child without a session capability in a sandboxed session.
   */
  getSessionCapability(sessionId) {
    const record = this.records.get(sessionId);
    return record && record.state === 'ready' ? record.sessionCapability : null;
  }

  /** Workspace and explicitly granted writable roots for conservative Bash preflight. */
  getSessionWritableRoots(sessionId) {
    const material = this.records.get(sessionId)?.material;
    if (!material) return [];
    return [
      material.workspace,
      ...(material.permissionSettings?.writableRoots ?? []),
      ...(material.sharedWritableFiles ?? []),
    ].filter((root) => typeof root === 'string' && root.length > 0);
  }

  /** Every record's identity and liveness, for the Resource dashboard's process tree. */
  listExecutors() {
    const rows = [];
    for (const record of this.records.values()) rows.push(record.summarize());
    return rows;
  }

  /**
   * Ask every ready executor for its own counters, all at once (each call is
   * bounded by `timeoutMs` and answers null when that executor is not there).
   * Read-only: the status op changes nothing in the executor.
   */
  async queryExecutorStatus(timeoutMs = 1500) {
    const queries = [...this.records.values()].map(async (record) => {
      const frame = await record.requestStatus(timeoutMs);
      return frame ? { sessionId: record.sessionId, frame } : null;
    });
    const settled = await Promise.all(queries);
    return settled.filter(Boolean);
  }

  releaseSession(sessionId) {
    const record = this.records.get(sessionId);
    const aliasesOwnedBySession = [...this.sessionAliases]
      .filter(([, ownerSessionId]) => ownerSessionId === sessionId)
      .map(([aliasSessionId]) => aliasSessionId);
    const hadPolicy = Boolean(record)
      || this.unrestrictedSessionIds.has(sessionId)
      || this.sessionAliases.has(sessionId)
      || aliasesOwnedBySession.length > 0;
    this.records.delete(sessionId);
    this.unrestrictedSessionIds.delete(sessionId);
    this.sessionAliases.delete(sessionId);
    if (!hadPolicy) return;
    // Retain tombstones for this session and its aliases for the runtime
    // lifetime. Re-registering a root ID must not revive a stale subagent scope.
    this.releasedSessionIds.add(sessionId);
    for (const aliasSessionId of aliasesOwnedBySession) {
      this.sessionAliases.delete(aliasSessionId);
      this.unrestrictedSessionIds.delete(aliasSessionId);
      this.releasedSessionIds.add(aliasSessionId);
    }
    record?.release();
  }

  releaseAll() {
    for (const sessionId of [...new Set([
      ...this.records.keys(),
      ...this.unrestrictedSessionIds,
      ...this.sessionAliases.keys(),
    ])]) this.releaseSession(sessionId);
    this.sessionAliases.clear();
    this.unrestrictedSessionIds.clear();
  }
}

/**
 * Run Pi Desk's subagent worktree lifecycle in the trusted host launcher.
 *
 * git worktree add/remove mutates the common .git directory, which a session
 * executor must not be allowed to write. The launcher accepts only these two
 * fixed operations and binds them to the already-authenticated session
 * capability; no arbitrary path or command is delegated.
 */
export async function performSessionWorktreeOperation(sessionId, operation, payload = {}) {
  if (operation !== 'create' && operation !== 'remove') {
    throw new Error('unsupported session worktree operation');
  }
  const registry = getSessionExecutorRegistry();
  const record = registry.getSession(sessionId);
  if (!record) throw new Error('no sandbox session context for worktree operation');
  await registry.ensureSession(sessionId);
  const capability = registry.getSessionCapability(sessionId);
  const socketPath = process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
  const token = getChildLauncherToken();
  if (!capability || !socketPath || !token) {
    throw new Error('trusted host launcher has no active session capability');
  }
  const request = operation === 'create'
    ? { type: 'worktree-create', token, sessionCapability: capability, branch: payload.branch }
    : { type: 'worktree-remove', token, sessionCapability: capability, path: payload.path };

  return await new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let buffer = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    socket.setTimeout(5 * 60 * 1000);
    socket.once('connect', () => writeFrame(socket, request));
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 64 * 1024) return finish(new Error('host worktree response exceeded the protocol limit'));
      let newline;
      while ((newline = buffer.indexOf(String.fromCharCode(10))) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let frame;
        try { frame = JSON.parse(line); } catch { return finish(new Error('invalid host worktree response')); }
        if (frame.type === 'error') return finish(new Error(frame.message || 'host worktree operation failed'));
        if (frame.type === 'worktree-result') return finish(null, frame.result);
      }
    });
    socket.once('timeout', () => finish(new Error('host worktree operation timed out')));
    socket.once('error', (error) => finish(error));
    socket.once('close', () => {
      if (!settled) finish(new Error('host launcher closed before returning a worktree result'));
    });
  });
}

function registryGlobal() {
  const key = '__piDeskSessionExecutorRegistry';
  if (!globalThis[key]) globalThis[key] = new SessionExecutorRegistry();
  return globalThis[key];
}

export function getSessionExecutorRegistry() {
  return registryGlobal();
}

/**
 * Ask the trusted child launcher for its own bounded status: its pid, the
 * worker it supervises, the executor processes it launched (pids, generations),
 * its tracked task/Git children, and `ps`-derived counters for the pids it
 * names. Read-only, one connection, one frame, bounded by `timeoutMs`; it
 * carries no token, no socket path, no profile path, no temp dir.
 *
 * Answers `{ ok: false, reason }` whenever the launcher is not there (the
 * per-session sandbox is macOS-only and starts only when its policy is strict):
 * the caller renders the honest unavailable state.
 */
export async function requestChildLauncherStatus(timeoutMs = 2000) {
  const env = process.env;
  const socketPath = typeof env.PI_DESK_CHILD_LAUNCH_SOCKET === 'string' ? env.PI_DESK_CHILD_LAUNCH_SOCKET : '';
  const token = getChildLauncherToken();
  if (!socketPath || !token) {
    return { ok: false, reason: 'the trusted child launcher runs only in strict per-session sandbox mode (Settings → Permissions)' };
  }
  return await new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    const socket = net.connect(socketPath);
    const finish = (value) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > 1024 * 1024) { finish({ ok: false, reason: 'the child launcher status reply exceeded the bound' }); return; }
      const newline = buffer.indexOf(String.fromCharCode(10));
      if (newline < 0) return;
      let frame;
      try { frame = JSON.parse(buffer.slice(0, newline)); } catch {
        finish({ ok: false, reason: 'the child launcher status reply was not readable' });
        return;
      }
      if (frame.type === 'launcher-status') finish({ ok: true, status: frame });
      else if (frame.type === 'error') finish({ ok: false, reason: frame.message || 'the child launcher refused the status request' });
      else finish({ ok: false, reason: 'the child launcher answered the status request with an unexpected frame' });
    });
    socket.once('timeout', () => finish({ ok: false, reason: 'the child launcher did not answer the status request in time' }));
    socket.once('error', () => finish({ ok: false, reason: 'the child launcher socket did not answer' }));
    socket.once('close', () => finish({ ok: false, reason: 'the child launcher closed before answering the status request' }));
    socket.once('connect', () => writeFrame(socket, { type: 'status', token }));
  });
}
