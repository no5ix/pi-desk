// Integration gate: strict mode through the PRODUCTION entry point.
//
// `node bin/runtime.mjs start` is the exact spawn path the app's launchers use
// (spawnRuntimeWorker: profile generation, the sandbox-exec wrap, the brokered
// credential fd in stdio slot 5, the detached process). The test boots a real
// sandboxed worker against a throwaway agent dir, and requires the evidence
// strict mode promises: the worker self-verifies enforcement in its own log,
// records the verified status, brokers credentials over the fd, builds the
// delegate agent dir, binds its socket inside the sandbox scratch, writes the
// endpoint record - and `bin/runtime.mjs stop` shuts it down cleanly.
//
// Strict mode materializes NO delegated credential tree: the credential crossing
// is the broker fd plus the host-written broker copies under
// <agentDir>/pi-web/sandbox-broker (521de587 "Stop materializing delegated
// credentials in strict mode"). This test therefore also asserts the
// delegate-agent directory is NOT created under the scratch, and that the broker
// copies - minted by the launcher OUTSIDE the sandbox, from the same snapshot,
// owner-only - exist on disk: every sandboxed consumer (ModelRuntime authPath/
// modelsPath, the MCP config reader, Next.js) reads them and writes nothing.
//
// It drives bin/runtime.mjs (not sandbox-exec directly) on purpose: that is
// the code path users run, fd wiring and all.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function mkTmpHome(prefix) {
  // HOME lives OUTSIDE /tmp/pi: the profile's rule is "the HOME root is not
  // writable", and the worker's self-verification probes exactly that.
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
  'strict mode through bin/runtime.mjs boots a self-verified sandboxed worker',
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
    const logs = () => readAll().filter((n) => n.startsWith('runtime-') && n.endsWith('.log'));
    let started = null;
    let stopped = false;
    try {
      started = await runCli(['start'], env);
      assert.equal(started.code, 0, 'start exits 0; out=' + started.out.slice(0, 500));
      assert.match(started.out, /"sandboxed":\s*true/, 'the launcher reports a sandboxed start: ' + started.out.slice(0, 500));

      const deadline = Date.now() + 60_000;
      const state = { enforced: false, status: null, endpoint: false, sock: false };
      while (Date.now() < deadline) {
        for (const name of logs()) {
          const text = fs.readFileSync(path.join(stateDir, name), 'utf8');
          if (!state.enforced && text.includes('sandbox strict enforced')) state.enforced = true;
        }
        if (!state.status && readAll().includes('sandbox-status.json')) {
          try {
            const parsed = JSON.parse(fs.readFileSync(path.join(stateDir, 'sandbox-status.json'), 'utf8'));
            if (parsed.applied === true) state.status = parsed;
          } catch {}
        }
        if (!state.endpoint) state.endpoint = readAll().some((n) => n.startsWith('endpoint-') && n.endsWith('.json'));
        const sockDir = path.join(scratch, 'sock');
        if (!state.sock && fs.existsSync(sockDir)) state.sock = fs.readdirSync(sockDir).some((n) => n.endsWith('.sock'));
        if (state.enforced && state.status && state.endpoint && state.sock) break;
        await new Promise((r) => setTimeout(r, 500));
      }

      assert.ok(state.enforced, 'the worker self-verified enforcement in its log');
      assert.equal(fs.existsSync(path.join(scratch, 'delegate-agent')), false, 'strict mode materializes no delegated credential tree on disk');
      assert.ok(state.status && state.status.checks.length >= 3, 'the status file records the verified probes');
      assert.equal(state.status.broker, 'fd', 'credentials crossed the boundary through the broker fd');
      assert.ok(state.endpoint, 'the runtime wrote its endpoint record (it booted fully)');
      assert.ok(state.sock, 'the runtime listens on a socket under the sandbox scratch');

      // The broker copies the worker (and the web descendant) load: written by the
      // trusted host at spawn, from the same snapshot that crossed on the fd.
      const brokerDir = path.join(agentDir, 'pi-web', 'sandbox-broker');
      const brokerAuth = path.join(brokerDir, 'auth.json');
      assert.ok(fs.existsSync(brokerAuth), 'the launcher wrote the brokered credential copy at spawn (a strict worker never writes the broker directory)');
      assert.deepEqual(JSON.parse(fs.readFileSync(brokerAuth, 'utf8')), { probe: true }, 'the copy carries the brokered snapshot');
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(brokerDir, 'models.json'), 'utf8')), { models: [] }, 'models.json carries the brokered catalog');
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(brokerDir, 'mcp.json'), 'utf8')), {}, 'an absent real file is an explicit empty copy, never a fallback');
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(brokerDir, 'mcp-auth.json'), 'utf8')), {});
      assert.equal(fs.statSync(brokerAuth).mode & 0o777, 0o600, 'credential copies are owner-only');
      assert.equal(fs.statSync(brokerDir).mode & 0o777, 0o700, 'the broker directory is private');

      const stop = await runCli(['stop'], env);
      stopped = stop.code === 0;
      assert.ok(stopped, 'the strict worker stops over its own socket; out=' + stop.out.slice(0, 300));
    } finally {
      if (!stopped) {
        try { await runCli(['stop'], env); } catch {}
      }
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  },
);
