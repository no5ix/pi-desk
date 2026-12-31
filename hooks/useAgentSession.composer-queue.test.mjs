import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Script } from 'node:vm';
import ts from 'typescript';
import { createJiti } from 'jiti';
const { mergeComposerQueueSnapshot } = await createJiti(import.meta.url).import('../lib/composer-queue-types.ts');

const source = ts.createSourceFile('useAgentSession.ts', readFileSync(new URL('./useAgentSession.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
function callback(name, overrides = {}) {
  let node;
  const dataBox = { current: null };
  const find = candidate => {
    if (ts.isVariableDeclaration(candidate) && candidate.name.getText(source) === name) node = candidate.initializer.arguments[0];
    ts.forEachChild(candidate, find);
  };
  find(source); assert.ok(node);
  const env = {
    Error, TypeError, mergeComposerQueueSnapshot,
    // The hook's catch paths format a failure with the shared helper (lib/errors.ts).
    errorMessage: (error) => (error instanceof Error ? error.message : String(error)),
    sessionIdRef: { current: 'session-a' }, sessionGenerationRef: { current: 1 },
    editEntryId: null, composerDraftKey: 'session-a', addNotice() {}, restoreSubmission() {}, setQueuedMessages() {},
    // The handler opens by clearing the stall mirror on every event; the miniature has no
    // recorded stall, which is the honest state for these frames.
    isAgentProgressEvent: (event) => event?.type === 'message_update',
    runStallRef: { current: null }, setRunStall() {},
    // A live row's entry id advances the branch leaf (the handler's live-entry block). The
    // miniature has no loaded history, so the leaf starts as the hook's own initial null and
    // the advance's setters are inert.
    historyBranchTokenRef: { current: null },
    activeLeafIdRef: { current: null },
    setActiveLeafId() {},
    dispatchHistoryRows() {},
    setData(update) { dataBox.current = typeof update === 'function' ? update(dataBox.current) : update; },
    ...overrides,
  };
  // The queue rows animate through the hook's startTransition wrapper, which only forwards
  // to setQueuedMessages — the miniature keeps that forwarding and drops the transition.
  env.updateQueuedMessages = (update) => env.setQueuedMessages(update);
  return { env, run: new Script(ts.transpileModule(node.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText).runInNewContext(env) };
}
test('ordinary streaming send enters the editable outbox with images', async () => {
  const calls = [];
  const { run } = callback('handleFollowUp', { sendAgentCommand: async (sid, body) => calls.push({ sid, body }) });
  await run('later', [{ data: 'aGVsbG8=', mimeType: 'image/png' }]);
  assert.equal(calls[0].sid, 'session-a');
  assert.equal(calls[0].body.type, 'queue_composer');
  assert.equal(calls[0].body.images[0].type, 'image');
  assert.equal(calls[0].body.message, 'later');
});
test('editing merges the claimed server content back into the original session draft', async () => {
  const restores = [];
  let state = { steering: ['extension'], followUp: [], pending: [{ id: 'first' }, { id: 'second' }] };
  const { run } = callback('handleQueuedMessageAction', {
    sendAgentCommand: async () => ({ item: { id: 'first', message: 'original', images: [{ data: 'aGVsbG8=', mimeType: 'image/png' }] }, pending: [{ id: 'second' }], pendingVersion: 3 }),
    restoreSubmission: (...args) => restores.push(args), setQueuedMessages: update => { state = update(state); },
  });
  await run('first', 'edit');
  assert.equal(restores[0][0], 'original'); assert.equal(restores[0][2], 'session-a');
  assert.equal(restores[0][1][0].data, 'aGVsbG8=');
  assert.equal(state.pending.length, 1); assert.equal(state.pending[0].id, 'second');
  assert.equal(state.steering[0], 'extension');
});
test('an edit response arriving after a session switch restores A without changing B queue', async () => {
  let resolve;
  const restores = [];
  const { env, run } = callback('handleQueuedMessageAction', {
    sendAgentCommand: () => new Promise(done => { resolve = done; }),
    restoreSubmission: (...args) => restores.push(args),
    setQueuedMessages: () => assert.fail('must not change next session'),
  });
  const pending = run('first', 'edit');
  env.sessionIdRef.current = 'session-b'; env.sessionGenerationRef.current++;
  resolve({ item: { id: 'first', message: 'restore to A' }, pending: [], pendingVersion: 2 }); await pending;
  assert.equal(restores[0][2], 'session-a');
});
test('an explicit queue rejection restores the submission; an ambiguous transport error does not duplicate it', async () => {
  for (const error of [Object.assign(new Error('rejected'), { status: 500 }), new TypeError('network lost')]) {
    const restores = [], notices = [];
    const { run } = callback('handleFollowUp', {
      sendAgentCommand: async () => { throw error; },
      restoreSubmission: (...args) => restores.push(args), addNotice: item => notices.push(item),
    });
    await run('recoverable');
    assert.equal(restores.length, 'status' in error ? 1 : 0);
    assert.equal(notices.length, 1);
  }
});
test('send/delete actions never put the message into the editor', async () => {
  for (const action of ['send', 'delete']) {
    const calls = [];
    const { run } = callback('handleQueuedMessageAction', {
      sendAgentCommand: async (sid, body) => { calls.push(body); return { item: { message: 'pending' }, pending: [], pendingVersion: 2 }; },
      restoreSubmission: () => assert.fail('only edit restores'),
    });
    await run('first', action);
    assert.equal(calls[0].type, action === 'send' ? 'send_composer_message' : 'take_composer_message');
  }
});

test('clicking a consumed row synchronizes the outbox without an error or restoring sent text', async () => {
  for (const action of ['edit', 'delete', 'send']) {
    let state = { pending: [{ id: 'consumed' }], pendingVersion: 1 };
    const { run } = callback('handleQueuedMessageAction', {
      sendAgentCommand: async () => ({ item: null, pending: [], pendingVersion: 2 }),
      setQueuedMessages: update => { state = update(state); },
      restoreSubmission: () => assert.fail('consumed text must not be restored'),
      addNotice: () => assert.fail('normal consumption is not an error'),
    });
    await run('consumed', action);
    assert.equal(state.pending.length, 0);
    assert.equal(state.pendingVersion, 2);
  }
});

test('a delayed action response cannot resurrect another message that SSE already consumed', async () => {
  const { run } = callback('handleQueuedMessageAction', {
    sendAgentCommand: async () => ({ item: null, pending: [{ id: 'already-consumed' }], pendingVersion: 2 }),
    setQueuedMessages: update => {
      const next = update({ pending: [], pendingVersion: 3 });
      assert.equal(next.pending.length, 0); assert.equal(next.pendingVersion, 3);
    },
  });
  await run('first', 'send');
});

test('delayed polling snapshots cannot overwrite newer queue events', () => {
  const next = mergeComposerQueueSnapshot({ pending: [], pendingVersion: 5 }, { pending: [{ id: 'old' }], pendingVersion: 4 });
  assert.equal(next.pending.length, 0); assert.equal(next.pendingVersion, 5);
  const added = mergeComposerQueueSnapshot(next, { pending: [{ id: 'new' }], pendingVersion: 6 });
  assert.equal(added.pending[0].id, 'new');
});

// The outbox is the server's queue, and the page only learns a row left it through this frame.
// A drained row is a prompt the session is now running, so the transcript has to carry it: a page
// that never appended it shows a run with no prompt until the reader reloads (the report this
// pins), and the reconnect's replay can start after the delivered user message.
function queueFrame(items, pendingVersion, previous, loads, previousVersion = 3) {
  return callback('handleAgentEvent', {
    queuedMessagesRef: { current: { steering: [], followUp: [], pending: previous, pendingVersion: previousVersion } },
    setQueuedMessages: (update) => update({ steering: [], followUp: [], pending: previous, pendingVersion: previousVersion }),
    loadSession: async (sid, showLoading, includeState) => { loads.push({ sid, showLoading, includeState }); return null; },
  }).run({ type: 'composer_queue_update', items, pendingVersion });
}

test('a claimed outbox row reconciles the transcript so the delivered prompt shows without a reload', async () => {
  const loads = [];
  queueFrame([{ id: 'b' }], 4, [{ id: 'a' }, { id: 'b' }], loads);
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(loads, [{ sid: 'session-a', showLoading: false, includeState: false }],
    'a row that left the tray for the session is read back from the file, with no loading flash');
});

test('a frame that only fills the tray reads nothing, and a version-guarded stale frame reads nothing', async () => {
  const loads = [];
  queueFrame([{ id: 'a' }, { id: 'b' }, { id: 'c' }], 4, [{ id: 'a' }, { id: 'b' }], loads);
  // The snapshot's version rule refuses this older frame, so the page keeps the list it already
  // has and the count the transcript check reads is the list's, not the frame's.
  queueFrame([], 3, [{ id: 'a' }], loads, 5);
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(loads, [], 'nothing left the tray for the session, so nothing is re-read');
});

// The steered prompt: the agent consumed it, the reply answered it on screen, and the user's own
// row showed only after a manual reload. pi writes the user entry at the tool boundary, the live
// `message_end` is the row's only way in, and the claim's re-read races (and tail-swaps over) it.
// A **steering** claim (`Send now` on a running session) is queued, not processed: the frame
// carries `steering: true` and the page shows the prompt only in the tray (pi's `queue_update`),
// never as a transcript row, until pi injects it. The idle drain has no queue to wait in: the
// claim frame puts the row up at the moment of the claim; the delivered copy replaces that row
// in place; the steering queue's shrink re-reads the session; and a read behind the live tail is
// refused (lib/history-page-control.ts, pinned in its own test file).

const { userMessageKey } = await createJiti(import.meta.url).import('../lib/prompt-recovery.ts');

test('an idle-drain claim puts the user row on the transcript at the moment of the claim', async () => {
  const loads = [];
  const appended = [];
  callback('handleAgentEvent', {
    queuedMessagesRef: { current: { steering: [], followUp: [], pending: [], pendingVersion: 1 } },
    setQueuedMessages: () => {},
    loadSession: async (sid) => { loads.push(sid); return null; },
    appendClaimedUserMessage: (message, images) => appended.push({ message, images }),
  }).run({ type: 'composer_message_claimed', id: 'x1', steering: false, message: 'don\u2019t do visual test' });
  await new Promise((done) => setImmediate(done));
  assert.equal(appended.length, 1, 'the idle drain is the run\u2019s prompt: the frame carries the row onto the screen at once');
  assert.equal(appended[0].message, 'don\u2019t do visual test');
  assert.deepEqual(loads, ['session-a'], 'and the read retires in favour of the file once pi injects');
});

test('a steering claim shows nothing on the transcript: the tray holds it until pi starts processing', async () => {
  const loads = [];
  const appended = [];
  callback('handleAgentEvent', {
    queuedMessagesRef: { current: { steering: [], followUp: [], pending: [], pendingVersion: 1 } },
    setQueuedMessages: () => {},
    loadSession: async (sid) => { loads.push(sid); return null; },
    appendClaimedUserMessage: (message) => appended.push(message),
  }).run({ type: 'composer_message_claimed', id: 'x1', steering: true, message: 'this rule applies to on any device' });
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(appended, [], 'a queued steer is not a processed prompt: no transcript row at the claim');
  assert.deepEqual(loads, [], 'the tray (pi\u2019s queue_update) is the display; the consume-shrink re-read lands the row');
});

test('a claim of an empty prompt appends nothing and reads nothing', () => {
  const loads = [];
  const appended = [];
  callback('handleAgentEvent', {
    queuedMessagesRef: { current: { steering: [], followUp: [], pending: [], pendingVersion: 1 } },
    setQueuedMessages: () => {},
    loadSession: async (sid) => { loads.push(sid); return null; },
    appendClaimedUserMessage: () => appended.push('row'),
  }).run({ type: 'composer_message_claimed', id: 'x1', message: '   ' });
  assert.deepEqual(appended, []);
  assert.deepEqual(loads, []);
});

test('a steering queue shrink re-reads the session: the consume is the only durable notice', async () => {
  let state = { steering: ['do x'], followUp: [] };
  const loads = [];
  const invalidated = [];
  callback('handleAgentEvent', {
    queuedMessagesRef: { current: state },
    setQueuedMessages: (update) => { state = update(state); },
    invalidateSessionReads: (sid) => invalidated.push(sid),
    loadSession: async (sid, showLoading, includeState) => { loads.push({ sid, showLoading, includeState }); return null; },
  }).run({ type: 'queue_update', steering: [], followUp: [] });
  assert.equal(state.steering.length, 0, 'the tray row is gone with the consume');
  assert.deepEqual(loads, [{ sid: 'session-a', showLoading: false, includeState: false }],
    'pi writes the injected user entry at the consume: the re-read is the pure-steer claim net');
  assert.deepEqual(invalidated, ['session-a'], 'reads taken before the consume cannot land after it');
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(loads, [{ sid: 'session-a', showLoading: false, includeState: false }],
    'pi writes the injected user entry at the consume: the re-read is the pure-steer claim net');
  assert.deepEqual(invalidated, ['session-a'], 'reads taken before the consume cannot land after it');
});

test('a steering queue growth reads nothing: the prompt only joined the tray', async () => {
  const loads = [];
  callback('handleAgentEvent', {
    queuedMessagesRef: { current: { steering: [], followUp: [] } },
    setQueuedMessages: (update) => update({ steering: [], followUp: [] }),
    invalidateSessionReads: () => {},
    loadSession: async (sid) => { loads.push(sid); return null; },
  }).run({ type: 'queue_update', steering: ['do x'], followUp: [] });
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(loads, []);
});

test('the delivered copy of a claimed prompt replaces the claimed row in place and addresses it', () => {
  const delivered = { role: 'user', content: 'steer now' };
  const key = userMessageKey(delivered);
  let messages = [
    { role: 'user', content: 'the job' },
    { role: 'assistant', content: 'working' },
    { role: 'user', content: 'steer now', timestamp: 1, claimedDeliveryKey: key },
    { role: 'toolResult', toolCallId: 't1', content: 'done' },
  ];
  const queued = [];
  const assigns = [];
  callback('handleAgentEvent', {
    agentRunningRef: { current: true },
    messagesRef: { current: messages },
    setMessages: (update) => { messages = update(messages); },
    optimisticUserMessageKeyRef: { current: null },
    optimisticPendingMessageRef: { current: null },
    normalizeToolCalls: (m) => m,
    userMessageKey,
    // The Send-now merge reads a delivered user entry's plain text (the page did not mint
    // the runner's entry id); the sandbox runs the extracted handler, so it needs the reader.
    userPromptTextOf: (message) => {
      const c = message?.content;
      if (typeof c === 'string') return c;
      if (Array.isArray(c)) return c.filter((b) => b?.type === 'text').map((b) => b.text).join('');
      return '';
    },
    isSystemMessageEvent: () => false,
    isSupervisorNotice: () => false,
    dispatch: () => {},
    setAgentPhase: () => {},
    queueLiveEntryId: (id) => queued.push(id),
    replaceTrailingEntryId: (id) => queued.push(`tail:${id}`),
    assignEntryIdAtIndex: (index, id) => assigns.push([index, id]),
  }).run({ type: 'message_end', entryId: 'e-steer', message: delivered });
  assert.equal(messages.length, 4, 'one row in, one row out: the prompt is printed once');
  assert.equal(messages[2].role, 'user');
  assert.equal(messages[2].content, 'steer now');
  assert.equal(messages[2].claimedDeliveryKey, undefined, 'the marker is spent with the delivery');
  assert.deepEqual(assigns, [[2, 'e-steer']], 'the middle row is addressed at its own index');
  assert.deepEqual(queued, [], 'no slot opened: the tail queue must stay empty');
});

test('a delivery whose claimed row is gone appends once and queues its slot', () => {
  const delivered = { role: 'user', content: 'steer now' };
  let messages = [{ role: 'assistant', content: 'working' }];
  const queued = [];
  const assigns = [];
  callback('handleAgentEvent', {
    agentRunningRef: { current: true },
    messagesRef: { current: messages },
    setMessages: (update) => { messages = update(messages); },
    optimisticUserMessageKeyRef: { current: null },
    optimisticPendingMessageRef: { current: null },
    normalizeToolCalls: (m) => m,
    userMessageKey,
    // The Send-now merge reads a delivered user entry's plain text (the page did not mint
    // the runner's entry id); the sandbox runs the extracted handler, so it needs the reader.
    userPromptTextOf: (message) => {
      const c = message?.content;
      if (typeof c === 'string') return c;
      if (Array.isArray(c)) return c.filter((b) => b?.type === 'text').map((b) => b.text).join('');
      return '';
    },
    isSystemMessageEvent: () => false,
    isSupervisorNotice: () => false,
    dispatch: () => {},
    setAgentPhase: () => {},
    queueLiveEntryId: (id) => queued.push(id),
    replaceTrailingEntryId: (id) => queued.push(`tail:${id}`),
    assignEntryIdAtIndex: (index, id) => assigns.push([index, id]),
  }).run({ type: 'message_end', entryId: 'e-steer', message: delivered });
  assert.equal(messages.length, 2);
  assert.deepEqual(queued, ['e-steer']);
  assert.deepEqual(assigns, []);
});

test('a repeated identical extension status changes nothing', () => {
  let statuses = [];
  const env = {
    isBlockingExtensionUiRequest: () => false,
    onAttentionNeeded: () => {},
    setExtensionStatuses: (update) => { statuses = update(statuses); },
  };
  const h = callback('handleExtensionUiRequest', env);
  h.run({ method: 'setStatus', statusKey: 'task', statusText: 'running 2' });
  const first = statuses;
  assert.equal(first.length, 1);
  h.run({ method: 'setStatus', statusKey: 'task', statusText: 'running 2' });
  assert.equal(statuses, first, 'the same key and text must not buy a render — the loop the console showed');
  h.run({ method: 'setStatus', statusKey: 'task', statusText: 'running 3' });
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0].text, 'running 3');
  h.run({ method: 'setStatus', statusKey: 'task' });
  assert.equal(statuses.length, 0, 'an undefined text clears the key');
  const cleared = statuses;
  h.run({ method: 'setStatus', statusKey: 'task' });
  assert.equal(statuses, cleared, 'clearing a key that is not there changes nothing');
});
test('recall hands the queued texts back to the composer with their images', async () => {
  const restores = [];
  const { run } = callback('handleRecallQueue', {
    sendAgentCommand: async (sid, body) => {
      assert.equal(body.type, 'clear_queue');
      return { steering: ['look at this'], followUp: [], images: [{ data: 'aGVsbG8=', mimeType: 'image/png' }] };
    },
    restoreSubmission: (...args) => restores.push(args),
  });
  await run();
  assert.equal(restores.length, 1);
  assert.equal(restores[0][0], 'look at this');
  // The recalled steer returns whole: its image rides with its text into the composer's draft key.
  assert.equal(restores[0][1][0].data, 'aGVsbG8=');
  assert.equal(restores[0][1][0].mimeType, 'image/png');
  assert.equal(restores[0][1][0].previewUrl, 'data:image/png;base64,aGVsbG8=');
  assert.equal(restores[0][2], 'session-a');
});
test('an empty recall restores nothing', async () => {
  const restores = [];
  const { run } = callback('handleRecallQueue', {
    sendAgentCommand: async () => null,
    restoreSubmission: (...args) => restores.push(args),
  });
  await run();
  assert.equal(restores.length, 0);
});
