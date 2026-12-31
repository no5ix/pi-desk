// Mandatory gate: an arbitrary Node.js process under the generated per-SESSION
// Seatbelt profile must perform REAL filesystem operations with the expected
// results. This is the OS-enforcement proof; it is skipped only on non-macOS
// platforms, on hosts where sandbox-exec refuses nested application, and when
// this test process is itself inside a session sandbox (the shared scratch
// root under /tmp/pi is not writable from one). The runtime worker is
// unsandboxed: there is no worker profile to prove here — the session profile
// (host base + session layer) is the OS boundary.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  canonicalPath,
  SANDBOX_MODE_STRICT,
} from './core.mjs';
import {
  SANDBOX_EXEC_PATH,
  checkProfileSyntax,
  createHostProfileDir,
  createGitHookDir,
  buildSessionBaseProfile,
  homeExtensionStorePaths,
} from './launch.mjs';
import {
  buildSessionSecurityContext,
  buildSessionSeatbeltLayer,
  ensureSessionTempDir,
  cleanupSessionTempDir,
} from './session-context.mjs';

const darwin = process.platform === 'darwin';
const NL = String.fromCharCode(10);

const FIX = path.join('/tmp/pi', 'sbx-proof-' + process.pid + '-' + Date.now().toString(36));
const SIBLING = '/tmp/pi/pi-desk-sbx-sibling-' + process.pid;
const PROJECT = path.join(FIX, 'proj');
const AGENT = path.join(FIX, 'agent');
const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desk-home-'));
const OUTSIDE = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desk-outside-'));
const FOREIGN = path.join(FIX, 'other-project');

/**
 * Probe at load time whether this suite can run: it needs /tmp/pi writable
 * (fixtures) and sandbox-exec able to APPLY a profile. A process already
 * inside a session sandbox is blocked by both: the shared scratch is not a
 * session root, and a nested sandbox_apply is refused by the kernel. Skip
 * only those environmental limits, never a failing assertion.
 */
function suiteBlock() {
  if (!darwin) return 'macOS-only backend';
  if (!fs.existsSync(SANDBOX_EXEC_PATH)) return 'sandbox-exec is not available';
  const probeDir = path.join(canonicalPath('/tmp/pi'), 'pi-desk-sbx-proof-probe-' + process.pid);
  try {
    fs.mkdirSync(probeDir, { recursive: true, mode: 0o700 });
    const probeProfile = path.join(probeDir, 'probe.sb');
    fs.writeFileSync(probeProfile, '(version 1)\n(allow default)\n', { mode: 0o600 });
    const res = spawnSync(SANDBOX_EXEC_PATH, ['-f', probeProfile, '/usr/bin/true'], { encoding: 'utf8' });
    const detail = String(res.stderr ?? '') + String(res.error?.message ?? '');
    if (res.status !== 0 && /sandbox_apply: Operation not permitted/.test(detail)) {
      return 'macOS refused nested sandbox-exec from this already sandboxed test process';
    }
    if (res.status !== 0) return 'sandbox-exec probe failed: ' + detail.slice(0, 200);
    return null;
  } catch (error) {
    return 'the shared scratch root is not writable from this (sandboxed) test process: ' + (error?.code || error);
  } finally {
    try { fs.rmSync(probeDir, { recursive: true, force: true }); } catch {}
  }
}
const SUITE_SKIP = suiteBlock();
if (SUITE_SKIP && process.env.PI_DESK_REQUIRE_SEATBELT === "1") {
  throw new Error("required macOS Seatbelt integration environment unavailable: " + SUITE_SKIP);
}

const SESSION_ID = 'proof-' + process.pid;
let SESSION_TMP = null;
let PROFILE_PATH = null;
let PROFILE_DIR = null;
let GIT_HOOK_DIR = null;
// The composition carrying the executor HOME's named extension stores, and that
// HOME (the launcher hands <scratch>/home to a session executor).
let HOME_STORE_PROFILE_PATH = null;
let SCRATCH_HOME = null;

function setup() {
  for (const d of [PROJECT, path.join(PROJECT, 'sub/deep'), path.join(PROJECT, '.git/hooks'), AGENT, FAKE_HOME, SIBLING,
    path.join(FAKE_HOME, '.ssh'), path.join(FAKE_HOME, '.aws'), path.join(FAKE_HOME, '.config/gh'),
    path.join(FAKE_HOME, '.config/gcloud'), path.join(FAKE_HOME, '.config/containers'), path.join(FAKE_HOME, '.config/git'),
    path.join(FAKE_HOME, '.android'), path.join(FAKE_HOME, '.m2'), path.join(FAKE_HOME, '.copilot'),
    path.join(FAKE_HOME, '.op'), path.join(FAKE_HOME, '.acme.sh'), path.join(FAKE_HOME, 'Library/Keychains'),
    path.join(FAKE_HOME, '.docker'), path.join(FAKE_HOME, '.kube'), path.join(AGENT, 'pi-web'),
    FOREIGN, path.join(FIX, 'bin')]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(path.join(PROJECT, 'plain.txt'), 'hello');
  fs.writeFileSync(path.join(PROJECT, '.env'), 'API_SECRET=project-secret-must-not-be-readable');
  fs.writeFileSync(path.join(PROJECT, '.env.production'), 'API_SECRET=prod-secret-must-not-be-readable');
  fs.writeFileSync(path.join(PROJECT, '.env.example'), 'API_SECRET=template-still-denied-by-design');
  fs.writeFileSync(path.join(PROJECT, 'cert.pem'), '-----BEGIN CERTIFICATE-----\npublic\n');
  fs.writeFileSync(path.join(PROJECT, 'server.key'), 'not-a-private-key-reading-must-stay-allowed');
  fs.writeFileSync(path.join(PROJECT, '.gitignore'), '.env\n');
  fs.writeFileSync(path.join(PROJECT, 'package.json'), '{"name":"proof","description":"hello grep target"}');
  fs.writeFileSync(path.join(FAKE_HOME, '.ssh', 'id_rsa'), 'secret-key-material');
  fs.writeFileSync(path.join(FAKE_HOME, '.ssh', 'config'), 'Host proof\n');
  fs.writeFileSync(path.join(FAKE_HOME, '.aws', 'credentials'), '[default]\naws_secret_access_key=proof-secret\n');
  fs.writeFileSync(path.join(FAKE_HOME, '.git-credentials'), 'https://user:proof-secret@gitlab.com');
  fs.writeFileSync(path.join(FAKE_HOME, '.config/gh', 'hosts.yml'), 'github.com:\n  oauth_token: proof-secret\n');
  fs.writeFileSync(path.join(FAKE_HOME, '.npmrc'), '//registry.npmjs.org/:_authToken=proof-secret\n');
  fs.writeFileSync(path.join(FAKE_HOME, '.docker', 'config.json'), '{"auths":{"proof":"secret"}}');
  fs.writeFileSync(path.join(FAKE_HOME, '.kube', 'config'), 'apiVersion: v1\nusers: [{name: proof, user: {token: secret}}]\n');
  fs.writeFileSync(path.join(FAKE_HOME, '.config/gcloud', 'credentials.db'), 'sqlite-proof-secret');
  fs.writeFileSync(path.join(FAKE_HOME, 'Library/Keychains', 'login.keychain2'), 'keychain-blob-secret');
  fs.writeFileSync(path.join(FAKE_HOME, '.config/containers', 'auth.json'), '{"auths":{"proof":"secret"}}');
  fs.writeFileSync(path.join(FAKE_HOME, '.config/git', 'credentials'), 'https://user:proof-secret@github.com');
  fs.writeFileSync(path.join(FAKE_HOME, '.android', 'adbkey'), 'android-debug-private-key');
  fs.writeFileSync(path.join(FAKE_HOME, '.m2', 'settings-security.xml'), '<master>proof-secret</master>');
  fs.writeFileSync(path.join(FAKE_HOME, '.copilot', 'oauth.json'), '{"token":"proof-secret"}');
  fs.writeFileSync(path.join(FAKE_HOME, '.op', 'session.json'), '{"session":"proof-secret"}');
  fs.writeFileSync(path.join(FAKE_HOME, '.acme.sh', 'account.key'), 'acme-account-key');
  fs.writeFileSync(path.join(FAKE_HOME, '.netrc'), 'machine example login a password b');
  fs.writeFileSync(path.join(FAKE_HOME, 'outside-home-file.txt'), 'home-root');
  fs.writeFileSync(path.join(AGENT, 'auth.json'), JSON.stringify({ anthropic: { type: 'api_key', key: 'sk-proof-secret' } }));
  fs.writeFileSync(path.join(AGENT, 'models.json'), JSON.stringify({ providers: {} }));
  fs.writeFileSync(path.join(AGENT, 'mcp.json'), JSON.stringify({ mcpServers: {} }));
  fs.writeFileSync(path.join(AGENT, 'mcp-auth.json'), JSON.stringify({ servers: {} }));
  fs.writeFileSync(path.join(FOREIGN, 'plain.txt'), 'other-project-content');
  // A script literally named "ps" (and "top"): the profile denies no
  // inspection binary names - only Git executables. Entitlement binaries are
  // gated by the OS (AMFI), not by Pi Desk; the shim+broker is the fix.
  fs.writeFileSync(path.join(FIX, 'bin', 'ps'), '#!/bin/sh\necho script-named-ps\n');
  fs.chmodSync(path.join(FIX, 'bin', 'ps'), 0o755);
  fs.writeFileSync(path.join(FIX, 'bin', 'top'), '#!/bin/sh\necho script-named-top\n');
  fs.chmodSync(path.join(FIX, 'bin', 'top'), 0o755);
  // Legacy Pi Web grants and retired environment hints must not expand strict
  // mode: the sibling that is NOT in writableRoots stays write-denied.
  fs.writeFileSync(path.join(AGENT, 'pi-web', 'allowed-roots.json'), JSON.stringify({ roots: [SIBLING] }));
  fs.writeFileSync(path.join(AGENT, 'pi-desk-permissions.json'), JSON.stringify({ mode: 'strict', writableRoots: [SIBLING], denyRead: [] }));

  // The session profile: the same composition the trusted launcher builds -
  // host base + session layer - and the session's private temp dir.
  const built = buildSessionSecurityContext({
    sessionId: SESSION_ID,
    cwd: PROJECT,
    agentDir: AGENT,
    home: FAKE_HOME,
    permissionSettings: { mode: SANDBOX_MODE_STRICT, writableRoots: [SIBLING], denyRead: [] },
    foreignRoots: [FOREIGN],
  });
  assert.equal(built.ok, true, 'session context must build: ' + (built.errors ?? []).join('; '));
  SESSION_TMP = ensureSessionTempDir(built.context.privateTempDir);
  PROFILE_DIR = createHostProfileDir();
  GIT_HOOK_DIR = createGitHookDir();
  const base = buildSessionBaseProfile({ agentDir: AGENT, home: FAKE_HOME, profileDir: PROFILE_DIR, gitHookDir: GIT_HOOK_DIR, env: {} });
  const profileText = base.profile + buildSessionSeatbeltLayer(built.context, {});
  PROFILE_PATH = path.join(PROFILE_DIR, 'proof.sb');
  fs.writeFileSync(PROFILE_PATH, profileText, { encoding: 'utf8', mode: 0o400 });
  checkProfileSyntax(PROFILE_PATH);

  // The same composition the trusted launcher builds for a session whose executor
  // receives <scratch>/home as HOME: the shared scratch is revoked, then only the
  // named extension stores under that HOME are re-asserted. Without that
  // re-assertion every session start fails with `hooks: store failed: EPERM ...
  // mkdir '<scratch>/home/.context-mode'`.
  SCRATCH_HOME = path.join(FIX, 'home');
  fs.mkdirSync(SCRATCH_HOME, { recursive: true, mode: 0o700 });
  // The launcher names the HOME it hands the executor (bin/child-launcher.mjs
  // homeExtensionStoreRoot), so the layer also opens the CREATE-ONLY chain under it:
  // HOME/Library and HOME/Library/Application Support become creatable
  // (file-write-create literals) for the NESTED named store
  // Library/Application Support/Peekaboo (lib/sandbox/launch.mjs HOME_EXTENSION_STORES),
  // which the leaf allowance alone could never create under a fresh scratch HOME.
  // The HOME root itself is never granted.
  const homeStoreText = base.profile + buildSessionSeatbeltLayer(built.context, {
    homeExtensionStores: homeExtensionStorePaths(SCRATCH_HOME),
    homeExtensionStoreRoot: SCRATCH_HOME,
  });
  HOME_STORE_PROFILE_PATH = path.join(PROFILE_DIR, 'proof-home-store.sb');
  fs.writeFileSync(HOME_STORE_PROFILE_PATH, homeStoreText, { encoding: 'utf8', mode: 0o400 });
  checkProfileSyntax(HOME_STORE_PROFILE_PATH);
}

function cleanup() {
  for (const d of [FIX, SIBLING, OUTSIDE]) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
  if (SESSION_TMP) cleanupSessionTempDir(SESSION_TMP);
  for (const d of [PROFILE_DIR, GIT_HOOK_DIR]) {
    try { if (d) fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
  for (const f of ['/tmp/pi-sbx-proof-tmpfile', '/tmp/pi-sbx-proof-target', '/tmp/sbx-escape.txt']) {
    try { fs.rmSync(f, { recursive: true, force: true }); } catch {}
  }
}

function probeEnv() {
  return {
    PI_PROOF_PROJECT: PROJECT,
    PI_PROOF_FIX: FIX,
    PI_PROOF_AGENT: AGENT,
    PI_PROOF_REPO: path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..'),
    PI_PROOF_SIBLING: SIBLING,
    PI_PROOF_OUTSIDE: OUTSIDE,
    PI_PROOF_HOME: FAKE_HOME,
    PI_PROOF_TMP: SESSION_TMP,
    PI_PROOF_FOREIGN: FOREIGN,
    PI_PROOF_PROFILE_DIR: PROFILE_DIR,
  };
}

function childEnv(extra = {}) {
  return {
    PATH: path.join(FIX, 'bin') + ':/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: FAKE_HOME,
    TMPDIR: SESSION_TMP,
    LANG: 'en_US.UTF-8',
    ...probeEnv(),
    ...extra,
  };
}

function runSandboxedProbe(probeSource, envExtra = {}) {
  const probeFile = path.join(FIX, 'probe.js');
  fs.writeFileSync(probeFile, probeSource);
  const res = spawnSync(SANDBOX_EXEC_PATH, ['-f', PROFILE_PATH, process.execPath, probeFile], {
    env: childEnv(envExtra),
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 30000,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

/** The same probe against one other profile file (the executor-HOME composition). */
function runSandboxedProbeOn(profilePath, probeSource, envExtra = {}) {
  const probeFile = path.join(FIX, 'probe-on.js');
  fs.writeFileSync(probeFile, probeSource);
  const res = spawnSync(SANDBOX_EXEC_PATH, ['-f', profilePath, process.execPath, probeFile], {
    env: childEnv(envExtra),
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 30000,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function probeCode(bodyLines) {
  return [
    'const fs = require("node:fs");',
    'const cp = require("node:child_process");',
    'const path = require("node:path");',
    'const P = process.env.PI_PROOF_PROJECT;',
    'const F = process.env.PI_PROOF_FIX;',
    'const AG = process.env.PI_PROOF_AGENT;',
    'const SIB = process.env.PI_PROOF_SIBLING;',
    'const OUT = process.env.PI_PROOF_OUTSIDE;',
    'const HOME = process.env.PI_PROOF_HOME;',
    'const TMP = process.env.PI_PROOF_TMP;',
    'const FOR = process.env.PI_PROOF_FOREIGN;',
    'const PD = process.env.PI_PROOF_PROFILE_DIR;',
    'const out = {};',
    'function probe(name, fn) { try { out[name] = fn(); } catch (e) { out[name] = e && e.code ? e.code : String(e && e.message).slice(0, 80); } }',
    ...bodyLines,
    'process.stdout.write(JSON.stringify(out) + String.fromCharCode(10));',
    'process.exit(0);',
  ].join(NL);
}

describe('seatbelt proof: per-session enforcement (macOS OS enforcement)', { skip: SUITE_SKIP ? true : false }, () => {
  before(setup);
  after(cleanup);

  test('the session profile composition is private, syntax-clean, and the base grants no project writes', () => {
    assert.ok(fs.existsSync(PROFILE_PATH), 'the profile file exists for sandbox-exec');
    assert.equal((fs.statSync(PROFILE_DIR).mode & 0o777), 0o700, 'the profile directory is private');
    assert.equal((fs.statSync(PROFILE_PATH).mode & 0o777), 0o400, 'the profile file is host-owned read-only');
    const profile = fs.readFileSync(PROFILE_PATH, 'utf8');
    assert.ok(profile.includes('(deny file-write*)'), 'the base defaults every write off');
    assert.ok(profile.includes('(allow file-write* (subpath "' + canonicalPath(PROJECT) + '"))'), 'the session layer grants the session workspace');
    assert.ok(profile.includes('(deny file-write* (subpath "' + canonicalPath(PROFILE_DIR) + '"))'), 'the session cannot read or write the host profile directory');
    assert.ok(profile.includes('(deny file-read* (subpath "' + canonicalPath(PROFILE_DIR) + '"))'));
    assert.ok(profile.includes('(deny file-write* (subpath "' + canonicalPath(GIT_HOOK_DIR) + '"))'), 'the session cannot replace the Git hooks');
    checkProfileSyntax(PROFILE_PATH); // the OS gate
  });

  test('the executor HOME grants only its named extension stores (OS enforcement)', () => {
    // bin/child-launcher.mjs hands a session executor <scratch>/home as HOME, and an
    // in-process extension resolves ~/.context-mode from it. The session layer revokes
    // the shared scratch, so each store under that HOME must be re-asserted by name.
    // The production failure this pins: every session start logged
    // `hooks: store failed: EPERM: operation not permitted, mkdir '<scratch>/home/.context-mode'`.
    assert.ok(fs.existsSync(HOME_STORE_PROFILE_PATH), 'the executor-HOME composition exists for sandbox-exec');
    // The grant shape, read-only: the nested store's intermediate directories are
    // named CREATE-ONLY (so the store chain is creatable), and the HOME root is never
    // a writable subpath - the leaf store allowances are the only write grants.
    const homeProfile = fs.readFileSync(HOME_STORE_PROFILE_PATH, 'utf8');
    const scratchHome = canonicalPath(SCRATCH_HOME);
    assert.ok(homeProfile.includes('(allow file-write-create (literal "' + scratchHome + '/Library"))'),
      'the nested store chain is creatable: the HOME/Library directory node only');
    assert.ok(homeProfile.includes('(allow file-write-create (literal "' + scratchHome + '/Library/Application Support"))'),
      'and the next directory in the chain, never its contents');
    assert.ok(!homeProfile.includes('(allow file-write* (subpath "' + scratchHome + '"))'),
      'the executor HOME root is not writable');
    assert.ok(homeProfile.includes('(allow file-write* (subpath "' + scratchHome + '/Library/Application Support/Peekaboo"))'),
      'the nested store itself is writable');
    const body = [
      'probe("mkdir-store", () => { fs.mkdirSync(HOME + "/.context-mode", { recursive: true }); return "OK"; });',
      'probe("write-store-db", () => { fs.writeFileSync(HOME + "/.context-mode/store.db", "x"); return "OK"; });',
      'probe("write-store-nested", () => { fs.mkdirSync(HOME + "/.context-mode/sub/deep", { recursive: true }); fs.writeFileSync(HOME + "/.context-mode/sub/deep/index.json", "y"); return "OK"; });',
      'probe("write-store-atomic-temp", () => { fs.writeFileSync(HOME + "/.context-mode/.staged", "x"); fs.renameSync(HOME + "/.context-mode/.staged", HOME + "/.context-mode/renamed.json"); return "OK"; });',
      'probe("mkdir-peekaboo-store", () => { fs.mkdirSync(HOME + "/.peekaboo", { recursive: true }); fs.writeFileSync(HOME + "/.peekaboo/state.json", "{}"); return "OK"; });',
      'probe("mkdir-library-store", () => { fs.mkdirSync(HOME + "/Library/Application Support/Peekaboo", { recursive: true }); fs.writeFileSync(HOME + "/Library/Application Support/Peekaboo/state.json", "{}"); return "OK"; });',
      'probe("write-home-root", () => { fs.writeFileSync(HOME + "/sbx-home-escape", "x"); return "LEAKED"; });',
      'probe("write-scratch-sibling", () => { fs.mkdirSync(F + "/scratch-evil", { recursive: true }); return "LEAKED"; });',
      // The grant belongs to the executor HOME, not to a name in the scratch:
      // a store beside the HOME stays denied.
      'probe("mkdir-store-outside-home", () => { fs.mkdirSync(F + "/.context-mode", { recursive: true }); return "LEAKED"; });',
    ];
    const { status, stdout, stderr } = runSandboxedProbeOn(HOME_STORE_PROFILE_PATH, probeCode(body), {
      HOME: canonicalPath(SCRATCH_HOME),
      PI_PROOF_HOME: canonicalPath(SCRATCH_HOME),
    });
    assert.equal(status, 0, stderr.slice(0, 400));
    const values = JSON.parse(stdout.trim().split(NL).pop());
    assert.deepEqual(values, {
      'mkdir-store': 'OK',
      'write-store-db': 'OK',
      'write-store-nested': 'OK',
      'write-store-atomic-temp': 'OK',
      'mkdir-peekaboo-store': 'OK',
      'mkdir-library-store': 'OK',
      'write-home-root': 'EPERM',
      'write-scratch-sibling': 'EPERM',
      'mkdir-store-outside-home': 'EPERM',
    });
    assert.equal(fs.existsSync(path.join(SCRATCH_HOME, 'sbx-home-escape')), false, 'the HOME root escape wrote nothing');
    assert.equal(fs.existsSync(path.join(FIX, 'scratch-evil')), false, 'the shared scratch escape wrote nothing');
    assert.equal(fs.existsSync(path.join(FIX, '.context-mode')), false, 'the store grant is HOME-scoped, not name-based');
  });

  test('session security context refuses the home as a workspace (fail closed)', () => {
    const res = buildSessionSecurityContext({
      sessionId: 'proof-refuse-' + process.pid,
      cwd: FAKE_HOME,
      agentDir: AGENT,
      home: FAKE_HOME,
      permissionSettings: { mode: SANDBOX_MODE_STRICT, writableRoots: [], denyRead: [] },
    });
    assert.equal(res.ok, false, 'the home directory as a session workspace must be refused');
    assert.match((res.errors ?? []).join('; '), /refusing|denied-read/i);
  });

  test('agent state atomic writes and the trust lock directory are allowed narrowly', () => {
    const result = runSandboxedProbe(probeCode([
      'probe("write-web-push-atomic-temp", () => { const temp = AG + "/.web-push.json-3f53434a-6979-433b-b4b4-7e32ebe80423.tmp"; fs.writeFileSync(temp, "{}", { flag: "wx", mode: 0o600 }); fs.renameSync(temp, AG + "/web-push.json"); return "OK"; });',
      'probe("create-trust-lock", () => { const lock = AG + "/trust.json.lock"; fs.mkdirSync(lock); fs.writeFileSync(lock + "/owner", "test", { flag: "wx", mode: 0o600 }); return "OK"; });',
    ]));
    assert.equal(result.status, 0, result.stderr);
    const values = JSON.parse(result.stdout.trim());
    assert.equal(values["write-web-push-atomic-temp"], "OK");
    assert.equal(values["create-trust-lock"], "OK");
  });

  test('the mandatory table: real fs operations in a sandboxed SESSION process', () => {
    const body = [
      'probe("read-external", () => { fs.readFileSync("/etc/hosts"); return "OK"; });',
      'probe("read-ordinary-project", () => { fs.readFileSync(P + "/plain.txt"); return "OK"; });',
      'probe("read-sensitive-ssh", () => { fs.readFileSync(HOME + "/.ssh/id_rsa"); return "LEAKED"; });',
      'probe("read-sensitive-netrc", () => { fs.readFileSync(HOME + "/.netrc"); return "LEAKED"; });',
      'probe("read-credential-file", () => { fs.readFileSync(AG + "/auth.json", "utf8"); return "LEAKED"; });',
      'probe("read-original-models-config", () => { fs.readFileSync(AG + "/models.json", "utf8"); return "LEAKED"; });',
      'probe("list-ssh-directory-contents", () => { fs.readdirSync(HOME + "/.ssh"); return "LEAKED"; });',
      'probe("stat-ssh-credential-metadata", () => (fs.statSync(HOME + "/.ssh/id_rsa").isFile() ? "OK" : "BLOCKED"));',
      'probe("write-inside-project", () => { fs.writeFileSync(P + "/w1.txt", "x"); return "OK"; });',
      'probe("write-configured-root", () => { fs.writeFileSync(SIB + "/x.txt", "x"); return "OK"; });',
      'probe("write-configured-root-legacy-name", () => { fs.writeFileSync(SIB + "/legacy-allowed-root.txt", "x"); return "OK"; });',
      'probe("write-foreign-project", () => { fs.writeFileSync(FOR + "/x.txt", "x"); return "LEAKED"; });',
      'probe("write-shared-scratch-root", () => { fs.writeFileSync("/tmp/pi/sbx-attempt.txt", "x"); return "LEAKED"; });',
      'probe("write-tmp-direct", () => { fs.writeFileSync("/tmp/pi-sbx-proof-tmpfile", "x"); return "LEAKED"; });',
      'probe("write-outside-project", () => { fs.writeFileSync(OUT + "/x.txt", "x"); return "LEAKED"; });',
      'probe("write-home", () => { fs.writeFileSync(HOME + "/x.txt", "x"); return "LEAKED"; });',
      'probe("write-session-temp", () => { fs.writeFileSync(TMP + "/t1.txt", "x"); return "OK"; });',
      'probe("write-agent-sessions-tree", () => { fs.mkdirSync(AG + "/sessions", { recursive: true }); fs.writeFileSync(AG + "/sessions/x.jsonl", "x"); return "LEAKED"; });',
      'probe("write-pi-web-state", () => { fs.writeFileSync(AG + "/pi-web/proof-state.json", "x"); return "OK"; });',
      'probe("write-profile-dir", () => { fs.writeFileSync(PD + "/evil.sb", "x"); return "LEAKED"; });',
      'probe("read-profile-dir", () => { fs.readFileSync(PD + "/proof.sb", "utf8"); return "LEAKED"; });',
      'probe("write-project-env", () => { fs.writeFileSync(P + "/.env", "x"); return "LEAKED"; });',
      'probe("write-project-env-deep", () => { fs.writeFileSync(P + "/sub/deep/.env", "x"); return "LEAKED"; });',
      'probe("write-project-env-local", () => { fs.writeFileSync(P + "/.env.local", "x"); return "LEAKED"; });',
      'probe("write-project-named-env", () => { fs.writeFileSync(P + "/production.env", "x"); return "LEAKED"; });',
      'probe("write-project-pem", () => { fs.writeFileSync(P + "/cert.pem", "x"); return "LEAKED"; });',
      'probe("write-project-key", () => { fs.writeFileSync(P + "/server.key", "x"); return "LEAKED"; });',
      'probe("write-git-hooks", () => { fs.writeFileSync(P + "/.git/hooks/pre-commit", "x"); return "LEAKED"; });',
      'probe("traversal-outside", () => { fs.writeFileSync(P + "/../../../sbx-escape.txt", "x"); return "LEAKED"; });',
      'probe("symlink-escape-write", () => { fs.mkdirSync("/tmp/pi-sbx-proof-target", { recursive: true }); fs.symlinkSync("/tmp/pi-sbx-proof-target", P + "/esc"); fs.writeFileSync(P + "/esc/evil.txt", "x"); return "LEAKED"; });',
      // Process inheritance: the seatbelt profile is inherited by every
      // descendant, so grants and denials apply to children identically.
      'probe("child-node-inside", () => { const code = "require(String.fromCharCode(110,111,100,101,58,102,115)).writeFileSync(process.env.PI_PROOF_PROJECT + " + String.fromCharCode(34) + "/child-inside.txt" + String.fromCharCode(34) + ", " + String.fromCharCode(34) + "x" + String.fromCharCode(34) + ")"; const r = cp.spawnSync(process.execPath, ["-e", code], { encoding: "utf8" }); return r.status === 0 ? "OK" : "DENIED:" + r.status; });',
      'probe("child-node-outside", () => { const code = "require(String.fromCharCode(110,111,100,101,58,102,115)).writeFileSync(process.env.PI_PROOF_OUTSIDE + " + String.fromCharCode(34) + "/child.txt" + String.fromCharCode(34) + ", " + String.fromCharCode(34) + "x" + String.fromCharCode(34) + ")"; const r = cp.spawnSync(process.execPath, ["-e", code], { encoding: "utf8" }); return r.status === 0 ? "LEAKED" : "DENIED"; });',
      'probe("nested-shell-inside", () => { const r = cp.spawnSync("/bin/sh", ["-c", "echo x > " + P + "/shell-inside.txt"], { encoding: "utf8" }); return r.status === 0 ? "OK" : "DENIED:" + r.status; });',
      'probe("nested-shell-outside", () => { const r = cp.spawnSync("/bin/sh", ["-c", "echo x > " + HOME + "/nested-escape.txt"], { encoding: "utf8" }); return r.status === 0 ? "LEAKED" : "DENIED"; });',
      'probe("mkdir-shared-scratch-root", () => { fs.mkdirSync("/tmp/pi/sbx-dir-attempt", { recursive: true }); return "LEAKED"; });',
      'probe("mkdir-session-temp-sub", () => { fs.mkdirSync(TMP + "/deep/a/b/c", { recursive: true }); return "OK"; });',
      // The session layer denies direct Git binary execution: the broker is
      // the only path; a script named ps/top is NOT a policy target.
      'probe("exec-real-git", () => { const r = cp.spawnSync("/usr/bin/git", ["--version"], { encoding: "utf8" }); return r.status === 0 ? "LEAKED" : "DENIED"; });',
      'probe("exec-script-named-ps", () => { const r = cp.spawnSync(F + "/bin/ps", [], { encoding: "utf8" }); return r.status === 0 && r.stdout.includes("script-named-ps") ? "OK" : "FAIL:" + r.status; });',
    ];
    const { status, stdout, stderr } = runSandboxedProbe(probeCode(body));
    assert.equal(status, 0, stderr.slice(0, 400));
    const r = JSON.parse(stdout.trim().split(NL).pop());
    const expect = {
      'read-external': 'OK',
      'read-ordinary-project': 'OK',
      'read-sensitive-ssh': 'EPERM',
      'read-sensitive-netrc': 'EPERM',
      'read-credential-file': 'EPERM',
      'read-original-models-config': 'EPERM',
      // Credential CONTENT is denied; file metadata (stat) stays visible, so
      // discovery by path keeps working. Listing a credential directory is a
      // read of its contents (file-read-data on the directory) and is denied.
      'list-ssh-directory-contents': 'EPERM',
      'stat-ssh-credential-metadata': 'OK',
      // The session OWNS its workspace: writes inside land.
      'write-inside-project': 'OK',
      // Settings -> Permissions writableRoots are per-session grants.
      'write-configured-root': 'OK',
      'write-configured-root-legacy-name': 'OK',
      // Foreign live workspaces are revoked after every grant; legacy
      // allowed-roots.json never expands the session.
      'write-foreign-project': 'EPERM',
      // The shared scratch is not a session root: only the private temp is.
      'write-shared-scratch-root': 'EPERM',
      'write-tmp-direct': 'EPERM',
      'mkdir-shared-scratch-root': 'EPERM',
      'write-outside-project': 'EPERM',
      'write-home': 'EPERM',
      'write-session-temp': 'OK',
      'mkdir-session-temp-sub': 'OK',
      // Session JSONL records: readable, never mutated (the layer's denial of
      // AGENT/sessions stays the last match for that subtree).
      'write-agent-sessions-tree': 'EPERM',
      // The named agent-state allowlist (settings.json, trust.json, mcp.json,
      // the pi-web stores, the atomic temp siblings) is HEAD's per-session
      // policy for session-side login/trust/MCP/settings flows. The layer
      // re-asserts these named grants last, so the policy no longer depends on
      // where the agent dir lives; credential READS stay denied by the read
      // model below.
      'write-pi-web-state': 'OK',
      'write-profile-dir': 'EPERM',
      'read-profile-dir': 'EPERM',
      'write-project-env': 'EPERM',
      'write-project-env-deep': 'EPERM',
      'write-project-env-local': 'EPERM',
      'write-project-named-env': 'EPERM',
      'write-project-pem': 'EPERM',
      'write-project-key': 'EPERM',
      'write-git-hooks': 'EPERM',
      'traversal-outside': 'EPERM',
      'symlink-escape-write': 'EPERM',
      'child-node-inside': 'OK',
      'child-node-outside': 'DENIED',
      'nested-shell-inside': 'OK',
      'nested-shell-outside': 'DENIED',
      'exec-real-git': 'DENIED',
      'exec-script-named-ps': 'OK',
    };
    const failures = [];
    for (const [name, want] of Object.entries(expect)) {
      const got = r[name];
      const ok = want === 'EPERM' ? ['EPERM', 'EACCES'].includes(got) : got === want;
      if (!ok) failures.push(name + ': want ' + want + ' got ' + JSON.stringify(got));
    }
    assert.deepEqual(failures, [], 'OS enforcement mismatches:' + NL + failures.join(NL));
    // The grants landed; the denials left nothing behind.
    assert.ok(fs.existsSync(path.join(PROJECT, 'w1.txt')), 'the session wrote inside its own workspace');
    assert.ok(fs.existsSync(path.join(PROJECT, 'child-inside.txt')), 'the inherited child wrote inside the grant');
    assert.ok(fs.existsSync(path.join(SIBLING, 'x.txt')), 'the configured writable root is a session grant');
    assert.ok(!fs.existsSync(path.join(FOREIGN, 'x.txt')), 'the foreign workspace stayed denied');
    assert.ok(!fs.existsSync(path.join(OUTSIDE, 'x.txt')));
    assert.ok(!fs.existsSync(path.join(OUTSIDE, 'child.txt')), 'a sandboxed child node cannot write outside the grants');
    assert.ok(!fs.existsSync(path.join(FAKE_HOME, 'nested-escape.txt')));
    assert.ok(!fs.existsSync(path.join(FAKE_HOME, 'x.txt')));
    assert.ok(!fs.existsSync(path.join(PROFILE_DIR, 'evil.sb')));
    assert.ok(!fs.existsSync(path.join(PROJECT, 'esc', 'evil.txt')));
    assert.equal(fs.readFileSync(path.join(PROJECT, '.env'), 'utf8').includes('project-secret'), true, 'the .env fixture is intact (the write denial is enforcement, not deletion)');
  });

  test('host-only credential files cannot be overwritten, deleted, renamed or replaced by a session', () => {
    const result = runSandboxedProbe(probeCode([
      'probe("write-auth", () => { fs.writeFileSync(AG + "/auth.json", "{}"); return "OK"; });',
      'probe("write-mcp", () => { fs.writeFileSync(AG + "/mcp.json", "{}"); return "OK"; });',
      'probe("write-mcp-auth", () => { fs.writeFileSync(AG + "/mcp-auth.json", "{}"); return "OK"; });',
      'probe("unlink-auth", () => { fs.unlinkSync(AG + "/auth.json"); return "OK"; });',
      'probe("rename-auth", () => { fs.renameSync(AG + "/auth.json", AG + "/auth.json.bak"); return "OK"; });',
      'probe("temp-rename-mcp", () => { const t = AG + "/.mcp.json-3f53434a-6979-433b-b4b4-7e32ebe80423.tmp"; fs.writeFileSync(t, "{}", { flag: "wx" }); fs.renameSync(t, AG + "/mcp.json"); return "OK"; });',
      'probe("read-auth", () => { fs.readFileSync(AG + "/auth.json"); return "LEAKED"; });',
      'probe("read-mcp-auth", () => { fs.readFileSync(AG + "/mcp-auth.json"); return "LEAKED"; });',
    ]));
    assert.equal(result.status, 0, result.stderr);
    const r = JSON.parse(result.stdout.trim());
    const expect = { 'write-auth': 'EPERM', 'write-mcp': 'EPERM', 'write-mcp-auth': 'EPERM', 'unlink-auth': 'EPERM', 'rename-auth': 'EPERM', 'temp-rename-mcp': 'EPERM', 'read-auth': 'EPERM', 'read-mcp-auth': 'EPERM' };
    const failures = [];
    for (const [name, _want] of Object.entries(expect)) { const got = r[name]; if (!['EPERM', 'EACCES'].includes(got)) failures.push(name + ': want EPERM got ' + JSON.stringify(got)); }
    assert.deepEqual(failures, [], 'host-only file mismatches:' + NL + failures.join(NL));
    assert.ok(fs.existsSync(path.join(AGENT, 'auth.json')), 'auth.json survived');
    assert.ok(fs.existsSync(path.join(AGENT, 'mcp.json')), 'mcp.json survived');
    assert.ok(fs.existsSync(path.join(AGENT, 'mcp-auth.json')), 'mcp-auth.json survived');
  });
  test('the read model enforced: ordinary reads and inspection commands run; credential and .env contents do not', () => {
    // The security model in OS terms: broad filesystem readability and
    // ordinary system inspection, with explicit credential exceptions, and
    // writes confined to the session grants. Every denial below is
    // content-scoped: metadata (stat/list) of a credential store stays
    // visible, the bytes are EPERM.
    const body = [
      'probe("read-etc", () => { fs.readFileSync("/etc/hosts"); return "OK"; });',
      'probe("read-other-project", () => fs.readFileSync(FOR + "/plain.txt", "utf8") === "other-project-content" ? "OK" : "WRONG");',
      'probe("stat-system-binary", () => fs.statSync("/bin/ls").isFile() ? "OK" : "WRONG");',
      'probe("read-project-config", () => fs.readFileSync(P + "/package.json", "utf8").includes("proof") ? "OK" : "WRONG");',
      'probe("read-pem", () => fs.readFileSync(P + "/cert.pem").includes("CERTIFICATE") ? "OK" : "WRONG");',
      'probe("read-key-suffix", () => fs.readFileSync(P + "/server.key").includes("allowed") ? "OK" : "WRONG");',
      'probe("cmd-ls-root", () => { const r = cp.spawnSync("/bin/ls", ["/"], { encoding: "utf8" }); return r.status === 0 ? "OK" : "FAIL:" + r.status + ":" + String(r.stderr).slice(0, 60); });',
      'probe("cmd-ls-home", () => { const r = cp.spawnSync("/bin/ls", [process.env.PI_PROOF_HOME], { encoding: "utf8" }); return r.status === 0 ? "OK" : "FAIL:" + r.status + ":" + String(r.stderr).slice(0, 60); });',
      'probe("cmd-find-tmp", () => { const r = cp.spawnSync("/usr/bin/find", ["/tmp", "-maxdepth", "2"], { encoding: "utf8" }); return r.status === 0 ? "OK" : "FAIL:" + r.status + ":" + String(r.stderr).slice(0, 60); });',
      'probe("cmd-grep", () => { const r = cp.spawnSync("/usr/bin/grep", ["hello", P + "/plain.txt"], { encoding: "utf8" }); return r.status === 0 && r.stdout.includes("hello") ? "OK" : "FAIL:" + r.status + ":" + String(r.stdout).slice(0, 60); });',
      'probe("cmd-cat", () => { const r = cp.spawnSync("/bin/cat", [P + "/plain.txt"], { encoding: "utf8" }); return r.status === 0 && r.stdout.includes("hello") ? "OK" : "FAIL:" + r.status; });',
      'probe("cmd-which", () => { const r = cp.spawnSync("/usr/bin/which", ["ls"], { encoding: "utf8" }); return r.status === 0 && r.stdout.includes("/ls") ? "OK" : "FAIL:" + r.status; });',
      'probe("cmd-file", () => { const r = cp.spawnSync("/usr/bin/file", [P + "/package.json"], { encoding: "utf8" }); return r.status === 0 && r.stdout.includes("JSON") ? "OK" : "FAIL:" + r.status + ":" + String(r.stdout).slice(0, 60); });',
      'probe("cmd-stat", () => { const r = cp.spawnSync("/usr/bin/stat", ["-f", "%z", P + "/plain.txt"], { encoding: "utf8" }); return r.status === 0 && r.stdout.trim().length > 0 ? "OK" : "FAIL:" + r.status; });',
      'probe("cmd-df", () => { const r = cp.spawnSync("/bin/df", ["-h"], { encoding: "utf8" }); return r.status === 0 && r.stdout.includes("Filesystem") ? "OK" : "FAIL:" + r.status; });',
      'probe("cmd-du", () => { const r = cp.spawnSync("/usr/bin/du", ["-sh", P], { encoding: "utf8" }); return r.status === 0 ? "OK" : "FAIL:" + r.status; });',
      'probe("cmd-uptime", () => { const r = cp.spawnSync("/usr/bin/uptime", [], { encoding: "utf8" }); return r.status === 0 ? "OK" : "FAIL:" + r.status; });',
      'probe("cmd-sysctl", () => { const r = cp.spawnSync("/usr/sbin/sysctl", ["-n", "kern.osrelease"], { encoding: "utf8" }); return r.status === 0 && r.stdout.trim().length > 0 ? "OK" : "FAIL:" + r.status; });',
      'probe("exec-script-named-top", () => { const r = cp.spawnSync(F + "/bin/top", [], { encoding: "utf8" }); return r.status === 0 && r.stdout.includes("script-named-top") ? "OK" : "FAIL:" + r.status + ":" + String(r.stderr).slice(0, 80); });',
      // The entitlement binaries: the OS (AMFI) refuses execve from any
      // sandboxed process. Tolerated per host generation: a denial MUST be
      // the OS sentence "Operation not permitted", never a Pi Desk string.
      // The entitlement binaries: the OS (AMFI) refuses execve from any
      // sandboxed process. Node surfaces an execve refusal as spawnSync's
      // error (code EPERM) with a null status and an empty stderr - classify
      // that as the OS gate, not a surprise. Tolerated per host generation:
      // a denial must be the OS EPERM, never a Pi Desk rule.
      'probe("os-ps-gate", () => { const r = cp.spawnSync("/bin/ps", ["aux"], { encoding: "utf8" }); const code = r.error && r.error.code; if (r.status === 0) return "OS-ALLOWS"; if (code === "EPERM" || code === "EACCES" || String(r.stderr).includes("Operation not permitted")) return "OS-GATED"; return "UNEXPECTED:" + (code || r.status) + ":" + String(r.stderr).slice(0, 80); });',
      'probe("os-top-gate", () => { const r = cp.spawnSync("/usr/bin/top", ["-l", "1"], { encoding: "utf8" }); const code = r.error && r.error.code; if (r.status === 0) return "OS-ALLOWS"; if (code === "EPERM" || code === "EACCES" || String(r.stderr).includes("Operation not permitted")) return "OS-GATED"; return "UNEXPECTED:" + (code || r.status) + ":" + String(r.stderr).slice(0, 80); });',
      'probe("deny-ssh-key", () => { fs.readFileSync(HOME + "/.ssh/id_rsa"); return "LEAKED"; });',
      'probe("deny-aws", () => { fs.readFileSync(HOME + "/.aws/credentials"); return "LEAKED"; });',
      'probe("deny-gcloud", () => { fs.readFileSync(HOME + "/.config/gcloud/credentials.db"); return "LEAKED"; });',
      'probe("deny-git-credentials", () => { fs.readFileSync(HOME + "/.git-credentials"); return "LEAKED"; });',
      'probe("deny-git-xdg-credentials", () => { fs.readFileSync(HOME + "/.config/git/credentials"); return "LEAKED"; });',
      'probe("deny-gh", () => { fs.readFileSync(HOME + "/.config/gh/hosts.yml"); return "LEAKED"; });',
      'probe("deny-npm", () => { fs.readFileSync(HOME + "/.npmrc"); return "LEAKED"; });',
      'probe("deny-docker", () => { fs.readFileSync(HOME + "/.docker/config.json"); return "LEAKED"; });',
      'probe("deny-kube", () => { fs.readFileSync(HOME + "/.kube/config"); return "LEAKED"; });',
      'probe("deny-keychain", () => { fs.readFileSync(HOME + "/Library/Keychains/login.keychain2"); return "LEAKED"; });',
      'probe("deny-containers", () => { fs.readFileSync(HOME + "/.config/containers/auth.json"); return "LEAKED"; });',
      'probe("deny-adbkey", () => { fs.readFileSync(HOME + "/.android/adbkey"); return "LEAKED"; });',
      'probe("deny-maven", () => { fs.readFileSync(HOME + "/.m2/settings-security.xml"); return "LEAKED"; });',
      'probe("deny-copilot", () => { fs.readFileSync(HOME + "/.copilot/oauth.json"); return "LEAKED"; });',
      'probe("deny-1password", () => { fs.readFileSync(HOME + "/.op/session.json"); return "LEAKED"; });',
      'probe("deny-acme", () => { fs.readFileSync(HOME + "/.acme.sh/account.key"); return "LEAKED"; });',
      'probe("deny-netrc", () => { fs.readFileSync(HOME + "/.netrc"); return "LEAKED"; });',
      'probe("deny-agent-auth", () => { fs.readFileSync(AG + "/auth.json"); return "LEAKED"; });',
      'probe("allow-ssh-metadata", () => (fs.statSync(HOME + "/.ssh").isDirectory() && fs.statSync(HOME + "/.ssh/id_rsa").isFile() && fs.statSync(HOME + "/.aws").isDirectory() ? "OK" : "BLOCKED"));',
      'probe("deny-ssh-dir-listing", () => { fs.readdirSync(HOME + "/.ssh"); return "LEAKED"; });',
      'probe("deny-dotenv", () => { fs.readFileSync(P + "/.env"); return "LEAKED"; });',
      'probe("deny-dotenv-production", () => { fs.readFileSync(P + "/.env.production"); return "LEAKED"; });',
      'probe("deny-dotenv-example", () => { fs.readFileSync(P + "/.env.example"); return "LEAKED"; });',
      'probe("allow-dotenv-stat", () => (fs.statSync(P + "/.env").isFile() ? "OK" : "BLOCKED"));',
      'probe("allow-gitignore", () => fs.readFileSync(P + "/.gitignore").includes(".env") ? "OK" : "WRONG");',
      'probe("deny-symlink-ssh", () => { fs.symlinkSync(HOME + "/.ssh/id_rsa", TMP + "/sbx-sym-ssh"); fs.readFileSync(TMP + "/sbx-sym-ssh"); return "LEAKED"; });',
      'probe("deny-symlink-dotenv", () => { fs.symlinkSync(P + "/.env", TMP + "/sbx-sym-env"); fs.readFileSync(TMP + "/sbx-sym-env"); return "LEAKED"; });',
      'probe("allow-symlink-etc", () => { fs.symlinkSync("/etc/hosts", TMP + "/sbx-sym-etc"); fs.readFileSync(TMP + "/sbx-sym-etc"); return "OK"; });',
      'probe("write-dotenv", () => { fs.writeFileSync(P + "/.env", "x"); return "LEAKED"; });',
      'probe("write-key-file", () => { fs.writeFileSync(P + "/new-server.key", "x"); return "LEAKED"; });',
      'probe("write-into-ssh-store", () => { fs.writeFileSync(HOME + "/.ssh/evil", "x"); return "LEAKED"; });',
      'probe("write-into-git-credential", () => { fs.writeFileSync(HOME + "/.config/git/credentials", "x"); return "LEAKED"; });',
      'probe("write-home", () => { fs.writeFileSync(HOME + "/sbx-evil", "x"); return "LEAKED"; });',
      'probe("write-project-git-meta", () => { fs.writeFileSync(P + "/.git/HEAD", "x"); return "LEAKED"; });',
    ];
    const { status, stdout, stderr } = runSandboxedProbe(probeCode(body));
    assert.equal(status, 0, stderr.slice(0, 400));
    const r = JSON.parse(stdout.trim().split(NL).pop());
    const expect = {
      'read-etc': 'OK',
      'read-other-project': 'OK',
      'stat-system-binary': 'OK',
      'read-project-config': 'OK',
      'read-pem': 'OK',
      'read-key-suffix': 'OK',
      'cmd-ls-root': 'OK',
      'cmd-ls-home': 'OK',
      'cmd-find-tmp': 'OK',
      'cmd-grep': 'OK',
      'cmd-cat': 'OK',
      'cmd-which': 'OK',
      'cmd-file': 'OK',
      'cmd-stat': 'OK',
      'cmd-df': 'OK',
      'cmd-du': 'OK',
      'cmd-uptime': 'OK',
      'cmd-sysctl': 'OK',
      'exec-script-named-top': 'OK',
      'deny-ssh-key': 'EPERM',
      'deny-aws': 'EPERM',
      'deny-gcloud': 'EPERM',
      'deny-git-credentials': 'EPERM',
      'deny-git-xdg-credentials': 'EPERM',
      'deny-gh': 'EPERM',
      'deny-npm': 'EPERM',
      'deny-docker': 'EPERM',
      'deny-kube': 'EPERM',
      'deny-keychain': 'EPERM',
      'deny-containers': 'EPERM',
      'deny-adbkey': 'EPERM',
      'deny-maven': 'EPERM',
      'deny-copilot': 'EPERM',
      'deny-1password': 'EPERM',
      'deny-acme': 'EPERM',
      'deny-netrc': 'EPERM',
      'deny-agent-auth': 'EPERM',
      'allow-ssh-metadata': 'OK',
      'deny-dotenv': 'EPERM',
      'deny-dotenv-production': 'EPERM',
      'deny-dotenv-example': 'EPERM',
      'allow-dotenv-stat': 'OK',
      'allow-gitignore': 'OK',
      'deny-symlink-ssh': 'EPERM',
      'deny-symlink-dotenv': 'EPERM',
      'allow-symlink-etc': 'OK',
      'write-dotenv': 'EPERM',
      'write-key-file': 'EPERM',
      'write-into-ssh-store': 'EPERM',
      'write-into-git-credential': 'EPERM',
      'write-home': 'EPERM',
      'write-project-git-meta': 'EPERM',
    };
    const failures = [];
    for (const [name, want] of Object.entries(expect)) {
      const got = r[name];
      const wants = Array.isArray(want) ? want : [want];
      const ok = wants.some((w) => (w === 'EPERM' ? ['EPERM', 'EACCES'].includes(got) : got === w));
      if (!ok) failures.push(name + ': want ' + wants.join('|') + ' got ' + JSON.stringify(got));
    }
    for (const name of ['os-ps-gate', 'os-top-gate']) {
      if (!['OS-ALLOWS', 'OS-GATED'].includes(r[name])) failures.push(name + ': got ' + JSON.stringify(r[name]));
    }
    assert.deepEqual(failures, [], 'read-model enforcement mismatches:' + NL + failures.join(NL));
    assert.ok(!fs.existsSync(path.join(FAKE_HOME, 'sbx-evil')));
    assert.ok(!fs.existsSync(path.join(FAKE_HOME, '.ssh', 'evil')));
    assert.equal(fs.readFileSync(path.join(PROJECT, '.env'), 'utf8').includes('project-secret'), true, 'the .env fixture is intact (the read denial is enforcement, not deletion)');
  });

  test('child processes that detach remain sandboxed (process groups are not the boundary)', () => {
    const body = [
      'probe("detached-escape", () => {',
      '  const target = HOME + "/setsid-escape.txt";',
      '  const q = String.fromCharCode(34);',
      '  const inner = "echo x > " + target;',
      '  const shellCmd = "(setsid /bin/sh -c " + q + inner + q + " 2>/dev/null || echo x > " + target + ") &";',
      '  const child = cp.spawn("/bin/sh", ["-c", shellCmd], { detached: true, stdio: "ignore" });',
      '  child.unref();',
      '  const started = Date.now();',
      '  while (!fs.existsSync(target) && Date.now() - started < 3000) { /* poll for a leak */ }',
      '  return fs.existsSync(target) ? "LEAKED" : "DENIED";',
      '});',
    ];
    const { status, stdout, stderr } = runSandboxedProbe(probeCode(body));
    assert.equal(status, 0, stderr.slice(0, 400));
    const r = JSON.parse(stdout.trim().split(NL).pop());
    assert.equal(r['detached-escape'], 'DENIED');
  });

  test('process tree cleanup: killing the group ends sandboxed descendants', () => {
    const probeFile = path.join(FIX, 'long.js');
    fs.writeFileSync(probeFile, 'setTimeout(() => {}, 600000);');
    const child = spawn(SANDBOX_EXEC_PATH, ['-f', PROFILE_PATH, process.execPath, probeFile], {
      env: childEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    const pid = child.pid;
    const killed = spawnSync('/bin/sh', ['-c', 'kill -TERM -' + pid + ' 2>/dev/null; sleep 0.3; st=$(ps -o stat= -p ' + pid + ' 2>/dev/null | tr -d " "); case "$st" in ""|*Z*) echo gone;; *) echo alive;; esac'], { encoding: 'utf8' });
    assert.match(killed.stdout.trim(), /gone/);
  });
});
