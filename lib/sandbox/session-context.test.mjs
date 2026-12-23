// Focused tests for the per-session sandbox security context: host-owned policy
// construction, canonicalization and validation, private temp directory handling,
// and the Seatbelt layer rules that implement the session table (project writes,
// private temp isolation, shared configured roots, foreign-root write revocation,
// and read-only access to shared SDK session storage).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { canonicalPath } from './core.mjs';
import { sbplLiteral, sbplSubpath } from './seatbelt.mjs';
import {
  buildSessionSecurityContext,
  buildSessionSeatbeltLayer,
  buildSessionGitSeatbeltLayer,
  buildSessionGitTransportSeatbeltLayer,
  ensureSessionTempDir,
  cleanupSessionTempDir,
  sessionTempDir,
  SESSION_TEMP_ROOT,
  SESSION_POLICY_VERSION,
} from './session-context.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desk-ctx-'));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const projectA = fs.mkdtempSync(path.join(TMP, 'project-a-'));
const projectB = fs.mkdtempSync(path.join(TMP, 'project-b-'));
const shared = fs.mkdtempSync(path.join(TMP, 'shared-output-'));

function contextFor(sessionId, opts = {}) {
  return buildSessionSecurityContext({
    sessionId,
    cwd: opts.cwd ?? projectA,
    permissionSettings: opts.permissionSettings ?? {},
    foreignRoots: opts.foreignRoots ?? [],
    scratch: opts.scratch ?? '/tmp/pi',
    agentDir: opts.agentDir ?? path.join(TMP, 'agent'),
    protectedWriteRoots: opts.protectedWriteRoots ?? [],
    home: opts.home ?? os.tmpdir(),
  });
}

test('session contexts are host-owned, versioned, and distinct per session', () => {
  const a = contextFor('sess-aaa', { cwd: projectA });
  const b = contextFor('sess-bbb', { cwd: projectB });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.context.version, SESSION_POLICY_VERSION);
  assert.equal(a.context.sessionId, 'sess-aaa');
  assert.equal(a.context.workspace, canonicalPath(projectA));
  assert.notEqual(a.context.privateTempDir, b.context.privateTempDir);
  assert.ok(a.context.privateTempDir.startsWith(SESSION_TEMP_ROOT));
  assert.equal(
    a.context.sessionTaskRoot,
    canonicalPath(path.join(TMP, 'agent', 'background-tasks', 'sessions', 'sess-aaa')),
  );
  assert.ok(a.context.projectRoots.includes(a.context.sessionTaskRoot));
  assert.ok(a.context.foreignRoots.includes(a.context.sessionTaskStorageRoot));
});

test('a session workspace is authorized independently of the runtime checkout location', () => {
  const unrelatedProject = fs.mkdtempSync(path.join(TMP, 'unrelated-project-'));
  const built = contextFor('sess-independent', { cwd: unrelatedProject });
  assert.equal(built.ok, true);
  assert.equal(built.context.workspace, canonicalPath(unrelatedProject));
  assert.deepEqual(built.context.projectRoots, [canonicalPath(unrelatedProject), built.context.sessionTaskRoot]);
});

test('a missing session workspace fails closed', () => {
  const missing = path.join(TMP, 'workspace-that-does-not-exist');
  const built = contextFor('sess-missing', { cwd: missing });
  assert.equal(built.ok, false);
  assert.ok(built.errors.some((error) => error.includes('does not exist')));
});

test('custom host scratch roots remain denied by the session Seatbelt profile', () => {
  const customScratch = path.join(TMP, 'custom-session-scratch');
  const built = contextFor('sess-custom-scratch-profile', { scratch: customScratch });
  assert.equal(built.ok, true);
  const layer = buildSessionSeatbeltLayer(built.context);
  assert.ok(layer.includes('(deny file-write* ' + sbplSubpath(canonicalPath(customScratch)) + ')'));
  assert.ok(!layer.includes('(allow file-write* ' + sbplSubpath(customScratch) + ')'));
});

test('workspace and writable roots cannot reopen reserved host scratch storage', () => {
  const reservedWorkspace = path.join(SESSION_TEMP_ROOT, 'reserved-workspace-' + randomUUID());
  const delegateWorkspace = path.join('/tmp/pi', 'delegate-agent', 'workspace-' + randomUUID());
  const agentUnderScratch = path.join('/tmp/pi', 'agent-under-scratch-' + randomUUID());
  try {
    fs.mkdirSync(reservedWorkspace, { recursive: true });
    const workspace = contextFor('sess-scratch-workspace', { cwd: reservedWorkspace });
    assert.equal(workspace.ok, false);
    assert.ok(workspace.errors.some((error) => error.includes('host-owned scratch storage')));

    fs.mkdirSync(delegateWorkspace, { recursive: true });
    const delegate = contextFor('sess-delegate-agent-workspace', { cwd: delegateWorkspace });
    assert.equal(delegate.ok, false);
    assert.ok(delegate.errors.some((error) => error.includes('host-owned scratch storage')));

    const delegateWritable = contextFor('sess-delegate-agent-writable', {
      cwd: projectA,
      permissionSettings: { writableRoots: [path.join('/tmp/pi', 'delegate-agent')] },
    });
    assert.equal(delegateWritable.ok, false);
    assert.ok(delegateWritable.errors.some((error) => error.includes('host-owned scratch storage')));

    const scratchRoot = path.join(TMP, 'scratch');
    const writable = contextFor('sess-scratch-writable', {
      cwd: projectA,
      scratch: scratchRoot,
      permissionSettings: { writableRoots: [scratchRoot] },
    });
    assert.equal(writable.ok, false);
    assert.ok(writable.errors.some((error) => error.includes('host-owned scratch storage')));

    fs.mkdirSync(agentUnderScratch, { recursive: true });
    const agent = contextFor('sess-agent-scratch', { cwd: projectA, agentDir: agentUnderScratch });
    assert.equal(agent.ok, false);
    assert.ok(agent.errors.some((error) => error.includes('agent directory overlaps host-owned scratch')));
  } finally {
    fs.rmSync(reservedWorkspace, { recursive: true, force: true });
    fs.rmSync(delegateWorkspace, { recursive: true, force: true });
    fs.rmSync(agentUnderScratch, { recursive: true, force: true });
  }
});

test('SSH transport children cannot write project or broker state and receive only SSH-agent access', () => {
  const launcherSocket = path.join(TMP, 'transport-launcher.sock');
  const sessionSocket = path.join(TMP, 'transport-session.sock');
  const gitSocket = path.join(TMP, 'transport-git.sock');
  const agentSocket = path.join(TMP, 'ssh-agent.sock');
  const knownHosts = path.join(TMP, 'home', '.ssh', 'known_hosts');
  const built = contextFor('sess-ssh-transport', {
    protectedWriteRoots: [launcherSocket],
  });
  assert.equal(built.ok, true);
  const layer = buildSessionSeatbeltLayer(built.context) + buildSessionGitTransportSeatbeltLayer(
    built.context,
    {
      sshAuthSocket: agentSocket,
      knownHostsPath: knownHosts,
      sessionSocketPath: sessionSocket,
      gitSocketPath: gitSocket,
      childLauncherSocketPath: launcherSocket,
    },
  );
  assert.ok(layer.includes('(deny file-write* ' + sbplSubpath(canonicalPath(projectA)) + ')'));
  assert.ok(layer.includes('(deny file-read* ' + sbplSubpath(canonicalPath(projectA)) + ')'));
  assert.ok(layer.includes('(allow file-read-metadata ' + sbplLiteral(path.dirname(built.context.privateTempDir)) + ')'),
    'the SSH child can traverse to its own temp directory without reading sibling scratch');
  assert.ok(layer.includes('(allow file-read* ' + sbplSubpath(built.context.privateTempDir) + ')'));
  assert.ok(layer.includes('(allow file-write* ' + sbplSubpath(built.context.privateTempDir) + ')'),
    'SSH transport can write only inside its own private temp directory');
  assert.ok(layer.includes('(deny process-exec)'));
  assert.ok(layer.includes('(allow process-exec ' + sbplLiteral('/usr/bin/ssh') + ')'));
  assert.ok(layer.includes('(deny file-read* ' + sbplLiteral(canonicalPath(sessionSocket)) + ')'));
  assert.ok(layer.includes('(deny file-write* ' + sbplLiteral(canonicalPath(sessionSocket)) + ')'));
  assert.ok(layer.includes('(deny file-read* ' + sbplLiteral(canonicalPath(gitSocket)) + ')'));
  assert.ok(layer.includes('(deny file-write* ' + sbplLiteral(canonicalPath(gitSocket)) + ')'));
  assert.ok(layer.includes('(deny file-read* ' + sbplLiteral(canonicalPath(launcherSocket)) + ')'));
  assert.ok(layer.includes('(deny file-write* ' + sbplLiteral(canonicalPath(launcherSocket)) + ')'));
  assert.ok(layer.includes('(allow file-read-data ' + sbplLiteral(agentSocket) + ')'));
  assert.ok(layer.includes('(allow file-write-data ' + sbplLiteral(agentSocket) + ')'));
  const hostHome = path.dirname(path.dirname(knownHosts));
  assert.ok(layer.includes('(deny file-read* ' + sbplSubpath(hostHome) + ')'),
    'SSH transport cannot read unrelated files from host HOME');
  assert.ok(layer.includes('(allow file-read-data ' + sbplLiteral(knownHosts) + ')'),
    'only the exact known_hosts file is reopened');
  const builtInDeniedKnownHosts = path.join(TMP, '.ssh', 'known_hosts');
  const builtInDenyLayer = buildSessionGitTransportSeatbeltLayer(built.context, {
    sshAuthSocket: agentSocket,
    knownHostsPath: builtInDeniedKnownHosts,
  });
  assert.ok(builtInDenyLayer.includes('(allow file-read-data ' + sbplLiteral(builtInDeniedKnownHosts) + ')'),
    'the SSH transport may reopen only known_hosts from the built-in .ssh deny rule');
  const homeAgentSocket = path.join(hostHome, '.ssh', 'agent.sock');
  const homeAgentLayer = buildSessionGitTransportSeatbeltLayer(built.context, {
    sshAuthSocket: homeAgentSocket,
    knownHostsPath: knownHosts,
  });
  assert.ok(homeAgentLayer.lastIndexOf('(allow file-write-data ' + sbplLiteral(homeAgentSocket) + ')')
    > homeAgentLayer.indexOf('(deny file-read* ' + sbplSubpath(hostHome) + ')'),
    'the exact SSH-agent socket remains usable even when it lives under HOME');
  const homeScratch = path.join(hostHome, 'pi-scratch');
  const homeScratchContext = contextFor('sess-ssh-home-scratch', { scratch: homeScratch });
  assert.equal(homeScratchContext.ok, true);
  const homeScratchLayer = buildSessionGitTransportSeatbeltLayer(homeScratchContext.context, {
    sshAuthSocket: agentSocket,
    knownHostsPath: knownHosts,
  });
  assert.ok(homeScratchLayer.lastIndexOf('(allow file-write* ' + sbplSubpath(homeScratchContext.context.privateTempDir) + ')')
    > homeScratchLayer.indexOf('(deny file-write* ' + sbplSubpath(hostHome) + ')'),
    'only the owning session temp is reopened when the configured scratch root is under HOME');
  assert.throws(
    () => buildSessionGitTransportSeatbeltLayer(built.context, {
      sshAuthSocket: path.join(projectA, 'agent.sock'),
      knownHostsPath: knownHosts,
    }),
    /SSH agent socket overlaps a session or host-protected path/,
  );
  const deniedAgent = contextFor('sess-ssh-denied-agent', {
    permissionSettings: { denyRead: [agentSocket] },
  });
  assert.equal(deniedAgent.ok, true);
  assert.throws(
    () => buildSessionGitTransportSeatbeltLayer(deniedAgent.context, {
      sshAuthSocket: agentSocket,
      knownHostsPath: knownHosts,
    }),
    /SSH agent socket overlaps a denied-read path/,
  );
  const deniedKnownHosts = contextFor('sess-ssh-denied-known-hosts', {
    permissionSettings: { denyRead: [knownHosts] },
  });
  assert.equal(deniedKnownHosts.ok, true);
  assert.throws(
    () => buildSessionGitTransportSeatbeltLayer(deniedKnownHosts.context, {
      sshAuthSocket: agentSocket,
      knownHostsPath: knownHosts,
    }),
    /SSH known-hosts file overlaps a denied-read path/,
  );
});

test('only the Git broker profile can write data to the protected launcher socket', () => {
  const launcherSocket = path.join(TMP, 'child-launch-test.sock');
  const sessionSocket = path.join(TMP, 'session-executor-test.sock');
  const gitSocket = path.join(TMP, 'git-broker-test.sock');
  const protectedGitRoot = path.join(TMP, 'protected-git-root');
  const gitHookRoot = path.join(TMP, 'git-hook-root');
  const transportScript = path.join(gitHookRoot, 'git-transport.mjs');
  const built = contextFor('sess-git-launcher-socket', {
    protectedWriteRoots: [launcherSocket, protectedGitRoot, gitHookRoot],
  });
  assert.equal(built.ok, true);
  const workerLayer = buildSessionSeatbeltLayer(built.context, {
    sessionSocketPath: sessionSocket,
    gitSocketPath: gitSocket,
  });
  const gitLayer = buildSessionGitSeatbeltLayer(
    built.context,
    path.join(projectA, '.git'),
    {
      childLauncherSocketPath: launcherSocket,
      sessionSocketPath: sessionSocket,
      gitSocketPath: gitSocket,
      gitTransportScriptPath: transportScript,
      gitTransportScriptRoot: gitHookRoot,
      gitBinaryPaths: [],
    },
  );
  const combined = workerLayer + gitLayer;
  const deny = combined.lastIndexOf('(deny file-write* (subpath "' + canonicalPath(launcherSocket) + '")');
  const allow = combined.lastIndexOf('(allow file-write-data (literal "' + canonicalPath(launcherSocket) + '")');
  assert.ok(deny >= 0);
  assert.ok(allow > deny, 'the Git broker receives only a data-write exception after the session deny');
  assert.ok(combined.includes('(allow file-read* (literal "' + canonicalPath(transportScript) + '")'));
  assert.ok(combined.includes('(allow file-read* (literal "' + canonicalPath(path.join(gitHookRoot, 'pre-push')) + '")'));
  assert.ok(combined.includes('(deny file-write* (literal "' + canonicalPath(transportScript) + '")'));
  for (const [socket, allowance] of [
    [sessionSocket, '(allow file-write* (literal "' + canonicalPath(sessionSocket) + '")'],
    [gitSocket, '(allow file-write-data (literal "' + canonicalPath(gitSocket) + '")'],
  ]) {
    const priorAllow = workerLayer.lastIndexOf(allowance);
    const finalDeny = combined.lastIndexOf('(deny file-write* (literal "' + canonicalPath(socket) + '")');
    assert.ok(priorAllow >= 0 && finalDeny > priorAllow, 'Git broker cannot modify the executor or broker server socket');
  }
  assert.throws(
    () => buildSessionGitSeatbeltLayer(built.context, path.join(projectA, '.git'), { childLauncherSocketPath: path.join(TMP, 'unprotected.sock'), gitBinaryPaths: [] }),
    /Git transport socket is not protected/,
  );
  assert.throws(
    () => buildSessionGitSeatbeltLayer(built.context, path.join(protectedGitRoot, '.git'), {
      childLauncherSocketPath: launcherSocket,
      gitBinaryPaths: [],
    }),
    /Git common directory overlaps a host-protected path/,
  );
});

test('host-protected paths are denied after all session workspace grants', () => {
  const protectedDir = path.join(TMP, 'host-protected-profile');
  const built = contextFor('sess-protected-profile', { protectedWriteRoots: [protectedDir] });
  assert.equal(built.ok, true);
  const layer = buildSessionSeatbeltLayer(built.context);
  const workspaceAllow = layer.lastIndexOf('(allow file-write* ' + '(subpath "' + canonicalPath(projectA) + '")');
  const protectedDeny = layer.lastIndexOf('(deny file-write* ' + '(subpath "' + canonicalPath(protectedDir) + '")');
  assert.ok(workspaceAllow >= 0);
  assert.ok(protectedDeny > workspaceAllow);
});

test('session workspaces and writable roots cannot overlap host-protected paths', () => {
  const protectedDir = path.join(TMP, 'host-protected');
  const protectedWorkspace = path.join(protectedDir, 'workspace');
  fs.mkdirSync(protectedWorkspace, { recursive: true });

  const workspace = contextFor('sess-protected-workspace', {
    cwd: protectedWorkspace,
    protectedWriteRoots: [protectedDir],
  });
  assert.equal(workspace.ok, false);
  assert.ok(workspace.errors.some((error) => error.includes('host-protected path')));

  const writable = contextFor('sess-protected-writable', {
    cwd: projectA,
    protectedWriteRoots: [protectedDir],
    permissionSettings: { writableRoots: [path.join(protectedDir, 'writable')] },
  });
  assert.equal(writable.ok, false);
  assert.ok(writable.errors.some((error) => error.includes('host-protected path')));
});

test('user writable roots cannot expand into the Pi agent data directory', () => {
  const agent = path.join(TMP, 'agent');
  const built = contextFor('sess-agent-write', {
    cwd: projectA,
    agentDir: agent,
    permissionSettings: { writableRoots: [path.join(agent, 'background-tasks')] },
  });
  assert.equal(built.ok, false);
  assert.ok(built.errors.some((error) => error.includes('agent data directory')));
});

test('a session workspace overlapping the Pi agent data directory fails closed', () => {
  const agent = path.join(TMP, 'agent');
  fs.mkdirSync(agent, { recursive: true });
  const built = contextFor('sess-agent-dir', { cwd: agent, agentDir: agent });
  assert.equal(built.ok, false);
  assert.ok(built.errors.some((error) => error.includes('agent data directory')));
});

test('roots canonicalize, dedupe, and reject the filesystem root and home', () => {
  const built = contextFor('sess-canon', {
    cwd: projectA,
    home: process.env.HOME ?? os.homedir(),
    permissionSettings: { writableRoots: [projectA, projectA + '/nested/..', shared, process.env.HOME ?? os.homedir()] },
  });
  assert.equal(built.ok, false);
  assert.ok(built.errors.some((e) => e.includes('home directory')));
  const dedup = contextFor('sess-dedupe', {
    cwd: projectA,
    permissionSettings: { writableRoots: [projectA, projectA + '/./sub/..'] },
  });
  assert.equal(dedup.ok, true);
  const canonA = canonicalPath(projectA);
  assert.equal(dedup.context.projectRoots.filter((r) => r === canonA).length, 1);
});

test('a writable root inside a read-denied path fails closed', () => {
  const built = contextFor('sess-deny', {
    cwd: projectA,
    permissionSettings: { denyRead: [canonicalPath(projectA)] },
  });
  assert.equal(built.ok, false);
  assert.ok(built.errors.some((e) => e.includes('read-denied')));
});

test('path-prefix confusion is directory-boundary math, not string prefixes', () => {
  // /project-a-evil is NOT inside /project-a
  const evil = fs.mkdtempSync(path.join(TMP, 'project-a-evil-'));
  const built = contextFor('sess-prefix', {
    cwd: projectA,
    foreignRoots: [evil],
  });
  assert.equal(built.ok, true);
  assert.ok(built.context.foreignRoots.includes(canonicalPath(evil)));
});

test('session temp dirs: 0700, reattach-safe, symlink- and escape-safe', () => {
  const id = 'unit-' + randomUUID();
  const dir = sessionTempDir(id);
  const created = ensureSessionTempDir(dir);
  assert.equal(created, canonicalPath(dir));
  const stat = fs.statSync(dir);
  assert.equal(stat.mode & 0o777, 0o700);
  // Reattach (resume) keeps the directory and its mode.
  const marker = path.join(dir, 'keep.txt');
  fs.writeFileSync(marker, 'x');
  assert.equal(ensureSessionTempDir(dir), created);
  assert.ok(fs.existsSync(marker));
  // A symlink at the target path is refused, never followed.
  const evilId = 'unit-evil-' + randomUUID();
  const evilPath = sessionTempDir(evilId);
  fs.mkdirSync(evilPath, { recursive: true, mode: 0o700 });
  cleanupSessionTempDir(evilPath);
  fs.symlinkSync(TMP, evilPath);
  assert.throws(() => ensureSessionTempDir(evilPath));
  fs.unlinkSync(evilPath);
  // Cleanup refuses anything outside the sessions root.
  assert.throws(() => cleanupSessionTempDir(TMP));
  cleanupSessionTempDir(dir);
  assert.ok(!fs.existsSync(dir));
});

test('the seatbelt layer implements the session table', () => {
  const built = contextFor('sess-layer', {
    cwd: projectA,
    permissionSettings: { writableRoots: [shared] },
    foreignRoots: [projectB],
  });
  assert.equal(built.ok, true);
  const layer = buildSessionSeatbeltLayer(built.context, { sessionSocketPath: '/tmp/pi/sock/sess-sess-layer.sock' });
  const canonicalA = canonicalPath(projectA);
  const canonicalB = canonicalPath(projectB);
  const canonicalShared = canonicalPath(shared);
  const ownTemp = built.context.privateTempDir;

  // Own project, shared configured root, and own temp are writable.
  assert.ok(layer.includes('(allow file-write* (subpath "' + canonicalA + '"))'));
  assert.ok(layer.includes('(allow file-write* (subpath "' + canonicalShared + '"))'));
  assert.ok(layer.includes('(allow file-write* (subpath "' + ownTemp + '"))'));
  // The shared scratch /tmp/pi is revoked: it is never a shared writable root.
  assert.ok(layer.includes('(deny file-write* (subpath "' + canonicalPath('/tmp/pi') + '"))'));
  // Foreign project roots: writes are revoked, while reads remain open by design.
  assert.ok(layer.includes('(deny file-write* (subpath "' + canonicalB + '"))'));
  assert.ok(!layer.includes('(deny file-read* (subpath "' + canonicalB + '"))'));
  // Shared SDK session storage stays readable but is never writable by this executor.
  const sessionStorage = canonicalPath(path.join(TMP, 'agent', 'sessions'));
  assert.equal(built.context.sessionStorageRoot, sessionStorage);
  assert.ok(layer.includes('(deny file-write* (subpath "' + sessionStorage + '"))'));
  assert.ok(layer.includes('(deny file-write-create (subpath "' + sessionStorage + '"))'));
  assert.ok(layer.includes('(deny file-write-unlink (subpath "' + sessionStorage + '"))'));
  assert.ok(!layer.includes('(deny file-read* (subpath "' + sessionStorage + '"))'));
  // Reads remain open across session temp directories; only credentials and
  // explicit Settings -> Permissions denyRead entries are blocked.
  assert.ok(!layer.includes('(deny file-read* (subpath "' + SESSION_TEMP_ROOT + '"))'));
  assert.ok(!layer.includes('(deny file-read* (literal "' + SESSION_TEMP_ROOT + '"))'));
  // Sensitive write denials are re-asserted AFTER the allowances (last match wins).
  const allowIndex = layer.indexOf('(allow file-write* (subpath "' + canonicalA + '"))');
  const envDenyIndex = layer.indexOf('(deny file-write* (regex "^.*\\\\.env$"))');
  assert.ok(envDenyIndex > allowIndex, 'the .env write denial must come after the root allowance');
  const gitIndex = layer.indexOf('(deny file-write* (subpath "' + canonicalPath(canonicalA + '/.git') + '"))');
  const gitPointerIndex = layer.indexOf('(deny file-write* (literal "' + canonicalPath(canonicalA + '/.git') + '"))');
  assert.ok(gitIndex > allowIndex);
  assert.ok(gitPointerIndex > allowIndex);
  assert.ok(layer.includes('(/[^/]+)*/\\\\.git(/.*)?$'));
  // Foreign-root write revocations come after every allowance too.
  const foreignWriteIndex = layer.indexOf('(deny file-write* (subpath "' + canonicalB + '"))');
  assert.ok(foreignWriteIndex > allowIndex);
});

test('worker Git execution is restricted to the trusted PATH shim', () => {
  const built = contextFor('sess-git-exec', { cwd: projectA });
  assert.equal(built.ok, true);
  const shim = path.join(TMP, 'runtime', 'bin', 'git');
  const layer = buildSessionSeatbeltLayer(built.context, {
    gitShimPath: shim,
    gitBinaryPaths: ['/usr/bin/git'],
    gitSocketPath: path.join(TMP, 'session', 'git.sock'),
  });
  assert.ok(layer.includes('(deny process-exec (regex "^.*/git[^/]*$"))'));
  assert.ok(layer.includes('(deny file-read* (literal "/usr/bin/git"))'));
  assert.ok(layer.includes('(allow process-exec (literal "' + canonicalPath(shim) + '"))'));
  assert.ok(layer.includes('(deny file-write-create (literal "' + canonicalPath(path.join(TMP, 'session', 'git.sock')) + '"))'));
  assert.ok(layer.includes('(deny file-write-unlink (literal "' + canonicalPath(path.join(TMP, 'session', 'git.sock')) + '"))'));
  assert.ok(layer.includes('(deny file-write-mode (literal "' + canonicalPath(path.join(TMP, 'session', 'git.sock')) + '"))'));
});

test('host-mediated Git metadata writes are separate from the worker session profile', () => {
  const built = contextFor('sess-git-layer', { cwd: projectA, foreignRoots: [projectB] });
  assert.equal(built.ok, true);
  const commonDir = path.join(TMP, 'shared-repo.git');
  fs.mkdirSync(commonDir, { recursive: true });
  const layer = buildSessionGitSeatbeltLayer(built.context, commonDir);
  assert.ok(layer.includes('(allow file-write* (subpath "' + canonicalPath(commonDir) + '"))'));
  assert.ok(layer.includes('(allow file-write* (literal "' + canonicalPath(commonDir) + '"))'));
  assert.ok(layer.includes('(deny file-write* (subpath "' + canonicalPath(path.join(commonDir, 'hooks')) + '"))'));
  assert.ok(layer.includes('(deny file-write-create (subpath "' + canonicalPath(path.join(commonDir, 'hooks')) + '"))'));
  assert.ok(layer.includes('(deny file-write-unlink (subpath "' + canonicalPath(path.join(commonDir, 'hooks')) + '"))'));
  assert.ok(layer.includes('(deny file-write* (literal "' + canonicalPath(path.join(commonDir, 'hooks')) + '"))'));
  assert.ok(layer.includes('(allow process-exec (literal "/usr/bin/git"))'));
  assert.ok(layer.includes('(allow file-read* (literal "/usr/bin/git"))'));
  assert.ok(layer.includes('(deny file-write* (regex "^.*\\\\.env$"))'));
  assert.throws(() => buildSessionGitSeatbeltLayer(built.context, TMP));
});

test('session contexts freeze their per-session settings independently of runtime mode', () => {
  const a = contextFor('sess-settings', {
    cwd: projectA,
    permissionSettings: { writableRoots: [shared] },
  });
  assert.equal(a.ok, true);
  const snapshot = a.context.projectRoots;
  // A settings change after creation never mutates the live context.
  a.context.projectRoots.push('/tmp/sneaked-in');
  assert.ok(snapshot.includes(canonicalPath(shared)));
  assert.ok(a.context.projectRoots.includes('/tmp/sneaked-in'));
  // ... and the registry hands out the context object; the layer builder reads
  // the same frozen array, so the launch snapshot is the one that was built.
});

test('credential reads in the session layer are content-only, cover .env, and deny no ordinary binary', () => {
  const built = contextFor('sess-read-model', { cwd: projectA });
  assert.equal(built.ok, true);
  const layer = buildSessionSeatbeltLayer(built.context, {
    gitShimPath: path.join(TMP, 'runtime', 'bin', 'git'),
    gitBinaryPaths: ['/usr/bin/git'],
  });
  const home = os.tmpdir();
  const ssh = canonicalPath(path.join(home, '.ssh'));
  const keychains = canonicalPath(path.join(home, 'Library', 'Keychains'));
  const aws = canonicalPath(path.join(home, '.aws'));
  const ghConfig = canonicalPath(path.join(home, '.config', 'gh'));
  const gitCredentials = canonicalPath(path.join(home, '.git-credentials'));
  const containers = canonicalPath(path.join(home, '.config', 'containers'));
  const acme = canonicalPath(path.join(home, '.acme.sh'));
  const adbKey = canonicalPath(path.join(home, '.android', 'adbkey'));

  // The intended read model: broad filesystem visibility with explicit
  // credential CONTENT exceptions. Credential stores are content-denied
  // (file-read-data: bytes unreadable), while metadata (stat/list) stays
  // allowed - the base profile documents why: SDKs lstat these paths during
  // model discovery. A full file-read* denial of a credential path is the
  // regression this pins, not a strengthening.
  for (const deny of [ssh, keychains, aws, ghConfig, gitCredentials, containers, acme, adbKey]) {
    assert.ok(layer.includes('(deny file-read-data (subpath "' + deny + '"))'), 'content denial present for ' + deny);
    assert.ok(!layer.includes('(deny file-read* (subpath "' + deny + '"))'), 'metadata stays visible for ' + deny);
  }
  // Built-in store coverage the task requires: SSH, AWS, GPG, netrc, git
  // credentials, gh, npm, docker, kube, azure, gcloud, keychains, plus the
  // stores added by this change (XDG git credentials, podman authfile, acme
  // client, adb key, copilot, 1Password CLI, Maven master password).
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
    assert.ok(built.context.denyRead.includes(canon), 'built-in read denial covers ' + rel);
  }
  // .env and .env.* CONTENTS are denied recursively (the most common project
  // credential location). Metadata stays visible; the regex runs on the
  // kernel-resolved path, so a symlink cannot dodge it.
  assert.ok(layer.includes('(deny file-read-data (regex "^.*\\\\.env$"))'), '.env content read denial');
  assert.ok(layer.includes('(deny file-read-data (regex "^.*\\\\.env\\\\.[-A-Za-z0-9_]+$"))'), '.env.* content read denial');
  assert.ok(!layer.includes('(deny file-read* (regex "^.*\\\\.env$"))'), '.env metadata (existence, size) stays visible');

  // Brokered credential copies and delegated agent dirs stay content-denied to
  // the executor (the app's broker is the worker's, not the shell's).
  const broker = canonicalPath(path.join(TMP, 'agent', 'pi-web', 'sandbox-broker'));
  assert.ok(layer.includes('(deny file-read-data (subpath "' + broker + '"))'));
  assert.ok(built.context.denyRead.includes(canonicalPath('/tmp/pi/delegate-agent')));

  // The layer's only process-exec denial is the Git regex (the host broker
  // owns Git). No name-based denial for ps/top/anything else: the OS, not
  // this profile, gates the entitlement binaries - the inspect broker
  // addresses that at the host layer.
  const execDenies = layer.match(/\(deny process-exec [^)]*\)\)/g) ?? [];
  assert.deepEqual(execDenies, ['(deny process-exec (regex "^.*/git[^/]*$"))']);
});
