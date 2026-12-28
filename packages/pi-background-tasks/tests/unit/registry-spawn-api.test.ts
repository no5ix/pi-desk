import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackgroundTaskRegistry } from '../../dist/src/core/registry.js';

test('delegate child passes the original command to the generic spawn adapter', async () => {
  const runtimeRoot = await mkdtemp(join(tmpdir(), 'pi-bg-delegate-spawn-api-'));
  const workspace = await mkdtemp(join(tmpdir(), 'pi-bg-delegate-workspace-'));
  let spawnRequest: { command: string; args: string[]; options: Record<string, unknown> } | undefined;
  const childEnv = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath' };
  const registry = new BackgroundTaskRegistry({
    runtimeDirRoot: runtimeRoot,
    sendCompletionNotification: () => {},
    spawn: (async (command: string, args: string[], options: Record<string, unknown>) => {
      spawnRequest = { command, args, options };
      throw new Error('stop after observing the generic spawn request');
    }) as never,
  });
  const context = {
    cwd: workspace,
    sessionId: 'session-a',
    modelRegistry: { getAll: () => [] },
  };
  const request = {
    name: 'Read-only delegate',
    argv: ['--mode', 'text', '--print'],
    stdinBytes: Buffer.from('seed'),
    env: childEnv,
    facts: {
      taskId: 'd' + 'a'.repeat(32),
      route: { provider: 'test', model: 'test-model', qualifiedId: 'test/test-model' },
    },
    notifyOnCompletion: true,
    triggerOnCompletion: false,
  };

  try {
    await assert.rejects(
      registry.startDelegateTask(context, request as never),
      /stop after observing the generic spawn request/,
    );
    assert.ok(spawnRequest);
    assert.equal(spawnRequest.options.__piDeskOriginalCommand, 'pi --mode text --print');
    assert.equal(spawnRequest.options.cwd, workspace);
    assert.deepEqual(spawnRequest.options.env, childEnv);
    assert.ok((spawnRequest.options.__piDeskPolicySignal as AbortSignal) instanceof AbortSignal);
  } finally {
    await rm(runtimeRoot, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});

test('ordinary background tasks pass the unwrapped command to the generic spawn adapter', async () => {
  const runtimeRoot = await mkdtemp(join(tmpdir(), 'pi-bg-run-spawn-api-'));
  const workspace = await mkdtemp(join(tmpdir(), 'pi-bg-run-workspace-'));
  let spawnRequest: { command: string; args: string[]; options: Record<string, unknown> } | undefined;
  const childEnv = { ...process.env, PI_BG_TEST_SPAWN_ENV: 'preserved' };
  const registry = new BackgroundTaskRegistry({
    runtimeDirRoot: runtimeRoot,
    env: childEnv,
    sendCompletionNotification: () => {},
    spawn: (async (command: string, args: string[], options: Record<string, unknown>) => {
      spawnRequest = { command, args, options };
      throw new Error('stop after observing the generic spawn request');
    }) as never,
  });
  const context = {
    cwd: workspace,
    sessionId: 'session-bg-run',
    modelRegistry: { getAll: () => [] },
  };

  try {
    await assert.rejects(
      registry.startTask(context, 'touch ./generated.txt', { name: 'Create file', isAgent: false }),
      /stop after observing the generic spawn request/,
    );
    assert.ok(spawnRequest);
    assert.equal(spawnRequest.options.__piDeskOriginalCommand, 'touch ./generated.txt');
    assert.equal(spawnRequest.options.cwd, workspace);
    assert.deepEqual(spawnRequest.options.env, childEnv);
    assert.ok((spawnRequest.options.__piDeskPolicySignal as AbortSignal) instanceof AbortSignal);
  } finally {
    await rm(runtimeRoot, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});
