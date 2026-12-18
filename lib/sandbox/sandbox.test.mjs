// Focused regression tests for the sandbox core: policy normalization,
// canonical paths, boundary math, sensitive-path handling, profile generation,
// the child-env hygiene seam, and the credential snapshot fd lifecycle.
// OS enforcement itself is proven by seatbelt-proof.test.mjs; this file pins
// the pure logic around it.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  normalizePolicy,
  isPathInside,
  canonicalPath,
  regexEscapePath,
  writePermissionReason,
  SANDBOX_MODE_STRICT,
} from './core.mjs';
import { buildSeatbeltProfile } from './seatbelt.mjs';
import { agentChildEnv, openCredentialSnapshot, sandboxScratchRoot, checkProfileSyntax, sandboxTaskChildSpawn, sandboxShellPath, SANDBOX_EXEC_PATH } from './launch.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desk-sbx-'));

let nestedSandboxExecApplicable;
let nestedSandboxExecReason = '';

/**
 * Probe once whether this process may apply a Seatbelt profile. A nested
 * sandbox can reject even a valid profile with sandbox_apply: Operation not
 * permitted; skip only that environmental limitation, never syntax failures.
 */
function ensureSandboxExecApplicable(t) {
  if (process.platform !== 'darwin' || !fs.existsSync(SANDBOX_EXEC_PATH)) {
    t.skip('sandbox-exec is not available on this platform');
    return false;
  }
  if (nestedSandboxExecApplicable === undefined) {
    const probeRoot = canonicalPath('/tmp/pi');
    fs.mkdirSync(probeRoot, { recursive: true, mode: 0o700 });
    const probePath = path.join(probeRoot, 'pi-desk-seatbelt-applicability-' + process.pid + '.sb');
    fs.writeFileSync(probePath, '(version 1)\n(allow default)\n', { mode: 0o600 });
    try {
      checkProfileSyntax(probePath);
      nestedSandboxExecApplicable = true;
    } catch (error) {
      const detail = String(error?.stderr ?? '') + '\n' + String(error?.message ?? error);
      if (/sandbox_apply: Operation not permitted/.test(detail)) {
        nestedSandboxExecApplicable = false;
        nestedSandboxExecReason = 'macOS refused nested sandbox-exec from this already sandboxed test process';
      } else {
        throw error;
      }
    } finally {
      try { fs.unlinkSync(probePath); } catch {}
    }
  }
  if (!nestedSandboxExecApplicable) {
    t.skip(nestedSandboxExecReason);
    return false;
  }
  return true;
}

test('canonicalPath resolves the macOS /tmp symlink and isPathInside respects directory boundaries', () => {
  const tmpPi = canonicalPath('/tmp/pi');
  assert.ok(!tmpPi.startsWith('/tmp/'), '/tmp/pi canonicalizes to its real path');
  assert.ok(isPathInside('/tmp/pi', '/tmp/pi/nested/deep'));
  assert.ok(!isPathInside('/tmp/pi', '/tmp/pi-sibling'), 'a sibling sharing the prefix is not inside');
  assert.ok(isPathInside('/tmp/pi', '/tmp/pi'), 'a root is inside itself');
  assert.ok(!isPathInside('/tmp/pi', '/tmp'));
});

test('regexEscapePath anchors a path so a sqlite sidecar regex cannot wander', () => {
  const escaped = regexEscapePath('/home/user/.pi/agent');
  assert.ok(escaped.includes('\\.'), 'dots are escaped');
  const re = new RegExp('^' + escaped + '/operation-coordinator' + String.raw`\.` + 'sqlite');
  assert.ok(re.test('/home/user/.pi/agent/operation-coordinator.sqlite-wal'));
  assert.ok(!re.test('/homeXuser/.pi/agent/operation-coordinator.sqlite'));
});

test('normalizePolicy rejects a project root inside a sensitive read denial and caps root count', () => {
  const home = TMP;
  const bad = normalizePolicy({
    mode: SANDBOX_MODE_STRICT,
    home,
    workspace: path.join(TMP, 'proj'),
    writableRoots: [path.join(TMP, '.ssh')],
    agentDir: path.join(TMP, '.pi', 'agent'),
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes('denied-read')));

  const many = Array.from({ length: 70 }, (_, i) => path.join(TMP, 'root' + i));
  const capped = normalizePolicy({
    mode: SANDBOX_MODE_STRICT,
    home,
    workspace: path.join(TMP, 'proj'),
    writableRoots: many,
    agentDir: path.join(TMP, '.pi', 'agent'),
  });
  assert.equal(capped.ok, false);
  assert.ok(capped.errors.some((e) => e.includes('writable roots')));
});

test('normalizePolicy keeps sensitive credential reads denied and records brokered agent writes', () => {
  const agent = path.join(TMP, '.pi', 'agent');
  const res = normalizePolicy({
    mode: SANDBOX_MODE_STRICT,
    home: TMP,
    workspace: path.join(TMP, 'proj'),
    writableRoots: [path.join(TMP, 'proj')],
    agentDir: agent,
    agentWritePaths: [path.join(agent, 'sessions'), path.join(agent, 'auth.json')],
    extraSensitiveReads: [path.join(agent, 'auth.json')],
  });
  assert.equal(res.ok, true);
  const reads = res.policy.sensitiveReads.map((p) => path.basename(p));
  assert.ok(reads.includes('auth.json'), 'the brokered file stays a read denial');
  assert.ok(reads.includes('.ssh'), 'the default sensitive set survives');
});

test('credential paths deny file contents without blocking metadata lookups', () => {
  const agent = path.join(TMP, '.pi', 'agent');
  const policy = normalizePolicy({
    mode: SANDBOX_MODE_STRICT,
    home: TMP,
    workspace: path.join(TMP, 'proj'),
    writableRoots: [path.join(TMP, 'proj')],
    agentDir: agent,
    agentWritePaths: [path.join(agent, 'auth.json')],
    extraSensitiveReads: [path.join(agent, 'auth.json')],
  });
  assert.equal(policy.ok, true);
  const profile = buildSeatbeltProfile(policy.policy, {});
  assert.ok(profile.includes('(deny file-read-data (subpath "' + canonicalPath(path.join(agent, 'auth.json')) + '"))'));
  assert.ok(!profile.includes('(deny file-read* (subpath "' + canonicalPath(path.join(agent, 'auth.json')) + '"))'));
  assert.ok(!profile.includes('(deny file-read-metadata'), 'lstat/stat metadata remains available');
});

test('the generated profile denies writes, allows the roots, carries pty access, and passes the syntax gate', (t) => {
  const agent = path.join(TMP, '.pi', 'agent');
  const policy = normalizePolicy({
    mode: SANDBOX_MODE_STRICT,
    home: TMP,
    workspace: path.join(TMP, 'proj'),
    writableRoots: [path.join(TMP, 'proj')],
    agentDir: agent,
    agentWritePaths: [path.join(agent, 'sessions')],
    extraWritableRegexes: ['^' + regexEscapePath(agent) + '/operation-coordinator' + String.raw`\.` + 'sqlite'],
  });
  assert.equal(policy.ok, true);
  const profile = buildSeatbeltProfile(policy.policy, {});
  assert.ok(profile.startsWith('(version 1)'), 'profile starts with the version header');
  assert.ok(profile.includes('(deny file-write*)'));
  assert.ok(profile.includes('"' + canonicalPath(path.join(TMP, 'proj')) + '"'));
  assert.ok(profile.includes('/dev/ptmx'), 'pty access is allowed for terminal children');
  assert.ok(!profile.includes('#"'), 'regexes use plain quoted strings, not raw strings');
  const profilePath = path.join(TMP, 'test-profile.sb');
  fs.writeFileSync(profilePath, profile);
  if (!ensureSandboxExecApplicable(t)) return;
  checkProfileSyntax(profilePath); // throws on a malformed profile
});

test('agentChildEnv strips worker-private coordinates and moves HOME into the scratch root', () => {
  const scratch = path.join(TMP, 'scratch-home');
  const env = agentChildEnv({
    PATH: '/usr/bin',
    PI_DESK_BROKER_FD: '5',
    PI_RUNTIME_TOKEN: 'secret-token',
    PI_WEB_GATEWAY_OWNED: '1',
    PI_DESK_SANDBOX_SCRATCH: scratch,
    PI_DESK_CHILD_LAUNCH_SOCKET: '/tmp/pi/child-launch.sock',
    PI_DESK_CHILD_LAUNCH_TOKEN: 'child-launch-token',
  });
  assert.equal(env.PI_DESK_BROKER_FD, undefined, 'no broker fd for children');
  assert.equal(env.PI_RUNTIME_TOKEN, undefined, 'no runtime token for children');
  assert.equal(env.PI_WEB_GATEWAY_OWNED, undefined, 'no gateway ownership for children');
  assert.equal(env.PATH, '/usr/bin', 'ordinary variables survive');
  assert.equal(env.HOME, path.join(scratch, 'home'), 'children get a sandbox-writable HOME');
  assert.equal(env.PI_DESK_CHILD_LAUNCH_SOCKET, undefined, 'ordinary trusted MCP children do not receive the launcher capability');
  assert.equal(env.PI_DESK_CHILD_LAUNCH_TOKEN, undefined);
  const protocolEnv = agentChildEnv({
    PATH: '/usr/bin',
    PI_DESK_SANDBOX_SCRATCH: scratch,
    PI_DESK_CHILD_LAUNCH_SOCKET: '/tmp/pi/child-launch.sock',
    PI_DESK_CHILD_LAUNCH_TOKEN: 'child-launch-token',
  }, { includeChildLauncher: true });
  assert.equal(protocolEnv.PI_DESK_CHILD_LAUNCH_SOCKET, '/tmp/pi/child-launch.sock');
  assert.equal(protocolEnv.PI_DESK_CHILD_LAUNCH_TOKEN, 'child-launch-token');
  assert.ok(fs.existsSync(env.HOME));
});

test('strict-mode task children use the host launcher client and sanitized environment', () => {
  const scratch = path.join('/tmp/pi', 'pi-desk-sbx-child-' + process.pid);
  fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const env = {
    PATH: process.env.PATH,
    PI_DESK_SANDBOX: SANDBOX_MODE_STRICT,
    PI_DESK_SANDBOX_SCRATCH: scratch,
    PI_DESK_CHILD_LAUNCH_SOCKET: path.join(scratch, 'child-launch.sock'),
    PI_DESK_CHILD_LAUNCH_TOKEN: 'test-launch-token',
    PI_RUNTIME_TOKEN: 'must-not-leak',
    PI_DESK_BROKER_FD: '5',
  };
  const child = sandboxTaskChildSpawn(process.execPath, ['-e', 'process.exit(0)'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(child.spawnfile, process.execPath, 'the worker launches only the unprivileged protocol client');
  assert.match(child.spawnargs[1], /child-launch-client\\.mjs$/);
  assert.equal(child.spawnargs[2], '--');
  assert.equal(child.spawnargs[3], process.execPath);
  child.kill();
  fs.rmSync(scratch, { recursive: true, force: true });
});

test('strict-mode shell resolution uses the host launcher client without nested sandbox-exec', { skip: process.platform !== 'darwin' }, () => {
  const scratch = path.join('/tmp/pi', 'pi-desk-sbx-shell-' + process.pid);
  fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const parentProfile = path.join(scratch, 'worker.sb');
  const agentDir = path.join(scratch, 'agent');
  fs.mkdirSync(path.join(agentDir, 'pi-web', 'sandbox-broker'), { recursive: true });
  fs.writeFileSync(parentProfile, '(version 1)\n(allow default)\n', { mode: 0o600 });
  const previous = {
    mode: process.env.PI_DESK_SANDBOX,
    scratch: process.env.PI_DESK_SANDBOX_SCRATCH,
    profile: process.env.PI_DESK_SANDBOX_PROFILE,
    agent: process.env.PI_DESK_SANDBOX_AGENT_DIR,
    childSocket: process.env.PI_DESK_CHILD_LAUNCH_SOCKET,
    childToken: process.env.PI_DESK_CHILD_LAUNCH_TOKEN,
  };
  process.env.PI_DESK_SANDBOX = SANDBOX_MODE_STRICT;
  process.env.PI_DESK_SANDBOX_SCRATCH = scratch;
  process.env.PI_DESK_SANDBOX_PROFILE = parentProfile;
  process.env.PI_DESK_SANDBOX_AGENT_DIR = agentDir;
  process.env.PI_DESK_CHILD_LAUNCH_SOCKET = path.join(scratch, 'child-launch.sock');
  process.env.PI_DESK_CHILD_LAUNCH_TOKEN = 'test-launch-token';
  try {
    const shell = sandboxShellPath('/bin/zsh');
    assert.notEqual(shell, '/bin/zsh');
    const script = fs.readFileSync(shell, 'utf8');
    assert.ok(script.includes('child-launch-client.mjs'));
    assert.ok(script.includes('/bin/zsh'));
    assert.ok(!script.includes(SANDBOX_EXEC_PATH), 'the worker must not attempt nested sandbox-exec');
  } finally {
    if (previous.mode === undefined) delete process.env.PI_DESK_SANDBOX; else process.env.PI_DESK_SANDBOX = previous.mode;
    if (previous.scratch === undefined) delete process.env.PI_DESK_SANDBOX_SCRATCH; else process.env.PI_DESK_SANDBOX_SCRATCH = previous.scratch;
    if (previous.profile === undefined) delete process.env.PI_DESK_SANDBOX_PROFILE; else process.env.PI_DESK_SANDBOX_PROFILE = previous.profile;
    if (previous.agent === undefined) delete process.env.PI_DESK_SANDBOX_AGENT_DIR; else process.env.PI_DESK_SANDBOX_AGENT_DIR = previous.agent;
    if (previous.childSocket === undefined) delete process.env.PI_DESK_CHILD_LAUNCH_SOCKET; else process.env.PI_DESK_CHILD_LAUNCH_SOCKET = previous.childSocket;
    if (previous.childToken === undefined) delete process.env.PI_DESK_CHILD_LAUNCH_TOKEN; else process.env.PI_DESK_CHILD_LAUNCH_TOKEN = previous.childToken;
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('the credential snapshot is an unlinked 0600 file whose fd carries the parsed payload', () => {
  const agent = path.join(TMP, 'agent-snap');
  const scratch = path.join(TMP, 'snap-scratch');
  fs.mkdirSync(agent, { recursive: true });
  fs.writeFileSync(path.join(agent, 'auth.json'), '{"providers":{"x":1}}', { mode: 0o600 });
  fs.writeFileSync(path.join(agent, 'models.json'), '{"models":[]}', { mode: 0o600 });
  const snap = openCredentialSnapshot(agent, undefined, { scratch });
  assert.ok(snap && snap.fd !== undefined && snap.fd !== null, 'snapshot exposes an fd');
  assert.equal(snap.hasContent, true);
  const fd = snap.fd;
  const chunks = [];
  const buf = Buffer.alloc(65536);
  for (;;) {
    let n = 0;
    try {
      n = fs.readSync(fd, buf, 0, buf.length, null);
    } catch {
      break;
    }
    if (n <= 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  fs.closeSync(fd);
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  assert.deepEqual(payload.auth_json, { providers: { x: 1 } });
  assert.deepEqual(payload.models_json, { models: [] });
  const leftovers = fs.readdirSync(scratch).filter((n) => n.startsWith('snapshot-'));
  assert.deepEqual(leftovers, [], 'the snapshot path is unlinked; only the fd survives');
});

test('the sandbox scratch root is stable per user and under the canonical /tmp/pi root', () => {
  const a = sandboxScratchRoot();
  const b = sandboxScratchRoot();
  assert.equal(a, b);
  assert.equal(canonicalPath(a).startsWith(canonicalPath('/tmp/pi')), true);
});

test('a scratch override is honoured only inside the /tmp/pi subtree', () => {
  const inside = canonicalPath('/tmp/pi') + '/it-scratch-x';
  assert.equal(sandboxScratchRoot({ PI_DESK_SANDBOX_SCRATCH: inside }), inside);
  assert.equal(
    sandboxScratchRoot({ PI_DESK_SANDBOX_SCRATCH: '/tmp/evil' }),
    sandboxScratchRoot({}),
    'an out-of-root override is ignored: the profile allows only the /tmp/pi subtree',
  );
  assert.equal(sandboxScratchRoot({}), sandboxScratchRoot({ PI_DESK_SANDBOX_SCRATCH: '' }));
});
