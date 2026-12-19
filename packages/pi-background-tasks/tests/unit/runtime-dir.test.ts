import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { BackgroundTaskRegistry } from '../../src/core/registry.js';

test('strict task runtime artifacts use a session-scoped agent-dir path, not the project root', async () => {
  const runtimeRoot = await mkdtemp(join(tmpdir(), 'pi-bg-runtime-root-'));
  const workspace = await mkdtemp(join(tmpdir(), 'pi-bg-workspace-'));
  const makeRegistry = () => new BackgroundTaskRegistry({
    runtimeDirRoot: runtimeRoot,
    sendCompletionNotification: () => {},
  });
  const context = (sessionId: string) => ({
    cwd: workspace,
    sessionId,
    modelRegistry: { getAll: () => [] },
  });

  try {
    const sessionA = await makeRegistry().ensureRuntimeDir(context('session-a'));
    const sessionB = await makeRegistry().ensureRuntimeDir(context('session-b'));

    assert.ok(sessionA.abs.startsWith(join(runtimeRoot, 'session-a') + sep));
    assert.ok(sessionB.abs.startsWith(join(runtimeRoot, 'session-b') + sep));
    assert.notEqual(sessionA.abs, sessionB.abs);
    assert.equal(sessionA.display, sessionA.abs);
    assert.equal(sessionB.display, sessionB.abs);
    assert.equal(existsSync(join(workspace, '.pi', 'tasks')), false,
      'strict mode must not create task artifacts in the read-only worktree');
  } finally {
    await rm(runtimeRoot, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});
