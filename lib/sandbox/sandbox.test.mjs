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

import {
  normalizePolicy,
  isPathInside,
  canonicalPath,
  regexEscapePath,
  SANDBOX_MODE_STRICT,
} from './core.mjs';
import { buildSeatbeltProfile } from './seatbelt.mjs';
import { agentChildEnv, openCredentialSnapshot, sandboxScratchRoot, checkProfileSyntax, sandboxTaskChildSpawn, sandboxShellPath } from './launch.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desk-sbx-'));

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
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
    checkProfileSyntax(profilePath); // throws on a malformed profile
  } else {
    t.skip('sandbox-exec not available on this platform');
  }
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

test('strict-mode task children spawn directly and inherit the worker Seatbelt profile', async () => {
  const scratch = path.join(TMP, 'strict-child-spawn');
  const env = {
    PATH: process.env.PATH,
    PI_DESK_SANDBOX: SANDBOX_MODE_STRICT,
    PI_DESK_SANDBOX_SCRATCH: scratch,
    PI_RUNTIME_TOKEN: 'must-not-leak',
    PI_DESK_BROKER_FD: '5',
  };
  const child = sandboxTaskChildSpawn(
    process.execPath,
    ['-e', 'process.stdout.write(process.env.PI_RUNTIME_TOKEN || "sanitized")'],
    { env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  assert.equal(child.spawnfile, process.execPath, 'strict mode must not invoke nested sandbox-exec');
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  const [code] = await new Promise((resolve) => child.once('close', (...result) => resolve(result)));
  assert.equal(code, 0);
  assert.equal(stdout, 'sanitized');
});

test('strict-mode shell resolution does not install a nested sandbox-exec wrapper', () => {
  const previous = process.env.PI_DESK_SANDBOX;
  process.env.PI_DESK_SANDBOX = SANDBOX_MODE_STRICT;
  try {
    assert.equal(sandboxShellPath('/bin/zsh'), '/bin/zsh');
  } finally {
    if (previous === undefined) delete process.env.PI_DESK_SANDBOX;
    else process.env.PI_DESK_SANDBOX = previous;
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
