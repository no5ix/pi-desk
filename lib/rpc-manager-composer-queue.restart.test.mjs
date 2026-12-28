import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJiti } from 'jiti';
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper } = await jiti.import('./rpc-manager.ts');
const { getPendingComposerMessages } = await jiti.import('./composer-queue.ts');
const { configureComposerOutboxStore, flushComposerOutboxSync, takeComposerOutboxSteering, setComposerOutboxQueueItems, setComposerOutboxSteering } = await jiti.import('./composer-outbox-store.ts');

/**
 * The queue survived the wrapper and the page, never the process. A queued prompt lived in the
 * runtime's composer registry and a steering row in pi's AgentSession queues; restarting pi-desk
 * ended that process, and the tray met on reopen was empty - the reader's words were gone with
 * no trace in the transcript. These tests drive the arc with the store file as the only memory:
 * boot one steers and queues, the process dies, boot two opens the same session.
 */
const image = { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' };

function session(t, sessionId, { steeringTexts = [], steeringMessages = [], followUpTexts = [], followUpMessages = [] } = {}) {
  const listeners = new Set(), events = [];
  let active = false;
  const texts = [...steeringTexts];
  const followTexts = [...followUpTexts];
  const inner = {
    sessionId, sessionFile: '',
    agent: {
      state: {},
      steeringQueue: { messages: steeringMessages },
      followUpQueue: { messages: followUpMessages },
    },
    get isStreaming() { return active; }, get isIdle() { return !active; },
    isBashRunning: false, isCompacting: false, extensionRunner: {},
    setAutoCompactionEnabled() {},
    sessionManager: { getCwd: () => process.cwd(), getEntries: () => [] }, settingsManager: { getDefaultTools: () => [] },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, dispose() {},
    getContextUsage: () => null,
    getSteeringMessages: () => [...texts], getFollowUpMessages: () => [...followTexts],
    async prompt() { active = true; },
    async abort() { active = false; },
    emit(event) { listeners.forEach(fn => fn(event)); },
  };
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.onEvent(event => events.push(event)); wrapper.start();
  t.after(() => { wrapper.destroy(); });
  return { inner, wrapper, events, texts, followTexts };
}

test('a steer shown in the tray is on disk, and the next boot hands it to the composer queue once', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-desk-steer-'));
  configureComposerOutboxStore(dir);
  const sessionId = '11111111-1111-4111-8111-111111111111';
  // Boot one: a prompt queued behind the run, and a steer into the running turn, image included.
  const first = session(t, sessionId, {
    steeringTexts: ['one more thing, also fix this'],
    steeringMessages: [{ role: 'user', content: [{ type: 'text', text: 'one more thing, also fix this' }, { type: 'image', data: image.data, mimeType: image.mimeType }] }],
  });
  await first.wrapper.send({ type: 'queue_composer', message: 'the file list panel project pick', images: [image] });
  first.inner.emit({ type: 'queue_update', steering: ['one more thing, also fix this'], followUp: [] });
  flushComposerOutboxSync();
  // The process dies. Boot two opens the same session: the constructor adopts the steering row.
  configureComposerOutboxStore(dir);
  const second = session(t, sessionId);
  const items = getPendingComposerMessages(sessionId);
  assert.deepEqual(items.map(i => i.message), ['the file list panel project pick', 'one more thing, also fix this']);
  assert.deepEqual(items[0].images, [image]);
  assert.deepEqual(items[1].images, [image]);
  assert.ok(second.wrapper.isAlive(), 'the reopened wrapper is the one that adopted the row');
  // The row arrives exactly once: the steering record is taken, not copied.
  assert.deepEqual(takeComposerOutboxSteering(sessionId).steering, []);
});

test('a steer delivered inside the run leaves nothing to restore', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-desk-delivered-'));
  configureComposerOutboxStore(dir);
  const sessionId = '22222222-2222-4222-8222-222222222222';
  const first = session(t, sessionId, {
    steeringTexts: ['steered into the run'],
    steeringMessages: [{ role: 'user', content: 'steered into the run' }],
  });
  first.inner.emit({ type: 'queue_update', steering: ['steered into the run'], followUp: [] });
  flushComposerOutboxSync();
  // pi splices the text out of the display queue when it delivers it - the same frame the tray
  // sees - and the record goes with it.
  first.texts.splice(0, first.texts.length);
  first.inner.emit({ type: 'queue_update', steering: [], followUp: [] });
  flushComposerOutboxSync();
  configureComposerOutboxStore(dir);
  const second = session(t, sessionId);
  assert.ok(second.wrapper.isAlive(), 'the reopened wrapper adopted nothing, because pi delivered the steer');
  assert.deepEqual(getPendingComposerMessages(sessionId), []);
  assert.deepEqual(takeComposerOutboxSteering(sessionId).steering, []);
});

test('a follow-up parked as followUp is restored after the steering rows', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-desk-followup-'));
  configureComposerOutboxStore(dir);
  const sessionId = '33333333-3333-4333-8333-333333333333';
  const first = session(t, sessionId, {
    steeringTexts: ['steer first'],
    followUpTexts: ['follow-up later'],
  });
  first.inner.emit({ type: 'queue_update', steering: ['steer first'], followUp: ['follow-up later'] });
  flushComposerOutboxSync();
  configureComposerOutboxStore(dir);
  const second = session(t, sessionId);
  assert.ok(second.wrapper.isAlive(), 'the reopened wrapper adopted the two rows');
  assert.deepEqual(getPendingComposerMessages(sessionId).map(i => i.message), ['steer first', 'follow-up later']);
});

test('a restored queue never auto-sends on reopen: the rows wait in the tray for Send now', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-desk-noautosend-'));
  configureComposerOutboxStore(dir);
  const sessionId = '44444444-4444-4444-8444-444444444444';
  // The disk the dead process left behind: a prompt queued behind the run, plus a steer and a
  // follow-up parked in pi's queues. This is exactly what a restart hands the next process.
  setComposerOutboxQueueItems(sessionId, [{ id: 'queued-1', message: 'the queued prompt' }]);
  setComposerOutboxSteering(sessionId,
    [{ id: 'steer-1', message: 'the steered row' }],
    [{ id: 'follow-1', message: 'the follow-up row' }]);
  flushComposerOutboxSync();
  // A new process opens the session while it is idle. The wrapper adopts the steering rows at
  // birth and seeds the tray from the file; neither may start a run of its own.
  configureComposerOutboxStore(dir);
  const s = session(t, sessionId);
  // Give a birth wake() its macrotask and any delivery its chance to run.
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(s.inner.isStreaming, false, 'nothing was sent: no run started on reopen');
  assert.deepEqual(
    getPendingComposerMessages(sessionId).map(i => i.message),
    ['the queued prompt', 'the steered row', 'the follow-up row'],
    'every restored row stays in the tray for Send now / Recall to input',
  );
});

