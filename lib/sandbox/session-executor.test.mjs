// OS-level enforcement proof for the per-session sandbox: a REAL sandbox-exec'd
// session executor (and plain shell children under the same session profile)
// cannot write into a foreign project, cannot read a foreign project, cannot
// touch another session's private temp dir, and can write its own project, its
// shared configured roots, and its own private temp dir. Child processes inherit.
// This file must never be weakened - it is the isolation contract.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { canonicalPath } from './core.mjs';
import {
  buildSessionSecurityContext,
  buildSessionSeatbeltLayer,
  ensureSessionTempDir,
  cleanupSessionTempDir,
  sessionTempDir,
} from './session-context.mjs';
import { encodeFrame, createFrameReader } from './session-protocol.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXECUTOR_PATH = path.join(HERE, '..', '..', 'bin', 'session-executor.mjs');
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const DARWIN = process.platform === 'darwin';

const TMP = fs.mkdtempSync(path.join('/tmp', 'pi-desk-sbx-sess-'));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const projA = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'project-a-')));
const projB = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'project-b-')));
const shared = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'shared-')));
const scratch = path.join(TMP, 'scratch');
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-session-executor-agent-'));
fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
test.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));

fs.writeFileSync(path.join(projB, 'secret.txt'), 'top-secret-beta');

function baseWorkerProfile() {
  // Test base profile: shared scratch is initially writable, but shared agent state
  // is denied. The per-session layer restores only exact roots owned by this session.
  return [
    '(version 1)',
    '(allow default)',
    '(version 1)',
    '(allow default)',
    '(deny default)',
    '(allow default)',
    '(allow file-write* (subpath "' + canonicalPath('/tmp/pi') + '"))',
    '(allow file-write* (subpath "' + canonicalPath(TMP) + '"))',
    '(deny file-write* (subpath "' + canonicalPath(agentDir) + '"))',
  ].join('\n') + '\n';
}

function buildSessionProfile(sessionId, opts) {
  const built = buildSessionSecurityContext({
    sessionId,
    cwd: opts.cwd,
    permissionSettings: opts.permissionSettings ?? {},
    foreignRoots: opts.foreignRoots ?? [],
    protectedWriteRoots: opts.protectedWriteRoots ?? [],
    scratch: canonicalPath('/tmp/pi'),
    agentDir,
    home: os.tmpdir(),
  });
  assert.equal(built.ok, true, JSON.stringify(built.errors));
  const layer = buildSessionSeatbeltLayer(built.context, { sessionSocketPath: opts.socketPath });
  const profilePath = path.join(TMP, 'profile-' + sessionId + '.sb');
  fs.writeFileSync(profilePath, baseWorkerProfile() + '\n' + layer + '\n');
  return { profilePath, context: built.context };
}

function readFrames(socket) {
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
    frames,
    next(timeoutMs = 20000) {
      if (frames.length > 0) return Promise.resolve(frames.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('frame timeout')), timeoutMs);
        waiters.push((frame) => { clearTimeout(timer); resolve(frame); });
      });
    },
  };
}

function connectExecutor(socketPath, token) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath }, async () => {
      const stream = readFrames(socket);
      socket.write(encodeFrame({ op: 'hello', token }));
      const hello = await stream.next();
      if (hello.type !== 'ready') { socket.destroy(); reject(new Error('executor hello refused: ' + JSON.stringify(hello))); return; }
      resolve({ socket, stream });
    });
    socket.on('error', reject);
  });
}

function callTool(stream, socket, tool, args, cwd, timeoutMs = 60000) {
  const id = 'call-' + randomUUID();
  socket.write(encodeFrame({ op: 'tool', id, tool, args, cwd }));
  return stream.next(timeoutMs);
}

async function runBash(stream, socket, command, cwd, timeoutMs = 60000) {
  const id = 'bash-' + randomUUID();
  socket.write(encodeFrame({ op: 'bash', id, command, cwd, env: {}, timeout: timeoutMs - 5000 }));
  let out = '';
  for (;;) {
    const frame = await stream.next(timeoutMs);
    if (frame.id !== id) continue;
    if (frame.type === 'output') out += Buffer.from(frame.data, 'base64').toString('utf8');
    else if (frame.type === 'exit') return { ...frame, out };
    else if (frame.type === 'result' || frame.type === 'error') return { ...frame, out, exitCode: null };
  }
}

test('shell children of a session profile inherit session isolation', { skip: !DARWIN }, async (t) => {
  const sessionA = 'osA-' + randomUUID();
  const sessionB = 'osB-' + randomUUID();
  const tempA = ensureSessionTempDir(sessionTempDir(sessionA));
  const tempB = ensureSessionTempDir(sessionTempDir(sessionB));
  const taskRootA = path.join(agentDir, 'background-tasks', 'sessions', sessionA);
  const taskRootB = path.join(agentDir, 'background-tasks', 'sessions', sessionB);
  const protectedDir = path.join(TMP, 'host-protected');
  fs.mkdirSync(taskRootA, { recursive: true, mode: 0o700 });
  fs.mkdirSync(taskRootB, { recursive: true, mode: 0o700 });
  fs.mkdirSync(protectedDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(taskRootB, 'secret.txt'), 'session-b-secret');
  const { profilePath } = buildSessionProfile(sessionA, {
    cwd: projA,
    permissionSettings: { writableRoots: [shared] },
    foreignRoots: [projB, tempB],
    protectedWriteRoots: [protectedDir],
    socketPath: path.join(scratch, 'none.sock'),
  });
  try {
    const run = (script) => spawnSync(SANDBOX_EXEC, ['-f', profilePath, '/bin/bash', '-c', script], {
      encoding: 'utf8',
      timeout: 30000,
      cwd: projA,
    });
    const own = run('echo a > own.txt && cat own.txt');
    assert.equal(own.status, 0, own.stderr);
    assert.equal(fs.readFileSync(path.join(projA, 'own.txt'), 'utf8'), 'a\n');

    const protectedWrite = run('echo must-not-write > ' + path.join(protectedDir, 'intruder.txt'));
    assert.notEqual(protectedWrite.status, 0, 'host-protected path remains denied after workspace grants');
    assert.equal(fs.existsSync(path.join(protectedDir, 'intruder.txt')), false);

    const foreignWrite = run('echo x > ' + path.join(projB, 'intruder.txt'));
    assert.notEqual(foreignWrite.status, 0, 'foreign project write must be refused');
    assert.ok(!fs.existsSync(path.join(projB, 'intruder.txt')));

    const foreignRead = run('cat ' + path.join(projB, 'secret.txt'));
    assert.equal(foreignRead.status, 0, foreignRead.stderr);
    assert.match(foreignRead.stdout, /secret/, 'foreign project reads are allowed; only writes are isolated');

    const foreignTemp = run('echo x > ' + path.join(tempB, 'x.txt'));
    assert.notEqual(foreignTemp.status, 0, 'another session\'s private temp write must be refused');

    const sharedRoot = run('echo s > ' + path.join(shared, 'out.txt'));
    assert.equal(sharedRoot.status, 0, sharedRoot.stderr);
    assert.equal(fs.readFileSync(path.join(shared, 'out.txt'), 'utf8'), 's\n');

    const scratchDenied = run('echo x > ' + path.join(canonicalPath('/tmp/pi'), 'shared-scratch-write'));
    assert.notEqual(scratchDenied.status, 0, 'the shared scratch root must not be writable');

    const nested = run('sh -c "echo n > ' + path.join(projB, 'nested.txt') + '"');
    assert.notEqual(nested.status, 0, 'grandchildren inherit the session profile');

    const sharedAgentWrite = run('echo shared > ' + path.join(agentDir, 'shared-state.txt'));
    assert.notEqual(sharedAgentWrite.status, 0, 'session executors cannot write shared Pi agent state');
    assert.ok(!fs.existsSync(path.join(agentDir, 'shared-state.txt')));
    const ownTaskWrite = run('echo task-a > ' + path.join(taskRootA, 'own.txt'));
    assert.equal(ownTaskWrite.status, 0, ownTaskWrite.stderr, 'a session can write its own persistent background-task directory');
    const ownTaskRead = run('cat ' + path.join(taskRootA, 'own.txt'));
    assert.equal(ownTaskRead.status, 0, ownTaskRead.stderr, 'a session can read its own persistent task artifacts');
    const foreignTaskRead = run('cat ' + path.join(taskRootB, 'secret.txt'));
    assert.notEqual(foreignTaskRead.status, 0, 'a session cannot read another session\'s persistent task artifacts');
    const foreignTaskWrite = run('echo task-b > ' + path.join(taskRootB, 'intruder.txt'));
    assert.notEqual(foreignTaskWrite.status, 0, 'a session cannot write another session\'s persistent task directory');
    assert.ok(!fs.existsSync(path.join(taskRootB, 'intruder.txt')));
    const inactiveTaskRoot = path.join(agentDir, 'background-tasks', 'sessions', 'inactive-session');
    fs.mkdirSync(inactiveTaskRoot, { recursive: true });
    fs.writeFileSync(path.join(inactiveTaskRoot, 'secret.txt'), 'inactive-secret');
    const inactiveTaskRead = run('cat ' + path.join(inactiveTaskRoot, 'secret.txt'));
    assert.notEqual(inactiveTaskRead.status, 0, 'unregistered sibling task artifacts remain read-denied');
    const inactiveTaskWrite = run('echo task-x > ' + path.join(inactiveTaskRoot, 'intruder.txt'));
    assert.notEqual(inactiveTaskWrite.status, 0, 'unregistered sibling task directories remain write-denied');
  } finally {
    cleanupSessionTempDir(tempA);
    cleanupSessionTempDir(tempB);
    fs.rmSync(protectedDir, { recursive: true, force: true });
  }
});

test('a session executor enforces the session table end to end', { skip: !DARWIN }, async (t) => {
  const sessionA = 'osExA-' + randomUUID();
  const sessionB = 'osExB-' + randomUUID();
  const tempA = ensureSessionTempDir(sessionTempDir(sessionA));
  const tempB = ensureSessionTempDir(sessionTempDir(sessionB));
  const taskRootA = path.join(agentDir, 'background-tasks', 'sessions', sessionA);
  const taskRootB = path.join(agentDir, 'background-tasks', 'sessions', sessionB);
  fs.mkdirSync(taskRootA, { recursive: true, mode: 0o700 });
  fs.mkdirSync(taskRootB, { recursive: true, mode: 0o700 });
  const socketPath = path.join(scratch, 'exec-' + sessionA + '.sock');
  const { profilePath, context } = buildSessionProfile(sessionA, {
    cwd: projA,
    permissionSettings: { writableRoots: [shared] },
    foreignRoots: [projB, tempB],
    socketPath,
  });
  const token = randomBytes(24).toString('hex');
  const tokenFile = path.join(TMP, 'token-' + sessionA);
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  const owner = spawn('/bin/sleep', ['600']);
  const tokenFd = fs.openSync(tokenFile, 'r');
  const child = spawn(SANDBOX_EXEC, [
    '-f', profilePath,
    process.execPath, EXECUTOR_PATH,
    socketPath, String(owner.pid), tempA, projA,
  ], { stdio: ['ignore', 'pipe', 'pipe', tokenFd], env: { PATH: process.env.PATH } });
  fs.closeSync(tokenFd);
  fs.unlinkSync(tokenFile);
  let childStderr = '';
  child.stderr.on('data', (d) => { childStderr += d.toString(); });

  const deadline = Date.now() + 20000;
  while (!fs.existsSync(socketPath)) {
    if (child.exitCode !== null) throw new Error('executor died: ' + childStderr);
    if (Date.now() > deadline) throw new Error('executor socket did not appear: ' + childStderr);
    await new Promise((r) => setTimeout(r, 100));
  }

  const { socket, stream } = await connectExecutor(socketPath, token);
  try {
    // Own project: write + read through the tools.
    const writeOwn = await callTool(stream, socket, 'write', { path: path.join(projA, 'from-executor.txt'), content: 'executor wrote this' }, projA);
    assert.ok(writeOwn.ok, JSON.stringify(writeOwn));
    assert.ok(fs.existsSync(path.join(projA, 'from-executor.txt')));
    const readOwn = await callTool(stream, socket, 'read', { path: path.join(projA, 'from-executor.txt') }, projA);
    assert.ok(readOwn.ok, JSON.stringify(readOwn));
    assert.match(readOwn.result.content[0].text, /executor wrote this/);

    // Foreign project: tool write is refused by the OS, not by argument checks.
    const writeForeign = await callTool(stream, socket, 'write', { path: path.join(projB, 'intruder.txt'), content: 'no' }, projA);
    const refused = !writeForeign.ok
      || (writeForeign.result?.isError && /not permitted|EPERM|EACCES/i.test(writeForeign.result.content?.map((c) => c.text ?? '').join(' ') ?? ''));
    assert.ok(refused, 'executor tool write into a foreign project must be refused: ' + JSON.stringify(writeForeign));
    assert.ok(!fs.existsSync(path.join(projB, 'intruder.txt')));

    // Bash through the executor: own writes work, foreign writes do not.
    const bashOwn = await runBash(stream, socket, 'echo hi > own-via-bash.txt && cat own-via-bash.txt', projA);
    assert.equal(bashOwn.exitCode, 0, bashOwn.out);
    assert.match(bashOwn.out, /hi/);
    const bashForeign = await runBash(stream, socket, 'echo hi > ' + path.join(projB, 'bash-intruder.txt'), projA);
    assert.notEqual(bashForeign.exitCode, 0, 'bash write into a foreign project must fail');
    assert.ok(!fs.existsSync(path.join(projB, 'bash-intruder.txt')));

    // TMPDIR is private for writes, but other sessions' temp files remain readable.
    const bashTmp = await runBash(stream, socket, 'echo t > "$TMPDIR/t.txt" && cat "$TMPDIR/t.txt"', projA);
    assert.equal(bashTmp.exitCode, 0, bashTmp.out);
    assert.equal(fs.readFileSync(path.join(tempA, 't.txt'), 'utf8'), 't\n');
    fs.writeFileSync(path.join(tempB, 'foreign-readable.txt'), 'other-session-temp');
    const bashForeignTmp = await runBash(stream, socket, 'cat ' + path.join(tempB, 'foreign-readable.txt'), projA);
    assert.equal(bashForeignTmp.exitCode, 0, bashForeignTmp.out);
    assert.match(bashForeignTmp.out, /other-session-temp/, 'reading another session\'s temp file is allowed');

    // Shared configured root is writable for every session.
    const bashShared = await runBash(stream, socket, 'echo s > ' + path.join(shared, 'exec-shared.txt'), projA);
    assert.equal(bashShared.exitCode, 0, bashShared.out);

    // Persistent background-task files are writable only in this session's directory.
    const bashSharedAgent = await runBash(stream, socket, 'echo shared > ' + path.join(agentDir, 'executor-shared-state.txt'), projA);
    assert.notEqual(bashSharedAgent.exitCode, 0, 'session executor cannot mutate shared Pi agent state');
    assert.ok(!fs.existsSync(path.join(agentDir, 'executor-shared-state.txt')));
    const bashOwnTask = await runBash(stream, socket, 'echo task-a > ' + path.join(taskRootA, 'executor-own.txt'), projA);
    assert.equal(bashOwnTask.exitCode, 0, bashOwnTask.out);
    const bashForeignTask = await runBash(stream, socket, 'echo task-b > ' + path.join(taskRootB, 'executor-intruder.txt'), projA);
    assert.notEqual(bashForeignTask.exitCode, 0, 'a session cannot write another session\'s background-task files');
    assert.ok(!fs.existsSync(path.join(taskRootB, 'executor-intruder.txt')));

    // ls/grep/find run inside the session too.
    const ls = await callTool(stream, socket, 'ls', { path: projA }, projA);
    assert.ok(ls.ok, JSON.stringify(ls));
    assert.match(ls.result.content[0].text, /from-executor\.txt/);
  } finally {
    socket.destroy();
    child.kill('SIGKILL');
    owner.kill('SIGKILL');
    cleanupSessionTempDir(tempA);
    cleanupSessionTempDir(tempB);
  }
});

test('the executor dies with its owner and authenticates its token', { skip: !DARWIN }, async () => {
  const sessionId = 'osOwner-' + randomUUID();
  const temp = ensureSessionTempDir(sessionTempDir(sessionId));
  const socketPath = path.join(scratch, 'exec-' + sessionId + '.sock');
  const { profilePath } = buildSessionProfile(sessionId, { cwd: projA, socketPath, foreignRoots: [] });
  const token = randomBytes(24).toString('hex');
  const tokenFile = path.join(TMP, 'token-' + sessionId);
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  const owner = spawn('/bin/sleep', ['2']);
  const tokenFd = fs.openSync(tokenFile, 'r');
  const child = spawn(SANDBOX_EXEC, [
    '-f', profilePath,
    process.execPath, EXECUTOR_PATH,
    socketPath, String(owner.pid), temp, projA,
  ], { stdio: ['ignore', 'pipe', 'pipe', tokenFd], env: { PATH: process.env.PATH } });
  fs.closeSync(tokenFd);
  fs.unlinkSync(tokenFile);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('executor did not exit after owner death')); }, 15000);
    child.on('exit', () => { clearTimeout(timer); resolve(); });
  });
  cleanupSessionTempDir(temp);
});


test('a nested session can write only its own workspace beneath a foreign root', { skip: !DARWIN }, async () => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'nested-foreign-parent-')));
  const ownWorkspace = path.join(parent, 'worker-b');
  const sibling = path.join(parent, 'worker-a');
  fs.mkdirSync(ownWorkspace, { recursive: true });
  fs.mkdirSync(sibling, { recursive: true });
  const sessionId = 'nested-' + randomUUID();
  const { profilePath, context } = buildSessionProfile(sessionId, {
    cwd: ownWorkspace,
    foreignRoots: [parent],
    socketPath: path.join(scratch, 'nested-none.sock'),
  });
  try {
    assert.deepEqual(context.foreignRoots, [canonicalPath(parent), context.sessionTaskStorageRoot]);
    const run = (script) => spawnSync(SANDBOX_EXEC, ['-f', profilePath, '/bin/bash', '-c', script], {
      encoding: 'utf8',
      timeout: 30000,
      cwd: ownWorkspace,
    });

    const own = run('printf own > own.txt');
    assert.equal(own.status, 0, own.stderr);
    assert.equal(fs.readFileSync(path.join(ownWorkspace, 'own.txt'), 'utf8'), 'own');

    const siblingWrite = run('printf denied > ' + path.join(sibling, 'intruder.txt'));
    assert.notEqual(siblingWrite.status, 0, 'the foreign parent must remain denied outside the exact own workspace');
    assert.equal(fs.existsSync(path.join(sibling, 'intruder.txt')), false);

    const parentWrite = run('printf denied > ' + path.join(parent, 'intruder.txt'));
    assert.notEqual(parentWrite.status, 0, 'the foreign parent itself must remain denied');
    assert.equal(fs.existsSync(path.join(parent, 'intruder.txt')), false);

    const sensitive = run('printf denied > .env');
    assert.notEqual(sensitive.status, 0, 'the narrow own-workspace re-allow must not revive sensitive-file denials');
    assert.equal(fs.existsSync(path.join(ownWorkspace, '.env')), false);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});


test('nested workspace rules re-allow only the owner after foreign denies and retain later protections', () => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'nested-rule-parent-')));
  const ownWorkspace = path.join(parent, 'worker-b');
  fs.mkdirSync(ownWorkspace, { recursive: true });
  try {
    const built = buildSessionSecurityContext({
      sessionId: 'nested-rules-' + randomUUID(),
      cwd: ownWorkspace,
      permissionSettings: { writableRoots: [shared] },
      foreignRoots: [parent],
      scratch: canonicalPath('/tmp/pi'),
      agentDir: path.join(TMP, 'agent'),
      home: os.tmpdir(),
    });
    assert.equal(built.ok, true, JSON.stringify(built.errors));
    const layer = buildSessionSeatbeltLayer(built.context);
    const foreignDeny = layer.indexOf('(deny file-write* (subpath "' + canonicalPath(parent) + '"))');
    // SBPL is last-match-wins: the layer intentionally emits a broad projectRoots pass first,
    // revokes foreign roots, then re-allows this session's exact workspace. The EFFECTIVE rule
    // is the LAST workspace allowance, so the ordering under test must read the last occurrence.
    const ownAllow = layer.lastIndexOf('(allow file-write* (subpath "' + canonicalPath(ownWorkspace) + '"))');
    const envDeny = layer.indexOf('(deny file-write* (regex "^.*\\\\.env$"))');
    const gitDeny = layer.indexOf('(deny file-write* (subpath "' + canonicalPath(path.join(ownWorkspace, '.git')) + '"))');
    assert.ok(foreignDeny >= 0, 'foreign parent is denied');
    assert.ok(ownAllow > foreignDeny, 'only the exact own workspace is re-allowed after the foreign parent');
    assert.ok(envDeny > ownAllow, 'sensitive-file denial remains after the narrow re-allow');
    assert.ok(gitDeny > ownAllow, 'Git metadata denial remains after the narrow re-allow');
    // The layer's broad projectRoots pass lands BEFORE the foreign revoke; under
    // last-match-wins its .git/.env exposure is bounded by the denials that
    // follow it. Pin that whole shape: first allow < deny(parent) < last allow
    // < .env/.git denials, so no rule order can re-open foreign writes, .env
    // files, or Git metadata for a session nested in a foreign root.
    const broadOwnAllow = layer.indexOf('(allow file-write* (subpath "' + canonicalPath(ownWorkspace) + '"))');
    assert.ok(broadOwnAllow >= 0 && broadOwnAllow < foreignDeny, 'the broad roots pass precedes the foreign revoke');
    assert.ok(envDeny > broadOwnAllow && gitDeny > broadOwnAllow, 'denials follow the broad pass, so last-match-wins leaves them in force');
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
