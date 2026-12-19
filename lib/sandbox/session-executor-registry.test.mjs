// Registry tests over the trusted host boundary with a FAKE child launcher and a
// FAKE executor: routing by host-owned session id, lazy launch, reuse, foreign
// roots for sibling sessions, fail-closed behavior with no record, retirement on
// policy change, release with temp cleanup, and the bash relay contract.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { encodeFrame } from './session-protocol.mjs';
import { getSessionExecutorRegistry } from './session-executor-registry.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desk-reg-'));
const LAUNCH_SOCKET = path.join(TMP, 'launcher.sock');
const LAUNCH_TOKEN = 'test-launch-token';

function writeFrame(socket, value) {
  socket.write(encodeFrame(value));
}
function attachReader(socket, onLine) {
  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    for (;;) {
      const idx = buffer.indexOf('\n');
      if (idx < 0) break;
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line) onLine(line);
    }
  });
}

const state = {
  executorRequests: [],
  leaseCloses: [],
  tempCleanups: [],
  executors: new Map(), // sessionId -> { requests: [], socketPath }
  server: null,
  conns: [],
  execServers: [],
};

function closeAllFakeServers() {
  for (const conn of state.conns) { try { conn.destroy(); } catch {} }
  for (const server of state.execServers) { try { server.close(); } catch {} }
  for (const entry of state.executors.values()) { try { fs.unlinkSync(entry.socketPath); } catch {} }
  if (state.server) { try { state.server.close(); } catch {} }
}

function startFakeLauncher() {
  return new Promise((resolve) => {
    const server = net.createServer((lease) => {
      state.conns.push(lease);
      attachReader(lease, (line) => {
        let frame;
        try { frame = JSON.parse(line); } catch { return; }
        if (frame.type === 'temp-cleanup') {
          state.tempCleanups.push(frame.dir);
          lease.end();
          return;
        }
        if (frame.type !== 'executor') { lease.destroy(); return; }
        state.executorRequests.push(frame);
        const sessionSocketPath = path.join(TMP, 'exec-' + frame.sessionId + '-' + state.executorRequests.length + '.sock');
        const token = 'tk-' + frame.sessionId + '-' + state.executorRequests.length;
        const tempDir = path.join(TMP, 'temp-' + frame.sessionId);
        fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });
        const record = { requests: [], socketPath: sessionSocketPath };
        state.executors.set(frame.sessionId + '#' + state.executorRequests.length, record);
        const execServer = net.createServer((rpc) => {
          state.conns.push(rpc);
          attachReader(rpc, (rpcLine) => {
            let msg;
            try { msg = JSON.parse(rpcLine); } catch { return; }
            record.requests.push(msg);
            if (msg.op === 'hello') {
              if (msg.token === token) writeFrame(rpc, { type: 'ready', tools: ['read'] });
              else writeFrame(rpc, { type: 'error', message: 'unauthorized' });
              return;
            }
            if (msg.op === 'tool') {
              writeFrame(rpc, { type: 'result', id: msg.id, ok: true, result: { content: [{ type: 'text', text: 'FAKE ' + msg.tool + ' at ' + msg.cwd }], details: {} } });
              return;
            }
            if (msg.op === 'bash') {
              writeFrame(rpc, { type: 'accepted', id: msg.id });
              writeFrame(rpc, { type: 'output', id: msg.id, data: Buffer.from('out:' + msg.command).toString('base64') });
              writeFrame(rpc, { type: 'exit', id: msg.id, exitCode: 0 });
            }
          });
        });
        state.execServers.push(execServer);
        execServer.listen(sessionSocketPath, () => {
          writeFrame(lease, { type: 'executor-launched', sessionId: frame.sessionId, execSocket: sessionSocketPath, token, tempDir, profilePath: path.join(TMP, 'p.sb'), sessionCapability: 'capability-for-' + frame.sessionId + '-0123456789abcdef0123456789abcdef' });
        });
        lease.once('close', () => {
          state.leaseCloses.push(frame.sessionId);
          try { execServer.close(); } catch {}
          try { fs.unlinkSync(sessionSocketPath); } catch {}
        });
      });
    });
    state.server = server;
    server.listen(LAUNCH_SOCKET, () => resolve());
  });
}

async function waitFor(predicate, timeoutMs = 3000) {
  const t0 = Date.now();
  while (!predicate()) {
    if (Date.now() - t0 > timeoutMs) throw new Error('condition timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('registry routes each session to its own executor and fails closed without a record', { skip: process.platform !== 'darwin' }, async () => {
  try {
  await startFakeLauncher();
  process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
  process.env.PI_DESK_CHILD_LAUNCH_TOKEN = LAUNCH_TOKEN;
  const registry = getSessionExecutorRegistry();
  const projA = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'proj-a-')));
  const projB = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'proj-b-')));

  // No record: the call is refused, no launcher request is made.
  let refused = false;
  try {
    await registry.callTool('ghost-session', 'read', { path: '/etc/hostname' }, projA);
  } catch (error) {
    refused = /no sandbox|record|released|not running/i.test(String(error && error.message));
  }
  assert.ok(refused, 'a session with no sandbox record must fail closed');
  assert.equal(state.executorRequests.length, 0);

  registry.registerSession('sessA', { workspace: projA, permissionSettings: {} });
  registry.registerSession('sessB', { workspace: projB, permissionSettings: {} });
  const resultA = await registry.callTool('sessA', 'read', { path: 'x.txt' }, projA);
  assert.equal(resultA.content[0].text, 'FAKE read at ' + projA);
  assert.equal(state.executorRequests.length, 1);
  assert.equal(state.executorRequests[0].context.workspace, projA);
  const capabilityA = await registry.getSessionCapability('sessA');
  assert.equal(capabilityA, 'capability-for-sessA-0123456789abcdef0123456789abcdef');
  assert.equal(state.executorRequests.length, 1, 'capability lookup reuses the existing executor');

  // Sibling session: a NEW executor, and the sibling's root arrives as a foreign root.
  const resultB = await registry.callTool('sessB', 'ls', { path: projB }, projB);
  assert.equal(resultB.content[0].text, 'FAKE ls at ' + projB);
  assert.equal(state.executorRequests.length, 2);
  assert.deepEqual(state.executorRequests[1].context.foreignRoots, [projA]);

  // Reuse: a third call to A does not launch a new executor.
  await registry.callTool('sessA', 'read', { path: 'y.txt' }, projA);
  assert.equal(state.executorRequests.length, 2);

  // bash relay: the fake executor answers accepted/output/exit as one result.
  const chunks = [];
  const bash = await registry.runBash('sessA', { command: 'echo hi', cwd: projA, env: {}, timeout: 5000, onData: (b) => chunks.push(b) });
  assert.equal(bash.exitCode, 0);
  assert.equal(Buffer.concat(chunks).toString('utf8'), 'out:echo hi');

  // Release: lease closes and the temp dir is cleaned through the launcher.
  const tempA = state.executors.get('sessA#1').requests && path.join(TMP, 'temp-sessA');
  registry.releaseSession('sessA');
  await waitFor(() => state.tempCleanups.includes(tempA));
  assert.ok(state.leaseCloses.includes('sessA'));
  // Re-registering after release starts fresh (new launch on next call).
  registry.registerSession('sessA', { workspace: projA, permissionSettings: {} });
  await registry.callTool('sessA', 'read', { path: 'z.txt' }, projA);
  assert.equal(state.executorRequests.length, 3);

  // Policy change retires the live executor and relaunches with new material.
  registry.registerSession('sessB', { workspace: projB, permissionSettings: { writableRoots: [fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'extra-')))] } });
  await registry.callTool('sessB', 'ls', { path: projB }, projB);
  assert.equal(state.executorRequests.length, 4);
  assert.equal(state.executorRequests[3].context.permissionSettings.writableRoots.length, 1);

  registry.releaseAll();
  await waitFor(() => state.leaseCloses.filter((s) => s === 'sessB').length >= 1);
} finally {
    closeAllFakeServers();
  }
});
