// Integration gate for the new runtime/session boundary.
//
// The production runtime starts as an ordinary host process. On macOS it also
// starts a trusted sibling launcher; only session executors and session-owned
// subprocesses receive Seatbelt profiles. Credential snapshots remain brokered
// over a private fd and materialized as owner-only copies for trusted consumers.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function mkTmpHome(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix + '-'));
}

function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['bin/runtime.mjs', ...args], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('exit', (code) => resolve({ code, out }));
  });
}

test(
  'runtime starts unsandboxed and boots the independent per-session launcher',
  { skip: process.platform !== 'darwin' || !fs.existsSync('/usr/bin/sandbox-exec'), timeout: 120_000 },
  async () => {
    const home = mkTmpHome('it-home');
    const scratch = fs.mkdtempSync(path.join('/tmp/pi', 'it-scratch-'));
    const agentDir = path.join(home, 'agent');
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, 'settings.json'), '{}');
    fs.writeFileSync(path.join(agentDir, 'auth.json'), JSON.stringify({ probe: true }), { mode: 0o600 });
    fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ models: [] }), { mode: 0o600 });

    const env = {
      ...process.env,
      HOME: home,
      PI_AGENT_HOME: home,
      PI_CODING_AGENT_DIR: agentDir,
      // A legacy strict flag must not wrap the runtime or its integrations.
      PI_DESK_SANDBOX: 'strict',
      PI_DESK_SANDBOX_SCRATCH: scratch,
      PI_WEB_DISABLE_GATEWAY: '1',
      PI_WEB_DISABLE_TAILSCALE_SERVE: '1',
      PI_WEB_DISABLE_SCHEDULER: '1',
      PI_RUNTIME_STATE_DIR: path.join(agentDir, 'pi-desk', 'runtime'),
    };
    for (const k of ['PI_DESK_BROKER_FD', 'PI_RUNTIME_TOKEN', 'PI_RUNTIME_ENDPOINT_FILE', 'PI_RUNTIME_CWD', 'PI_RUNTIME_PROJECT_ROOT', 'PI_RUNTIME_LOG']) {
      delete env[k];
    }

    const stateDir = path.join(agentDir, 'pi-desk', 'runtime');
    const readAll = () => (fs.existsSync(stateDir) ? fs.readdirSync(stateDir) : []);
    let started = null;
    let stopped = false;
    try {
      started = await runCli(['start'], env);
      assert.equal(started.code, 0, 'start exits 0; out=' + started.out.slice(0, 500));
      assert.match(started.out, /"sandboxed":\s*false/, 'the runtime is explicitly unsandboxed: ' + started.out.slice(0, 500));
      assert.match(started.out, /"sessionSandboxLauncher":\s*true/, 'the independent launcher is started: ' + started.out.slice(0, 500));

      const deadline = Date.now() + 60_000;
      const state = { status: null, endpoint: false, runtimeSock: false, launcherSock: false };
      while (Date.now() < deadline) {
        if (!state.status && readAll().includes('sandbox-status.json')) {
          try {
            const parsed = JSON.parse(fs.readFileSync(path.join(stateDir, 'sandbox-status.json'), 'utf8'));
            if (parsed.sessionSandbox === 'host-launcher-ready') state.status = parsed;
          } catch {}
        }
        if (!state.endpoint) state.endpoint = readAll().some((n) => n.startsWith('endpoint-') && n.endsWith('.json'));
        const sockDir = path.join(scratch, 'sock');
        if (!state.runtimeSock && fs.existsSync(sockDir)) state.runtimeSock = fs.readdirSync(sockDir).some((n) => n.endsWith('.sock'));
        if (!state.launcherSock) state.launcherSock = fs.readdirSync(scratch).some((n) => n.startsWith('child-launch-') && n.endsWith('.sock'));
        if (state.status && state.endpoint && state.runtimeSock && state.launcherSock) break;
        await new Promise((r) => setTimeout(r, 500));
      }

      assert.ok(state.status, 'status records the independent session launcher');
      assert.equal(state.status.mode, 'off', 'runtime-wide Seatbelt mode is off');
      assert.equal(state.status.applied, false, 'the runtime itself is not sandboxed');
      assert.equal(state.status.sessionSandbox, 'host-launcher-ready');
      assert.ok(state.endpoint, 'the runtime wrote its endpoint record (it booted fully)');
      assert.ok(state.runtimeSock, 'the runtime listens normally under its private scratch socket directory');
      assert.ok(state.launcherSock, 'the trusted sibling launcher has its own socket');
      const status = await runCli(['status'], env);
      assert.equal(status.code, 0, 'status command succeeds; out=' + status.out.slice(0, 300));
      assert.match(status.out, /ready \(per-session Seatbelt\)/, 'status reports the session launcher rather than runtime sandboxing');
      assert.equal(fs.existsSync(path.join(stateDir, 'sandbox-profile.sb')), false, 'no runtime Seatbelt profile is generated');

      // The host still brokers credential snapshots independently of runtime Seatbelt.
      const brokerDir = path.join(agentDir, 'pi-web', 'sandbox-broker');
      const brokerAuth = path.join(brokerDir, 'auth.json');
      assert.ok(fs.existsSync(brokerAuth), 'the trusted host materialized the brokered credential copy');
      assert.deepEqual(JSON.parse(fs.readFileSync(brokerAuth, 'utf8')), { probe: true });
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(brokerDir, 'models.json'), 'utf8')), { models: [] });
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(brokerDir, 'mcp.json'), 'utf8')), {});
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(brokerDir, 'mcp-auth.json'), 'utf8')), {});
      assert.equal(fs.statSync(brokerAuth).mode & 0o777, 0o600);
      assert.equal(fs.statSync(brokerDir).mode & 0o777, 0o700);
      const taskStorage = path.join(agentDir, 'background-tasks', 'sessions');
      assert.ok(fs.existsSync(taskStorage), 'host prepared persistent session task storage');
      assert.equal(fs.statSync(taskStorage).mode & 0o777, 0o700);

      const stop = await runCli(['stop'], env);
      stopped = stop.code === 0;
      assert.ok(stopped, 'the runtime stops cleanly; out=' + stop.out.slice(0, 300));
    } finally {
      if (!stopped) {
        try { await runCli(['stop'], env); } catch {}
      }
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  },
);
