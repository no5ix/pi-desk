// Registry tests over the trusted host boundary with a FAKE child launcher and a
// FAKE executor: routing by host-owned session id, lazy launch, reuse, foreign
// roots for sibling sessions, fail-closed behavior with no record, retirement on
// policy change, release with temp cleanup, the bash relay contract, and lease
// loss: a dropped launcher lease retires the record (stale bearer generation) and
// the relaunch mints a fresh token.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { encodeFrame } from './session-protocol.mjs';
import { verifySentinelAuthorization } from './sentinel-authorization.mjs';
import { getSessionExecutorRegistry } from './session-executor-registry.mjs';
import { createJiti } from 'jiti';

// Metadata ownership resolution lives in lib/subagents.ts (host-written metadata only).
const { readSubagentSandboxOwnership, SUBAGENT_META_TYPE } = await createJiti(import.meta.url).import('../subagents.ts');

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
  dropOnce: new Map(),
  refuseOnce: new Map(),
  delayedLaunches: new Map(),
  delayedReady: new Map(),
  delayedReadyOnce: new Set(),
  delayedLaunchCounts: new Map(),
  pendingBash: new Map(),
  approvedBashRequests: [],
  approvedBashCounts: new Map(),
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
        if (frame.type === 'sentinel-approved-bash') {
          state.approvedBashRequests.push(frame);
          const approvals = (state.approvedBashCounts.get(frame.sessionId) ?? 0) + 1;
          state.approvedBashCounts.set(frame.sessionId, approvals);
          // 'approved-restart-*' sessions lose their launcher-side session on the
          // FIRST approved frame, exactly the race the runtime must survive: the
          // launcher refuses with sentinel-session-gone before consuming the nonce.
          if (frame.sessionId.startsWith('approved-restart-') && approvals === 1) {
            writeFrame(lease, { type: 'error', code: 'sentinel-session-gone', message: 'fake launcher: the session executor is not running' });
            lease.end();
            return;
          }
          writeFrame(lease, { type: 'stdout', data: Buffer.from('approved-ran').toString('base64') });
          writeFrame(lease, { type: 'exit', code: 0, signal: null });
          lease.end();
          return;
        }
        if (frame.type !== 'executor') { lease.destroy(); return; }
        // Marker sessions exercise launch failure paths: 'launch-drop-*' gets the
        // lease destroyed with no ack (first request only), 'launch-refuse-*' gets
        // an 'error' frame. The counters make the second request behave normally.
        if (/^launch-drop-/.test(frame.sessionId)) {
          const drops = (state.dropOnce.get(frame.sessionId) ?? 0) + 1;
          state.dropOnce.set(frame.sessionId, drops);
          if (drops === 1) { lease.destroy(); return; }
        }
        if (/^launch-refuse-/.test(frame.sessionId)) {
          const refuses = (state.refuseOnce.get(frame.sessionId) ?? 0) + 1;
          state.refuseOnce.set(frame.sessionId, refuses);
          if (refuses === 1) {
            writeFrame(lease, { type: 'error', message: 'fake launcher refused the executor request' });
            lease.end();
            return;
          }
        }
        state.executorRequests.push(frame);
        // A Unix socket address is capped at 103 usable bytes on macOS, and a
        // session id can already be 47 characters. Name the fake endpoint by
        // counter alone: embedding the session id made the bind fail with EINVAL
        // whenever TMPDIR was long (a session sandbox's own temp directory).
        const sessionSocketPath = path.join(TMP, 'e' + state.executorRequests.length + '.sock');
        const token = 'tk-' + frame.sessionId + '-' + state.executorRequests.length;
        const tempDir = path.join(TMP, 'temp-' + frame.sessionId);
        fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });
        const record = { requests: [], socketPath: sessionSocketPath };
        state.executors.set(frame.sessionId + '#' + state.executorRequests.length, record);
        const execServer = net.createServer((rpc) => {
          state.conns.push(rpc);
          rpc.on('error', () => {});
          attachReader(rpc, (rpcLine) => {
            let msg;
            try { msg = JSON.parse(rpcLine); } catch { return; }
            record.requests.push(msg);
            if (msg.op === 'hello') {
              if (frame.sessionId.startsWith('hello-silent-')) return;
              if (msg.token === token) {
                if (frame.sessionId.startsWith('connect-delay-') && !state.delayedReadyOnce.has(frame.sessionId)) { state.delayedReadyOnce.add(frame.sessionId); { state.delayedReady.set(frame.sessionId, () => writeFrame(rpc, { type: 'ready', tools: ['read'] })); return; } }
                writeFrame(rpc, { type: 'ready', tools: ['read'] });
              }
              else writeFrame(rpc, { type: 'error', message: 'unauthorized' });
              return;
            }
            if (msg.op === 'tool') {
              if (msg.tool === 'drop-rpc') { rpc.destroy(); return; }
              writeFrame(rpc, { type: 'result', id: msg.id, ok: true, result: { content: [{ type: 'text', text: 'FAKE ' + msg.tool + ' at ' + msg.cwd }], details: {} } });
              return;
            }
            if (msg.op === 'bash') {
              writeFrame(rpc, { type: 'accepted', id: msg.id });
              if (msg.command === 'hold-for-retirement-test') {
                state.pendingBash.set(frame.sessionId, () => {
                  writeFrame(rpc, { type: 'output', id: msg.id, data: Buffer.from('still-running').toString('base64') });
                  writeFrame(rpc, { type: 'exit', id: msg.id, exitCode: 0 });
                });
                return;
              }
              writeFrame(rpc, { type: 'output', id: msg.id, data: Buffer.from('out:' + msg.command).toString('base64') });
              writeFrame(rpc, { type: 'exit', id: msg.id, exitCode: 0 });
            }
          });
        });
        state.execServers.push(execServer);
        execServer.listen(sessionSocketPath, () => {
          const acknowledge = () => writeFrame(lease, { type: 'executor-launched', sessionId: frame.sessionId, execSocket: sessionSocketPath, token, tempDir, profilePath: path.join(TMP, 'p.sb'), sessionCapability: 'cap-' + frame.sessionId + '-' + state.executorRequests.length });
          if (frame.sessionId.startsWith('launch-silent-')) return;
          if (/^launch-delay-/.test(frame.sessionId)) {
            const count = (state.delayedLaunchCounts.get(frame.sessionId) ?? 0) + 1;
            state.delayedLaunchCounts.set(frame.sessionId, count);
            if (count === 1) state.delayedLaunches.set(frame.sessionId, acknowledge);
            else acknowledge();
          } else {
            acknowledge();
          }
        });
        lease.once('close', () => {
          state.leaseCloses.push(frame.sessionId);
          // Simulate a launcher that died and left the executor RUNNING (the
          // SIGKILL-the-daemon shape): the fake exec server stays up, so only
          // the registry's own lease-close awareness can retire the record.
          // The real launcher's lease close kills the executor; the registry
          // covers that path through the rpc socket's own close.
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

  const canonicalConfig = path.join(TMP, 'pi-desk-conf.json');
  registry.registerSession('sessA', { workspace: projA, permissionSettings: {}, sharedWritableFiles: [canonicalConfig] });
  registry.registerSession('sessB', { workspace: projB, permissionSettings: {}, sharedWritableFiles: [canonicalConfig] });
  const resultA = await registry.callTool('sessA', 'read', { path: 'x.txt' }, projA);
  assert.equal(resultA.content[0].text, 'FAKE read at ' + projA);
  assert.equal(state.executorRequests.length, 1);
  assert.equal(state.executorRequests[0].context.workspace, projA);
  assert.deepEqual(state.executorRequests[0].context.sharedWritableFiles, [canonicalConfig]);

  // Sibling session: a NEW executor, and the sibling's root arrives as a foreign root.
  const resultB = await registry.callTool('sessB', 'ls', { path: projB }, projB);
  assert.equal(resultB.content[0].text, 'FAKE ls at ' + projB);
  assert.equal(state.executorRequests.length, 2);
  assert.deepEqual(state.executorRequests[1].context.foreignRoots, [projA]);
  assert.deepEqual(state.executorRequests[1].context.sharedWritableFiles, [canonicalConfig]);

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

test('a resumed nested subagent (A -> C -> D) relays fs and bash to the ROOT worker executor', { skip: process.platform !== 'darwin' }, async () => {
  try {
    await startFakeLauncher();
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = LAUNCH_TOKEN;
    const registry = getSessionExecutorRegistry();
    const projA = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'proj-root-')));

    // D's metadata: direct parent C, host-written root A. Resume resolves to A.
    const entriesD = [{ type: 'custom', customType: SUBAGENT_META_TYPE, data: {
      version: 1, parentSessionId: 'sess-C', rootSessionId: 'sess-A', parentSessionPath: '/s/c.jsonl',
    } }];
    const ownership = readSubagentSandboxOwnership(entriesD);
    assert.equal(ownership.state, 'owned');
    assert.equal(ownership.ownerSessionId, 'sess-A');

    registry.registerSession('sess-A', { workspace: projA, permissionSettings: {} });
    const requestsBefore = state.executorRequests.length;
    const readResult = await registry.callTool(ownership.ownerSessionId, 'read', { path: 'x.txt' }, projA);
    assert.equal(readResult.content[0].text, 'FAKE read at ' + projA);
    const lastRequest = state.executorRequests[state.executorRequests.length - 1];
    assert.equal(lastRequest.sessionId, 'sess-A', 'the launched executor belongs to the root worker');

    const chunks = [];
    const bash = await registry.runBash(ownership.ownerSessionId, {
      command: 'echo deep', cwd: projA, env: {}, timeout: 5000, onData: (b) => chunks.push(b),
    });
    assert.equal(bash.exitCode, 0);
    assert.equal(Buffer.concat(chunks).toString('utf8'), 'out:echo deep');
    assert.ok(state.executorRequests.slice(requestsBefore).every((frame) => frame.sessionId === 'sess-A'),
      'a nested child launch never creates a C-owned or D-owned executor');

    // C and D own no executor: anything routed by their own ids fails closed.
    for (const ghost of ['sess-C', 'sess-D']) {
      let refused = false;
      try {
        await registry.callTool(ghost, 'read', { path: 'x.txt' }, projA);
      } catch (error) {
        refused = /no sandbox|record|released|not running/i.test(String(error && error.message));
      }
      assert.ok(refused, ghost + ' has no executor record and must fail closed');
    }

    // Legacy metadata (no rootSessionId) resolves to the direct parent - the same
    // owner the pre-fix spawn gave a direct child, so old sessions keep working.
    const entriesLegacy = [{ type: 'custom', customType: SUBAGENT_META_TYPE, data: {
      version: 1, parentSessionId: 'sess-A', parentSessionPath: '/s/a.jsonl',
    } }];
    assert.equal(readSubagentSandboxOwnership(entriesLegacy).ownerSessionId, 'sess-A');

    // Invalid metadata resolves to nothing relayable: the caller must register and
    // relay nothing (fail closed), never self-register a fresh record.
    const entriesBad = [{ type: 'custom', customType: SUBAGENT_META_TYPE, data: {
      version: 1, parentSessionId: 'sess-C', parentSessionPath: '/s/c.jsonl', rootSessionId: 42,
    } }];
    assert.equal(readSubagentSandboxOwnership(entriesBad).state, 'invalid');
    const entriesFork = [{ type: 'session', version: 3, id: 'sess-F', cwd: projA, parentSession: '/s/a.jsonl' }];
    assert.equal(readSubagentSandboxOwnership(entriesFork).state, 'not-subagent');

    registry.releaseAll();
    await waitFor(() => state.leaseCloses.filter((s) => s === 'sess-A').length >= 1);
  } finally {
    closeAllFakeServers();
  }
});


test('registering a late session retires stale executors before their next operation', { skip: process.platform !== 'darwin' }, async () => {
  try {
    await startFakeLauncher();
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = LAUNCH_TOKEN;
    const registry = getSessionExecutorRegistry();
    const sessionA = 'late-A-' + randomUUID();
    const sessionB = 'late-B-' + randomUUID();
    const projA = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'late-proj-a-')));
    const projB = path.join(projA, 'nested-session-b');
    fs.mkdirSync(projB, { recursive: true });
    const before = state.executorRequests.length;

    registry.registerSession(sessionA, { workspace: projA, permissionSettings: {} });
    await registry.callTool(sessionA, 'read', { path: 'first.txt' }, projA);
    assert.equal(state.executorRequests.length, before + 1);
    assert.deepEqual(state.executorRequests[before].context.foreignRoots, []);

    // The already-running profile cannot be edited. Registering B must close A's
    // lease; A's next operation gets a fresh profile containing B's workspace.
    registry.registerSession(sessionB, { workspace: projB, permissionSettings: {} });
    await waitFor(() => state.leaseCloses.includes(sessionA));
    await registry.callTool(sessionA, 'read', { path: 'after-register.txt' }, projA);
    assert.equal(state.executorRequests.length, before + 2);
    assert.deepEqual(state.executorRequests[before + 1].context.foreignRoots, [projB]);

    // B was registered but never ran an operation, so it never opened a lease:
    // waiting for its close can never be satisfied. The live lease is A's
    // second one (the first was the retirement above), and releaseAll closes it.
    registry.releaseAll();
    await waitFor(() => state.leaseCloses.filter((id) => id === sessionA).length >= 2);
  } finally {
    closeAllFakeServers();
  }
});


test('registering a parent workspace retires an executor with a nested writable root', { skip: process.platform !== 'darwin' }, async () => {
  try {
    await startFakeLauncher();
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = LAUNCH_TOKEN;
    const registry = getSessionExecutorRegistry();
    const container = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'late-parent-')));
    const workspaceA = path.join(container, 'worker-a');
    const writableA = path.join(container, 'shared-root');
    fs.mkdirSync(workspaceA, { recursive: true });
    fs.mkdirSync(writableA, { recursive: true });
    const sessionA = 'late-child-' + randomUUID();
    const sessionB = 'late-parent-' + randomUUID();
    const before = state.executorRequests.length;

    registry.registerSession(sessionA, {
      workspace: workspaceA,
      permissionSettings: { writableRoots: [writableA] },
    });
    await registry.callTool(sessionA, 'read', { path: 'before.txt' }, workspaceA);
    assert.equal(state.executorRequests.length, before + 1);

    // B's workspace contains A's workspace and one of A's configured writable
    // roots. A's old profile must be retired even though B is the ancestor.
    registry.registerSession(sessionB, { workspace: container, permissionSettings: {} });
    await waitFor(() => state.leaseCloses.includes(sessionA));
    await registry.callTool(sessionA, 'read', { path: 'after.txt' }, workspaceA);
    assert.equal(state.executorRequests.length, before + 2);
    assert.deepEqual(state.executorRequests[before + 1].context.foreignRoots, [container]);

    // B owns no lease (it never ran an operation); A's relaunched lease is the
    // one releaseAll must close.
    registry.releaseAll();
    await waitFor(() => state.leaseCloses.filter((id) => id === sessionA).length >= 2);
  } finally {
    closeAllFakeServers();
  }
});



test('identical workspaces are shared without retiring an active session executor', { skip: process.platform !== 'darwin' }, async () => {
  try {
    await startFakeLauncher();
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = LAUNCH_TOKEN;
    const registry = getSessionExecutorRegistry();
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'shared-workspace-')));
    const sessionA = 'same-workspace-A-' + randomUUID();
    const sessionB = 'same-workspace-B-' + randomUUID();

    registry.registerSession(sessionA, { workspace, permissionSettings: {} });
    const runningBash = registry.runBash(sessionA, {
      command: 'hold-for-retirement-test', cwd: workspace, env: {}, timeout: 5000,
    });
    await waitFor(() => state.pendingBash.has(sessionA));
    const firstLeaseCount = state.leaseCloses.length;

    registry.registerSession(sessionB, { workspace, permissionSettings: {} });
    assert.equal(state.leaseCloses.length, firstLeaseCount, 'registering an identical workspace must not retire A');
    assert.equal(registry.getSession(sessionA).state, 'ready', 'A remains ready while its Bash command is running');
    state.pendingBash.get(sessionA)();
    state.pendingBash.delete(sessionA);
    const bashResult = await runningBash;
    assert.equal(bashResult.exitCode, 0, 'the running Bash command completes across identical-workspace registration');
    await registry.callTool(sessionB, 'read', {}, workspace);

    const requestsA = state.executorRequests.filter((request) => request.sessionId === sessionA);
    const requestsB = state.executorRequests.filter((request) => request.sessionId === sessionB);
    assert.equal(requestsA.length, 1, 'A keeps its original executor');
    assert.equal(requestsB.length, 1, 'B gets its own executor');
    assert.deepEqual(requestsA[0].context.foreignRoots, []);
    assert.deepEqual(requestsB[0].context.foreignRoots, [], 'an identical workspace is an explicitly shared root');
    assert.equal(registry.getSession(sessionA).state, 'ready', 'A remains ready after B registers');

    registry.releaseAll();
    await waitFor(() => state.leaseCloses.includes(sessionA) && state.leaseCloses.includes(sessionB));
  } finally {
    closeAllFakeServers();
  }
});

test('a delayed launch acknowledgement cannot resurrect an executor retired by a new overlapping session', { skip: process.platform !== 'darwin' }, async () => {
  try {
    await startFakeLauncher();
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = LAUNCH_TOKEN;
    const registry = getSessionExecutorRegistry();
    const parent = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'launch-race-parent-')));
    const nested = path.join(parent, 'nested-session');
    fs.mkdirSync(nested, { recursive: true });
    const sessionA = 'launch-delay-' + randomUUID();
    const sessionB = 'launch-race-B-' + randomUUID();

    registry.registerSession(sessionA, { workspace: parent, permissionSettings: {} });
    const firstLaunch = registry.ensureSession(sessionA);
    await waitFor(() => state.delayedLaunches.has(sessionA));
    const staleTempDir = path.join(TMP, 'temp-' + sessionA);

    registry.registerSession(sessionB, { workspace: nested, permissionSettings: {} });
    state.delayedLaunches.get(sessionA)();
    state.delayedLaunches.delete(sessionA);
    await assert.rejects(firstLaunch, /policy changed|retired/i);

    await registry.callTool(sessionA, 'read', {}, parent);
    const requestsA = state.executorRequests.filter((request) => request.sessionId === sessionA);
    assert.equal(requestsA.length, 2, 'A relaunches under a fresh generation');
    assert.deepEqual(requestsA[1].context.foreignRoots, [nested]);
    assert.equal(registry.getSession(sessionA).state, 'ready', 'only the replacement generation becomes ready');
    await waitFor(() => state.tempCleanups.includes(staleTempDir), 5000);

    registry.releaseAll();
    await waitFor(() => state.leaseCloses.includes(sessionA));
  } finally {
    closeAllFakeServers();
  }
});

test('a launcher that drops the lease retires the generation; relaunch mints fresh tokens', { skip: process.platform !== 'darwin' }, async () => {
  try {
    await startFakeLauncher();
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = LAUNCH_TOKEN;
    const registry = getSessionExecutorRegistry();
    const session = 'lease-drop-' + randomUUID();
    const proj = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'lease-drop-')));
    const before = state.executorRequests.length;

    registry.registerSession(session, { workspace: proj, permissionSettings: {} });
    await registry.callTool(session, 'read', { path: 'first.txt' }, proj);
    const record = registry.getSession(session);
    assert.equal(record.state, 'ready');
    const firstToken = record.token;
    assert.ok(typeof firstToken === 'string' && firstToken.length > 0, 'generation 1 has an executor token');

    // Simulate the trusted launcher dying: the server side drops the lease.
    // The record must stop being 'ready' — its bearer generation is dead with
    // the broker that validated it; nothing may keep operating on it.
    const leaseConn = state.conns[state.conns.length - 2]; // the executor lease, pushed before its exec server conn
    leaseConn.destroy();
    await waitFor(() => record.state === 'dead');

    // The next operation relaunches: a new executor generation, a new token.
    // The launcher integration test proves the same rotation for the Git bearer.
    await registry.callTool(session, 'read', { path: 'after.txt' }, proj);
    assert.equal(state.executorRequests.length, before + 2);
    assert.equal(record.state, 'ready');
    assert.notEqual(record.token, firstToken, 'the relaunched record never keeps the retired generation token');

    registry.releaseAll();
    await waitFor(() => state.leaseCloses.filter((id) => id === session).length >= 2);
  } finally {
    closeAllFakeServers();
  }
});


test('a launch whose request is closed fails fast, stays idle, and the next call relaunches', { skip: process.platform !== 'darwin' }, async () => {
  try {
    await startFakeLauncher();
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = LAUNCH_TOKEN;
    const registry = getSessionExecutorRegistry();
    const session = 'launch-drop-' + randomUUID();
    const proj = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'launch-drop-')));

    registry.registerSession(session, { workspace: proj, permissionSettings: {} });
    // The fake launcher destroys the first executor request's lease with no ack.
    // The launch must reject promptly (not after the 15s ack timeout) with a
    // message naming the closed request, and the record must stay 'idle' so the
    // next operation relaunches from the retryable state.
    const startedAt = Date.now();
    let message = '';
    try {
      await registry.callTool(session, 'read', { path: 'x.txt' }, proj);
    } catch (error) { message = String(error && error.message); }
    const elapsedMs = Date.now() - startedAt;
    assert.match(message, /closed the executor request|executor/i, 'the dropped launch names the failure');
    assert.ok(elapsedMs < 10000, 'a closed launch request rejects fast, not after the 15s ack timeout (took ' + elapsedMs + 'ms)');
    const record = registry.getSession(session);
    assert.equal(record.state, 'idle', 'a refused launch leaves the record retryable');

    // The next call relaunches and succeeds: one dropped request never wedges
    // the session's executor.
    const result = await registry.callTool(session, 'read', { path: 'y.txt' }, proj);
    assert.equal(result.content[0].text, 'FAKE read at ' + proj);
    assert.equal(record.state, 'ready');

    registry.releaseAll();
    await waitFor(() => state.leaseCloses.filter((id) => id === session).length >= 1);
  } finally {
    closeAllFakeServers();
  }
});


test('a launch refused with an error frame leaves the record idle, never self-marked dead', { skip: process.platform !== 'darwin' }, async () => {
  try {
    await startFakeLauncher();
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = LAUNCH_TOKEN;
    const registry = getSessionExecutorRegistry();
    const session = 'launch-refuse-' + randomUUID();
    const proj = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'launch-refuse-')));

    registry.registerSession(session, { workspace: proj, permissionSettings: {} });
    let message = '';
    try {
      await registry.callTool(session, 'read', { path: 'x.txt' }, proj);
    } catch (error) { message = String(error && error.message); }
    assert.match(message, /executor launch unavailable|refused the executor request/i);
    const record = registry.getSession(session);
    // The launcher ended the request politely (error frame + end). The registry's
    // own lease.end() then emits 'close'; a close handler that marks the record
    // dead over its own refused launch turns a clean refusal into a 'dead'
    // generation every retry must reset first.
    await new Promise((r) => setTimeout(r, 120)); // let the close event land
    assert.equal(record.state, 'idle', 'the refused launch is not self-marked dead by its own lease close');

    const result = await registry.callTool(session, 'read', { path: 'y.txt' }, proj);
    assert.equal(result.content[0].text, 'FAKE read at ' + proj);
    assert.equal(record.state, 'ready');

    registry.releaseAll();
    await waitFor(() => state.leaseCloses.filter((id) => id === session).length >= 1);
  } finally {
    closeAllFakeServers();
  }
});

test('identical workspace with a nested writable root keeps an active executor alive', { skip: process.platform !== 'darwin' }, async () => {
  try {
    await startFakeLauncher();
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = LAUNCH_TOKEN;
    const registry = getSessionExecutorRegistry();
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'probe-shared-')));
    const sub = path.join(workspace, 'sub'); fs.mkdirSync(sub, { recursive: true });
    const sessionA = 'probe-shared-A-' + randomUUID();
    const sessionB = 'probe-shared-B-' + randomUUID();
    registry.registerSession(sessionA, { workspace, permissionSettings: { writableRoots: [sub] } });
    const runningBash = registry.runBash(sessionA, { command: 'hold-for-retirement-test', cwd: workspace, env: {}, timeout: 5000 });
    await waitFor(() => state.pendingBash.has(sessionA));
    const before = state.leaseCloses.length;
    registry.registerSession(sessionB, { workspace, permissionSettings: {} });
    assert.equal(state.leaseCloses.length, before, 'identical workspace must not retire A even with nested writable root');
    state.pendingBash.get(sessionA)(); state.pendingBash.delete(sessionA);
    assert.equal((await runningBash).exitCode, 0);
    registry.releaseAll();
    await waitFor(() => state.leaseCloses.includes(sessionA));
  } finally { closeAllFakeServers(); }
});

test('release while bash is running rejects promptly', { skip: process.platform !== 'darwin' }, async () => {
  try {
    await startFakeLauncher();
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = LAUNCH_TOKEN;
    const registry = getSessionExecutorRegistry();
    const proj = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'probe-release-')));
    const session = 'probe-release-' + randomUUID();
    registry.registerSession(session, { workspace: proj, permissionSettings: {} });
    const runningBash = registry.runBash(session, { command: 'hold-for-retirement-test', cwd: proj, env: {}, timeout: 5000 });
    await waitFor(() => state.pendingBash.has(session));
    registry.releaseSession(session);
    await assert.rejects(runningBash, /released/i);
    state.pendingBash.delete(session);
  } finally { closeAllFakeServers(); }
});

test('re-registering the same session after a policy change relaunches', { skip: process.platform !== 'darwin' }, async () => {
  try {
    await startFakeLauncher();
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = LAUNCH_TOKEN;
    const registry = getSessionExecutorRegistry();
    const proj = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'probe-rereg-')));
    const session = 'probe-rereg-' + randomUUID();
    registry.registerSession(session, { workspace: proj, permissionSettings: {} });
    await registry.callTool(session, 'read', {}, proj);
    // policy change while ready, then immediately launch again
    registry.registerSession(session, { workspace: proj, permissionSettings: { writableRoots: [fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'probe-extra-')))] } });
    const result = await registry.callTool(session, 'read', {}, proj);
    assert.equal(result.content[0].text, 'FAKE read at ' + proj);
    assert.equal(registry.getSession(session).state, 'ready');
    registry.releaseAll();
    await waitFor(() => state.leaseCloses.includes(session));
  } finally { closeAllFakeServers(); }
});

test('foreign roots exclude roots inside an identical shared workspace', { skip: process.platform !== 'darwin' }, async () => {
  try {
    await startFakeLauncher();
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = LAUNCH_TOKEN;
    const registry = getSessionExecutorRegistry();
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'probe-foreign-')));
    const sub = path.join(workspace, 'sub'); fs.mkdirSync(sub, { recursive: true });
    const A = 'probe-foreign-A-' + randomUUID(); const B = 'probe-foreign-B-' + randomUUID();
    registry.registerSession(A, { workspace, permissionSettings: { writableRoots: [sub] } });
    registry.registerSession(B, { workspace, permissionSettings: {} });
    await registry.callTool(B, 'read', {}, workspace);
    const reqB = state.executorRequests.filter((r) => r.sessionId === B).at(-1);
    assert.deepEqual(reqB.context.foreignRoots, [], 'identical workspace: writable root inside shared workspace is not foreign');
    registry.releaseAll();
  } finally { closeAllFakeServers(); }
});

test('an RPC disconnect during a call rejects and the next call relaunches', { skip: process.platform !== 'darwin' }, async () => {
  try {
    await startFakeLauncher();
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = LAUNCH_TOKEN;
    const registry = getSessionExecutorRegistry();
    const proj = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'probe-rpc-drop-')));
    const session = 'probe-rpc-drop-' + randomUUID();
    registry.registerSession(session, { workspace: proj, permissionSettings: {} });
    await assert.rejects(registry.callTool(session, 'drop-rpc', {}, proj), /closed|died|executor/i);
    const result = await registry.callTool(session, 'read', {}, proj);
    assert.equal(result.content[0].text, 'FAKE read at ' + proj);
    registry.releaseAll();
  } finally { closeAllFakeServers(); }
});

test('a silent executor handshake retries then times out', { skip: process.platform !== 'darwin' }, async () => {
  try {
    await startFakeLauncher();
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = LAUNCH_TOKEN;
    const registry = getSessionExecutorRegistry();
    const proj = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'probe-hello-')));
    const session = 'hello-silent-' + randomUUID();
    registry.registerSession(session, { workspace: proj, permissionSettings: {} });
    const t0 = Date.now();
    await assert.rejects(registry.callTool(session, 'read', {}, proj), /did not answer|handshake|executor/i);
    assert.ok(Date.now() - t0 < 13000);
    registry.releaseAll();
  } finally { closeAllFakeServers(); }
});

test('a launch acknowledgement timeout leaves the record idle', { skip: process.platform !== 'darwin' }, async () => {
  try {
    await startFakeLauncher();
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = LAUNCH_TOKEN;
    const registry = getSessionExecutorRegistry();
    const proj = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'probe-launch-timeout-')));
    const session = 'launch-silent-' + randomUUID();
    registry.registerSession(session, { workspace: proj, permissionSettings: {} });
    await assert.rejects(registry.callTool(session, 'read', {}, proj), /did not answer/i);
    assert.equal(registry.getSession(session).state, 'idle');
    registry.releaseAll();
  } finally { closeAllFakeServers(); }
});

test('a late acknowledgement after release cleans its temp dir and does not resurrect', { skip: process.platform !== 'darwin' }, async () => {
  try {
    await startFakeLauncher();
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = LAUNCH_TOKEN;
    const registry = getSessionExecutorRegistry();
    const parent = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'late-release-')));
    const session = 'launch-delay-' + randomUUID();
    registry.registerSession(session, { workspace: parent, permissionSettings: {} });
    const first = registry.ensureSession(session);
    first.catch(() => {});
    await waitFor(() => state.delayedLaunches.has(session));
    registry.releaseSession(session);
    state.delayedLaunches.get(session)(); state.delayedLaunches.delete(session);
    await assert.rejects(first, /policy changed|retired|released/i);
    await waitFor(() => state.tempCleanups.includes(path.join(TMP, 'temp-' + session)));
    registry.registerSession(session, { workspace: parent, permissionSettings: {} });
    const result = await registry.callTool(session, 'read', {}, parent);
    assert.equal(result.content[0].text, 'FAKE read at ' + parent);
    registry.releaseAll();
  } finally { closeAllFakeServers(); }
});

test('retiring a ready executor and relaunching does not hang', { skip: process.platform !== 'darwin' }, async () => {
  try {
    await startFakeLauncher();
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = LAUNCH_TOKEN;
    const registry = getSessionExecutorRegistry();
    const proj = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'probe-connect-retire-')));
    const session = 'probe-connect-retire-' + randomUUID();
    registry.registerSession(session, { workspace: proj, permissionSettings: {} });
    await registry.callTool(session, 'read', {}, proj);
    registry.registerSession(session, { workspace: proj, permissionSettings: { writableRoots: [fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'probe-connect-extra-')))] } });
    const result = await registry.callTool(session, 'read', {}, proj);
    assert.equal(result.content[0].text, 'FAKE read at ' + proj);
    registry.releaseAll();
  } finally { closeAllFakeServers(); }
});

test('retiring during connectRpc before ready rejects the launch', { skip: process.platform !== 'darwin' }, async () => {
  try {
    await startFakeLauncher();
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = LAUNCH_TOKEN;
    const registry = getSessionExecutorRegistry();
    const parent = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'probe-connect-delay-')));
    const nested = path.join(parent, 'nested'); fs.mkdirSync(nested, { recursive: true });
    const A = 'connect-delay-' + randomUUID(); const B = 'probe-connect-B-' + randomUUID();
    registry.registerSession(A, { workspace: parent, permissionSettings: {} });
    const first = registry.ensureSession(A); first.catch(() => {});
    await waitFor(() => state.delayedReady.has(A));
    registry.registerSession(B, { workspace: nested, permissionSettings: {} });
    try { state.delayedReady.get(A)(); } catch {} state.delayedReady.delete(A);
    await assert.rejects(first, /policy changed|retired|connecting/i);
    const result = await registry.callTool(A, 'read', {}, parent);
    assert.equal(result.content[0].text, 'FAKE read at ' + parent);
    assert.equal(registry.getSession(A).state, 'ready');
    registry.releaseAll();
  } finally { closeAllFakeServers(); }
});

test('an approved command whose launcher-side session died relaunches once and replays the unspent approval', { skip: process.platform !== 'darwin' }, async () => {
  try {
    await startFakeLauncher();
    // signSentinelAuthorization refuses a key shorter than 32 chars, so the
    // approved-command test runs with a launcher key of real length.
    const APPROVED_TOKEN = 'a'.repeat(64);
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = APPROVED_TOKEN;
    const registry = getSessionExecutorRegistry();
    const proj = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'proj-approved-')));
    const session = 'approved-restart-' + randomUUID();
    registry.registerSession(session, { workspace: proj, permissionSettings: {} });
    const launchesBefore = state.executorRequests.length;
    const approvalsBefore = state.approvedBashRequests.length;
    const chunks = [];
    const result = await registry.runApprovedBash(session, {
      command: 'echo 3886 > /Users/lynx/Desktop/test-unbash-sentinel.md',
      cwd: proj,
      env: { PATH: '/bin' },
      timeout: 30,
      onData: (b) => chunks.push(b),
      shellPath: '/bin/bash',
      requestId: 'req-approved-1',
    });
    assert.equal(result.exitCode, 0, 'the approved command runs after the relaunch');
    assert.equal(Buffer.concat(chunks).toString('utf8'), 'approved-ran');
    const frames = state.approvedBashRequests.slice(approvalsBefore);
    assert.equal(frames.length, 2, 'the approval is sent, refused once as session-gone, and replayed exactly once');
    assert.equal(frames[0].nonce, frames[1].nonce, 'the replay carries the same signed approval');
    assert.equal(frames[0].signature, frames[1].signature);
    assert.equal(frames[0].sessionCapability, 'cap-' + session + '-' + (launchesBefore + 1));
    assert.equal(frames[1].sessionCapability, 'cap-' + session + '-' + (launchesBefore + 2), 'the replay goes to the relaunched executor');
    assert.equal(verifySentinelAuthorization(APPROVED_TOKEN, frames[1], frames[1].signature), true, 'the replayed frame is the exact signed payload');
    registry.releaseAll();
  } finally { closeAllFakeServers(); }
});

test("the approved Bash frame carries only the environment the launcher's transport accepts", { skip: process.platform !== 'darwin' }, async () => {
  // The production regression: a runtime started through npm run carries
  // npm_package_bin_pi-web (the bin name has a hyphen) in process.env, the
  // bash relay signs that env, and the real launcher's shape check rejected
  // every approved command with "invalid, expired, or replayed Sentinel
  // authorization". The sender must normalize the env BEFORE signing so the
  // frame passes the launcher grammar and the signature binds the frame's
  // exact env; the launcher's SAFE_ENV allowlist never carried these keys, so
  // the command's own environment (PATH, HOME, ...) is unaffected.
  try {
    await startFakeLauncher();
    const APPROVED_TOKEN = 'b'.repeat(64);
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = LAUNCH_SOCKET;
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = APPROVED_TOKEN;
    const registry = getSessionExecutorRegistry();
    const proj = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'proj-approved-env-')));
    const session = 'approved-env-' + randomUUID();
    registry.registerSession(session, { workspace: proj, permissionSettings: {} });
    const approvalsBefore = state.approvedBashRequests.length;
    const huge = 'x'.repeat(40_000);
    const result = await registry.runApprovedBash(session, {
      command: 'printenv',
      cwd: proj,
      env: { PATH: '/bin:/usr/bin', HOME: proj, 'npm_package_bin_pi-web': 'bin/pi-web.js', npm_package_name: '@scope/pi-web', oversized: huge },
      timeout: 30,
      shellPath: '/bin/bash',
      requestId: 'req-approved-env-1',
    });
    assert.equal(result.exitCode, 0);
    const frame = state.approvedBashRequests.at(-1);
    assert.ok(frame && state.approvedBashRequests.length === approvalsBefore + 1);
    assert.equal(frame.env.PATH, '/bin:/usr/bin', 'the command environment survives');
    assert.equal(frame.env.HOME, proj);
    assert.equal('npm_package_bin_pi-web' in frame.env, false, 'the npm bin key with a hyphen is dropped from the signed payload');
    assert.equal('npm_package_name' in frame.env, true, 'grammar-valid npm keys are kept: only the transport-illegal entries are dropped');
    assert.equal('oversized' in frame.env, false, 'a value over the transport bound is dropped');
    assert.equal(verifySentinelAuthorization(APPROVED_TOKEN, frame, frame.signature), true,
      'the signature binds the normalized env exactly as the launcher receives it');
    registry.releaseAll();
  } finally { closeAllFakeServers(); }
});
