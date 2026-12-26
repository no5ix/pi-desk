import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createJiti } from 'jiti';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const {
  ComposerQueue, getPendingComposerMessages, adoptComposerSteeringIntoQueue, shrinkComposerQueues,
} = await createJiti(import.meta.url).import('./composer-queue.ts');
const {
  configureComposerOutboxStore, setComposerOutboxQueueItems, setComposerOutboxSteering,
  flushComposerOutboxSync,
} = await createJiti(import.meta.url).import('./composer-outbox-store.ts');
const outboxDir = () => mkdtempSync(join(tmpdir(), 'pi-desk-outbox-queue-'));
const tick = () => new Promise(resolve => setTimeout(resolve, 15));
const image = { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' };
function fixture(t, overrides = {}) {
  const sent = [], changes = [], failures = [];
  let idle = false;
  const id = randomUUID();
  const queue = new ComposerQueue(id, {
    canDeliver: () => idle,
    deliver: async (item, steer) => { sent.push({ item, steer }); idle = false; },
    changed: items => changes.push(items), failed: error => failures.push(error), ...overrides,
  });
  t.after(() => queue.dispose());
  return { queue, id, sent, changes, failures, finish() { idle = true; queue.wake(); } };
}
test('outbox waits for idle and sends one message per completed run, preserving images', async t => {
  const f = fixture(t);
  f.queue.enqueue('first', [image]);
  f.queue.enqueue('second');
  await tick();
  assert.equal(f.sent.length, 0);
  f.finish(); await tick();
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0].item.images, [image]);
  assert.equal(f.sent[0].steer, false);
  assert.equal(f.queue.snapshot()[0].message, 'second');
  f.finish(); await tick();
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.queue.snapshot(), []);
});
test('individual edit/delete only claim the selected item; identical text has different identity', t => {
  const { queue } = fixture(t);
  const a = queue.enqueue('same', [image]), b = queue.enqueue('same'), c = queue.enqueue('third');
  assert.deepEqual(queue.take(a.id).images, [image]);
  assert.deepEqual(queue.snapshot().map(i => i.id), [b.id, c.id]);
  queue.take(c.id);
  assert.deepEqual(queue.snapshot().map(i => i.id), [b.id]);
  assert.equal(queue.take(a.id), null);
});
test('send now claims exactly once and forwards original attachments as steering', async t => {
  const f = fixture(t), a = f.queue.enqueue('guide', [image]);
  await f.queue.sendNow(a.id);
  await f.queue.sendNow(a.id);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].steer, true);
  assert.deepEqual(f.sent[0].item.images, [image]);
  f.finish(); await tick(); assert.equal(f.sent.length, 1);
});
test('consumed messages cannot be edited, deleted or sent again', async t => {
  const f = fixture(t), a = f.queue.enqueue('queued');
  f.finish(); await tick();
  assert.equal(f.queue.take(a.id), null);
  await f.queue.sendNow(a.id);
  assert.equal(f.sent.length, 1);
});
test('Stop pauses automatic delivery and entries remain editable', async t => {
  const f = fixture(t), a = f.queue.enqueue('keep me');
  f.queue.pause(); f.finish(); await tick();
  assert.equal(f.sent.length, 0);
  assert.equal(f.queue.take(a.id).message, 'keep me');
});
test('preflight rejection preserves the item and pauses instead of retrying indefinitely', async t => {
  const f = fixture(t, { deliver: async () => { throw new Error('No credentials'); } });
  const a = f.queue.enqueue('retry later', [image]);
  f.finish(); await tick(); await tick();
  assert.deepEqual(f.queue.snapshot(), [a]);
  assert.equal(f.failures.length, 1);
  await assert.rejects(f.queue.sendNow(a.id), /No credentials/);
  assert.deepEqual(f.queue.snapshot(), [a]);
});
test('wrapper disposal preserves a paused outbox for reconnect without starting a task', async t => {
  const f = fixture(t), a = f.queue.enqueue('unsent');
  f.queue.pause(); f.queue.dispose();
  const rebound = new ComposerQueue(f.id, { canDeliver: () => true, deliver: async () => assert.fail('paused'), changed() {}, failed() {} });
  t.after(() => rebound.dispose());
  rebound.wake(); await tick();
  assert.deepEqual(getPendingComposerMessages(f.id), [a]);
  assert.equal(rebound.take(a.id).message, 'unsent');
});
test('a stale streaming UI can enqueue into an already idle session without stranding the message', async t => {
  const f = fixture(t);
  f.finish(); f.queue.enqueue('run now that the previous run ended');
  await tick(); assert.equal(f.sent.length, 1);
});

// --- restart persistence (lib/composer-outbox-store.ts) ----------------------
// The report: queue a prompt, send a steer, restart pi-desk, open the session - the tray is
// empty and the reader's words are gone. The store is the fix; these tests drive the restart
// the same way boot does: configure() re-reads the file, exactly as the new process does.

test('a queued prompt written by one process is in the tray of the next', async () => {
  const dir = outboxDir();
  configureComposerOutboxStore(dir);
  const id = randomUUID();
  setComposerOutboxQueueItems(id, [{ id: 'item-1', message: 'the file list panel project pick', images: [image] }]);
  flushComposerOutboxSync();
  configureComposerOutboxStore(dir); // the boot of the restarted process
  const items = getPendingComposerMessages(id);
  assert.equal(items.length, 1);
  assert.equal(items[0].message, 'the file list panel project pick');
  assert.deepEqual(items[0].images, [image]);
});

test('a queue born over a restored record shows the rows, sends nothing by itself, and answers Send now', async t => {
  const dir = outboxDir();
  configureComposerOutboxStore(dir);
  const id = randomUUID();
  setComposerOutboxQueueItems(id, [{ id: 'item-1', message: 'restored row', images: [image] }]);
  flushComposerOutboxSync();
  configureComposerOutboxStore(dir);
  const f = fixture(t, { });
  const queue = new ComposerQueue(id, {
    canDeliver: () => false, deliver: async (item, steer) => f.sent.push({ item, steer }),
    changed: () => {}, failed: () => {},
  });
  t.after(() => queue.dispose());
  assert.deepEqual(queue.snapshot().map(i => i.message), ['restored row']);
  await tick();
  assert.equal(f.sent.length, 0, 'a restored queue must not start a run of its own');
  await queue.sendNow('item-1');
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0].item.images, [image]);
});

test('steering rows from the dead run are adopted as composer rows, once', async () => {
  const dir = outboxDir();
  configureComposerOutboxStore(dir);
  const id = randomUUID();
  setComposerOutboxSteering(id,
    [{ id: 'steer-1', message: 'one more thing, also fix this', images: [image] }],
    [{ id: 'follow-1', message: 'after the run' }]);
  flushComposerOutboxSync();
  configureComposerOutboxStore(dir);
  assert.equal(adoptComposerSteeringIntoQueue(id), 2);
  const items = getPendingComposerMessages(id);
  assert.deepEqual(items.map(i => i.message), ['one more thing, also fix this', 'after the run']);
  assert.deepEqual(items[0].images, [image]);
  assert.equal(adoptComposerSteeringIntoQueue(id), 0, 'a row arrives exactly once');
  // The adopted rows persist as composer rows too: a second restart must not lose them again.
  flushComposerOutboxSync();
  configureComposerOutboxStore(dir);
  assert.deepEqual(getPendingComposerMessages(id).map(i => i.message), ['one more thing, also fix this', 'after the run']);
});

test('the memory-pressure valve drops the disk copy beside the memory copy', () => {
  const dir = outboxDir();
  configureComposerOutboxStore(dir);
  const id = randomUUID();
  setComposerOutboxQueueItems(id, [{ id: 'q', message: 'x'.repeat(4000) }]);
  flushComposerOutboxSync();
  // The registry holds what the queue held; pressure takes it back.
  assert.ok(getPendingComposerMessages(id).length === 1);
  shrinkComposerQueues(0);
  flushComposerOutboxSync();
  configureComposerOutboxStore(dir);
  assert.deepEqual(getPendingComposerMessages(id), []);
});
