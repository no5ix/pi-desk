// Lifecycle proof for the per-session sandbox executor's retirement rules, run
// with a PLAIN node executor (no sandbox-exec, no /tmp/pi): the retirement
// signal is the registry's explicit `lease: true` connection, not "the last
// connection closed".
//
// The regression this pins: a live executor retired when a one-shot RPC client
// connected, worked, and disconnected. The executor then died, the launcher's
// lease-connection cleanup ran, and it unlinked the session profile and the
// Git profile the owning session was still running under ("sandbox-exec:
// …session-…sb: No such file or directory" in the launcher integration test).
// The real runtime (lib/sandbox/session-executor-registry.mjs) keeps exactly
// one long-lived RPC connection per executor; only its close is the runtime
// saying goodbye. An executor must never retire because some other client
// touched it.
//
// It runs on every platform (os.tmpdir() fixtures, no Seatbelt), so the
// lifecycle stays pinned where the OS gate suites cannot execute - including
// inside a strict session, per docs/agents/sandbox.md.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { encodeFrame, createFrameReader } from './session-protocol.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXECUTOR_PATH = path.join(HERE, '..', '..', 'bin', 'session-executor.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-life-'));
let socketSeq = 0;
after(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

function makeFrameStream(socket) {
  const frames = [];
  const waiters = [];
  createFrameReader(socket, (line) => {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    const waiter = waiters.shift();
    if (waiter) waiter(frame);
    else frames.push(frame);
  }, () => {});
  return {
    next(timeoutMs = 10000) {
      if (frames.length > 0) return Promise.resolve(frames.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('frame timeout')), timeoutMs);
        timer.unref?.();
        waiters.push((frame) => { clearTimeout(timer); resolve(frame); });
      });
    },
  };
}

function connectClient(socketPath, token, lease) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    const stream = makeFrameStream(socket);
    const fail = (error) => { socket.destroy(); reject(error); };
    socket.once('error', fail);
    socket.once('connect', () => {
      socket.write(encodeFrame(lease ? { op: 'hello', token, lease: true } : { op: 'hello', token }));
      stream.next().then((ready) => {
        socket.removeListener('error', fail);
        socket.on('error', () => {});
        resolve({ socket, stream, ready });
      }, fail);
    });
  });
}

async function ping(socket, stream, label) {
  socket.write(encodeFrame({ op: 'ping', id: 'ping-' + label }));
  const pong = await stream.next();
  assert.equal(pong.type, 'pong', label + ' ping answered by ' + JSON.stringify(pong));
  assert.equal(pong.id, 'ping-' + label);
}

function spawnExecutor() {
  // The fixture root is already unique (mkdtemp); keep the socket name short:
  // macOS sun_path is a 104-byte budget, and a deep TMPDIR (a strict session's
  // /tmp/pi/sessions/<id>) plus a UUID name overflows it with listen EINVAL.
  const socketPath = path.join(TMP, `e${++socketSeq}.sock`);
  const tempDir = fs.mkdtempSync(path.join(TMP, 'temp-'));
  const workspace = fs.mkdtempSync(path.join(TMP, 'ws-'));
  const token = randomBytes(24).toString('hex');
  const tokenFile = path.join(TMP, 'token-' + (++socketSeq));
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  const tokenFd = fs.openSync(tokenFile, 'r');
  const child = spawn(process.execPath, [EXECUTOR_PATH, socketPath, String(process.pid), tempDir, workspace], {
    stdio: ['ignore', 'pipe', 'pipe', tokenFd],
    env: { PATH: process.env.PATH },
  });
  fs.closeSync(tokenFd);
  fs.unlinkSync(tokenFile);
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const ready = new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('executor socket did not appear: ' + stderr)), 15000);
    deadline.unref?.();
    const poll = () => {
      if (child.exitCode !== null) { clearTimeout(deadline); reject(new Error('executor died at startup: ' + stderr)); return; }
      if (fs.existsSync(socketPath)) { clearTimeout(deadline); resolve(); return; }
      setTimeout(poll, 50).unref?.();
    };
    poll();
  });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  return { child, socketPath, token, tempDir, workspace, stdoutOf: () => stdout, stderrOf: () => stderr, ready, exited };
}

test('a non-lease RPC close never retires the executor; the lease close retires it', async () => {
  const exec = spawnExecutor();
  const sockets = [];
  try {
    await exec.ready;
    // Non-lease client #1: authenticate, work, disconnect. This is the exact
    // shape that used to kill a live executor (connections.size -> 0).
    const c1 = await connectClient(exec.socketPath, exec.token, false);
    sockets.push(c1.socket);
    assert.equal(c1.ready.lease, false, 'a plain hello is not the lease');
    await ping(c1.socket, c1.stream, 'first');
    c1.socket.destroy();
    // The executor must still answer: the disconnect was a client leaving,
    // not the owning runtime going away.
    const c2 = await connectClient(exec.socketPath, exec.token, false);
    sockets.push(c2.socket);
    await ping(c2.socket, c2.stream, 'second');
    // The registry's lease connection.
    const lease = await connectClient(exec.socketPath, exec.token, true);
    sockets.push(lease.socket);
    assert.equal(lease.ready.lease, true, 'the ready frame names the lease connection');
    await ping(lease.socket, lease.stream, 'lease');
    // A second lease claim over a live lease is refused, never silently adopted:
    // the retirement signal stays with exactly one connection.
    const rival = await connectClient(exec.socketPath, exec.token, true);
    sockets.push(rival.socket);
    assert.equal(rival.ready.type, 'error', 'the second lease claim is refused, not adopted: ' + JSON.stringify(rival.ready));
    assert.match(rival.ready.message, /already has a lease/);
    // Closing the lease retires the executor: process exits, RPC socket unlinked.
    lease.socket.destroy();
    const exit = await Promise.race([
      exec.exited,
      new Promise((_, reject) => {
        const t = setTimeout(() => reject(new Error('executor did not exit after lease close: ' + exec.stderrOf())), 10000);
        t.unref?.();
      }),
    ]);
    assert.ok(exit.code === 0 || exit.signal !== null, 'executor exits on lease close, got ' + JSON.stringify(exit));
    assert.match(exec.stdoutOf(), /session executor exiting: lease closed/);
    const unlinkDeadline = Date.now() + 5000;
    while (fs.existsSync(exec.socketPath)) {
      if (Date.now() > unlinkDeadline) throw new Error('the retired executor left its RPC socket behind');
      await new Promise((r) => setTimeout(r, 50));
    }
    // The non-lease client is still open and must simply be dropped by the exit.
  } finally {
    for (const socket of sockets) { try { socket.destroy(); } catch {} }
    try { exec.child.kill('SIGKILL'); } catch {}
    fs.rmSync(exec.tempDir, { recursive: true, force: true });
    fs.rmSync(exec.workspace, { recursive: true, force: true });
  }
});

test('an executor with no lease claimant stays alive across connect/disconnect cycles', async () => {
  // The launcher's integration test shape: leases to the launcher keep the
  // executor supervised, RPC clients come and go, and nothing may retire the
  // executor while its launcher lease is open.
  const exec = spawnExecutor();
  const sockets = [];
  try {
    await exec.ready;
    for (const round of ['one', 'two', 'three']) {
      const client = await connectClient(exec.socketPath, exec.token, false);
      sockets.push(client.socket);
      await ping(client.socket, client.stream, round);
      client.socket.destroy();
    }
    assert.equal(exec.child.exitCode, null, 'three non-lease connect/disconnect cycles retired nothing');
  } finally {
    for (const socket of sockets) { try { socket.destroy(); } catch {} }
    try { exec.child.kill('SIGKILL'); } catch {}
    fs.rmSync(exec.tempDir, { recursive: true, force: true });
    fs.rmSync(exec.workspace, { recursive: true, force: true });
  }
});

test('the executor token still gates every connection, lease included', async () => {
  const exec = spawnExecutor();
  try {
    await exec.ready;
    const stranger = await connectClient(exec.socketPath, 'not-the-token', true);
    assert.equal(stranger.ready.type, 'error', 'a stranger hello is answered with an error, not ready');
    assert.match(stranger.ready.message, /unauthorized/);
    stranger.socket.destroy();
    assert.equal(exec.child.exitCode, null, 'a failed lease claim by a stranger does not retire the executor');
  } finally {
    try { exec.child.kill('SIGKILL'); } catch {}
    fs.rmSync(exec.tempDir, { recursive: true, force: true });
    fs.rmSync(exec.workspace, { recursive: true, force: true });
  }
});
