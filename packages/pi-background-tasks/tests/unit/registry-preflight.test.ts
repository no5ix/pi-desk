import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackgroundTaskRegistry } from '../../src/core/registry.js';

test('delegate child Sentinel preflight runs before task artifacts or process creation', async () => {
  const runtimeRoot = await mkdtemp(join(tmpdir(), 'pi-bg-delegate-preflight-'));
  const workspace = await mkdtemp(join(tmpdir(), 'pi-bg-delegate-workspace-'));
  const calls: Array<{ command: string; cwd: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv }> = [];
  const childEnv = { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath" };
  let spawnCalls = 0;
  const registry = new BackgroundTaskRegistry({
    runtimeDirRoot: runtimeRoot,
    sendCompletionNotification: () => {},
    beforeSpawn: async (command, cwd, signal, env) => {
      calls.push({ command, cwd, signal, env });
      throw new Error('Sentinel denied delegate launch');
    },
    spawn: (() => {
      spawnCalls += 1;
      throw new Error('spawn must not be reached');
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
    facts: { taskId: 'd' + 'a'.repeat(32) },
    notifyOnCompletion: true,
    triggerOnCompletion: false,
  };

  try {
    await assert.rejects(
      registry.startDelegateTask(context, request as never),
      /Sentinel denied delegate launch/,
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, 'pi --mode text --print');
    assert.equal(calls[0].cwd, workspace);
    assert.ok(calls[0].signal instanceof AbortSignal);
    assert.equal(calls[0].env, childEnv, "Sentinel preflight must receive the exact child environment");
    assert.equal(calls[0].env?.GIT_CONFIG_COUNT, "1");
    assert.equal(spawnCalls, 0);
    assert.deepEqual(await readdir(runtimeRoot), [], 'preflight denial creates no task artifacts');
  } finally {
    await rm(runtimeRoot, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});
