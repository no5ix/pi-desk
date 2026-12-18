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
import { agentChildEnv, openCredentialSnapshot, sandboxScratchRoot, checkProfileSyntax, sandboxTaskChildSpawn, sandboxShellPath, SANDBOX_EXEC_PATH, discoverGitMetadataRoots } from './launch.mjs';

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
    fs.writeFileSync(probePath, '(version 1)\\n(allow default)\\n', { mode: 0o600 });
    try {
      checkProfileSyntax(probePath);
      nestedSandboxExecApplicable = true;
    } catch (error) {
      const detail = String(error?.stderr ?? '') + '\\n' + String(error?.message ?? error);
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

test('discoverGitMetadataRoots returns both worktree and common Git directories', () => {
  const scratchRoot = '/tmp/pi';
  fs.mkdirSync(scratchRoot, { recursive: true });
  const root = fs.mkdtempSync(path.join(scratchRoot, 'pi-desk-git-worktree-'));
  const main = path.join(root, 'main');
  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(main, { recursive: true });
  try {
    execFileSync('git', ['init', '--quiet', main]);
    execFileSync('git', ['-C', main, 'config', 'user.name', 'Sandbox Test']);
    execFileSync('git', ['-C', main, 'config', 'user.email', 'sandbox-test@example.invalid']);
    fs.writeFileSync(path.join(main, 'README.md'), 'test\n');
    execFileSync('git', ['-C', main, 'add', 'README.md']);
    execFileSync('git', ['-C', main, 'commit', '--quiet', '-m', 'initial']);
    execFileSync('git', ['-C', main, 'worktree', 'add', '--quiet', '-b', 'feature', worktree]);

    const roots = discoverGitMetadataRoots(worktree);
    assert.equal(roots.length, 2);
    assert.ok(roots.includes(canonicalPath(path.join(main, '.git', 'worktrees', 'worktree'))));
    assert.ok(roots.includes(canonicalPath(path.join(main, '.git'))));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Git worktree metadata is writable without making hooks writable', () => {
  const repo = path.join(TMP, 'git-project');
  const commonDir = path.join(repo, '.git');
  const worktreeGitDir = path.join(commonDir, 'worktrees', 'feature');
  const policy = normalizePolicy({
    mode: SANDBOX_MODE_STRICT,
    home: TMP,
    workspace: repo,
    writableRoots: [repo, commonDir, worktreeGitDir],
    extraWriteDenyPaths: [path.join(commonDir, 'hooks'), path.join(worktreeGitDir, 'hooks')],
    agentDir: path.join(TMP, '.pi', 'agent'),
  });
  assert.equal(policy.ok, true);
  const profile = buildSeatbeltProfile(policy.policy, {});
  assert.ok(profile.includes('(allow file-write* (subpath "' + canonicalPath(worktreeGitDir) + '"))'));
  assert.ok(profile.includes('(allow file-write* (subpath "' + canonicalPath(commonDir) + '"))'));
  assert.ok(profile.includes('(deny file-write* (subpath "' + canonicalPath(path.join(commonDir, 'hooks')) + '"))'));
  assert.ok(profile.includes('(deny file-write* (subpath "' + canonicalPath(path.join(worktreeGitDir, 'hooks')) + '"))'));
  assert.equal(writePermissionReason(policy.policy, path.join(commonDir, 'hooks', 'post-fetch')), 'denied: protected metadata directory is not writable');
  assert.equal(writePermissionReason(policy.policy, path.join(worktreeGitDir, 'hooks', 'post-checkout')), 'denied: protected metadata directory is not writable');
});

test('writePermissionReason uses the canonical target and normalized projectRoots', () => {
  const project = path.join(TMP, 'diagnostic-project');
  const policy = normalizePolicy({
    mode: SANDBOX_MODE_STRICT,
    home: TMP,
    workspace: project,
    writableRoots: [project],
    agentDir: path.join(TMP, '.pi', 'agent'),
  });
  assert.equal(policy.ok, true);
  assert.equal(writePermissionReason(policy.policy, path.join(project, '.env')), 'denied: .env files are not writable');
  assert.equal(writePermissionReason(policy.policy, path.join(project, 'src', 'new.ts')), 'allowed');
  assert.equal(writePermissionReason(policy.policy, path.join(TMP, 'outside.txt')), 'denied: outside the writable roots');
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
  });
  assert.equal(env.PI_DESK_BROKER_FD, undefined, 'no broker fd for children');
  assert.equal(env.PI_RUNTIME_TOKEN, undefined, 'no runtime token for children');
  assert.equal(env.PI_WEB_GATEWAY_OWNED, undefined, 'no gateway ownership for children');
  assert.equal(env.PATH, '/usr/bin', 'ordinary variables survive');
  assert.equal(env.HOME, path.join(scratch, 'home'), 'children get a sandbox-writable HOME');
  assert.ok(fs.existsSync(env.HOME));
});

test('strict-mode task children use a restrictive profile and sanitize their environment', { skip: process.platform !== 'darwin' }, async (t) => {
  if (!ensureSandboxExecApplicable(t)) return;
  const scratch = path.join('/tmp/pi', 'pi-desk-sbx-child-' + process.pid);
  fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const parentProfile = path.join(scratch, 'worker.sb');
  const agentDir = path.join(scratch, 'agent');
  fs.mkdirSync(path.join(agentDir, 'pi-web', 'sandbox-broker'), { recursive: true });
  fs.writeFileSync(parentProfile, '(version 1)\n(allow default)\n', { mode: 0o600 });
  const env = {
    PATH: process.env.PATH,
    PI_DESK_SANDBOX: SANDBOX_MODE_STRICT,
    PI_DESK_SANDBOX_SCRATCH: scratch,
    PI_DESK_SANDBOX_PROFILE: parentProfile,
    PI_DESK_SANDBOX_AGENT_DIR: agentDir,
    PI_RUNTIME_TOKEN: 'must-not-leak',
    PI_DESK_BROKER_FD: '5',
  };
  const child = sandboxTaskChildSpawn(
    process.execPath,
    ['-e', 'process.stdout.write(process.env.PI_RUNTIME_TOKEN || "sanitized")'],
    { env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  assert.equal(child.spawnfile, SANDBOX_EXEC_PATH, 'strict task children apply the stricter profile');
  const profilePath = child.spawnargs[1];
  const profile = fs.readFileSync(profilePath, 'utf8');
  assert.ok(profile.includes('(allow default)'), 'child profile retains the worker policy');
  assert.ok(profile.includes('(deny file-read* (subpath'), 'child profile adds a broker read denial');
  assert.ok(profile.includes('(deny file-write* (subpath'), 'child profile adds a broker write denial');
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  const [code] = await new Promise((resolve) => child.once('close', (...result) => resolve(result)));
  assert.equal(code, 0);
  assert.equal(stdout, 'sanitized');
  fs.rmSync(scratch, { recursive: true, force: true });
});

test('strict-mode shell resolution wraps the shell with the broker-restricted child profile', { skip: process.platform !== 'darwin' }, (t) => {
  if (!ensureSandboxExecApplicable(t)) return;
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
  };
  process.env.PI_DESK_SANDBOX = SANDBOX_MODE_STRICT;
  process.env.PI_DESK_SANDBOX_SCRATCH = scratch;
  process.env.PI_DESK_SANDBOX_PROFILE = parentProfile;
  process.env.PI_DESK_SANDBOX_AGENT_DIR = agentDir;
  try {
    const shell = sandboxShellPath('/bin/zsh');
    assert.notEqual(shell, '/bin/zsh');
    const script = fs.readFileSync(shell, 'utf8');
    assert.ok(script.includes(SANDBOX_EXEC_PATH));
    assert.ok(script.includes('shell-child-restricted.sb'));
  } finally {
    if (previous.mode === undefined) delete process.env.PI_DESK_SANDBOX; else process.env.PI_DESK_SANDBOX = previous.mode;
    if (previous.scratch === undefined) delete process.env.PI_DESK_SANDBOX_SCRATCH; else process.env.PI_DESK_SANDBOX_SCRATCH = previous.scratch;
    if (previous.profile === undefined) delete process.env.PI_DESK_SANDBOX_PROFILE; else process.env.PI_DESK_SANDBOX_PROFILE = previous.profile;
    if (previous.agent === undefined) delete process.env.PI_DESK_SANDBOX_AGENT_DIR; else process.env.PI_DESK_SANDBOX_AGENT_DIR = previous.agent;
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
