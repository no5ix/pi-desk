import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createJiti } from 'jiti';
const { AgentSessionWrapper } = await createJiti(import.meta.url, { tsconfigPaths: true }).import('./rpc-manager.ts');
const tick = () => new Promise(resolve => setTimeout(resolve, 20));
function session(t) {
  const listeners = new Set(), calls = [], events = [], autoCompactionCalls = [];
  let active = true, resolvePrompt;
  const inner = {
    sessionId: randomUUID(), sessionFile: '', agent: { state: {} },
    get isStreaming() { return active; }, get isIdle() { return !active; },
    isBashRunning: false, isCompacting: false, extensionRunner: {},
    // In the SDK this setter writes pi's global settings; the wrapper must never call it
    // at construction. The fake records every call so the test below can pin that.
    setAutoCompactionEnabled(value) { autoCompactionCalls.push(value); inner.autoCompactionEnabled = value; },
    sessionManager: { getCwd: () => process.cwd(), getEntries: () => [] }, settingsManager: { getDefaultTools: () => [] },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, dispose() {},
    getContextUsage: () => null, getSteeringMessages: () => [], getFollowUpMessages: () => [],
    async prompt(message, options) {
      calls.push({ message, options });
      if (message === 'reject') throw new Error('Rejected in preflight');
      options.preflightResult(active ? 'queued' : 'started');
      if (active) return;
      active = true; inner.emit({ type: 'agent_start' });
      return new Promise(resolve => { resolvePrompt = resolve; });
    },
    async abort() { inner.finish(); },
    emit(event) { listeners.forEach(fn => fn(event)); },
    finish() {
      inner.emit({ type: 'agent_end' }); active = false;
      inner.emit({ type: 'agent_settled' }); resolvePrompt?.(); resolvePrompt = undefined;
    },
  };
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.onEvent(event => events.push(event)); wrapper.start();
  t.after(() => { inner.finish(); wrapper.destroy(); });
  return { inner, wrapper, calls, events, autoCompactionCalls };
}
test('The wrapper never rewrites pi auto-compaction at construction', async t => {
  // The constructor used to call setAutoCompactionEnabled(false) for the task-aware gate;
  // in the SDK that setter writes the *global* compaction.enabled, so a session birth
  // switched off every session and the user's settings.json — measured as the composer's
  // "Auto-compact when context fills" sitting off under compaction.enabled: true.
  const f = session(t);
  assert.deepEqual(f.autoCompactionCalls, [], 'a constructor write flips pi global compaction.enabled off for every session');
  f.inner.autoCompactionEnabled = true;
  assert.equal((await f.wrapper.send({ type: 'get_state' })).autoCompactionEnabled, true);
  // The user's toggle still goes through.
  await f.wrapper.send({ type: 'set_auto_compaction', enabled: false });
  assert.deepEqual(f.autoCompactionCalls, [false]);
});
test('RPC outbox items remain editable during streaming and drain through prompt admission after idle', async t => {
  const f = session(t);
  const first = await f.wrapper.send({ type: 'queue_composer', message: 'first' });
  await f.wrapper.send({ type: 'queue_composer', message: 'second' });
  assert.equal(f.calls.length, 0);
  assert.equal((await f.wrapper.send({ type: 'get_state' })).queuedMessages.pending.length, 2);
  assert.equal((await f.wrapper.send({ type: 'take_composer_message', id: first.id })).item.message, 'first');
  f.inner.finish();
  // The drained prompt travels the serialized admission + preflight chain, which settles a few
  // hops after `agent_settled` — longer than one fixed tick (measured: lands within 60ms). Poll
  // a bounded window, then keep the exact assertions.
  for (let i = 0; i < 100 && f.calls.length === 0; i++) await tick();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].message, 'second');
  assert.equal(f.calls[0].options.streamingBehavior, 'followUp');
  assert.ok(f.events.some(e => e.type === 'composer_queue_update' && e.items.length === 2));
});
test('RPC immediately promotes one queued item without clearing other SDK queues or replaying it', async t => {
  const f = session(t), image = { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' };
  const first = await f.wrapper.send({ type: 'queue_composer', message: 'first', images: [image] });
  await f.wrapper.send({ type: 'queue_composer', message: 'keep' });
  await f.wrapper.send({ type: 'send_composer_message', id: first.id });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].options.streamingBehavior, 'steer');
  assert.deepEqual(f.calls[0].options.images, [image]);
  await f.wrapper.send({ type: 'send_composer_message', id: first.id });
  assert.equal(f.calls.length, 1, 'stale immediate-send must be a no-op');
  assert.deepEqual((await f.wrapper.send({ type: 'get_state' })).queuedMessages.pending.map(i => i.message), ['keep']);
});
test('Stop does not automatically start the queued next task', async t => {
  const f = session(t);
  const item = await f.wrapper.send({ type: 'queue_composer', message: 'keep pending' });
  await f.wrapper.send({ type: 'abort' }); await tick();
  assert.equal(f.calls.length, 0);
  assert.equal((await f.wrapper.send({ type: 'take_composer_message', id: item.id })).item.message, 'keep pending');
});
test('rejected automatic delivery remains in the outbox and reports the error', async t => {
  const f = session(t);
  await f.wrapper.send({ type: 'queue_composer', message: 'reject' });
  f.inner.finish(); await tick();
  assert.equal((await f.wrapper.send({ type: 'get_state' })).queuedMessages.pending[0].message, 'reject');
  assert.equal(f.events.filter(e => e.type === 'prompt_error').length, 1);
});

test('automatic delivery winning against a click returns a harmless synchronized result', async t => {
  const f = session(t);
  const first = await f.wrapper.send({ type: 'queue_composer', message: 'automatically sent' });
  const before = (await f.wrapper.send({ type: 'get_state' })).queuedMessages.pendingVersion;
  f.inner.finish(); await tick();
  const sent = await f.wrapper.send({ type: 'send_composer_message', id: first.id });
  const edited = await f.wrapper.send({ type: 'take_composer_message', id: first.id });
  assert.equal(sent.item, null); assert.equal(edited.item, null);
  assert.equal(edited.pending.length, 0);
  assert.ok(edited.pendingVersion > before);
  assert.equal(f.calls.length, 1);
});

test('a delivery names the claimed prompt to every page; a deletion never does', async t => {
  // The page's durable notice that a tray row was claimed: the row leaves the tray at take(),
  // and the frame's `steering` flag tells the page where the prompt shows next — a steering
  // claim keeps it in the tray (pi's queue_update) until injection; the idle drain puts it on
  // the transcript at once (session 01a2842b, 2026-12-17).
  const f = session(t);
  const first = await f.wrapper.send({ type: 'queue_composer', message: 'don\u2019t do visual test' });
  const second = await f.wrapper.send({ type: 'queue_composer', message: 'delete me' });
  await f.wrapper.send({ type: 'send_composer_message', id: first.id });
  await f.wrapper.send({ type: 'take_composer_message', id: second.id });
  const claims = f.events.filter(e => e.type === 'composer_message_claimed');
  assert.equal(claims.length, 1, 'delivery claims; take (delete/edit) never does');
  assert.equal(claims[0].id, first.id);
  assert.equal(claims[0].message, 'don\u2019t do visual test');
  assert.equal(claims[0].steering, true, 'Send now on a running session is a steering claim: the page keeps the row in the tray, not the transcript');
  // The idle drain names it the other way: the session settles, the queued row drains as the
  // next run, and the claim carries steering: false so the page puts the row on screen at once.
  f.inner.finish(); await tick();
  await f.wrapper.send({ type: 'queue_composer', message: 'drain me' });
  await tick();
  const drains = f.events.filter(e => e.type === 'composer_message_claimed' && e.message === 'drain me');
  assert.equal(drains.length, 1, 'the drained row is claimed too');
  assert.equal(drains[0].steering, false, 'the idle drain has no queue to wait in: the prompt is the run');
});
