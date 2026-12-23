// Focused regression tests for the sandbox core: policy normalization,
// canonical paths, boundary math, sensitive-path handling, profile generation,
// the child-env hygiene seam, and the credential snapshot fd lifecycle.
// OS enforcement is proven by seatbelt-proof.test.mjs and child-launcher.test.mjs;
// this file pins the pure logic around it.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  normalizePolicy,
  normalizePermissionSettings,
  isPathInside,
  canonicalPath,
  regexEscapePath,
  writePermissionReason,
  readPermissionReason,
  SANDBOX_MODE_STRICT,
} from './core.mjs';
import { buildSeatbeltProfile } from './seatbelt.mjs';
import { agentChildEnv, agentPiChildEnv, openCredentialSnapshot, readBrokerSnapshotParts, sandboxScratchRoot, checkProfileSyntax, sandboxTaskChildSpawn, createSandboxedBashOperations, SANDBOX_EXEC_PATH, AGENT_WRITE_DIRS, AGENT_WRITE_FILES, agentAtomicTempWriteRegexes, createHostChildProfileDir, discoverProjectWorktreeRoots, probeAgentDirAtomicWrites, materializeBrokerSnapshotFiles, SANDBOX_BROKER_SUBPATH, buildWorkerPlan } from './launch.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desk-sbx-'));

test('legacy approved session roots are ignored rather than becoming global write grants', (t) => {
  const settings = normalizePermissionSettings({
    mode: SANDBOX_MODE_STRICT,
    writableRoots: ['/shared/extra-write'],
    approvedSessionRoots: ['/workspaces', '/workspaces'],
    denyRead: [],
  });
  assert.deepEqual(settings.writableRoots, ['/shared/extra-write']);
  assert.equal(Object.hasOwn(settings, 'approvedSessionRoots'), false);

  if (process.platform !== 'darwin' || !fs.existsSync(SANDBOX_EXEC_PATH)) {
    t.skip('the host Seatbelt launcher plan requires an unsandboxed macOS parent');
    return;
  }
  const root = fs.mkdtempSync(path.join(TMP, 'legacy-approved-root-'));
  const project = path.join(root, 'pi-desk');
  const unrelated = path.join(root, 'other-project');
  const agent = path.join(root, 'agent');
  const state = path.join(root, 'state');
  const home = path.join(root, 'home');
  const scratch = path.join('/tmp/pi', 'legacy-approved-root-' + process.pid);
  for (const dir of [project, unrelated, agent, state, home]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(agent, 'pi-desk-permissions.json'), JSON.stringify({
    mode: 'strict', writableRoots: [], runtimeWritableRoots: ['~/.peekaboo'], approvedSessionRoots: [unrelated], denyRead: [],
  }));
  const env = {
    ...process.env, HOME: home, PI_AGENT_HOME: home, PI_CODING_AGENT_DIR: agent,
    PI_DESK_SANDBOX: 'strict', PI_DESK_SANDBOX_SCRATCH: scratch,
  };
  const built = buildWorkerPlan({ cwd: project, env, agentDir: agent, stateDir: state, baseStdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(built.ok, true, built.reason);
  const plan = built.plan;
  try {
    assert.equal(plan.env.PI_DESK_GIT_TRANSPORT_TOKEN, undefined, 'the obsolete global transport bearer is never exported to the runtime');
    assert.equal(plan.env.PI_DESK_GIT_TRANSPORT_SOCKET, undefined, 'the runtime does not need the private Git transport endpoint');
    assert.equal(plan.env.GIT_SSH_COMMAND, env.GIT_SSH_COMMAND, 'the runtime keeps the user-owned Git SSH configuration');
    assert.equal(plan.env.GIT_CONFIG_COUNT, env.GIT_CONFIG_COUNT, 'the runtime keeps the user-owned Git config overrides');
    assert.ok(!plan.policy.projectRoots.includes(canonicalPath(unrelated)), 'legacy approved roots do not widen session launcher roots');
    assert.equal(Object.hasOwn(plan, 'sessionExtraRoots'), false);
    assert.equal(Object.hasOwn(plan, 'profilePath'), false, 'no runtime worker profile is generated');
    assert.equal(Object.hasOwn(plan, 'command'), false, 'the plan cannot be used to launch a sandboxed runtime');
    const sessionBaseProfile = fs.readFileSync(plan.childProfilePath, 'utf8');
    assert.ok(!sessionBaseProfile.includes(canonicalPath(unrelated)), 'unrelated projects are not part of the session base profile');
    assert.ok(!sessionBaseProfile.includes(canonicalPath(path.join(home, '.peekaboo'))), 'legacy runtime writable paths are not inherited by session executors');
  } finally {
    try { fs.rmSync(plan.childProfileDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(plan.gitHookDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(scratch, { recursive: true, force: true }); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});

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

test('strict policy includes only registered worktrees of the same Git repository', () => {
  const repo = fs.mkdtempSync(path.join(TMP, 'registered-worktree-repo-'));
  const linked = path.join(TMP, 'registered-worktree-linked-' + process.pid);
  const unrelated = fs.mkdtempSync(path.join(TMP, 'unrelated-worktree-'));
  try {
    execFileSync('git', ['init', repo], { stdio: 'pipe' });
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Pi Desk Test'], { stdio: 'pipe' });
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'pi-desk-test@example.invalid'], { stdio: 'pipe' });
    fs.writeFileSync(path.join(repo, 'README.md'), 'test\n');
    execFileSync('git', ['-C', repo, 'add', 'README.md'], { stdio: 'pipe' });
    execFileSync('git', ['-C', repo, 'commit', '-m', 'test'], { stdio: 'pipe' });
    execFileSync('git', ['-C', repo, 'worktree', 'add', '--detach', linked], { stdio: 'pipe' });

    const roots = discoverProjectWorktreeRoots(repo);
    assert.ok(roots.includes(canonicalPath(repo)));
    assert.ok(roots.includes(canonicalPath(linked)));
    assert.ok(roots.includes(canonicalPath(repo + '-worktrees')), 'the dedicated managed subagent-worktree base is a session-root ceiling');
    assert.ok(!roots.includes(canonicalPath(unrelated)), 'unrelated directories are not trusted');
    assert.ok(roots.length <= 64);
  } finally {
    try { execFileSync('git', ['-C', repo, 'worktree', 'remove', '--force', linked], { stdio: 'pipe' }); } catch {}
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(linked, { recursive: true, force: true });
    fs.rmSync(unrelated, { recursive: true, force: true });
  }
});

test('host child profile directory is created with a canonical real path and private permissions', () => {
  const directory = createHostChildProfileDir();
  try {
    assert.equal(fs.realpathSync(directory), directory, 'the launcher receives an already-canonical path');
    const stat = fs.statSync(directory);
    assert.equal(stat.isDirectory(), true);
    assert.equal(stat.mode & 0o777, 0o700);
    assert.equal(stat.uid, typeof process.getuid === 'function' ? process.getuid() : stat.uid);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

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

test('strict agent-state writes allow trust locks and only atomic temp siblings of approved files', () => {
  const agent = path.join(TMP, '.pi', 'agent');
  assert.ok(AGENT_WRITE_DIRS.includes('trust.json.lock'), 'the trust store lock directory is explicitly writable');
  assert.ok(AGENT_WRITE_FILES.includes('web-push.json'), 'the push state file is explicitly writable');

  const patterns = agentAtomicTempWriteRegexes(agent);
  const pushPattern = new RegExp(patterns.find((pattern) => pattern.includes('web-push')));
  assert.ok(pushPattern.test(path.join(agent, '.web-push.json-3f53434a-6979-433b-b4b4-7e32ebe80423.tmp')));
  assert.ok(!pushPattern.test(path.join(agent, '.web-push.json-unexpected.tmp')));
  assert.ok(!pushPattern.test(path.join(agent, 'other-file-3f53434a-6979-433b-b4b4-7e32ebe80423.tmp')));
  assert.ok(!pushPattern.test(path.join(TMP, 'other-agent', '.web-push.json-3f53434a-6979-433b-b4b4-7e32ebe80423.tmp')));

  const policy = normalizePolicy({
    mode: SANDBOX_MODE_STRICT,
    home: TMP,
    workspace: path.join(TMP, 'proj'),
    writableRoots: [path.join(TMP, 'proj')],
    agentDir: agent,
    agentWritePaths: [...AGENT_WRITE_DIRS, ...AGENT_WRITE_FILES].map((name) => path.join(agent, name)),
    extraWritableRegexes: patterns,
  });
  assert.equal(policy.ok, true);
  const profile = buildSeatbeltProfile(policy.policy);
  assert.ok(profile.includes('(subpath "' + canonicalPath(path.join(agent, 'trust.json.lock')) + '")'));
  assert.ok(profile.includes('web-push.json'));
});

test('the shared worker profile denies writes to the credential broker inside the writable pi-web tree', () => {
  const agent = path.join(TMP, '.pi', 'agent');
  const brokerDir = path.join(agent, 'pi-web', 'sandbox-broker');
  const policy = normalizePolicy({
    mode: SANDBOX_MODE_STRICT,
    home: TMP,
    workspace: path.join(TMP, 'proj'),
    writableRoots: [path.join(TMP, 'proj')],
    agentDir: agent,
    agentWritePaths: [path.join(agent, 'pi-web')],
  });
  assert.equal(policy.ok, true);
  const profile = buildSeatbeltProfile(policy.policy, { deniedWritePaths: [brokerDir] });
  const broadAllow = profile.indexOf('(allow file-write*');
  const brokerPath = canonicalPath(brokerDir);
  const brokerDeny = profile.lastIndexOf('(deny file-write* (subpath "' + brokerPath + '"))');
  const brokerCreateDeny = profile.lastIndexOf('(deny file-write-create (subpath "' + brokerPath + '"))');
  const brokerUnlinkDeny = profile.lastIndexOf('(deny file-write-unlink (subpath "' + brokerPath + '"))');
  assert.ok(broadAllow >= 0, 'pi-web remains writable for its other application state');
  assert.ok(brokerDeny > broadAllow, 'the broker denial is reasserted after the broad pi-web allowance');
  // SBPL create/unlink checks hit the directory a path enters, and an op-specific
  // allowance (the scratch's file-write-create/unlink on the agent dir) outranks a
  // wildcard deny for that operation. Only these op-specific denials stop a worker
  // from minting and deleting files INSIDE the broker directory (measured on macOS).
  assert.ok(brokerCreateDeny > broadAllow, 'the broker directory denies name creation after the broad allowance');
  assert.ok(brokerUnlinkDeny > broadAllow, 'the broker directory denies name deletion after the broad allowance');
  // Reads stay open: the worker loads its credentials and MCP config from the
  // host-written copies, and Next.js (same profile, no broker fd) reads them too.
  assert.ok(!profile.includes('(deny file-read* (subpath "' + brokerPath + '"))'), 'the worker keeps read access to its broker copies');
  assert.ok(!profile.includes('(deny file-read-data (subpath "' + brokerPath + '"))'), 'the worker keeps data reads of its broker copies');
});

// Host-side broker copy materialization (the process boundary the worker relies on:
// these files are minted OUTSIDE the sandbox, at spawn). Profile-text assertions in
// this file are profile-generation tests, not live macOS enforcement proofs;
// seatbelt-proof.test.mjs enforces with sandbox-exec.
test('materializeBrokerSnapshotFiles writes the snapshot to 0600 broker copies and empty files for absent keys', () => {
  const agent = path.join(TMP, 'mat-agent');
  fs.mkdirSync(agent, { recursive: true });
  const dir = materializeBrokerSnapshotFiles(agent, { auth_json: { anthropic: { type: 'api_key', key: 'sk-test' } } });
  assert.equal(dir, path.join(agent, SANDBOX_BROKER_SUBPATH));
  const auth = path.join(dir, 'auth.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(auth, 'utf8')), { anthropic: { type: 'api_key', key: 'sk-test' } }, 'the auth copy carries the snapshot');
  assert.equal(fs.statSync(auth).mode & 0o777, 0o600, 'credential copies are owner-only');
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700, 'the broker directory is private');
  for (const name of ['models.json', 'mcp.json', 'mcp-auth.json']) {
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')), {}, name + ': an absent snapshot key is an explicit empty file, never a fallback to the real agent-dir file');
  }
  // Idempotent: a spawn rewrite replaces the copies wholesale (host-owned, same content).
  const dir2 = materializeBrokerSnapshotFiles(agent, { auth_json: { second: true } });
  assert.equal(dir2, dir);
  assert.deepEqual(JSON.parse(fs.readFileSync(auth, 'utf8')), { second: true }, 'the host rewrites its own copy at the next spawn');
});

test('openCredentialSnapshot returns the parsed snapshot parts beside the fd', () => {
  const agent = path.join(TMP, 'snap-agent');
  fs.mkdirSync(agent, { recursive: true });
  const payload = { anthropic: { type: 'api_key', key: 'sk-parts' } };
  fs.writeFileSync(path.join(agent, 'auth.json'), JSON.stringify(payload));
  const snap = openCredentialSnapshot(agent);
  try {
    assert.deepEqual(snap.parts, { auth_json: payload }, 'parts is the key-tagged snapshot');
    const overFd = JSON.parse(fs.readFileSync(snap.fd, 'utf8'));
    assert.deepEqual(overFd, snap.parts, 'the fd payload and the host copies come from one snapshot');
  } finally {
    fs.closeSync(snap.fd);
  }
});

test('readBrokerSnapshotParts is the one snapshot reader: missing files absent, malformed files refused', () => {
  const agent = path.join(TMP, 'broker-parts-agent');
  fs.mkdirSync(agent, { recursive: true });
  const models = { providers: { splash: { models: ['fresh'] } } };
  fs.writeFileSync(path.join(agent, 'models.json'), JSON.stringify(models));
  fs.writeFileSync(path.join(agent, 'mcp.json'), '{');
  assert.deepEqual(readBrokerSnapshotParts(agent, ['models_json']), { models_json: models }, 'a present file is its parsed content');
  assert.deepEqual(readBrokerSnapshotParts(agent, ['auth_json']), {}, 'a missing file is an absent key');
  assert.throws(() => readBrokerSnapshotParts(agent, ['mcp_json']), /cannot broker mcp\.json/, 'a malformed file fails closed: never half a config');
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

test('sensitive write diagnostics deny dot-env and named .env files', () => {
  const policy = normalizePolicy({
    mode: SANDBOX_MODE_STRICT,
    home: TMP,
    workspace: path.join(TMP, 'proj'),
    writableRoots: [path.join(TMP, 'proj')],
    agentDir: path.join(TMP, '.pi', 'agent'),
  });
  assert.equal(policy.ok, true);
  for (const name of ['.env', '.env.local', 'production.env', 'anything.env', 'private.pem', 'private.key']) {
    assert.match(writePermissionReason(policy.policy, path.join(TMP, 'proj', name)), /^denied:/, name + ' must be denied');
  }
  for (const gitPath of ['.git/config', 'nested/.git/config', '.git']) {
    assert.match(writePermissionReason(policy.policy, path.join(TMP, 'proj', gitPath)), /^denied:/, gitPath + ' must be denied');
  }
  for (const name of ['environment.txt', 'dotenv.example', 'config.json']) {
    assert.equal(writePermissionReason(policy.policy, path.join(TMP, 'proj', name)), 'allowed', name + ' should remain writable');
  }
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

test('the read model is broad readability with explicit credential exceptions', () => {
  const home = TMP;
  const policy = normalizePolicy({
    mode: SANDBOX_MODE_STRICT,
    home,
    workspace: path.join(TMP, 'proj'),
    writableRoots: [path.join(TMP, 'proj')],
    agentDir: path.join(TMP, '.pi', 'agent'),
  });
  assert.equal(policy.ok, true);
  const profile = buildSeatbeltProfile(policy.policy, {});

  // Every protected store, canonicalized and content-denied at the OS layer.
  for (const rel of [
    '.ssh', '.aws', '.gnupg', '.netrc', '.git-credentials', '.pypirc',
    '.gem/credentials', '.vault-token', '.password-store', '.config/gcloud',
    '.npmrc', '.docker', '.azure', '.kube', 'Library/Keychains',
    '.terraform.d/credentials.tfrc.json', '.config/gh',
    '.config/git/credentials', '.dockercfg', '.config/containers',
    '.config/npm', '.config/configstore', '.config/aws-sso', '.aws-sso',
    '.boto', '.gsutil', '.oci', '.bluemix', '.config/openstack',
    '.config/doctl', '.config/azure', '.config/pypoetry', '.subversion/auth',
    '.acme.sh', '.copilot', '.op', '.lastpass', '.huggingface',
    '.cache/huggingface', '.android/adbkey', '.m2/settings-security.xml',
  ]) {
    const canon = canonicalPath(path.join(home, rel));
    assert.ok(policy.policy.sensitiveReads.includes(canon), 'built-in read denial covers ' + rel);
    assert.ok(profile.includes('(deny file-read-data (subpath "' + canon + '"))'), 'profile denies ' + rel);
  }

  // .env / .env.* content denials land in the generated profile.
  assert.ok(profile.includes('(deny file-read-data (regex "^.*\\\\.env$"))'), '.env read denial in profile');
  assert.ok(profile.includes('(deny file-read-data (regex "^.*\\\\.env\\\\.[-A-Za-z0-9_]+$"))'), '.env.* read denial in profile');

  // The diagnostic mirror agrees with the enforcement layer, on canonical
  // paths, so symlinked spellings report what the kernel will enforce.
  const denied = [
    path.join(home, '.ssh/id_rsa'),
    path.join(home, '.aws/credentials'),
    path.join(home, '.config/gcloud/credentials.db'),
    path.join(home, '.git-credentials'),
    path.join(home, '.config/gh/hosts.yml'),
    path.join(home, '.npmrc'),
    path.join(home, '.docker/config.json'),
    path.join(home, '.kube/config'),
    path.join(home, 'Library/Keychains/login.keychain2'),
    path.join(home, '.config/containers/auth.json'),
    path.join(home, '.config/git/credentials'),
    path.join(home, '.android/adbkey'),
    path.join(TMP, 'proj/.env'),
    path.join(TMP, 'proj/sub/deep/.env.production'),
    path.join(TMP, 'proj/.env.local'),
  ];
  for (const target of denied) {
    assert.match(readPermissionReason(policy.policy, target), /^denied: /, 'mirror denies ' + target);
  }
  // Ordinary reads stay allowed: source, configuration, public certificates,
  // and every filesystem location that is not a protected store.
  for (const target of [
    path.join(TMP, 'proj/package.json'),
    path.join(TMP, 'proj/src/server.pem'),
    path.join(TMP, 'proj/keys/deploy.key'),
    path.join(TMP, 'proj/.env.example.bak'),
    path.join(TMP, 'proj/README.environment'),
    '/etc/hosts',
    '/usr/bin/ls',
    path.join(home, '.gitconfig'),
    path.join(home, '.config/git/config'),
  ]) {
    assert.equal(readPermissionReason(policy.policy, target), 'allowed', 'mirror allows ' + target);
  }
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
  assert.equal(env.PI_DESK_GIT_TRANSPORT_SOCKET, undefined, 'children do not receive the global Git transport endpoint');
  assert.equal(env.PI_DESK_GIT_TRANSPORT_TOKEN, undefined, 'children do not receive the global launcher bearer through the legacy Git transport variable');
  assert.equal(env.GIT_SSH_COMMAND, undefined, 'children do not inherit the host Git transport shim');
  assert.equal(env.GIT_CONFIG_COUNT, undefined, 'children do not inherit host-selected Git config overrides');
  const protocolEnv = agentChildEnv({
    PATH: '/usr/bin',
    PI_DESK_SANDBOX_SCRATCH: scratch,
    PI_DESK_CHILD_LAUNCH_SOCKET: '/tmp/pi/child-launch.sock',
    PI_DESK_CHILD_LAUNCH_TOKEN: 'child-launch-token',
    PI_DESK_GIT_TRANSPORT_SOCKET: '/tmp/pi/child-launch.sock',
    PI_DESK_GIT_TRANSPORT_TOKEN: 'global-launcher-token',
    SSH_AUTH_SOCK: '/private/tmp/ssh-agent.sock',
    GIT_SSH_COMMAND: 'node /repo/bin/git-transport.mjs',
    GIT_CONFIG_COUNT: '1',
  }, { includeChildLauncher: true });
  assert.equal(protocolEnv.PI_DESK_CHILD_LAUNCH_SOCKET, '/tmp/pi/child-launch.sock');
  // The token never travels in the child environment: sandboxTaskChildSpawn
  // writes it to the launcher client's one-shot fd 3; a leaked env token let
  // any in-process extension ask the launcher for children of any session.
  assert.equal(protocolEnv.PI_DESK_CHILD_LAUNCH_TOKEN, undefined);
  assert.equal(protocolEnv.PI_DESK_GIT_TRANSPORT_TOKEN, undefined);
  assert.equal(protocolEnv.PI_DESK_GIT_TRANSPORT_SOCKET, undefined);
  assert.equal(protocolEnv.SSH_AUTH_SOCK, undefined, 'session tasks do not receive the host SSH agent socket');
  assert.equal(protocolEnv.GIT_SSH_COMMAND, undefined);
  assert.equal(protocolEnv.GIT_CONFIG_COUNT, undefined);
  assert.ok(fs.existsSync(env.HOME));
});

test('nested Pi children retain only their owning session Git broker capability', () => {
  const env = agentPiChildEnv({
    PATH: '/tmp/session-bin:/usr/bin',
    HOME: '/tmp/pi/sessions/session-a',
    PI_CODING_AGENT_DIR: '/Users/test/.pi/agent',
    PI_DESK_GIT_COMMAND_SOCKET: '/tmp/pi/sessions/session-a/git.sock',
    PI_DESK_GIT_COMMAND_TOKEN: 'a'.repeat(64),
    PI_DESK_GIT_COMMAND_SCRIPT: '/repo/bin/git-command.mjs',
    PI_DESK_GIT_COMMAND_NODE: '/usr/bin/node',
    PI_DESK_GIT_COMMAND_SHIM_DIR: '/repo/bin',
    PI_DESK_CHILD_LAUNCH_SOCKET: '/tmp/pi/child-launch.sock',
    PI_DESK_CHILD_LAUNCH_TOKEN: 'global-launcher-token',
    PI_DESK_GIT_TRANSPORT_TOKEN: 'legacy-global-token',
    PI_DESK_GIT_TRANSPORT_SOCKET: '/tmp/pi/child-launch.sock',
  });
  assert.equal(env.PI_DESK_GIT_COMMAND_SOCKET, '/tmp/pi/sessions/session-a/git.sock');
  assert.equal(env.PI_DESK_GIT_COMMAND_TOKEN, 'a'.repeat(64));
  assert.equal(env.PI_DESK_GIT_COMMAND_SCRIPT, '/repo/bin/git-command.mjs');
  assert.equal(env.PI_DESK_GIT_COMMAND_NODE, '/usr/bin/node');
  assert.equal(env.PI_DESK_GIT_COMMAND_SHIM_DIR, '/repo/bin');
  assert.equal(env.PI_DESK_CHILD_LAUNCH_SOCKET, undefined);
  assert.equal(env.PI_DESK_CHILD_LAUNCH_TOKEN, undefined);
  assert.equal(env.PI_DESK_GIT_TRANSPORT_TOKEN, undefined);
  assert.equal(env.PI_DESK_GIT_TRANSPORT_SOCKET, undefined);
  assert.equal(env.PI_CODING_AGENT_DIR, '/Users/test/.pi/agent');
});

test('generic runtime children spawn directly with normal host permissions', async () => {
  const scratch = path.join('/tmp/pi', 'pi-desk-sbx-child-' + process.pid);
  fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const projectFile = path.join(TMP, 'runtime-child-write-' + process.pid);
  const env = {
    PATH: process.env.PATH,
    HOME: TMP,
    PI_DESK_SANDBOX: SANDBOX_MODE_STRICT,
    PI_DESK_SANDBOX_SCRATCH: scratch,
    PI_DESK_CHILD_LAUNCH_SOCKET: path.join(scratch, 'child-launch.sock'),
    PI_DESK_CHILD_LAUNCH_TOKEN: 'must-not-leak',
    PI_RUNTIME_TOKEN: 'must-not-leak',
    PI_DESK_BROKER_FD: '5',
  };
  const child = sandboxTaskChildSpawn(process.execPath, [
    '-e',
    'require("node:fs").writeFileSync(' + JSON.stringify(projectFile) + ', "normal"); setTimeout(() => {}, 10000);',
  ], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    assert.equal(child.spawnfile, process.execPath);
    assert.equal(child.spawnargs[1], '-e', 'no launcher client or sandbox-exec wrapper is inserted');
    assert.equal(child.stdio[3], undefined, 'no launcher bootstrap fd is created for generic runtime children');
    await new Promise((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const poll = () => {
        if (fs.existsSync(projectFile)) return resolve();
        if (Date.now() >= deadline) return reject(new Error('generic child did not run'));
        setTimeout(poll, 20);
      };
      poll();
    });
    assert.equal(fs.readFileSync(projectFile, 'utf8'), 'normal');
  } finally {
    try { child.kill('SIGTERM'); } catch {}
    try { fs.unlinkSync(projectFile); } catch {}
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('strict-mode Bash operations fail closed when the host launcher is unavailable', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desk-sbx-shell-'));
  const env = {
    PATH: process.env.PATH,
    PI_DESK_SANDBOX: SANDBOX_MODE_STRICT,
    PI_DESK_SANDBOX_SCRATCH: scratch,
    PI_DESK_CHILD_LAUNCH_SOCKET: path.join(scratch, 'missing-child-launch.sock'),
    PI_DESK_CHILD_LAUNCH_TOKEN: 'test-launch-token',
  };
  let output = '';
  const savedToken = process.env.PI_DESK_CHILD_LAUNCH_TOKEN;
  process.env.PI_DESK_CHILD_LAUNCH_TOKEN = 'test-launch-token'; // accessor seam for isolated tests
  try {
    const operations = createSandboxedBashOperations('/bin/sh', async () => 'a'.repeat(64));
    const result = await operations.exec('echo should-not-run', scratch, {
      env,
      timeout: 2,
      onData: (chunk) => { output += Buffer.from(chunk).toString('utf8'); },
    });
    assert.equal(result.exitCode, 1);
    assert.match(output, /pi-desk child launcher:/);
    assert.ok(!output.includes('should-not-run'));
  } finally {
    if (savedToken === undefined) delete process.env.PI_DESK_CHILD_LAUNCH_TOKEN;
    else process.env.PI_DESK_CHILD_LAUNCH_TOKEN = savedToken;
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

test('the inherited-container probe passes in a writable dir and names a blocked one', () => {
  const dir = fs.mkdtempSync(path.join(TMP, 'probe-'));
  try {
    const ok = probeAgentDirAtomicWrites(dir);
    assert.equal(ok.ok, true, 'a writable agent dir passes its own probe');

    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      // Root bypasses the unix mode check; the blocked half is unobservable there.
      return;
    }
    fs.chmodSync(dir, 0o500);
    const blocked = probeAgentDirAtomicWrites(dir);
    assert.equal(blocked.ok, false);
    assert.ok(['EACCES', 'EPERM'].includes(blocked.code), blocked.code);
    fs.chmodSync(dir, 0o700);
    const after = probeAgentDirAtomicWrites(dir);
    assert.equal(after.ok, true, 'the probe leaves no file that blocks the next probe');
  } finally {
    fs.chmodSync(dir, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('legacy runtime-wide permission fields are ignored', () => {
  const sessionRoot = path.join(TMP, 'session-only');
  const settings = normalizePermissionSettings({
    mode: SANDBOX_MODE_STRICT,
    writableRoots: [sessionRoot],
    runtimeWritableRoots: ['~/.peekaboo'],
    denyRead: ['~/private'],
  });
  assert.deepEqual(settings, { writableRoots: [sessionRoot], denyRead: ['~/private'] });
  assert.equal(Object.hasOwn(settings, 'mode'), false);
  assert.equal(Object.hasOwn(settings, 'runtimeWritableRoots'), false);
});
