import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Script } from 'node:vm';
import ts from 'typescript';
import { createJiti } from 'jiti';
const { buildSendLaterTaskInput, sendLaterTimeIsValid, uniqueSendLaterName } = await createJiti(import.meta.url).import('../lib/send-later.ts');

// The composer's Send Later creates a task on the Scheduled store. The create response is
// published immediately so the waiting card does not depend on a list round trip; the shared
// app-events stream and a background refetch then reconcile the rest of the store. A silent
// stream or starved HTTP/1.1 socket must not hide a task that already exists.
const source = ts.createSourceFile('useAgentSession.ts', readFileSync(new URL('./useAgentSession.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
function createTaskCallback(overrides = {}) {
  let node;
  const find = (candidate) => {
    if (ts.isFunctionDeclaration(candidate) && candidate.name?.getText(source) === 'createSendLaterTask') node = candidate;
    ts.forEachChild(candidate, find);
  };
  find(source); assert.ok(node);
  const env = {
    scheduledApi: { create: async () => { throw new Error('unexpected create'); } },
    uniqueSendLaterName,
    isScheduledNameTakenError: (error) => error?.key === 'scheduled.error.nameTaken',
    takenScheduledTaskNames: async () => [],
    ...overrides,
  };
  const js = ts.transpileModule(node.getText(source) + '\ncreateSendLaterTask;', { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
  return new Script(js).runInNewContext(env);
}

function callback(name, overrides = {}) {
  let node;
  const find = (candidate) => {
    if (ts.isVariableDeclaration(candidate) && candidate.name.getText(source) === name) node = candidate.initializer.arguments[0];
    ts.forEachChild(candidate, find);
  };
  find(source); assert.ok(node);
  const env = {
    Error, TypeError, Date, Number, console,
    buildSendLaterTaskInput, sendLaterTimeIsValid,
    session: { id: 'session-a', cwd: '/repo', name: 'My chat', firstMessage: 'hello' },
    newSessionCwd: null, isNew: false,
    composerDraftKey: 'session-a', editDraftKey: null, editEntryId: null,
    agentRunningRef: { current: false }, bashRunningRef: { current: false },
    branchSummaryHolds: () => false, branchSummarySessionIdRef: { current: null },
    sessionIdRef: { current: 'session-a' }, activeLeafIdRef: { current: null },
    handleNavigateRef: { current: async () => true }, setEdit() {},
    ensureNewSession: async () => 'session-a',
    promoteNewSession() {},
    addNotice() {}, restoreSubmission() {},
    displayModel: { provider: 'p', modelId: 'm' }, displayThinkingLevel: null,
    t: (key) => key, errorMessage: (error) => String(error),
    createSendLaterTask: async () => ({ task: { id: 'task-1', name: 'Send later' } }),
    refreshScheduledTasks: async () => {},
    upsertScheduledTask() {},
    CONFIGURED_TOOL_PRESET: 'configured',
    toolPreset: 'full',
    loadTools: async () => null,
    getPresetFromTools: () => 'full',
    ...overrides,
  };
  return { env, run: new Script(ts.transpileModule(node.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText).runInNewContext(env) };
}

test('Send Later create tries the generated name before listing tasks', async () => {
  const calls = [];
  const create = createTaskCallback({
    scheduledApi: { create: async (input) => { calls.push(input); return { task: { id: 'task-1', ...input } }; } },
    takenScheduledTaskNames: async () => { throw new Error('the common create must not list first'); },
  });
  await create({ name: 'Send later · test' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'Send later · test');
});

test('a Send Later name conflict reads names once and retries with a free suffix', async () => {
  const calls = [];
  let lists = 0;
  const create = createTaskCallback({
    scheduledApi: { create: async (input) => {
      calls.push(input.name);
      if (calls.length === 1) {
        const error = new Error('already exists');
        error.key = 'scheduled.error.nameTaken';
        throw error;
      }
      return { task: { id: 'task-2', ...input } };
    } },
    takenScheduledTaskNames: async () => {
      lists += 1;
      return ['Send later · test', 'Send later · test (2)'];
    },
  });
  await create({ name: 'Send later · test' });
  assert.deepEqual(calls, ['Send later · test', 'Send later · test (3)']);
  assert.equal(lists, 1);
});

test('a scheduled send refreshes the Scheduled store so the waiting card and the Scheduled page see the task', async () => {
  const events = [];
  const { run } = callback('handleSendLater', {
    createSendLaterTask: async () => { events.push('create'); return { task: { id: 'task-1', name: 'Send later' } }; },
    upsertScheduledTask: (task) => { events.push(`upsert:${task.id}`); },
    refreshScheduledTasks: async () => { events.push('refresh'); },
    restoreSubmission: () => { events.push('restore'); },
  });
  await run('say hi', undefined, new Date(Date.now() + 3_600_000).toISOString(), 'dock');
  assert.deepEqual(events, ['create', 'upsert:task-1', 'refresh']);
});

test('a created Send Later task is published before reconciliation finishes', async () => {
  const events = [];
  let finishRefresh;
  const { run } = callback('handleSendLater', {
    createSendLaterTask: async () => { events.push('create'); return { task: { id: 'task-1', name: 'Send later' } }; },
    upsertScheduledTask: (task) => { events.push(`upsert:${task.id}`); },
    refreshScheduledTasks: () => {
      events.push('refresh');
      return new Promise((resolve) => { finishRefresh = resolve; });
    },
  });
  try {
    const completed = await Promise.race([
      run('say hi', undefined, new Date(Date.now() + 3_600_000).toISOString(), 'dock').then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 100)),
    ]);
    assert.equal(completed, true, 'a pending list refresh must not hold the waiting card');
    assert.deepEqual(events, ['create', 'upsert:task-1', 'refresh']);
  } finally {
    finishRefresh?.();
  }
});

test('a Send Later on Settings default carries the live tool list\'s preset, not read-only', async () => {
  let created;
  const { run } = callback('handleSendLater', {
    toolPreset: 'configured',
    // The full built-in set, as pi's `defaultTools` resolves it for this session.
    loadTools: async () => ['bash', 'read', 'edit', 'write', 'grep', 'find', 'ls'].map((name) => ({ name, active: true })),
    getPresetFromTools: (tools) => (tools.length === 7 ? 'full' : 'read-only'),
    createSendLaterTask: async (input) => { created = input; return { task: { id: 'task-1', name: 'Send later' } }; },
  });
  await run('continue', undefined, new Date(Date.now() + 3_600_000).toISOString(), 'dock');
  assert.equal(created?.toolPreset, 'full', 'the Scheduled page names the tools the prompt will actually run with');
  assert.equal(created?.acknowledgeUnattendedWrites, true, 'the write guard is answered for the reader\'s own prompt');
});

test('a refused schedule restores the words and does not refresh the store', async () => {
  const events = [];
  const { run } = callback('handleSendLater', {
    createSendLaterTask: async () => { events.push('create'); return { task: {} }; },
    refreshScheduledTasks: async () => { events.push('refresh'); },
    restoreSubmission: () => { events.push('restore'); },
  });
  // A moment in the past: the handler refuses before the create and hands the words back.
  await run('say hi', undefined, new Date(Date.now() - 60_000).toISOString(), 'dock');
  assert.deepEqual(events, ['restore']);
});
