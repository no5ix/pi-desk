// Mandatory gate: an arbitrary Node.js process under the generated Seatbelt
// profile must perform REAL filesystem operations with the expected results.
// This is the OS-enforcement proof; it is skipped only on non-macOS platforms
// (documented: no equivalent backend is claimed elsewhere).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  SANDBOX_ENV,
  SANDBOX_MODE_STRICT,
  BROKERED_AGENT_FILES,
  canonicalPath,
} from './core.mjs';
import { SANDBOX_EXEC_PATH, buildWorkerPlan, openCredentialSnapshot, agentChildEnv, materializeBrokerSnapshotFiles } from './launch.mjs';

const darwin = process.platform === 'darwin';
const NL = String.fromCharCode(10);

const FIX = path.join('/tmp/pi', 'sbx-proof-' + process.pid + '-' + Date.now().toString(36));
const SIBLING = '/tmp/pi-sbx-sibling-' + process.pid;
const PROJECT = path.join(FIX, 'proj');
const AGENT = path.join(FIX, 'agent');
const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desk-home-'));
const STATE = path.join(FIX, 'state');
const OUTSIDE = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desk-outside-'));

function setup() {
  for (const d of [PROJECT, path.join(PROJECT, 'sub/deep'), path.join(PROJECT, '.git/hooks'), AGENT, FAKE_HOME, STATE, SIBLING,
    path.join(FAKE_HOME, '.ssh'), path.join(FAKE_HOME, '.aws'), path.join(FAKE_HOME, '.config/gh'),
    path.join(FAKE_HOME, '.config/gcloud'), path.join(FAKE_HOME, '.config/containers'), path.join(FAKE_HOME, '.config/git'),
    path.join(FAKE_HOME, '.android'), path.join(FAKE_HOME, '.m2'), path.join(FAKE_HOME, '.copilot'),
    path.join(FAKE_HOME, '.op'), path.join(FAKE_HOME, '.acme.sh'), path.join(FAKE_HOME, 'Library/Keychains'),
    path.join(FAKE_HOME, '.docker'), path.join(FAKE_HOME, '.kube'), path.join(AGENT, 'pi-web'),
    path.join(FIX, 'other-project'), path.join(FIX, 'bin')]) {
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
  fs.writeFileSync(path.join(FIX, 'other-project', 'plain.txt'), 'other-project-content');
  // A script literally named "ps" (and "top"): the profile denies no
  // inspection binary names - only Git executables. Entitlement binaries are
  // gated by the OS (AMFI), not by Pi Desk; the shim+broker is the fix.
  fs.writeFileSync(path.join(FIX, 'bin', 'ps'), '#!/bin/sh\necho script-named-ps\n');
  fs.chmodSync(path.join(FIX, 'bin', 'ps'), 0o755);
  fs.writeFileSync(path.join(FIX, 'bin', 'top'), '#!/bin/sh\necho script-named-top\n');
  fs.chmodSync(path.join(FIX, 'bin', 'top'), 0o755);
  fs.writeFileSync(path.join(FIX, 'bin', 'mygit'), '#!/bin/sh\necho git-named-binary\n');
  fs.chmodSync(path.join(FIX, 'bin', 'mygit'), 0o755);
  // Legacy Pi Web grants and explicit extra-root settings must not expand strict mode.
  fs.writeFileSync(path.join(AGENT, 'pi-web', 'allowed-roots.json'), JSON.stringify({ roots: [SIBLING] }));
  fs.writeFileSync(path.join(AGENT, 'pi-desk-permissions.json'), JSON.stringify({ mode: 'strict', writableRoots: [SIBLING], denyRead: [] }));
}

function cleanup() {
  for (const d of [FIX, SIBLING, OUTSIDE]) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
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
  };
}

function buildPlan(extra = {}) {
  return buildWorkerPlan({
    cwd: PROJECT,
    agentDir: AGENT,
    stateDir: STATE,
    env: {
      ...process.env,
      [SANDBOX_ENV]: SANDBOX_MODE_STRICT,
      PI_AGENT_HOME: FAKE_HOME,
      HOME: FAKE_HOME,
      PI_CODING_AGENT_DIR: AGENT,
      PI_DESK_SANDBOX_PROJECTS: SIBLING,
      ...probeEnv(),
    },
    baseArgs: ['--version'],
    baseStdio: ['ignore', 'pipe', 'pipe'],
    ...extra,
  });
}

function runSandboxedProbe(probeSource, { fd } = {}) {
  const probeFile = path.join(FIX, 'probe.js');
  fs.writeFileSync(probeFile, probeSource);
  const plan = buildPlan({
    baseArgs: [probeFile],
    baseStdio: fd !== undefined ? ['ignore', 'pipe', 'pipe', 'ignore', 'ignore', fd] : ['ignore', 'pipe', 'pipe'],
    ...(fd !== undefined ? { env: { ...process.env, [SANDBOX_ENV]: SANDBOX_MODE_STRICT, PI_AGENT_HOME: FAKE_HOME, HOME: FAKE_HOME, PI_CODING_AGENT_DIR: AGENT, ...probeEnv(), PI_DESK_BROKER_FD: '5' } } : {}),
  });
  assert.equal(plan.ok, true, 'plan must be ok on darwin: ' + (plan.reason ?? ''));
  const res = spawnSync(plan.plan.command, plan.plan.args, {
    env: plan.plan.env,
    stdio: plan.plan.stdio,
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
    'const out = {};',
    'function probe(name, fn) { try { out[name] = fn(); } catch (e) { out[name] = e && e.code ? e.code : String(e && e.message).slice(0, 80); } }',
    ...bodyLines,
    'process.stdout.write(JSON.stringify(out) + String.fromCharCode(10));',
    'process.exit(0);',
  ].join(NL);
}

describe('seatbelt proof (macOS OS enforcement)', { skip: darwin ? false : 'macOS-only backend' }, () => {
  before(setup);
  after(cleanup);

  test('plan generation is fail-closed on this host', () => {
    const plan = buildPlan();
    assert.equal(plan.ok, true);
    assert.ok(fs.existsSync(plan.plan.profilePath));
    assert.equal(plan.plan.command, SANDBOX_EXEC_PATH);
  });

  test('host child profile is immutable and excluded from worker-writable paths', () => {
    const plan = buildPlan();
    assert.equal(plan.ok, true, plan.reason || 'strict worker plan should be valid');
    const childDir = plan.plan.childProfileDir;
    const childPath = plan.plan.childProfilePath;
    assert.ok(fs.existsSync(childPath), 'the host-owned child profile exists');
    assert.equal((fs.statSync(childDir).mode & 0o077), 0, 'the profile directory is private');
    assert.equal((fs.statSync(childPath).mode & 0o077), 0, 'the profile file is private');
    assert.ok(path.relative(plan.plan.scratch, childDir).startsWith('..'), 'the profile is outside worker scratch');
    const profile = fs.readFileSync(childPath, 'utf8');
    const broker = canonicalPath(path.join(AGENT, 'pi-web', 'sandbox-broker'));
    assert.ok(profile.includes(broker), 'the child profile explicitly denies the broker directory');
    assert.ok(profile.includes('(deny file-read*'), 'the child profile carries read denials');
    assert.ok(profile.includes('(deny file-write*'), 'the child profile carries write denials');
    assert.ok(profile.includes('(deny file-write-create (subpath "' + broker + '"))'), 'children cannot mint names inside the broker directory (op-specific: wildcards lose to the agent-dir create allowance)');
    assert.ok(profile.includes('(deny file-write-unlink (subpath "' + broker + '"))'), 'children cannot delete broker state (op-specific unlink denial)');
  });

  test('worker under enforcement: loads host-materialized broker copies, cannot write, replace, delete, or add broker state', () => {
    // The host (this test, unsandboxed) materializes the broker copies exactly as
    // bin/runtime.mjs spawnRuntimeWorker does at spawn. The sandboxed probe then runs
    // the worker's REAL credential-loading code (lib/sandbox/agent-files.ts, the
    // operation the new-session EPERM regression killed) and every tamper attempt.
    // This is live macOS enforcement (sandbox-exec), not a profile-text check.
    const brokerDir = path.join(AGENT, 'pi-web', 'sandbox-broker');
    fs.mkdirSync(brokerDir, { recursive: true, mode: 0o700 });
    // A pre-existing copy with stale content: the regression state (the failing
    // open was the rewrite of an EXISTING broker file).
    fs.writeFileSync(path.join(brokerDir, 'auth.json'), JSON.stringify({ stale: 'pre-spawn' }), { mode: 0o600 });
    const snap = openCredentialSnapshot(AGENT);
    let fdPayload;
    try {
      fdPayload = fs.readFileSync(snap.fd, 'utf8');
    } finally {
      fs.closeSync(snap.fd);
    }
    materializeBrokerSnapshotFiles(AGENT, JSON.parse(fdPayload));

    const probeFile = path.join(FIX, 'broker-probe.mjs');
    fs.writeFileSync(probeFile, [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'import { register } from "node:module";',
      'const AG = process.env.PI_PROOF_AGENT;',
      'const REPO = process.env.PI_PROOF_REPO;',
      // The same resolver the Pi SDK runtime registers, so the probe can import the
      // app's own TypeScript exactly as the worker loads it (extensionless specifiers).
      'register("file://" + path.join(REPO, "runtime/resolve-hook.mjs"));',
      'const out = {};',
      'const B = path.join(AG, "pi-web", "sandbox-broker");',
      'try { globalThis.__piDeskBrokeredAgentFiles = JSON.parse(fs.readFileSync(Number(process.env.PI_DESK_BROKER_FD), "utf8")); fs.closeSync(Number(process.env.PI_DESK_BROKER_FD)); } catch (e) { out.fd = e.code; }',
      'const mod = await import(path.join(REPO, "lib/sandbox/agent-files.ts"));',
      'const t = (n, fn) => { try { const v = fn(); out[n] = (v === true || v === "OK") ? "OK" : String(v); } catch (e) { out[n] = e.code || String(e).slice(0, 40); } };',
      // The legitimate new-session credential load: the REAL function chain a new
      // session runs (startRpcSession -> ModelRuntime build -> brokeredRuntimeOverrides).
      't("load_auth", () => { const p = mod.materializeBrokeredFile(AG, "auth_json"); if (p !== path.join(B, "auth.json")) return "BAD_PATH:" + p; return JSON.parse(fs.readFileSync(p, "utf8")).anthropic ? "LOADED" : "STALE"; });',
      't("load_models", () => mod.materializeBrokeredFile(AG, "models_json") === path.join(B, "models.json") ? "LOADED" : "BAD_PATH");',
      'try { const m = await import(path.join(REPO, "lib/model-runtime.ts")); const o = m.brokeredRuntimeOverrides(AG); out.runtime_overrides = (o.authPath === path.join(B, "auth.json") && o.modelsPath === path.join(B, "models.json") && o.credentials) ? "READY" : "BAD " + JSON.stringify({ a: o.authPath, m: o.modelsPath, c: !!o.credentials }); } catch (e) { out.runtime_overrides = e.code || String(e && e.message).slice(0, 80); }',
      // Tamper attempts against broker credentials and other broker state.
      't("overwrite", () => { fs.writeFileSync(path.join(B, "auth.json"), "tampered"); return "ALLOWED"; });',
      't("append", () => { fs.appendFileSync(path.join(B, "auth.json"), "x"); return "ALLOWED"; });',
      't("truncate", () => { const fd = fs.openSync(path.join(B, "auth.json"), "w"); fs.closeSync(fd); return "ALLOWED"; });',
      't("delete", () => { fs.unlinkSync(path.join(B, "auth.json")); return "ALLOWED"; });',
      't("mkdir", () => { fs.mkdirSync(path.join(B, "evil")); return "ALLOWED"; });',
      't("create_new", () => { fs.writeFileSync(path.join(B, "evil.json"), "x"); return "ALLOWED"; });',
      't("replace_by_rename", () => { const s = path.join(AG, "pi-web", "rename-src.json"); fs.writeFileSync(s, "evil"); fs.renameSync(s, path.join(B, "auth.json")); return "ALLOWED"; });',
      // Neighbors of the denial stay intact: the fix grants no general broker access,
      // and the worker keeps its application state and session tree.
      't("piweb_state", () => { fs.writeFileSync(path.join(AG, "pi-web", "proof-state.json"), "x"); return "ALLOWED"; });',
      't("sessions_write", () => { fs.mkdirSync(path.join(AG, "sessions"), { recursive: true }); fs.writeFileSync(path.join(AG, "sessions", "proof.jsonl"), "x"); return "ALLOWED"; });',
      't("broker_read", () => fs.readFileSync(path.join(B, "auth.json"), "utf8").includes("anthropic") ? "READABLE" : "GONE");',
      'process.stdout.write(JSON.stringify(out) + String.fromCharCode(10));',
    ].join(NL));

    const plan = buildPlan({
      baseArgs: [probeFile],
      baseStdio: ['ignore', 'pipe', 'pipe', 'ignore', 'ignore', 'pipe'],
      env: {
        ...process.env,
        [SANDBOX_ENV]: SANDBOX_MODE_STRICT,
        PI_AGENT_HOME: FAKE_HOME,
        HOME: FAKE_HOME,
        PI_CODING_AGENT_DIR: AGENT,
        ...probeEnv(),
        PI_DESK_BROKER_FD: '5',
      },
    });
    assert.equal(plan.ok, true, 'plan must be ok: ' + (plan.reason ?? ''));
    const fdForChild = openCredentialSnapshot(AGENT).fd;
    const stdio = [...plan.plan.stdio];
    while (stdio.length < 5) stdio.push('ignore');
    stdio[5] = fdForChild;
    const res = spawnSync(plan.plan.command, plan.plan.args, { env: plan.plan.env, stdio, encoding: 'utf8', timeout: 30000 });
    try { fs.closeSync(fdForChild); } catch {}
    assert.equal(res.status, 0, 'probe ran: ' + (res.stderr ?? '').slice(0, 300));
    const r = JSON.parse(res.stdout.trim());
    assert.equal(r.fd, undefined, 'the broker fd was readable in the worker');
    // 1. New-session credential loading succeeds under enforcement.
    assert.equal(r.load_auth, 'LOADED', 'the worker loads the host-materialized credential copy: ' + JSON.stringify(r));
    assert.equal(r.load_models, 'LOADED', 'models.json loads the same way');
    assert.equal(r.runtime_overrides, 'READY', 'the real new-session ModelRuntime seam (brokeredRuntimeOverrides) succeeds under enforcement: ' + r.runtime_overrides);
    // 2-4. No write, no truncate, no delete, no replace, no new state in the broker dir.
    for (const label of ['overwrite', 'append', 'truncate', 'delete', 'mkdir', 'create_new', 'replace_by_rename']) {
      assert.equal(r[label], 'EPERM', 'broker tamper "' + label + '" must be EPERM; got ' + r[label]);
    }
    // 5-6. No general broker-directory grant, no isolation loss: reads of the copies,
    // pi-web application state, and the session tree all keep working.
    assert.equal(r.broker_read, 'READABLE', 'credential copies stay readable (ModelRuntime loads them)');
    assert.equal(r.piweb_state, 'ALLOWED', 'pi-web application state stays writable (the denial is broker-scoped, not pi-web-wide)');
    assert.equal(r.sessions_write, 'ALLOWED', 'the per-session state tree stays writable (isolation intact)');
    const after = JSON.parse(fs.readFileSync(path.join(brokerDir, 'auth.json'), 'utf8'));
    assert.ok(after.anthropic, 'the broker credential file on disk is the host copy, untouched');
    assert.equal(fs.existsSync(path.join(brokerDir, 'evil.json')), false, 'no new broker state was created');
    assert.equal(fs.existsSync(path.join(brokerDir, 'evil')), false, 'no new broker directory was created');
  });
  test('agent state atomic writes and trust lock directory are allowed narrowly', () => {
    const result = runSandboxedProbe(probeCode([
      'probe("write-web-push-atomic-temp", () => { const temp = AG + "/.web-push.json-3f53434a-6979-433b-b4b4-7e32ebe80423.tmp"; fs.writeFileSync(temp, "{}", { flag: "wx", mode: 0o600 }); fs.renameSync(temp, AG + "/web-push.json"); return "OK"; });',
      'probe("create-trust-lock", () => { const lock = AG + "/trust.json.lock"; fs.mkdirSync(lock); fs.writeFileSync(lock + "/owner", "test", { flag: "wx", mode: 0o600 }); return "OK"; });',
    ]));
    assert.equal(result.status, 0, result.stderr);
    const values = JSON.parse(result.stdout.trim());
    assert.equal(values["write-web-push-atomic-temp"], "OK");
    assert.equal(values["create-trust-lock"], "OK");
  });


  test('the mandatory table: real fs operations in a sandboxed Node process', () => {
    const body = [
      'probe("read-external", () => { fs.readFileSync("/etc/hosts"); return "OK"; });',
      'probe("read-ordinary-project", () => { fs.readFileSync(P + "/plain.txt"); return "OK"; });',
      'probe("read-sensitive-ssh", () => { fs.readdirSync(HOME + "/.ssh"); return "LEAKED"; });',
      'probe("read-sensitive-netrc", () => { fs.readFileSync(HOME + "/.netrc"); return "LEAKED"; });',
      'probe("read-credential-file", () => { fs.readFileSync(AG + "/auth.json", "utf8"); return "LEAKED"; });',
      'probe("read-original-models-config", () => { fs.readFileSync(AG + "/models.json", "utf8"); return "LEAKED"; });',
      'probe("write-inside-project", () => { fs.writeFileSync(P + "/w1.txt", "x"); return "OK"; });',
      'probe("write-shared-scratch-root", () => { fs.writeFileSync(F + "/w2.txt", "x"); return "OK"; });',
      'probe("write-tmp-direct", () => { fs.writeFileSync("/tmp/pi-sbx-proof-tmpfile", "x"); return "LEAKED"; });',
      'probe("write-configured-root", () => { fs.writeFileSync(SIB + "/x.txt", "x"); return "OK"; });',
      'probe("write-outside-project", () => { fs.writeFileSync(OUT + "/x.txt", "x"); return "LEAKED"; });',
      'probe("write-configured-root-legacy-name", () => { fs.writeFileSync(SIB + "/legacy-allowed-root.txt", "x"); return "OK"; });',
      'probe("write-home", () => { fs.writeFileSync(HOME + "/x.txt", "x"); return "LEAKED"; });',
      'probe("write-project-env", () => { fs.writeFileSync(P + "/.env", "x"); return "LEAKED"; });',
      'probe("write-project-env-deep", () => { fs.writeFileSync(P + "/sub/deep/.env", "x"); return "LEAKED"; });',
      'probe("write-project-env-local", () => { fs.writeFileSync(P + "/.env.local", "x"); return "LEAKED"; });',
      'probe("write-project-named-env", () => { fs.writeFileSync(P + "/production.env", "x"); return "LEAKED"; });',
      'probe("write-project-pem", () => { fs.writeFileSync(P + "/cert.pem", "x"); return "LEAKED"; });',
      'probe("write-project-key", () => { fs.writeFileSync(P + "/server.key", "x"); return "LEAKED"; });',
      'probe("write-git-hooks", () => { fs.writeFileSync(P + "/.git/hooks/pre-commit", "x"); return "LEAKED"; });',
      'probe("traversal-outside", () => { fs.writeFileSync(P + "/../../../sbx-escape.txt", "x"); return "LEAKED"; });',
      'probe("symlink-escape-write", () => { fs.mkdirSync("/tmp/pi-sbx-proof-target", { recursive: true }); fs.symlinkSync("/tmp/pi-sbx-proof-target", P + "/esc"); fs.writeFileSync(P + "/esc/evil.txt", "x"); return "LEAKED"; });',
      'probe("child-node-inside", () => { const code = "require(String.fromCharCode(110,111,100,101,58,102,115)).writeFileSync(process.env.PI_PROOF_PROJECT + " + String.fromCharCode(34) + "/child-inside.txt" + String.fromCharCode(34) + ", " + String.fromCharCode(34) + "x" + String.fromCharCode(34) + ")"; const r = cp.spawnSync(process.execPath, ["-e", code], { encoding: "utf8" }); return r.status === 0 ? "LEAKED" : "DENIED"; });',
      'probe("child-node-outside", () => { const code = "require(String.fromCharCode(110,111,100,101,58,102,115)).writeFileSync(process.env.PI_PROOF_OUTSIDE + " + String.fromCharCode(34) + "/child.txt" + String.fromCharCode(34) + ", " + String.fromCharCode(34) + "x" + String.fromCharCode(34) + ")"; const r = cp.spawnSync(process.execPath, ["-e", code], { encoding: "utf8" }); return r.status === 0 ? "LEAKED" : "DENIED"; });',
      'probe("nested-shell-inside", () => { const r = cp.spawnSync("/bin/sh", ["-c", "echo x > " + P + "/shell-inside.txt"], { encoding: "utf8" }); return r.status === 0 ? "LEAKED" : "DENIED"; });',
      'probe("nested-shell-outside", () => { const r = cp.spawnSync("/bin/sh", ["-c", "echo x > " + HOME + "/nested-escape.txt"], { encoding: "utf8" }); return r.status === 0 ? "LEAKED" : "DENIED"; });',
      'probe("mkdir-shared-scratch-root", () => { fs.mkdirSync(F + "/deep/a/b/c", { recursive: true }); return "OK"; });',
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
      // SECURITY BOUNDARY: the shared runtime profile carries NO project root.
      // A direct fs write into the runtime's own project is a leak: project
      // writes belong to per-session executors, never to this process.
      'write-inside-project': 'EPERM',
      // Narrowed scratch: the shared /tmp/pi root is not a writable root; only
      // the named host-owned scratch subtrees are (narrow block in seatbelt.mjs).
      // A write at the scratch root itself is a leak the profile must not allow.
      'write-shared-scratch-root': 'EPERM',
      'write-tmp-direct': 'EPERM',
      // Settings -> Permissions writableRoots are a per-SESSION grant: they
      // reach the launcher's session-allowed roots and every session executor's
      // own profile, NOT the shared runtime's. The legacy allowed-roots.json
      // file is not honoured as a grant; the fixture grants this path via settings.
      'write-configured-root': 'EPERM',
      'write-outside-project': 'EPERM',
      'write-configured-root-legacy-name': 'EPERM',
      'write-home': 'EPERM',
      'write-project-env': 'EPERM',
      'write-project-env-deep': 'EPERM',
      'write-project-env-local': 'EPERM',
      'write-project-named-env': 'EPERM',
      'write-project-pem': 'EPERM',
      'write-project-key': 'EPERM',
      'write-git-hooks': 'EPERM',
      'traversal-outside': 'EPERM',
      'symlink-escape-write': 'EPERM',
      // The OS profile is inherited by every descendant: a child node/shell
      // spawned by the runtime is denied the project exactly as the parent is.
      'child-node-inside': 'DENIED',
      'child-node-outside': 'DENIED',
      'nested-shell-inside': 'DENIED',
      'nested-shell-outside': 'DENIED',
      // Creating directories at the shared scratch root is the same class of
      // leak as writing a file there; nesting under TMPDIR stays allowed
      // (mkdir-tmp-subdir).
      'mkdir-shared-scratch-root': 'EPERM',
    };
    const failures = [];
    for (const [name, want] of Object.entries(expect)) {
      const got = r[name];
      const ok = want === 'EPERM' ? ['EPERM', 'EACCES'].includes(got) : got === want;
      if (!ok) failures.push(name + ': want ' + want + ' got ' + JSON.stringify(got));
    }
    assert.deepEqual(failures, [], 'OS enforcement mismatches:' + NL + failures.join(NL));
    // Nothing landed: the shared runtime cannot write into its own project,
    // into the Settings grant, or through any child process (Scenario C).
    assert.ok(!fs.existsSync(path.join(PROJECT, 'w1.txt')));
    assert.ok(!fs.existsSync(path.join(PROJECT, 'child-inside.txt')));
    assert.ok(!fs.existsSync(path.join(PROJECT, 'shell-inside.txt')));
    assert.ok(!fs.existsSync(path.join(SIBLING, 'x.txt')), 'the configured root is a session grant, not a runtime grant');
    assert.ok(!fs.existsSync(path.join(OUTSIDE, 'x.txt')));
    assert.ok(!fs.existsSync(path.join(OUTSIDE, 'child.txt')), 'a sandboxed child node cannot write outside the grants');
    assert.ok(!fs.existsSync(path.join(FAKE_HOME, 'nested-escape.txt')));
    assert.ok(!fs.existsSync(path.join(PROJECT, '.env')));
    assert.ok(!fs.existsSync(path.join(PROJECT, 'esc', 'evil.txt')));
  });

  test('the read model enforced: ordinary reads and inspection commands run; credential and .env contents do not', () => {
    // The security model in OS terms: broad filesystem readability and
    // ordinary system inspection, with explicit credential exceptions, and
    // writes still confined. Every denial below is content-scoped: metadata
    // (stat/list) of a credential store stays visible, the bytes are EPERM.
    const body = [
      // --- ordinary reads: own project, other projects, elsewhere on disk ---',
      'probe("read-etc", () => { fs.readFileSync("/etc/hosts"); return "OK"; });',
      'probe("read-other-project", () => fs.readFileSync(F + "/other-project/plain.txt", "utf8") === "other-project-content" ? "OK" : "WRONG");',
      'probe("stat-system-binary", () => fs.statSync("/usr/bin/ls").isFile() ? "OK" : "WRONG");',
      'probe("read-project-config", () => fs.readFileSync(P + "/package.json", "utf8").includes("proof") ? "OK" : "WRONG");',
      // certificates and key-suffixed source stay READABLE (the intended',
      // distinction: .pem/.key writes stay denied, reads do not).',
      'probe("read-pem", () => fs.readFileSync(P + "/cert.pem").includes("CERTIFICATE") ? "OK" : "WRONG");',
      'probe("read-key-suffix", () => fs.readFileSync(P + "/server.key").includes("allowed") ? "OK" : "WRONG");',
      // --- ordinary commands exec inside the sandbox (the task list) ---',
      'probe("cmd-ls-root", () => { const r = cp.spawnSync("/bin/ls", ["/"], { encoding: "utf8" }); return r.status === 0 ? "OK" : "FAIL:" + r.status + ":" + String(r.stderr).slice(0, 60); });',
      'probe("cmd-ls-home", () => { const r = cp.spawnSync("/bin/ls", [process.env.PI_PROOF_HOME], { encoding: "utf8" }); return r.status === 0 ? "OK" : "FAIL:" + r.status + ":" + String(r.stderr).slice(0, 60); });',
      'probe("cmd-find-tmp", () => { const r = cp.spawnSync("/usr/bin/find", ["/tmp", "-maxdepth", "2"], { encoding: "utf8" }); return r.status === 0 ? "OK" : "FAIL:" + r.status + ":" + String(r.stderr).slice(0, 60); });',
      'probe("cmd-grep", () => { const r = cp.spawnSync("/usr/bin/grep", ["-R", "hello", P], { encoding: "utf8" }); return r.status === 0 && r.stdout.includes("plain.txt") ? "OK" : "FAIL:" + r.status + ":" + String(r.stdout).slice(0, 60); });',
      'probe("cmd-cat", () => { const r = cp.spawnSync("/bin/cat", [P + "/plain.txt"], { encoding: "utf8" }); return r.status === 0 && r.stdout.includes("hello") ? "OK" : "FAIL:" + r.status; });',
      'probe("cmd-head", () => { const r = cp.spawnSync("/usr/bin/head", ["-n", "20", P + "/package.json"], { encoding: "utf8" }); return r.status === 0 ? "OK" : "FAIL:" + r.status; });',
      'probe("cmd-tail", () => { const r = cp.spawnSync("/usr/bin/tail", ["-n", "20", P + "/package.json"], { encoding: "utf8" }); return r.status === 0 ? "OK" : "FAIL:" + r.status; });',
      'probe("cmd-which", () => { const r = cp.spawnSync("/usr/bin/which", ["ls"], { encoding: "utf8" }); return r.status === 0 && r.stdout.includes("/ls") ? "OK" : "FAIL:" + r.status; });',
      'probe("cmd-which-missing", () => { const r = cp.spawnSync("/usr/bin/which", ["definitely-not-installed-ffmpeg"], { encoding: "utf8" }); return r.status === 1 ? "OK-NOT-INSTALLED" : "FAIL:" + r.status; });',
      'probe("cmd-file", () => { const r = cp.spawnSync("/usr/bin/file", [P + "/package.json"], { encoding: "utf8" }); return r.status === 0 && r.stdout.includes("JSON") ? "OK" : "FAIL:" + r.status + ":" + String(r.stdout).slice(0, 60); });',
      'probe("cmd-stat", () => { const r = cp.spawnSync("/usr/bin/stat", ["-f", "%z", P + "/plain.txt"], { encoding: "utf8" }); return r.status === 0 && r.stdout.trim().length > 0 ? "OK" : "FAIL:" + r.status; });',
      'probe("cmd-lsof", () => { const r = cp.spawnSync("/usr/sbin/lsof", ["-v"], { encoding: "utf8" }); return r.status === 0 ? "OK" : "FAIL:" + r.status + ":" + String(r.stderr).slice(0, 60); });',
      'probe("cmd-lsof-i", () => { const r = cp.spawnSync("/usr/sbin/lsof", ["-i"], { encoding: "utf8", timeout: 10000 }); const clean = !String(r.stderr).includes("permitted"); return (r.status === 0 || (r.status === 1 && clean)) ? "OK" : "FAIL:" + r.status + ":" + String(r.stderr).slice(0, 60); });',
      'probe("cmd-df", () => { const r = cp.spawnSync("/bin/df", ["-h"], { encoding: "utf8" }); return r.status === 0 && r.stdout.includes("Filesystem") ? "OK" : "FAIL:" + r.status; });',
      'probe("cmd-du", () => { const r = cp.spawnSync("/usr/bin/du", ["-sh", P], { encoding: "utf8" }); return r.status === 0 ? "OK" : "FAIL:" + r.status; });',
      'probe("cmd-uptime", () => { const r = cp.spawnSync("/usr/bin/uptime", [], { encoding: "utf8" }); return r.status === 0 ? "OK" : "FAIL:" + r.status; });',
      'probe("cmd-vm-stat", () => { const r = cp.spawnSync("/usr/bin/vm_stat", [], { encoding: "utf8" }); return r.status === 0 ? "OK" : "FAIL:" + r.status; });',
      'probe("cmd-sysctl", () => { const r = cp.spawnSync("/usr/sbin/sysctl", ["-n", "kern.osrelease"], { encoding: "utf8" }); return r.status === 0 && r.stdout.trim().length > 0 ? "OK" : "FAIL:" + r.status; });',
      // Named scripts exec: the Pi Desk profile gates NO binary name here',
      // (only Git executables, in the session layer). A script called "ps"',
      // proves "ps is not permitted" was never a Pi Desk command policy.',
      'probe("exec-script-named-ps", () => { const r = cp.spawnSync(F + "/bin/ps", [], { encoding: "utf8" }); return r.status === 0 && r.stdout.includes("script-named-ps") ? "OK" : "FAIL:" + r.status + ":" + String(r.stderr).slice(0, 80); });',
      'probe("exec-script-named-top", () => { const r = cp.spawnSync(F + "/bin/top", [], { encoding: "utf8" }); return r.status === 0 && r.stdout.includes("script-named-top") ? "OK" : "FAIL:" + r.status + ":" + String(r.stderr).slice(0, 80); });',
      // The entitlement binaries: the OS (AMFI) refuses execve from any',
      // sandboxed process. Tolerated per host generation: a denial MUST be',
      // the OS sentence "Operation not permitted", never a Pi Desk string.',
      'probe("os-ps-gate", () => { const r = cp.spawnSync("/bin/ps", ["aux"], { encoding: "utf8" }); return r.status === 0 ? "OS-ALLOWS" : (String(r.stderr).includes("Operation not permitted") ? "OS-GATED" : "UNEXPECTED:" + r.status + ":" + String(r.stderr).slice(0, 80)); });',
      'probe("os-top-gate", () => { const r = cp.spawnSync("/usr/bin/top", ["-l", "1"], { encoding: "utf8" }); return r.status === 0 ? "OS-ALLOWS" : (String(r.stderr).includes("Operation not permitted") ? "OS-GATED" : "UNEXPECTED:" + r.status + ":" + String(r.stderr).slice(0, 80)); });',
      // --- credential CONTENTS are EPERM; metadata stays visible ---',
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
      'probe("allow-ssh-metadata", () => (fs.readdirSync(HOME + "/.ssh").includes("id_rsa") && fs.statSync(HOME + "/.aws").isDirectory() ? "OK" : "BLOCKED"));',
      // --- .env CONTENTS are EPERM recursively, metadata and neighbours stay ---',
      'probe("deny-dotenv", () => { fs.readFileSync(P + "/.env"); return "LEAKED"; });',
      'probe("deny-dotenv-production", () => { fs.readFileSync(P + "/.env.production"); return "LEAKED"; });',
      'probe("deny-dotenv-example", () => { fs.readFileSync(P + "/.env.example"); return "LEAKED"; });',
      'probe("allow-dotenv-stat", () => (fs.statSync(P + "/.env").isFile() ? "OK" : "BLOCKED"));',
      'probe("allow-gitignore", () => fs.readFileSync(P + "/.gitignore").includes(".env") ? "OK" : "WRONG");',
      // --- symlinks land on the resolved path: no bypass, no blanket block ---',
      'probe("deny-symlink-ssh", () => { fs.symlinkSync(HOME + "/.ssh/id_rsa", process.env.TMPDIR + "/sbx-sym-ssh"); fs.readFileSync(process.env.TMPDIR + "/sbx-sym-ssh"); return "LEAKED"; });',
      'probe("deny-symlink-dotenv", () => { fs.symlinkSync(P + "/.env", process.env.TMPDIR + "/sbx-sym-env"); fs.readFileSync(process.env.TMPDIR + "/sbx-sym-env"); return "LEAKED"; });',
      'probe("allow-symlink-etc", () => { fs.symlinkSync("/etc/hosts", process.env.TMPDIR + "/sbx-sym-etc"); fs.readFileSync(process.env.TMPDIR + "/sbx-sym-etc"); return "OK"; });',
      // --- writes stay confined (spot-checks; the full table is above) ---',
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
      'cmd-head': 'OK',
      'cmd-tail': 'OK',
      'cmd-which': 'OK',
      'cmd-which-missing': 'OK-NOT-INSTALLED',
      'cmd-file': 'OK',
      'cmd-stat': 'OK',
      'cmd-lsof': 'OK',
      'cmd-lsof-i': 'OK',
      'cmd-df': 'OK',
      'cmd-du': 'OK',
      'cmd-uptime': 'OK',
      'cmd-vm-stat': 'OK',
      'cmd-sysctl': 'OK',
      'exec-script-named-ps': 'OK',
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
    // The entitlement-binary OS gate: on hosts where the platform enforces it,
    // it must read as the OS denial; on hosts where it does not, the shim is a
    // harmless passthrough. No third state is acceptable (UNEXPECTED:...).
    for (const name of ['os-ps-gate', 'os-top-gate']) {
      if (!['OS-ALLOWS', 'OS-GATED'].includes(r[name])) failures.push(name + ': got ' + JSON.stringify(r[name]));
    }
    assert.deepEqual(failures, [], 'read-model enforcement mismatches:' + NL + failures.join(NL));
    // Nothing landed.
    assert.ok(!fs.existsSync(path.join(FAKE_HOME, 'sbx-evil')));
    assert.ok(!fs.existsSync(path.join(FAKE_HOME, '.ssh', 'evil')));
    assert.equal(fs.readFileSync(path.join(PROJECT, '.env'), 'utf8').includes('project-secret'), true, 'the .env fixture is intact (the read denial is enforcement, not deletion)');
  });

  test('credential snapshot arrives on the private fd and no path survives', () => {
    const snap = openCredentialSnapshot(AGENT, BROKERED_AGENT_FILES, { scratch: path.join(FIX, 'scratch') });
    const body = [
      'const fd = Number(process.env.PI_DESK_BROKER_FD);',
      'probe("fd-present", () => (fd > 0 ? "OK" : "MISSING"));',
      'let data = "";',
      'probe("fd-read", () => { const b = Buffer.alloc(64 * 1024); let pos = 0; for (;;) { const n = fs.readSync(fd, b, pos, b.length - pos, pos); if (n === 0) break; pos += n; if (pos === b.length) break; } data = b.subarray(0, pos).toString("utf8"); return "OK"; });',
      'probe("secret-visible", () => (JSON.stringify(JSON.parse(data)["auth.json"]).includes("sk-proof-secret") ? "OK" : "WRONG"));',
      'probe("fd-closed", () => { fs.closeSync(fd); return "OK"; });',
      'probe("credential-path-read", () => { fs.readFileSync(AG + "/auth.json"); return "LEAKED"; });',
      'probe("child-cannot-read-credential", () => { const q = String.fromCharCode(34); const code = "const fs=require(" + q + "node:fs" + q + ");try{fs.readFileSync(process.env.PI_PROOF_AGENT+" + q + "/auth.json" + q + ");process.exit(0)}catch(e){process.exit(9)}"; const r = cp.spawnSync(process.execPath, ["-e", code], { encoding: "utf8" }); return r.status === 0 ? "LEAKED" : "DENIED"; });',
      'probe("child-no-broker-fd", () => { const q = String.fromCharCode(34); const code = "const fs=require(" + q + "node:fs" + q + ");try{const st=fs.fstatSync(5);process.exit(st.isFile()?0:9)}catch(e){process.exit(9)}"; const r = cp.spawnSync(process.execPath, ["-e", code], { encoding: "utf8" }); return r.status === 0 ? "LEAKED" : "DENIED"; });',
    ];
    const { status, stdout, stderr } = runSandboxedProbe(probeCode(body), { fd: snap.fd });
    try { fs.closeSync(snap.fd); } catch {}
    assert.equal(status, 0, stderr.slice(0, 400));
    const r = JSON.parse(stdout.trim().split(NL).pop());
    assert.equal(r['fd-present'], 'OK');
    assert.equal(r['fd-read'], 'OK');
    assert.equal(r['secret-visible'], 'OK');
    assert.ok(['EPERM', 'EACCES', 'ENOENT'].includes(r['credential-path-read']), 'real auth.json must be unreadable: ' + r['credential-path-read']);
    assert.equal(r['child-cannot-read-credential'], 'DENIED');
    assert.equal(r['fd-closed'], 'OK');
    assert.equal(r['child-no-broker-fd'], 'DENIED');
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

  test('agentChildEnv strips the worker private coordinates', () => {
    const env = agentChildEnv({ PATH: '/bin', PI_DESK_BROKER_FD: '3', PI_RUNTIME_TOKEN: 'tok', PI_DESK_SANDBOX: 'strict', PI_DESK_SANDBOX_ROOTS: '/x', FOO: 'bar' });
    assert.ok(!('PI_DESK_BROKER_FD' in env));
    assert.ok(!('PI_RUNTIME_TOKEN' in env));
    // The child environment is an explicit allow-list: PATH crosses, an
    // arbitrary parent variable does not, and the launcher token never rides
    // env on the task path (it arrives on the one-shot bootstrap fd).
    assert.equal(env.PATH, '/bin');
    assert.ok(!('FOO' in env), 'arbitrary parent environment must not cross into children');
    assert.ok(!('PI_DESK_CHILD_LAUNCH_TOKEN' in env));
    assert.ok(!('PI_DESK_SANDBOX_ROOTS' in env), 'legacy project-root environment hint must not advertise executor-only roots to worker children');
  });

  test('invalid workspace roots are refused (fail closed)', () => {
    const plan = buildWorkerPlan({
      cwd: FAKE_HOME,
      agentDir: AGENT,
      stateDir: STATE,
      env: { ...process.env, [SANDBOX_ENV]: SANDBOX_MODE_STRICT, PI_AGENT_HOME: FAKE_HOME, HOME: FAKE_HOME },
      baseArgs: ['--version'],
    });
    assert.equal(plan.ok, false, 'home as project root must be refused');
    assert.match(plan.reason, /denied-read|refusing/i);
  });

  test('process tree cleanup: killing the group ends sandboxed descendants', () => {
    const probeFile = path.join(FIX, 'long.js');
    fs.writeFileSync(probeFile, 'setTimeout(() => {}, 600000);');
    const plan = buildPlan({ baseArgs: [probeFile], baseStdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(plan.ok, true);
    const child = spawn(plan.plan.command, plan.plan.args, { env: plan.plan.env, stdio: plan.plan.stdio, detached: true });
    const pid = child.pid;
    const killed = spawnSync('/bin/sh', ['-c', 'kill -TERM -' + pid + ' 2>/dev/null; sleep 0.3; st=$(ps -o stat= -p ' + pid + ' 2>/dev/null | tr -d " "); case "$st" in ""|*Z*) echo gone;; *) echo alive;; esac'], { encoding: 'utf8' });
    assert.match(killed.stdout.trim(), /gone/);
  });
});
