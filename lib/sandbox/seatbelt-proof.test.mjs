// Proof of the session-only Seatbelt boundary. Actual enforcement of session
// profiles is exercised by session-executor.test.mjs; this suite verifies that
// host bootstrap emits only a session base profile and never a runtime wrapper.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  SANDBOX_ENV,
  SANDBOX_MODE_STRICT,
  canonicalPath,
  normalizePermissionSettings,
} from './core.mjs';
import { buildWorkerPlan, runtimeIntegrationEnv } from './launch.mjs';

const darwin = process.platform === 'darwin';
const canSeatbelt = darwin && fs.existsSync('/usr/bin/sandbox-exec');

test('host bootstrap creates a session base profile, never a runtime Seatbelt command', {
  skip: !canSeatbelt ? 'macOS sandbox-exec is required' : false,
}, () => {
  const root = fs.mkdtempSync(path.join('/tmp/pi', 'pi-desk-session-base-'));
  const project = path.join(root, 'project');
  const agent = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desk-session-base-agent-'));
  const home = path.join(root, 'home');
  const state = path.join(root, 'state');
  const scratch = path.join(root, 'scratch');
  for (const dir of [project, agent, home, state, scratch]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const permissions = path.join(agent, 'pi-desk-permissions.json');
  fs.writeFileSync(permissions, JSON.stringify({
    mode: 'strict',
    runtimeWritableRoots: ['~/.peekaboo', '~/.context-mode'],
    writableRoots: [path.join(root, 'session-extra')],
    denyRead: [path.join(home, 'private')],
  }));

  try {
    const result = buildWorkerPlan({
      cwd: project,
      agentDir: agent,
      stateDir: state,
      baseStdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        [SANDBOX_ENV]: SANDBOX_MODE_STRICT,
        PI_AGENT_HOME: home,
        HOME: home,
        PI_CODING_AGENT_DIR: agent,
        PI_DESK_SANDBOX_SCRATCH: scratch,
      },
    });
    assert.equal(result.ok, true, result.reason || 'session launcher plan should be valid');
    assert.ok(result.plan.childProfilePath);
    assert.ok(fs.existsSync(result.plan.childProfilePath));
    assert.equal(Object.hasOwn(result.plan, 'profilePath'), false);
    assert.equal(Object.hasOwn(result.plan, 'command'), false);
    assert.equal(Object.hasOwn(result.plan, 'args'), false);
    assert.equal(result.status.mode, 'off');
    assert.equal(result.status.applied, false);
    assert.equal(result.plan.env.PI_DESK_SANDBOX, undefined, 'legacy runtime mode is not inherited');
    assert.equal(result.plan.env.PI_DESK_BROKER_REQUIRED, '1');
    assert.equal(fs.statSync(path.join(agent, 'background-tasks', 'sessions')).mode & 0o777, 0o700);

    const profile = fs.readFileSync(result.plan.childProfilePath, 'utf8');
    const broker = canonicalPath(path.join(agent, 'pi-web', 'sandbox-broker'));
    assert.ok(profile.includes('(deny file-read*'), 'session base retains sensitive-read denials');
    assert.ok(profile.includes('(deny file-write*'), 'session base retains write denials');
    assert.ok(!profile.includes('(allow file-write* (subpath \"' + canonicalPath(agent) + '\"))'), 'session base grants no shared agent-dir write root');
    assert.ok(profile.includes('(deny file-write-create (subpath "' + broker + '"))'));
    assert.ok(!profile.includes(canonicalPath(project)), 'runtime checkout is not an ambient session write root');
    assert.ok(!profile.includes(canonicalPath(path.join(home, '.peekaboo'))), 'legacy runtime writable paths are ignored');
    assert.ok(!profile.includes(canonicalPath(path.join(home, '.context-mode'))), 'integration state is not inherited as a session write grant');
    assert.equal((fs.statSync(result.plan.childProfileDir).mode & 0o077), 0);
    assert.equal((fs.statSync(result.plan.childProfilePath).mode & 0o077), 0);
    assert.ok(path.relative(scratch, result.plan.childProfileDir).startsWith('..'), 'the host-owned profile is outside session scratch');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(agent, { recursive: true, force: true });
  }
});

test('legacy runtime permission fields are ignored', () => {
  const normalized = normalizePermissionSettings({
    mode: 'strict',
    runtimeWritableRoots: ['~/.peekaboo'],
    writableRoots: ['/tmp/session-extra'],
    denyRead: ['/tmp/private'],
  });
  assert.deepEqual(normalized, {
    writableRoots: ['/tmp/session-extra'],
    denyRead: ['/tmp/private'],
  });
});

test('runtime integration environments preserve host paths but strip private Pi Desk capabilities', () => {
  const env = runtimeIntegrationEnv({
    HOME: '/Users/test',
    XDG_CONFIG_HOME: '/Users/test/.config',
    PATH: '/opt/homebrew/bin:/usr/bin:/bin',
    PI_DESK_CHILD_LAUNCH_SOCKET: '/tmp/private.sock',
    PI_DESK_CHILD_LAUNCH_TOKEN: 'private-launch-token',
    PI_DESK_GIT_TRANSPORT_SOCKET: '/tmp/private-git.sock',
    PI_DESK_GIT_TRANSPORT_TOKEN: 'private-git-token',
    PI_DESK_GIT_TRANSPORT_SESSION_CAPABILITY: 'session-capability',
    PI_DESK_BROKER_FD: '5',
    PI_RUNTIME_TOKEN: 'runtime-token',
    PI_RUNTIME_ENDPOINT_FILE: '/tmp/private-endpoint.json',
    PI_WEB_GATEWAY_TOKEN: 'gateway-token',
    PI_DESK_SANDBOX: 'strict',
    PI_DESK_SESSION_SANDBOX_ACTIVE: '1',
    PI_DESK_SANDBOX_AGENT_DIR: '/Users/test/.pi/agent',
    GIT_SSH_COMMAND: '/private/git-transport',
  });
  assert.equal(env.HOME, '/Users/test');
  assert.equal(env.XDG_CONFIG_HOME, '/Users/test/.config');
  assert.equal(env.PATH, '/opt/homebrew/bin:/usr/bin:/bin');
  for (const key of [
    'PI_DESK_CHILD_LAUNCH_SOCKET',
    'PI_DESK_CHILD_LAUNCH_TOKEN',
    'PI_DESK_GIT_TRANSPORT_SOCKET',
    'PI_DESK_GIT_TRANSPORT_TOKEN',
    'PI_DESK_GIT_TRANSPORT_SESSION_CAPABILITY',
    'PI_DESK_BROKER_FD',
    'PI_RUNTIME_TOKEN',
    'PI_RUNTIME_ENDPOINT_FILE',
    'PI_WEB_GATEWAY_TOKEN',
    'PI_DESK_SANDBOX',
    'PI_DESK_SESSION_SANDBOX_ACTIVE',
    'PI_DESK_SANDBOX_AGENT_DIR',
    'GIT_SSH_COMMAND',
  ]) assert.equal(env[key], undefined, key + ' must not leak into runtime integrations');
});
