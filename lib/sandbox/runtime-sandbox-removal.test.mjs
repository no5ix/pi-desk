// Runtime sandbox removal contract: the runtime stays unsandboxed while
// session-owned executor launches remain independently available on macOS.
import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSandboxedBashOperations, readWorkerSandboxStatus, recordWorkerSandboxStatus, runtimeIntegrationEnv, sandboxTaskChildSpawn, SANDBOX_STATUS_FILE } from './launch.mjs';
import { sessionSandboxActive } from './session-executor-registry.mjs';

test('session sandbox activation does not depend on runtime sandbox mode', { skip: process.platform !== 'darwin' }, () => {
  const previous = {
    socket: process.env.PI_DESK_CHILD_LAUNCH_SOCKET,
    token: process.env.PI_DESK_CHILD_LAUNCH_TOKEN,
    mode: process.env.PI_DESK_SANDBOX,
  };
  try {
    process.env.PI_DESK_CHILD_LAUNCH_SOCKET = path.join(os.tmpdir(), 'pi-desk-session-launcher-test.sock');
    process.env.PI_DESK_CHILD_LAUNCH_TOKEN = 'test-session-launch-token';
    delete process.env.PI_DESK_SANDBOX;
    assert.equal(sessionSandboxActive(process.env), true);
  } finally {
    if (previous.socket === undefined) delete process.env.PI_DESK_CHILD_LAUNCH_SOCKET;
    else process.env.PI_DESK_CHILD_LAUNCH_SOCKET = previous.socket;
    if (previous.token === undefined) delete process.env.PI_DESK_CHILD_LAUNCH_TOKEN;
    else process.env.PI_DESK_CHILD_LAUNCH_TOKEN = previous.token;
    if (previous.mode === undefined) delete process.env.PI_DESK_SANDBOX;
    else process.env.PI_DESK_SANDBOX = previous.mode;
  }
});

test('generic runtime children spawn normally without a session capability', async () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'pi-desk-unsandboxed-child-'));
  try {
    const child = sandboxTaskChildSpawn(process.execPath, ['-e', 'process.stdout.write("runtime-child-ok")'], {
      cwd,
      env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: os.homedir() },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    const [code, signal] = await once(child, 'close');
    assert.equal(code, 0, signal || 'generic child exited unsuccessfully');
    assert.equal(stdout, 'runtime-child-ok');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('runtime integration environments retain normal host paths and omit private launcher capabilities', () => {
  const env = runtimeIntegrationEnv({
    HOME: '/Users/tester',
    PATH: '/opt/homebrew/bin:/usr/bin:/bin',
    SSH_AUTH_SOCK: '/private/tmp/agent.sock',
    PI_DESK_CHILD_LAUNCH_SOCKET: '/tmp/private.sock',
    PI_DESK_GIT_TRANSPORT_TOKEN: 'private-token',
    PI_DESK_SANDBOX: 'strict',
    PI_DESK_SESSION_SANDBOX_ACTIVE: '1',
    PI_DESK_SANDBOX_SCRATCH: '/tmp/pi/private',
    GIT_SSH_COMMAND: '/custom/ssh-wrapper',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.sshCommand',
    GIT_CONFIG_VALUE_0: '/custom/ssh-wrapper',
  });
  assert.equal(env.HOME, '/Users/tester');
  assert.equal(env.PATH, '/opt/homebrew/bin:/usr/bin:/bin');
  assert.equal(env.SSH_AUTH_SOCK, '/private/tmp/agent.sock', 'runtime integrations retain the normal SSH agent endpoint');
  assert.equal(env.GIT_SSH_COMMAND, '/custom/ssh-wrapper', 'normal host Git settings are preserved for integrations');
  assert.equal(env.GIT_CONFIG_COUNT, '1', 'normal host Git config overrides are preserved for integrations');
  assert.equal(env.PI_DESK_CHILD_LAUNCH_SOCKET, undefined);
  assert.equal(env.PI_DESK_GIT_TRANSPORT_TOKEN, undefined);
  assert.equal(env.PI_DESK_SANDBOX, undefined);
  assert.equal(env.PI_DESK_SESSION_SANDBOX_ACTIVE, undefined);
  assert.equal(env.PI_DESK_SANDBOX_SCRATCH, undefined);
});

test('persisted status cannot report the removed runtime sandbox as active', () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'pi-desk-sandbox-status-'));
  try {
    writeFileSync(path.join(stateDir, SANDBOX_STATUS_FILE), JSON.stringify({
      mode: 'strict',
      applied: true,
      sessionSandbox: 'host-launcher-ready',
    }));
    const testEnv = { PI_RUNTIME_STATE_DIR: stateDir };
    const legacy = readWorkerSandboxStatus({}, testEnv);
    assert.equal(legacy.mode, 'off');
    assert.equal(legacy.applied, false);
    assert.equal(legacy.sessionSandbox, 'host-launcher-ready');

    recordWorkerSandboxStatus(testEnv, { mode: 'strict', applied: true, sessionSandbox: 'host-launcher-ready' });
    const current = readWorkerSandboxStatus({}, testEnv);
    assert.equal(current.mode, 'off');
    assert.equal(current.applied, false);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('session Bash refuses to fall back to an unrestricted runtime child', async () => {
  const bash = createSandboxedBashOperations('/bin/bash');
  await assert.rejects(
    bash.exec('echo must-not-run', process.cwd(), { onData: () => {} }),
    /session sandbox capability provider is unavailable/,
  );
});
