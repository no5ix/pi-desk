// Focused regression tests for the sandbox core: policy normalization,
// canonical paths, boundary math, sensitive-path handling, profile generation,
// the session-child env hygiene, and the trusted-launcher routing.
// OS enforcement is proven by seatbelt-proof.test.mjs and child-launcher.test.mjs;
// this file pins the pure logic around it. The runtime itself is unsandboxed:
// nothing here builds worker plans or credential snapshots.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  normalizePolicy,
  normalizePermissionSettings,
  defaultPermissionSettings,
  isPathInside,
  canonicalPath,
  regexEscapePath,
  writePermissionReason,
  readPermissionReason,
  SANDBOX_MODE_STRICT,
  SANDBOX_MODE_OFF,
  SANDBOX_TMP_ROOT,
} from './core.mjs';
import { buildSeatbeltProfile } from './seatbelt.mjs';
import { SESSION_TEMP_ROOT } from './session-context.mjs';
import { sessionSandboxActive } from './session-executor-registry.mjs';
import {
  sandboxScratchRoot,
  checkProfileSyntax,
  sandboxTaskChildSpawn,
  createSandboxedBashOperations,
  SANDBOX_EXEC_PATH,
  AGENT_WRITE_DIRS,
  AGENT_WRITE_FILES,
  HOST_ONLY_AGENT_FILES,
  agentAtomicTempWriteRegexes,
  createHostProfileDir,
  createGitHookDir,
  sessionChildEnv,
  stripRuntimeCoordinates,
  buildSessionBaseProfile,
  HOME_EXTENSION_STORES,
  homeExtensionStorePaths,
  SANDBOX_SCRATCH_HOME_NAME,
  sandboxScratchHome,
} from './launch.mjs';
import { getSessionExecutorRegistry } from './session-executor-registry.mjs';
import { withTrustedSessionSpawnScope } from './session-spawn-context.ts';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desk-sbx-'));

let nestedSandboxExecApplicable;
let nestedSandboxExecReason = '';

/**
 * Probe once whether this process may apply a Seatbelt profile. A nested
 * sandbox can reject even a valid profile with sandbox_apply: Operation not
 * permitted; skip only that environmental limitation, never syntax failures.
 */
function ensureSandboxExecApplicable(t) {
  const skip = (reason) => {
    if (process.env.PI_DESK_REQUIRE_SEATBELT === '1') {
      throw new Error('required Seatbelt integration environment unavailable: ' + reason);
    }
    t.skip(reason);
    return false;
  };
  if (process.platform !== 'darwin' || !fs.existsSync(SANDBOX_EXEC_PATH)) {
    return skip('sandbox-exec is not available on this platform');
  }
  if (nestedSandboxExecApplicable === undefined) {
    const probeRoot = canonicalPath('/tmp/pi');
    const probePath = path.join(probeRoot, 'pi-desk-seatbelt-applicability-' + process.pid + '.sb');
    try {
      fs.mkdirSync(probeRoot, { recursive: true, mode: 0o700 });
      fs.writeFileSync(probePath, '(version 1)\n(allow default)\n', { mode: 0o600 });
    } catch (error) {
      // This test process is itself inside a session sandbox (the shared scratch
      // is not writable from a session): the OS gate cannot run here.
      nestedSandboxExecApplicable = false;
      nestedSandboxExecReason = 'the shared scratch root is not writable from this (sandboxed) test process: ' + (error?.code || error);
      return skip(nestedSandboxExecReason);
    }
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
  if (!nestedSandboxExecApplicable) return skip(nestedSandboxExecReason);
  return true;
}

test('permission settings: mode defaults to strict, off is honoured, runtimeWritableRoots is dropped', () => {
  const missing = normalizePermissionSettings({});
  assert.equal(missing.mode, SANDBOX_MODE_STRICT, 'a file with no mode is sandboxed (fail closed)');
  assert.deepEqual(missing.writableRoots, []);
  assert.deepEqual(missing.denyRead, []);
  assert.equal(defaultPermissionSettings().mode, SANDBOX_MODE_STRICT);

  const off = normalizePermissionSettings({ mode: SANDBOX_MODE_OFF });
  assert.equal(off.mode, SANDBOX_MODE_OFF, 'an explicit off is the operator per-session choice');

  const legacy = normalizePermissionSettings({
    mode: SANDBOX_MODE_STRICT,
    writableRoots: ['/shared/extra-write', '/shared/extra-write'],
    runtimeWritableRoots: ['~/.peekaboo'],
    approvedSessionRoots: ['/workspaces'],
    denyRead: ['~/.ssh'],
  });
  assert.deepEqual(legacy.writableRoots, ['/shared/extra-write']);
  assert.deepEqual(legacy.denyRead, ['~/.ssh']);
  assert.equal(Object.hasOwn(legacy, 'runtimeWritableRoots'), false, 'the runtime is unsandboxed: the field is gone');
  assert.equal(Object.hasOwn(legacy, 'approvedSessionRoots'), false, 'legacy approved roots never become write grants');
});

test('host profile directory is created with a canonical real path and private permissions', () => {
  const directory = createHostProfileDir();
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

test('the session Git hook directory carries a real pre-push hook', () => {
  const hookDir = createGitHookDir();
  try {
    const hook = path.join(hookDir, 'pre-push');
    assert.ok(fs.existsSync(hook), 'the launcher ships its pre-push hook beside the profile');
  } finally {
    fs.rmSync(hookDir, { recursive: true, force: true });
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

test('session base writes allow trust locks and only atomic temp siblings of approved files', () => {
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

test('host-only credential files are not session-writable', () => {
  assert.deepEqual(HOST_ONLY_AGENT_FILES, ['auth.json', 'mcp.json', 'mcp-auth.json']);
  for (const f of HOST_ONLY_AGENT_FILES) assert.ok(!AGENT_WRITE_FILES.includes(f), f + ' must not be in AGENT_WRITE_FILES');
  const patterns = agentAtomicTempWriteRegexes(path.join(TMP, '.pi', 'agent'));
  assert.ok(!patterns.some((rx) => rx.includes('auth.json') || rx.includes('mcp.json') || rx.includes('mcp-auth.json')), 'no atomic-temp write regex names a host-only file');
  const agent = path.join(TMP, '.pi', 'agent');
  const built = buildSessionBaseProfile({ agentDir: agent, home: TMP, profileDir: path.join(TMP, 'pd'), gitHookDir: path.join(TMP, 'gh'), env: {} });
  for (const f of HOST_ONLY_AGENT_FILES) assert.ok(!built.profile.includes('\n  (subpath "' + canonicalPath(path.join(agent, f)) + '")'), 'base profile grants no write to ' + f);
});
test('the base profile names the extension stores under the HOME it is given, never the HOME root', () => {
  // In-process extension code resolves its store through `~` (context-mode, peekaboo).
  // The base profile is built from the host HOME (Sentinel-approved Bash runs with
  // it); the launcher's scratch HOME, which a session executor gets, is the second
  // HOME and its stores are re-asserted by the session layer.
  const agent = path.join(TMP, 'store-agent');
  const home = path.join(TMP, 'store-home');
  fs.mkdirSync(agent, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const profileDir = createHostProfileDir();
  const gitHookDir = createGitHookDir();
  try {
    const built = buildSessionBaseProfile({ agentDir: agent, home, profileDir, gitHookDir, env: {} });
    assert.deepEqual(HOME_EXTENSION_STORES, ['.context-mode', '.peekaboo', path.join('Library', 'Application Support', 'Peekaboo')]);
    for (const store of homeExtensionStorePaths(home)) {
      assert.ok(built.profile.includes('(subpath "' + store + '")'), 'the base grants the named store ' + store);
    }
    assert.ok(built.profile.includes('(subpath "' + canonicalPath(path.join(os.tmpdir(), 'PeekabooOperationReceipts')) + '")'), 'peekaboo receipts under TMPDIR stay named');
    assert.ok(!built.profile.includes('(subpath "' + canonicalPath(home) + '")'), 'the HOME root is never a writable root');
    // The scratch HOME is derived from the scratch root, so the launcher and the
    // profile can never disagree about which HOME a session executor gets.
    assert.equal(sandboxScratchHome(), canonicalPath(path.join(sandboxScratchRoot(), SANDBOX_SCRATCH_HOME_NAME)));
    assert.ok(sandboxScratchHome().startsWith(canonicalPath(SANDBOX_TMP_ROOT)));
  } finally {
    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.rmSync(gitHookDir, { recursive: true, force: true });
  }
});

test('normalizePolicy rejects a workspace inside a sensitive read denial and caps root count', () => {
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

test('normalizePolicy keeps sensitive credential reads denied beside agent-state writes', () => {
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
  assert.ok(reads.includes('auth.json'), 'auth.json is a read denial inside the writable agent tree');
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

test('the session base profile grants no project-root writes and denies the profile dir itself', (t) => {
  if (!ensureSandboxExecApplicable(t)) return;
  const agent = path.join(TMP, 'base-agent');
  fs.mkdirSync(agent, { recursive: true });
  const home = path.join(TMP, 'base-home');
  fs.mkdirSync(home, { recursive: true });
  const profileDir = createHostProfileDir();
  const gitHookDir = createGitHookDir();
  try {
    const built = buildSessionBaseProfile({ agentDir: agent, home, profileDir, gitHookDir, env: {} });
    assert.ok(built.profile.includes('(version 1)'));
    assert.ok(built.profile.includes('(deny file-write*)'), 'the base is write-denied by default');
    assert.ok(!built.profile.includes('(subpath "' + canonicalPath(path.join(TMP, 'some-project')) + '")'), 'no project roots in the base');
    const profilePath = path.join(profileDir, 'session-base.sb');
    fs.writeFileSync(profilePath, built.profile, { mode: 0o400 });
    checkProfileSyntax(profilePath);
    assert.ok(built.profile.includes('(deny file-write* (subpath "' + canonicalPath(profileDir) + '"))'), 'a session never writes the host profile dir');
    assert.ok(built.profile.includes('(deny file-read* (subpath "' + canonicalPath(profileDir) + '"))'), 'a session never reads the host profile dir');
    assert.ok(built.profile.includes('(deny file-write* (subpath "' + canonicalPath(gitHookDir) + '"))'), 'a session never replaces the Git hooks');
  } finally {
    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.rmSync(gitHookDir, { recursive: true, force: true });
  }
});

test('sessionChildEnv keeps the allow-list and never carries the launcher token', () => {
  const env = sessionChildEnv({
    PATH: '/usr/bin',
    HOME: '/Users/test',
    TMPDIR: '/tmp/x',
    SHELL: '/bin/zsh',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'C',
    PI_RUNTIME_TOKEN: 'secret-token',
    PI_DESK_BROKER_FD: '5',
    PI_DESK_CHILD_LAUNCH_SOCKET: '/tmp/pi/child-launch.sock',
    PI_DESK_CHILD_LAUNCH_TOKEN: 'child-launch-token',
    ANTHROPIC_API_KEY: 'sk-secret',
  });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/Users/test');
  assert.equal(env.LC_ALL, 'C');
  assert.equal(env.PI_RUNTIME_TOKEN, undefined, 'no runtime token for session children');
  assert.equal(env.PI_DESK_BROKER_FD, undefined, 'no broker fd for session children');
  assert.equal(env.ANTHROPIC_API_KEY, undefined, 'provider credentials never ride in');
  assert.equal(env.PI_DESK_CHILD_LAUNCH_SOCKET, undefined, 'the socket is not passed to ordinary children');
  assert.equal(env.PI_DESK_CHILD_LAUNCH_TOKEN, undefined, 'the token never travels in the environment');

  const protocolEnv = sessionChildEnv({
    PATH: '/usr/bin',
    PI_DESK_CHILD_LAUNCH_SOCKET: '/tmp/pi/child-launch.sock',
    PI_DESK_CHILD_LAUNCH_TOKEN: 'child-launch-token',
  }, { includeChildLauncher: true });
  assert.equal(protocolEnv.PI_DESK_CHILD_LAUNCH_SOCKET, '/tmp/pi/child-launch.sock', 'the protocol client gets the socket');
  assert.equal(protocolEnv.PI_DESK_CHILD_LAUNCH_TOKEN, undefined, 'the token goes on a one-shot fd, never in env');
});

test('stripRuntimeCoordinates removes the app Pi runtime keys and keeps ordinary variables', () => {
  const stripped = stripRuntimeCoordinates({
    PATH: '/usr/bin',
    HOME: '/Users/test',
    PI_RUNTIME_TOKEN: 'secret',
    PI_RUNTIME_ENDPOINT_FILE: '/tmp/pi/sock/endpoint.json',
    PI_RUNTIME_CWD: '/work',
    PI_RUNTIME_PROJECT_ROOT: '/app',
    PI_RUNTIME_LOG: '/tmp/runtime.log',
    PI_DESK_CHILD_LAUNCH_SOCKET: '/tmp/pi/child-launch.sock',
    PI_DESK_GIT_COMMAND_SOCKET: '/tmp/pi/sessions/x/git.sock',
    PI_DESK_GIT_COMMAND_TOKEN: 'bearer',
    PI_DESK_SANDBOX: 'strict',
    MY_TOOL_VAR: 'keep',
  });
  assert.equal(stripped.PI_RUNTIME_TOKEN, undefined);
  assert.equal(stripped.PI_RUNTIME_ENDPOINT_FILE, undefined);
  assert.equal(stripped.PI_RUNTIME_CWD, undefined);
  assert.equal(stripped.PI_RUNTIME_PROJECT_ROOT, undefined);
  assert.equal(stripped.PI_RUNTIME_LOG, undefined);
  assert.equal(stripped.PI_DESK_CHILD_LAUNCH_SOCKET, undefined);
  assert.equal(stripped.PI_DESK_GIT_COMMAND_SOCKET, undefined);
  assert.equal(stripped.PI_DESK_GIT_COMMAND_TOKEN, undefined);
  assert.equal(stripped.PI_DESK_SANDBOX, undefined);
  assert.equal(stripped.PATH, '/usr/bin');
  assert.equal(stripped.MY_TOOL_VAR, 'keep', 'a runtime child keeps the ordinary environment');
});

test('a session task child routes through the launcher client only with a session capability', async (t) => {
  // The capability is NOT an identity. Since the trusted tool-boundary work landed,
  // the invoking session comes only from the AsyncLocalStorage scope
  // (lib/sandbox/session-spawn-context.ts); the capability is resolved from the
  // registered strict executor, and a caller-supplied capability is refused in every
  // mode. Launcher-client routing with a real executor (token on a private fd, the
  // session's Seatbelt profile applied) is proven by lib/sandbox/child-launcher.test.mjs
  // ("A host-owned bg_run spawn has no capability in its tool arguments"); this unit
  // pins the guard's rejections and the plain no-capability path.
  const scratch = path.join('/tmp/pi', 'pi-desk-sbx-child-' + process.pid);
  try {
    fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
  } catch (error) {
    const reason = 'the shared scratch root is not writable from this (sandboxed) test process: ' + (error?.code || error);
    if (process.env.PI_DESK_REQUIRE_SEATBELT === '1') {
      throw new Error('required Seatbelt integration environment unavailable: ' + reason);
    }
    t.skip(reason);
    return;
  }
  const registry = getSessionExecutorRegistry();
  const unrestricted = 'sbx-child-off-' + process.pid + '-' + Date.now().toString(36);
  registry.registerUnrestrictedSession(unrestricted);
  // Determinism: the Pi app's shell exports the launcher coordinates, which make
  // sessionSandboxActive() report this process as launcher-backed. This unit owns
  // its spawn path and uses no launcher: clear them for its own body.
  const savedSock = process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
  const savedTok = process.env.PI_DESK_CHILD_LAUNCH_TOKEN;
  delete process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
  delete process.env.PI_DESK_CHILD_LAUNCH_TOKEN;
  const env = { PATH: process.env.PATH, PI_RUNTIME_TOKEN: 'must-not-leak' };
  let plain;
  try {
    // A capability in the options with no trusted scope is refused outright:
    // it cannot select the invoking session, and it cannot buy an unrestricted child.
    await assert.rejects(
      () => sandboxTaskChildSpawn(process.execPath, ['-e', 'process.exit(0)'], {
        env, stdio: ['ignore', 'pipe', 'pipe'], sessionCapability: 'b'.repeat(64),
      }),
      /no trusted invoking session identity/,
      'a caller-supplied capability with no scope never buys a spawn',
    );
    // An unrestricted session must not carry a sandbox executor capability.
    await assert.rejects(
      () => withTrustedSessionSpawnScope(unrestricted, () => sandboxTaskChildSpawn(
        process.execPath, ['-e', 'process.exit(0)'], {
          env, stdio: ['ignore', 'pipe', 'pipe'], sessionCapability: 'a'.repeat(64),
        })),
      /unrestricted session cannot use a sandbox executor capability/,
      'the unrestricted policy refuses a capability',
    );
    // No capability, an unrestricted session: the runtime's plain host child.
    plain = await withTrustedSessionSpawnScope(unrestricted, () => sandboxTaskChildSpawn(
      process.execPath, ['-e', 'process.exit(7)'], {
        env, stdio: ['ignore', 'pipe', 'pipe'], detached: false,
      }));
    assert.equal(plain.spawnfile, process.execPath, 'the plain child is the command itself');
    assert.ok(plain.spawnargs.includes('-e'));
    assert.ok(!plain.spawnargs.some((arg) => typeof arg === 'string' && arg.includes('pi-desk child launcher')));
    const code = await new Promise((resolve) => plain.on('exit', resolve));
    assert.equal(code, 7, 'the plain child ran the command');
  } finally {
    try { plain?.kill(); } catch {}
    try { registry.releaseSession(unrestricted); } catch {}
    if (savedSock === undefined) delete process.env.PI_DESK_CHILD_LAUNCH_SOCKET; else process.env.PI_DESK_CHILD_LAUNCH_SOCKET = savedSock;
    if (savedTok === undefined) delete process.env.PI_DESK_CHILD_LAUNCH_TOKEN; else process.env.PI_DESK_CHILD_LAUNCH_TOKEN = savedTok;
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('Bash operations fail closed with no capability and run plainly with the local operations', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desk-sbx-shell-'));
  const operations = createSandboxedBashOperations('/bin/sh', async () => undefined);
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
    // Fail-closed half: a session context (the trusted launcher is reachable)
    // with no ready executor capability never runs the command unsandboxed.
    const savedSocket = process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
    const savedToken = process.env.PI_DESK_CHILD_LAUNCH_TOKEN;
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = scratch + '/launch.sock';
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = 'capability-gate-test-token';
    try {
      assert.equal(sessionSandboxActive(), true, 'the gate reads the launcher coordinates');
      await assert.rejects(
        operations.exec('echo should-not-run', scratch, { env: {}, timeout: 2, onData: () => {} }),
        /no executor capability is ready/,
        'a sandboxed session with no ready executor never runs the command unsandboxed',
      );
    } finally {
      if (savedSocket === undefined) delete process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
      else process.env.PI_DESK_CHILD_LAUNCH_SOCKET = savedSocket;
      if (savedToken === undefined) delete process.env.PI_DESK_CHILD_LAUNCH_TOKEN;
      else process.env.PI_DESK_CHILD_LAUNCH_TOKEN = savedToken;
    }
  }
  // Plain half: with no session sandbox active, the unsandboxed runtime's
  // generic Bash is a plain local host operation (the runtime is not sandboxed).
  const plain = createSandboxedBashOperations('/bin/sh', async () => undefined);
  let output = '';
  const result = await plain.exec('printf plain-bash-ok', scratch, {
    env: { PATH: process.env.PATH },
    timeout: 5,
    onData: (chunk) => { output += Buffer.from(chunk).toString('utf8'); },
  });
  assert.equal(result.exitCode, 0);
  assert.match(output, /plain-bash-ok/);
  fs.rmSync(scratch, { recursive: true, force: true });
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
    'an out-of-root override is ignored: the session layer allows only the /tmp/pi subtree',
  );
  assert.equal(sandboxScratchRoot({}), sandboxScratchRoot({ PI_DESK_SANDBOX_SCRATCH: '' }));
});

test('the per-session broker socket path fits the macOS unix socket limit', () => {
  // The trusted launcher binds each session's Git broker socket INSIDE the
  // session temp dir: /private/tmp/pi/sessions/<64-hex key>/<8-hex>.sock.
  // sockaddr_un sun_path is 104 bytes including the NUL, so the absolute path
  // must stay at 103. A name like "git-<16hex>.sock" is 115 and the listen
  // fails EINVAL - every executor launch dies. Shape mirrors bin/child-launcher.mjs.
  if (os.platform() !== 'darwin') return;
  const key = 'a'.repeat(64);
  const broker = path.join(SESSION_TEMP_ROOT, key, 'b'.repeat(8) + '.sock');
  assert.ok(broker.length <= 103, `session broker socket path is ${broker.length} bytes: ${broker}`);
  // A session id the registry can carry (UUID) in the scratch-root RPC socket name.
  const rpc = path.join(canonicalPath('/tmp/pi'), 'sock', 'sess-' + '0'.repeat(36) + '-' + 'c'.repeat(16) + '.sock');
  assert.ok(rpc.length <= 103, `executor RPC socket path is ${rpc.length} bytes: ${rpc}`);
});
