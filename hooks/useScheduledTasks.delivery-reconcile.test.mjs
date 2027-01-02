import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Script } from 'node:vm';
import ts from 'typescript';
import { createJiti } from 'jiti';

// The task-list refresh reconciles every session a task's runs reached (events plus the list)
// against the task's routing: a Send Later prompt's session stays the reader's conversation, a
// scheduled run's session is an output. The deliveries live in a module-level map; the snapshot
// copied into React state is a second value. A local snapshot declared after the reconcile loop
// shadowed the module map inside refreshScheduledTasks, so the loop read it in its temporal dead
// zone: every list refresh threw ReferenceError into the catch, and the shared store answered
// with a permanent error sentence instead of the task list. This runs the real function.

const jiti = createJiti(import.meta.url);
const { ScheduledTaskTargetRegistry } = await jiti.import(
  new URL('../lib/scheduled-tasks/session-classification.ts', import.meta.url).pathname);
const { reconcileRunningTaskIds, runningTaskIdsFromList } = await jiti.import(
  new URL('../lib/scheduled-tasks/running-state.ts', import.meta.url).pathname);

const sourceText = readFileSync(new URL('./useScheduledTasks.ts', import.meta.url), 'utf8');
const source = ts.createSourceFile('useScheduledTasks.ts', sourceText, ts.ScriptTarget.Latest, true);

function declaration(name, kind) {
  for (const node of source.statements) {
    if (kind === 'function' && ts.isFunctionDeclaration(node) && node.name?.getText(source) === name) {
      return node.getText(source).replace(/^export\s+/, '');
    }
    if (kind === 'variable' && ts.isVariableStatement(node)) {
      const names = node.declarationList.declarations.map((d) => d.name.getText(source));
      if (names.includes(name)) return node.getText(source);
    }
  }
  throw new Error('missing declaration: ' + name);
}

function buildStore(list) {
  const parts = [
    declaration('MAX_DELIVERING_TASKS', 'variable'),
    declaration('MAX_DELIVERED_SESSIONS_PER_TASK', 'variable'),
    declaration('scheduledSessionIds', 'variable'),
    declaration('runDeliveries', 'variable'),
    declaration('recordDelivery', 'function'),
    declaration('sameJson', 'function'),
    declaration('setIdsEqual', 'function'),
    declaration('deliveriesEqual', 'function'),
    declaration('snapshotDeliveries', 'function'),
    declaration('setState', 'function'),
    declaration('refreshScheduledTasks', 'function'),
  ];
  const script = ts.transpileModule(parts.join('\n') +
    '\n({ refreshScheduledTasks, getState: () => state, scheduledSessionIds, runDeliveries });',
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const env = {
    scheduledApi: { list: async () => list },
    taskTargets: new ScheduledTaskTargetRegistry(),
    reconcileRunningTaskIds,
    runningTaskIdsFromList,
    listeners: [],
    syncRunningPoll() {},
    errorMessage: (error) => String(error && error.message ? error.message : String(error)),
    loadId: 0,
    state: {
      tasks: [],
      loaded: false,
      error: null,
      schedulerOwner: null,
      schedulerOwnerInfo: null,
      schedulerOwnerKind: null,
      schedulerOwnerReason: null,
      runningTaskIds: new Set(),
      runDeliveries: new Map(),
    },
  };
  const api = new Script(script).runInNewContext(env);
  return { ...api, env };
}

function scheduledList(tasks) {
  return {
    tasks,
    scheduler: { owner: 'runtime', ownerKind: 'runtime', ownerInfo: null, reason: null },
  };
}

test('a list refresh records deliveries and keeps a Send Later target out of the scheduled sessions', async () => {
  const task = {
    id: 'task-send-later',
    name: 'Send later · deploy notes',
    schedule: { kind: 'once' },
    isSendLater: true,
    targetSessionId: 'sess-chat',
    deliveredSessionIds: ['sess-chat'],
    lastRun: { sessionId: 'sess-chat', state: 'success' },
  };
  const store = buildStore(scheduledList([task]));
  // A run frame learned the arrival before the list landed, so the session is marked scheduled.
  store.scheduledSessionIds.add('sess-chat');

  await store.refreshScheduledTasks();

  const state = store.getState();
  // ReferenceError from a temporal-dead-zone read would land in refresh's catch as an error string.
  assert.equal(state.error, null);
  assert.equal(state.loaded, true);
  assert.deepEqual([...(state.runDeliveries.get('task-send-later') ?? [])], ['sess-chat']);
  // The list is the authority: this is the reader's own conversation, not a scheduled-run output.
  assert.equal(store.scheduledSessionIds.has('sess-chat'), false);
});

test('a list refresh marks a scheduled task output session and tolerates a frameless re-run', async () => {
  const task = {
    id: 'task-plain',
    name: 'Nightly report',
    schedule: { kind: 'cron' },
    deliveredSessionIds: ['sess-out-1', 'sess-out-2'],
    lastRun: { sessionId: 'sess-out-2', state: 'success' },
  };
  const store = buildStore(scheduledList([task]));

  await store.refreshScheduledTasks();

  const state = store.getState();
  assert.equal(state.error, null);
  assert.deepEqual([...(state.runDeliveries.get('task-plain') ?? [])].sort(), ['sess-out-1', 'sess-out-2']);
  assert.ok(store.scheduledSessionIds.has('sess-out-1'));
  assert.ok(store.scheduledSessionIds.has('sess-out-2'));
});

test('an identical list refresh keeps the state object identical', async () => {
  const task = {
    id: 'task-plain',
    name: 'Nightly report',
    schedule: { kind: 'cron' },
    deliveredSessionIds: ['sess-out'],
    lastRun: { sessionId: 'sess-out', state: 'success' },
  };
  const store = buildStore(scheduledList([task]));
  await store.refreshScheduledTasks();
  const first = store.getState();
  await store.refreshScheduledTasks();
  assert.equal(store.getState(), first);
});
