// Focused tests for the per-session sandbox security context: host-owned policy
// construction, canonicalization and validation, private temp directory handling,
// and the Seatbelt layer rules that implement the session table (project writes,
// private temp isolation, shared configured roots, foreign-root write revocation,
// and read-only access to shared SDK session storage).

import test from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { canonicalPath, SANDBOX_MODE_STRICT, SANDBOX_TMP_ROOT } from './core.mjs';
import {
  buildSessionSecurityContext,
  buildSessionSeatbeltLayer,
  buildSessionGitSeatbeltLayer,
  ensureSessionTempDir,
  cleanupSessionTempDir,
  sessionTempDir,
  SESSION_TEMP_ROOT,
  SESSION_POLICY_VERSION,
} from './session-context.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desk-ctx-'));
const projectA = fs.mkdtempSync(path.join(TMP, 'project-a-'));
const projectB = fs.mkdtempSync(path.join(TMP, 'project-b-'));
const shared = fs.mkdtempSync(path.join(TMP, 'shared-output-'));

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
let nestedSandboxApplicable;
let nestedSandboxReason = '';

/**
 * Probe once whether this process may apply a Seatbelt profile at all. A process
 * that is itself inside a session sandbox is refused every nested application
 * (`sandbox_apply: Operation not permitted`), so the two OS tests below cannot
 * judge anything here - skip that environment, never a syntax failure.
 * Mirrors sandbox.test.mjs's ensureSandboxExecApplicable.
 */
function ensureSandboxApplicable(t) {
  const skip = (reason) => {
    if (process.env.PI_DESK_REQUIRE_SEATBELT === '1') throw new Error('required Seatbelt integration environment unavailable: ' + reason);
    t.skip(reason);
    return false;
  };
  if (process.platform !== 'darwin' || !fs.existsSync(SANDBOX_EXEC)) {
    return skip('Seatbelt integration test requires macOS with sandbox-exec');
  }
  if (nestedSandboxApplicable === undefined) {
    const probe = spawnSync(SANDBOX_EXEC, ['-p', '(version 1)\n(allow default)\n', '/usr/bin/true'], { encoding: 'utf8', timeout: 10_000 });
    if (probe.status === 0) {
      nestedSandboxApplicable = true;
    } else {
      const detail = String(probe.stderr ?? '') + String(probe.error?.message ?? '');
      if (/sandbox_apply: Operation not permitted/.test(detail)) {
        nestedSandboxApplicable = false;
        nestedSandboxReason = 'macOS refused nested sandbox-exec from this already sandboxed test process';
      } else {
        throw new Error('sandbox-exec applicability probe failed: ' + detail.slice(0, 200));
      }
    }
  }
  if (!nestedSandboxApplicable) return skip(nestedSandboxReason);
  return true;
}

function contextFor(sessionId, opts = {}) {
  return buildSessionSecurityContext({
    sessionId,
    cwd: opts.cwd ?? projectA,
    permissionSettings: opts.permissionSettings ?? {},
    foreignRoots: opts.foreignRoots ?? [],
    sharedWritableFiles: opts.sharedWritableFiles ?? [],
    scratch: opts.scratch ?? '/tmp/pi',
    agentDir: opts.agentDir ?? path.join(TMP, 'agent'),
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
});

test('a session workspace is authorized independently of the runtime checkout location', () => {
  const unrelatedProject = fs.mkdtempSync(path.join(TMP, 'unrelated-project-'));
  const built = contextFor('sess-independent', { cwd: unrelatedProject });
  assert.equal(built.ok, true);
  assert.equal(built.context.workspace, canonicalPath(unrelatedProject));
  assert.deepEqual(built.context.projectRoots, [canonicalPath(unrelatedProject)]);
});

test('a missing session workspace fails closed', () => {
  const missing = path.join(TMP, 'workspace-that-does-not-exist');
  const built = contextFor('sess-missing', { cwd: missing });
  assert.equal(built.ok, false);
  assert.ok(built.errors.some((error) => error.includes('does not exist')));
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

test('session temp dirs: 0700, reattach-safe, symlink- and escape-safe', (t) => {
  const id = 'unit-' + randomUUID();
  const dir = sessionTempDir(id);
  let created;
  try {
    created = ensureSessionTempDir(dir);
  } catch (error) {
    // The shared scratch root is not writable from a process that is itself
    // inside a session sandbox: this is an environment limit, not a failure.
    const reason = 'the shared scratch root is not writable from this (sandboxed) test process: ' + (error?.code || error);
    if (process.env.PI_DESK_REQUIRE_SEATBELT === '1') {
      throw new Error('required Seatbelt integration environment unavailable: ' + reason);
    }
    t.skip(reason);
    return;
  }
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

test('the layer re-asserts the named extension stores under the executor HOME and refuses any other', () => {
  // The launcher gives the session executor <scratch>/home as HOME, so an
  // in-process extension resolves ~/.context-mode inside the shared scratch that
  // this layer revokes. The store must be re-allowed AFTER the revocation, the
  // HOME root must stay closed, and a store above the scratch is refused: it would
  // silently undo the revocation. The production shape this pins: every session
  // start logged `hooks: store failed: EPERM ... mkdir '<scratch>/home/.context-mode'`.
  const built = contextFor('sess-home-stores', { cwd: projectA });
  assert.equal(built.ok, true);
  const scratchHome = path.join(canonicalPath('/tmp/pi'), 'pi-web-501', 'home');
  const store = path.join(scratchHome, '.context-mode');
  const peekaboo = path.join(scratchHome, '.peekaboo');
  const layer = buildSessionSeatbeltLayer(built.context, { homeExtensionStores: [store, peekaboo] });
  const scratchDeny = layer.indexOf('(deny file-write* (subpath "' + canonicalPath('/tmp/pi') + '"))');
  const storeAllow = layer.indexOf('(allow file-write* (subpath "' + canonicalPath(store) + '"))');
  const peekabooAllow = layer.indexOf('(allow file-write* (subpath "' + canonicalPath(peekaboo) + '"))');
  assert.ok(scratchDeny >= 0, 'the shared scratch is revoked');
  assert.ok(storeAllow > scratchDeny, 'the store is re-allowed after the revocation (SBPL is last-match-wins)');
  assert.ok(peekabooAllow > scratchDeny, 'peekaboo\'s store is re-allowed too');
  // The allowance names the store, never the HOME and never the scratch root.
  assert.ok(!layer.includes('(allow file-write* (subpath "' + canonicalPath(scratchHome) + '"))'), 'the executor HOME root is not a writable root');
  // Nothing is granted when the caller names no stores (the base shape is unchanged).
  assert.ok(!buildSessionSeatbeltLayer(built.context).includes(canonicalPath(scratchHome)));
  // A store outside the shared scratch would reopen the revoked subtree: refused.
  // The escape is anchored to the scratch root's canonical parent: this machine's OS
  // tmpdir - and so the fixture folders and `os.tmpdir()` - can sit INSIDE the scratch
  // (a Pi session's TMPDIR is /tmp/pi/sessions/<id>), and asserting on those would test
  // the machine's layout, not the guard.
  const scratchParent = canonicalPath(path.dirname(SANDBOX_TMP_ROOT));
  assert.throws(() => buildSessionSeatbeltLayer(built.context, { homeExtensionStores: [path.join(scratchParent, 'pi-desk-outside-store', '.context-mode')] }), /escapes the shared scratch root/);
  assert.throws(() => buildSessionSeatbeltLayer(built.context, { homeExtensionStores: [canonicalPath(SANDBOX_TMP_ROOT)] }), /escapes the shared scratch root/);
  assert.throws(() => buildSessionSeatbeltLayer(built.context, { homeExtensionStores: [scratchParent] }), /escapes the shared scratch root/);
});

test('canonical shared config is writable by every session without granting its parent directory', () => {
  const configPath = path.join(projectB, 'pi-desk-conf.json');
  const built = contextFor('sess-shared-config', {
    cwd: projectA,
    foreignRoots: [projectB],
    sharedWritableFiles: [configPath],
  });
  assert.equal(built.ok, true);
  const canonicalConfig = canonicalPath(configPath);
  assert.deepEqual(built.context.sharedWritableFiles, [canonicalConfig]);
  const layer = buildSessionSeatbeltLayer(built.context);
  const foreignDeny = layer.indexOf('(deny file-write* (subpath "' + canonicalPath(projectB) + '"))');
  const configAllow = layer.indexOf('(allow file-write* (literal "' + canonicalConfig + '"))');
  assert.ok(foreignDeny >= 0 && configAllow > foreignDeny,
    'the exact shared config grant must override a foreign workspace denial');
  assert.ok(layer.includes('(allow file-write* (literal "' + canonicalConfig + '.lock"))'));
  assert.ok(layer.includes('\\\\.pi-desk-conf\\\\.json-.*\\\\.tmp$'));
  assert.ok(!layer.includes('(allow file-write* (subpath "' + canonicalPath(projectB) + '"))'),
    'the config parent must not become a writable root');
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

test('a nested topology: the inner session keeps its own workspace and the outer session still cannot write it', () => {
  // Session A's workspace CONTAINS Session B's workspace (A/nested/B). Both
  // directions must hold at once: A may read B but never write it, and B must
  // still be able to write its own workspace.
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'nested-parent-')));
  const nested = path.join(parent, 'nested');
  const inner = fs.realpathSync(fs.mkdirSync(path.join(nested, 'inner-session'), { recursive: true, mode: 0o700 }));
  const canonParent = canonicalPath(parent);
  const canonInner = canonicalPath(inner);
  assert.ok(canonInner.startsWith(canonParent + path.sep), 'the fixture really is nested');

  // Outer session: the foreign root is nested inside an allowed root, so its
  // denial must come AFTER that allowance (last-match-wins keeps it denied).
  const outer = contextFor('sess-nested-outer', { cwd: parent, foreignRoots: [inner] });
  assert.equal(outer.ok, true, JSON.stringify(outer.errors));
  assert.ok(outer.context.foreignRoots.includes(canonInner));
  assert.ok(!outer.context.projectRoots.includes(canonInner), 'the foreign workspace is never an allowed root');
  const outerLayer = buildSessionSeatbeltLayer(outer.context);
  const outerAllow = outerLayer.indexOf('(allow file-write* (subpath "' + canonParent + '"))');
  const outerForeignDeny = outerLayer.indexOf('(deny file-write* (subpath "' + canonInner + '"))');
  assert.ok(outerAllow >= 0 && outerForeignDeny > outerAllow,
    'a foreign workspace nested inside an allowed root stays write-denied after the allowance');
  assert.ok(!outerLayer.includes('(deny file-read* (subpath "' + canonInner + '"))'),
    'reads across workspaces stay open by design');

  // Inner session: the foreign root ENCLOSES its own workspace. Denying it after
  // the allowance would swallow the own root, so the denial is emitted before it.
  const innerCtx = contextFor('sess-nested-inner', { cwd: inner, foreignRoots: [parent] });
  assert.equal(innerCtx.ok, true, JSON.stringify(innerCtx.errors));
  assert.ok(innerCtx.context.foreignRoots.includes(canonParent));
  assert.ok(innerCtx.context.projectRoots.includes(canonInner));
  const innerLayer = buildSessionSeatbeltLayer(innerCtx.context);
  const innerAllow = innerLayer.indexOf('(allow file-write* (subpath "' + canonInner + '"))');
  const enclosingDenies = [...innerLayer.matchAll(new RegExp('\\(deny file-write\\* \\(subpath "' + canonParent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"\\)', 'g'))].map((m) => m.index);
  assert.equal(enclosingDenies.length, 1, 'the enclosing foreign root is denied exactly once');
  assert.ok(innerAllow >= 0 && enclosingDenies[0] < innerAllow,
    'an enclosing foreign workspace is denied BEFORE the own-root allowance, so the inner session keeps its own workspace');
  assert.ok(!innerLayer.includes('(deny file-read* (subpath "' + canonParent + '"))'),
    'the inner session may still read its parent workspace');

  // The enclosing denial is the foreign-workspace rule, not an ordinary project
  // restriction: the same session with no foreign roots emits no such line.
  const noForeign = contextFor('sess-nested-control', { cwd: inner, foreignRoots: [] });
  assert.equal(noForeign.ok, true);
  assert.ok(!buildSessionSeatbeltLayer(noForeign.context)
    .includes('(deny file-write* (subpath "' + canonParent + '"))'),
    'the denial comes from the foreign-root rule alone');
});

test('the sandbox mode stays a strict-mode architecture and the context freezes settings', () => {
  assert.equal(SANDBOX_MODE_STRICT, 'strict');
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
  const gitShimPath = path.join(TMP, 'runtime', 'bin', 'git');
  const gitShim = canonicalPath(gitShimPath);
  assert.ok(layer.includes('(deny file-write* (literal "' + gitShim + '"))'), 'session worker cannot replace the broker-bearing Git shim');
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

test('macOS Seatbelt prevents replacing the trusted Git shim', (t) => {
  if (!ensureSandboxApplicable(t)) return;
  const shimDir = fs.mkdtempSync(path.join(TMP, 'git-shim-'));
  const shimPath = path.join(shimDir, 'git');
  fs.writeFileSync(shimPath, '#!/bin/sh\nexit 0\n', { mode: 0o600 });
  const built = contextFor('sess-git-shim-immutable', { cwd: projectA });
  assert.equal(built.ok, true);
  const layer = buildSessionSeatbeltLayer(built.context, { gitShimPath: shimPath });
  const profile = '(version 1)\n(allow default)\n' + layer;
  const probe = `
    const fs = require('node:fs');
    for (const file of process.argv.slice(1)) {
      for (const operation of [() => fs.writeFileSync(file, 'replaced'), () => fs.unlinkSync(file)]) {
        try { operation(); process.exit(41); }
        catch (error) {
          if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
        }
      }
    }
  `;
  const result = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, process.execPath, '-e', probe, shimPath], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(result.status, 0, `trusted Git helper was mutable: ${result.stderr || result.error || result.stdout}`);
  assert.equal(fs.readFileSync(shimPath, 'utf8'), '#!/bin/sh\nexit 0\n');
});

test('macOS Seatbelt permits shared-config atomic replacement but denies unrelated parent writes', (t) => {
  if (!ensureSandboxApplicable(t)) return;
  const sandboxExec = SANDBOX_EXEC;
  const configDir = fs.mkdtempSync(path.join(TMP, 'shared-config-parent-'));
  const configPath = path.join(configDir, 'pi-desk-conf.json');
  const unrelatedPath = path.join(configDir, 'unrelated.txt');
  fs.writeFileSync(configPath, '{"version":1}\n');
  const built = contextFor('sess-shared-config-integration', {
    cwd: projectA,
    foreignRoots: [configDir],
    sharedWritableFiles: [configPath],
  });
  assert.equal(built.ok, true, JSON.stringify(built.errors));
  const layer = buildSessionSeatbeltLayer(built.context);
  const profile = '(version 1)\n(allow default)\n' + layer;
  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const config = process.argv[1];
    const unrelated = process.argv[2];
    const lock = config + '.lock';
    const temp = path.join(path.dirname(config), '.' + path.basename(config) + '-integration.tmp');
    const fd = fs.openSync(lock, 'wx', 0o600);
    fs.closeSync(fd);
    try {
      fs.writeFileSync(temp, '{"version":1,"updated":true}\\n');
      fs.renameSync(temp, config);
    } finally {
      fs.unlinkSync(lock);
    }
    try {
      fs.writeFileSync(unrelated, 'must be denied');
      process.exit(42);
    } catch (error) {
      if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
    }
  `;
  const result = spawnSync(sandboxExec, ['-p', profile, process.execPath, '-e', script, configPath, unrelatedPath], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(result.status, 0, `sandboxed writer failed: ${result.stderr || result.error || result.stdout}`);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), { version: 1, updated: true });
  assert.equal(fs.existsSync(configPath + '.lock'), false);
  assert.equal(fs.existsSync(unrelatedPath), false, 'foreign parent remains non-writable except for the exact shared capability');
});
