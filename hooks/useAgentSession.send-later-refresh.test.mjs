import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Script } from 'node:vm';
import ts from 'typescript';
import { createJiti } from 'jiti';
const { buildSendLaterTaskInput, sendLaterTimeIsValid } = await createJiti(import.meta.url).import('../lib/send-later.ts');

// The composer's Send Later is a create on the Scheduled store, and that store's list is the
// only source of the conversation's waiting card, the sidebar's scheduled clock and the
// Scheduled page. The create's `task_changed` frame asks for a refetch on the browser's shared
// app-events stream, and that stream is leader-elected and documented to sit open-but-silent
// (the CONNECTING-forever reconnect, a starved HTTP/1.1 socket, a frozen background tab).
// A silent stream left the reader with no card and an empty Scheduled page for a task that
// exists and fires on time - the report: "after I click the send button, the send later
// message won't show up in the chat window ... the session should show up in the Scheduled
// page ... when the timer is up, the message would be processed" (the run's frame was the
// first news the store heard). The create site must refresh the store beside the frame, as
// every other Scheduled mutation site (the Scheduled page, the editor, the card's actions)
// already does.
const source = ts.createSourceFile('useAgentSession.ts', readFileSync(new URL('./useAgentSession.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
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
    CONFIGURED_TOOL_PRESET: 'configured',
    toolPreset: 'full',
    loadTools: async () => null,
    getPresetFromTools: () => 'full',
    ...overrides,
  };
  return { env, run: new Script(ts.transpileModule(node.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText).runInNewContext(env) };
}

test('a scheduled send refreshes the Scheduled store so the waiting card and the Scheduled page see the task', async () => {
  const events = [];
  const { run } = callback('handleSendLater', {
    createSendLaterTask: async () => { events.push('create'); return { task: { id: 'task-1', name: 'Send later' } }; },
    refreshScheduledTasks: async () => { events.push('refresh'); },
    restoreSubmission: () => { events.push('restore'); },
  });
  await run('say hi', undefined, new Date(Date.now() + 3_600_000).toISOString(), 'dock');
  assert.deepEqual(events, ['create', 'refresh']);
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
