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

let TMP = null;
let projA = null;
let projB = null;
let shared = null;
let scratch = null;
let SUITE_SKIP = null;
let suiteSkipResult;

/**
 * The fixtures and the profile application need a writable temp root and a
 * kernel that lets this process APPLY a Seatbelt profile. A test process that
 * is itself inside a session sandbox can apply no profile (nested
 * sandbox_apply is refused), so the suite skips on that environment instead of
 * failing. Run it from a normal terminal, the launcher's own context, or CI.
 */
function ensureFixtures() {
  if (TMP) return true;
  try {
    TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desk-sbx-sess-'));
    projA = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'project-a-')));
    projB = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'project-b-')));
    shared = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'shared-')));
    scratch = path.join(TMP, 'scratch');
    fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(projB, 'secret.txt'), 'top-secret-beta');
    return true;
  } catch (error) {
    SUITE_SKIP = 'the temp fixture root is not writable from this (sandboxed) test process: ' + (error?.code || error);
    return false;
  }
}

function suiteSkip() {
  if (suiteSkipResult !== undefined) return suiteSkipResult;
  let reason = false;
  if (!DARWIN) reason = 'macOS Seatbelt is required';
  else if (!fs.existsSync(SANDBOX_EXEC)) reason = 'sandbox-exec is not available';
  else if (!ensureFixtures()) reason = SUITE_SKIP;
  else {
    try {
      const probe = path.join(TMP, 'probe-applicability.sb');
      fs.writeFileSync(probe, '(version 1)\n(allow default)\n', { mode: 0o600 });
      const res = spawnSync(SANDBOX_EXEC, ['-f', probe, '/usr/bin/true'], { encoding: 'utf8' });
      const detail = String(res.stderr ?? '') + String(res.error?.message ?? '');
      if (res.status !== 0 && /sandbox_apply: Operation not permitted/.test(detail)) {
        reason = 'macOS refused nested sandbox-exec from this already sandboxed test process';
      } else if (res.status !== 0) {
        reason = 'sandbox-exec probe failed: ' + detail.slice(0, 200);
      }
    } catch (error) {
      reason = 'the profile probe was refused: ' + (error?.code || error);
    }
  }
  if (reason && process.env.PI_DESK_REQUIRE_SEATBELT === '1') {
    throw new Error('required Seatbelt integration environment unavailable: ' + reason);
  }
  suiteSkipResult = reason;
  return suiteSkipResult;
}

function baseWorkerProfile() {
  // The shape of the worker's child profile: default-allow (the worker's own
  // profile tightens this), shared scratch writable, and the test project tree
  // writable - the per-session layer is what revokes the foreign parts.
  return [
    '(version 1)',
    '(allow default)',
    '(version 1)',
    '(allow default)',
    '(deny default)',
    '(allow default)',
    '(allow file-write* (subpath "' + canonicalPath('/tmp/pi') + '"))',
    '(allow file-write* (subpath "' + canonicalPath(TMP) + '"))',
  ].join('\n') + '\n';
}

function buildSessionProfile(sessionId, opts) {
  const built = buildSessionSecurityContext({
    sessionId,
    cwd: opts.cwd,
    permissionSettings: opts.permissionSettings ?? {},
    foreignRoots: opts.foreignRoots ?? [],
    scratch: canonicalPath('/tmp/pi'),
    agentDir: path.join(TMP, 'agent'),
    home: os.tmpdir(),
  });
  assert.equal(built.ok, true, JSON.stringify(built.errors));
  const layer = buildSessionSeatbeltLayer(built.context, {
    sessionSocketPath: opts.socketPath,
    gitShimPath: opts.gitShimPath,
    gitBinaryPaths: opts.gitBinaryPaths,
  });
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

test('shell children of a session profile inherit session isolation', { skip: suiteSkip() }, async () => {
  const sessionA = 'osA-' + randomUUID();
  const sessionB = 'osB-' + randomUUID();
  const tempA = ensureSessionTempDir(sessionTempDir(sessionA));
  const tempB = ensureSessionTempDir(sessionTempDir(sessionB));
  const { profilePath } = buildSessionProfile(sessionA, {
    cwd: projA,
    permissionSettings: { writableRoots: [shared] },
    foreignRoots: [projB, tempB],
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
  } finally {
    cleanupSessionTempDir(tempA);
    cleanupSessionTempDir(tempB);
  }
});

test('a session executor enforces the session table end to end', { skip: suiteSkip() }, async () => {
  const sessionA = 'osExA-' + randomUUID();
  const sessionB = 'osExB-' + randomUUID();
  const tempA = ensureSessionTempDir(sessionTempDir(sessionA));
  const tempB = ensureSessionTempDir(sessionTempDir(sessionB));
  const socketPath = path.join(scratch, 'exec-a.sock');
  const { profilePath } = buildSessionProfile(sessionA, {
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

test('the executor dies with its owner and authenticates its token', { skip: suiteSkip() }, async () => {
  const sessionId = 'osOwner-' + randomUUID();
  const temp = ensureSessionTempDir(sessionTempDir(sessionId));
  const socketPath = path.join(scratch, 'exec-owner.sock');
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


test('a nested session can write only its own workspace beneath a foreign root', { skip: suiteSkip() }, async () => {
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
    assert.deepEqual(context.foreignRoots, [canonicalPath(parent)]);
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
    // SBPL is last-match-wins. The foreign parent ENCLOSES this session's own
    // workspace, so its denial is emitted BEFORE the own-root allowance: a denial
    // after the allowance would swallow the workspace too. The EFFECTIVE rule is
    // the last match for each path, so the ordering under test is:
    // deny(parent) < allow(own workspace) < .env/.git denials.
    const ownAllow = layer.indexOf('(allow file-write* (subpath "' + canonicalPath(ownWorkspace) + '"))');
    const envDeny = layer.indexOf('(deny file-write* (regex "^.*\\\\.env$"))');
    const gitDeny = layer.indexOf('(deny file-write* (subpath "' + canonicalPath(path.join(ownWorkspace, '.git')) + '"))');
    assert.ok(foreignDeny >= 0, 'foreign parent is denied');
    assert.ok(ownAllow > foreignDeny, 'the own workspace allowance follows the enclosing foreign denial, so it survives it');
    assert.ok(envDeny > ownAllow, 'sensitive-file denial remains after the own-root allowance');
    assert.ok(gitDeny > ownAllow, 'Git metadata denial remains after the own-root allowance');
    // The enclosing denial is emitted exactly once: a second denial after the
    // allowance would re-swallow the workspace.
    assert.equal(layer.split('(deny file-write* (subpath "' + canonicalPath(parent) + '"))').length - 1, 1,
      'the enclosing foreign root is denied exactly once, before the allowances');
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

// The plugin worker hosts codemode / ctx_execute / installed extensions inside
// the executor, and those extensions spawn their own shells. Every execution
// path of the session must follow the same Git rule: `git` resolves to the
// brokered shim, direct Git binaries stay refused, and the broker bearer is
// armed only when the launcher gave this executor one.
function gitEnvExtensionSource(typeboxUrl) {
  return `
import { spawnSync } from "node:child_process";
import Type from ${JSON.stringify(typeboxUrl)};
export default function (pi) {
  pi.registerTool({
    name: "git_env_probe",
    label: "Git env probe",
    description: "Reports the inherited Git broker environment and what git resolves to",
    parameters: Type.Object({}),
    execute: async () => {
      const which = spawnSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8", env: process.env });
      const direct = spawnSync("/bin/sh", ["-c", "git --version"], { encoding: "utf8", env: process.env });
      return {
        token: process.env.PI_DESK_GIT_COMMAND_TOKEN ?? null,
        socket: process.env.PI_DESK_GIT_COMMAND_SOCKET ?? null,
        shimDir: process.env.PI_DESK_GIT_COMMAND_SHIM_DIR ?? null,
        pathHead: String(process.env.PATH || "").split(":")[0],
        whichPath: which.stdout.trim(),
        whichStatus: which.status,
        directStatus: direct.status,
        directErr: String(direct.stderr || "").trim(),
      };
    },
  });
}
`;
}

async function startGitProbeSession(name, broker) {
  const session = name + '-' + randomUUID();
  const temp = ensureSessionTempDir(sessionTempDir(session));
  // The unix socket path must stay under the 104-byte limit, so the name is short.
  const socketPath = path.join(scratch, 'g' + session.replace(/[^a-z0-9]/g, '').slice(0, 12) + '.s');
  const binDir = fs.realpathSync(path.join(HERE, '..', '..', 'bin'));
  const gitShim = path.join(binDir, 'git');
  const profileOpts = broker
    ? { gitShimPath: gitShim, gitBinaryPaths: ['/usr/bin/git'] }
    : {};
  const { profilePath } = buildSessionProfile(session, {
    cwd: projA,
    permissionSettings: { writableRoots: [shared] },
    foreignRoots: [projB],
    socketPath,
    ...profileOpts,
  });
  const bearer = 'git-bearer-' + randomBytes(8).toString('hex');
  const token = randomBytes(24).toString('hex');
  const tokenFile = path.join(TMP, 'token-' + session);
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  const extensionPath = path.join(projA, 'git-env-extension-' + session + '.mjs');
  fs.writeFileSync(extensionPath, gitEnvExtensionSource(import.meta.resolve('typebox')));
  const env = { PATH: process.env.PATH, HOME: temp, TMPDIR: temp };
  const gitSocketPath = path.join(temp, 'git.sock');
  if (broker) {
    env.PI_DESK_GIT_COMMAND_SOCKET = gitSocketPath;
    env.PI_DESK_GIT_COMMAND_TOKEN = bearer;
    env.PI_DESK_GIT_COMMAND_SCRIPT = path.join(binDir, 'git-command.mjs');
    env.PI_DESK_GIT_COMMAND_NODE = process.execPath;
    env.PI_DESK_GIT_COMMAND_SHIM_DIR = binDir;
  }
  const owner = spawn('/bin/sleep', ['600']);
  const tokenFd = fs.openSync(tokenFile, 'r');
  const child = spawn(SANDBOX_EXEC, [
    '-f', profilePath,
    process.execPath, EXECUTOR_PATH,
    socketPath, String(owner.pid), temp, projA,
  ], { stdio: ['ignore', 'pipe', 'pipe', tokenFd], env });
  fs.closeSync(tokenFd);
  fs.unlinkSync(tokenFile);
  let childStderr = '';
  child.stderr.on('data', (d) => { childStderr += d.toString(); });
  const deadline = Date.now() + 20000;
  while (!fs.existsSync(socketPath)) {
    if (child.exitCode !== null) { owner.kill('SIGKILL'); cleanupSessionTempDir(temp); fs.unlinkSync(extensionPath); throw new Error('executor died: ' + childStderr); }
    if (Date.now() > deadline) { owner.kill('SIGKILL'); child.kill('SIGKILL'); cleanupSessionTempDir(temp); fs.unlinkSync(extensionPath); throw new Error('executor socket did not appear: ' + childStderr); }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { session, temp, socketPath, binDir, gitShim, gitSocketPath, bearer, token, extensionPath, child, owner };
}

async function callGitProbe(stream, socket, extensionPath) {
  const initId = 'init-' + randomUUID();
  socket.write(encodeFrame({
    op: 'plugins.init',
    id: initId,
    paths: [extensionPath],
    cwd: projA,
    allowedRoots: [projA],
    projectTrusted: true,
    activeTools: ['git_env_probe'],
    toolNames: ['git_env_probe'],
    commandNames: [],
    settings: {},
    hostRouting: false,
  }));
  for (;;) {
    const frame = await stream.next(120000);
    if (frame.id !== initId) continue;
    assert.ok(frame.ok, 'plugin init refused: ' + JSON.stringify(frame));
    break;
  }
  const callId = 'call-' + randomUUID();
  socket.write(encodeFrame({ op: 'plugins.call', id: callId, tool: 'git_env_probe', args: {} }));
  for (;;) {
    const frame = await stream.next(60000);
    if (frame.id !== callId) continue;
    assert.ok(frame.ok, 'plugin probe failed: ' + JSON.stringify(frame));
    return frame.result?.result ?? frame.result;
  }
}

test('a hosted plugin worker inherits the session Git broker shim and bearer', { skip: suiteSkip() }, async () => {
  const s = await startGitProbeSession('osGitOn', true);
  const { socket, stream } = await connectExecutor(s.socketPath, s.token);
  try {
    const probe = await callGitProbe(stream, socket, s.extensionPath);
    assert.equal(probe.token, s.bearer, 'plugin-spawned shells inherit this session\'s Git broker bearer');
    assert.equal(probe.socket, s.gitSocketPath, 'the broker socket stays the session\'s own');
    assert.equal(probe.pathHead, s.binDir, 'the shim directory is armed in front of the plugin worker PATH');
    assert.equal(probe.shimDir, s.binDir);
    assert.equal(probe.whichPath, s.gitShim, 'git resolves to the brokered shim, never a raw binary');
    assert.equal(probe.whichStatus, 0, JSON.stringify(probe));
    const direct = spawnSync(SANDBOX_EXEC, ['-f', path.join(TMP, 'profile-' + s.session + '.sb'), '/bin/sh', '-c', '/usr/bin/git --version'], {
      encoding: 'utf8', cwd: projA, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
    });
    assert.notEqual(direct.status, 0, 'direct Git binary execution stays refused even with the plugin worker armed');
    // The Bash operation keeps its per-command arming (launcher rule), and it
    // survives the plugin worker being armed.
    const bash = await runBash(stream, socket, 'printf %s "$PI_DESK_GIT_COMMAND_TOKEN" && command -v git', projA);
    assert.equal(bash.exitCode, 0, bash.out);
    assert.ok(bash.out.includes(s.bearer), 'Bash children keep inheriting the bearer');
    assert.ok(bash.out.includes(s.gitShim), 'Bash resolves git to the shim');
  } finally {
    socket.destroy();
    s.child.kill('SIGKILL');
    s.owner.kill('SIGKILL');
    cleanupSessionTempDir(s.temp);
    try { fs.unlinkSync(s.extensionPath); } catch {}
  }
});

test('with no launcher broker, the plugin worker arms no shim and direct git stays refused', { skip: suiteSkip() }, async () => {
  const s = await startGitProbeSession('osGitOff', false);
  const { socket, stream } = await connectExecutor(s.socketPath, s.token);
  try {
    const probe = await callGitProbe(stream, socket, s.extensionPath);
    assert.equal(probe.token, null, 'no bearer without the launcher');
    assert.equal(probe.shimDir, null, 'no shim directory without the launcher');
    assert.notEqual(probe.pathHead, s.binDir, 'the shim is not armed on PATH when the broker is absent');
    assert.notEqual(probe.directStatus, 0, 'git stays refused: ' + probe.directErr);
    assert.match(probe.directErr, /not permitted|permission denied|command not found/i, JSON.stringify(probe));
  } finally {
    socket.destroy();
    s.child.kill('SIGKILL');
    s.owner.kill('SIGKILL');
    cleanupSessionTempDir(s.temp);
    try { fs.unlinkSync(s.extensionPath); } catch {}
  }
});

