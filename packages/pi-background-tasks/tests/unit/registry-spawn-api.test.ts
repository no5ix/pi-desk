import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackgroundTaskRegistry } from '../../dist/src/core/registry.js';
import {
  BG_REQUEST_CHANNEL,
  BG_RESPONSE_CHANNEL,
  BG_REQUEST_SCHEMA,
  installBackgroundTaskExtensionApi,
} from '../../dist/src/core/extension-api.js';
import {
  getTrustedSessionSpawnSessionId,
  withTrustedSessionSpawnScope,
} from '../../../../lib/sandbox/session-spawn-context.ts';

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
    notifyOnCompletion: false,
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
      registry.startTask(context, 'touch ./generated.txt', { name: 'Create file', isAgent: false, notifyOnCompletion: false }),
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

test('EventBus background-task service preserves the trusted invocation scope into registry spawning', async () => {
  const runtimeRoot = await mkdtemp(join(tmpdir(), 'pi-bg-eventbus-scope-'));
  const workspace = await mkdtemp(join(tmpdir(), 'pi-bg-eventbus-workspace-'));
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const events = {
    on(channel: string, listener: (data: unknown) => void) {
      let channelListeners = listeners.get(channel);
      if (!channelListeners) {
        channelListeners = new Set();
        listeners.set(channel, channelListeners);
      }
      channelListeners.add(listener);
      return () => {
        channelListeners?.delete(listener);
      };
    },
    emit(channel: string, data: unknown) {
      for (const listener of listeners.get(channel) ?? []) listener(data);
    },
  };
  let observedTrustedSessionId: string | null = null;
  let observedRegistrySessionId: unknown;
  const registry = new BackgroundTaskRegistry({
    runtimeDirRoot: runtimeRoot,
    sendCompletionNotification: () => {},
    spawn: (async (_command: string, _args: string[], options: Record<string, unknown>) => {
      observedTrustedSessionId = getTrustedSessionSpawnSessionId();
      observedRegistrySessionId = options.__piDeskSessionId;
      throw new Error('stop after observing EventBus registry spawn context');
    }) as never,
  });
  const service = installBackgroundTaskExtensionApi({
    events: events as never,
    registry,
    getContext: () => ({
      cwd: workspace,
      sessionId: 'eventbus-session',
      modelRegistry: { getAll: () => [] },
    }),
    isShuttingDown: () => false,
  });

  try {
    const responsePromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('timed out waiting for EventBus response')),
        5000,
      );
      let unsubscribe = (): void => {};
      unsubscribe = events.on(BG_RESPONSE_CHANNEL, (data) => {
        const response = data as Record<string, unknown>;
        clearTimeout(timeout);
        unsubscribe();
        resolve(response);
      });
    });

    withTrustedSessionSpawnScope('eventbus-session', () => {
      events.emit(BG_REQUEST_CHANNEL, {
        schema_version: BG_REQUEST_SCHEMA,
        request_id: 'eventbus-scope-regression',
        operation: 'run',
        payload: {
          name: 'EventBus scope',
          command: 'echo eventbus-scope',
          isAgent: false,
          notifyOnCompletion: false,
          triggerOnCompletion: false,
        },
      });
    });

    const response = await responsePromise;
    assert.equal(
      response.ok,
      false,
      'the deliberate spawn stop is returned as an error response',
    );
    assert.match(String(response.error), /stop after observing EventBus registry spawn context/);
    assert.equal(observedTrustedSessionId, 'eventbus-session');
    assert.equal(observedRegistrySessionId, 'eventbus-session');
    assert.equal(
      getTrustedSessionSpawnSessionId(),
      null,
      'the caller scope is restored after EventBus handling',
    );
  } finally {
    service.close();
    await rm(runtimeRoot, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});


test('EventBus background-task service does not invent trusted identity when the caller scope is absent', async () => {
  const runtimeRoot = await mkdtemp(join(tmpdir(), 'pi-bg-eventbus-no-scope-'));
  const workspace = await mkdtemp(join(tmpdir(), 'pi-bg-eventbus-no-scope-workspace-'));
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const events = {
    on(channel: string, listener: (data: unknown) => void) {
      let channelListeners = listeners.get(channel);
      if (!channelListeners) {
        channelListeners = new Set();
        listeners.set(channel, channelListeners);
      }
      channelListeners.add(listener);
      return () => {
        channelListeners?.delete(listener);
      };
    },
    emit(channel: string, data: unknown) {
      for (const listener of listeners.get(channel) ?? []) listener(data);
    },
  };
  let observedTrustedSessionId: string | null = 'unexpected';
  let observedRegistrySessionId: unknown;
  const registry = new BackgroundTaskRegistry({
    runtimeDirRoot: runtimeRoot,
    sendCompletionNotification: () => {},
    spawn: (async (_command: string, _args: string[], options: Record<string, unknown>) => {
      observedTrustedSessionId = getTrustedSessionSpawnSessionId();
      observedRegistrySessionId = options.__piDeskSessionId;
      throw new Error(
        'background task spawn has no trusted invoking session identity; refusing an unrestricted child',
      );
    }) as never,
  });
  const service = installBackgroundTaskExtensionApi({
    events: events as never,
    registry,
    getContext: () => ({
      cwd: workspace,
      sessionId: 'eventbus-session',
      modelRegistry: { getAll: () => [] },
    }),
    isShuttingDown: () => false,
  });

  try {
    const responsePromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('timed out waiting for EventBus response')),
        5000,
      );
      let unsubscribe = (): void => {};
      unsubscribe = events.on(BG_RESPONSE_CHANNEL, (data) => {
        clearTimeout(timeout);
        unsubscribe();
        resolve(data as Record<string, unknown>);
      });
    });

    events.emit(BG_REQUEST_CHANNEL, {
      schema_version: BG_REQUEST_SCHEMA,
      request_id: 'eventbus-no-scope-regression',
      operation: 'run',
      payload: {
        name: 'EventBus without scope',
        command: 'echo must-not-run',
        isAgent: false,
        notifyOnCompletion: false,
        triggerOnCompletion: false,
      },
    });

    const response = await responsePromise;
    assert.equal(response.ok, false);
    assert.match(
      String(response.error),
      /no trusted invoking session identity; refusing an unrestricted child/,
    );
    assert.equal(observedTrustedSessionId, null);
    assert.equal(
      observedRegistrySessionId,
      'eventbus-session',
      'the registry session ID alone must not become a trusted invocation identity',
    );
    assert.equal(getTrustedSessionSpawnSessionId(), null);
  } finally {
    service.close();
    await rm(runtimeRoot, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});
