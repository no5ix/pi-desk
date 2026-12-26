import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJiti } from 'jiti';
const store = await createJiti(import.meta.url).import('./composer-outbox-store.ts');
const {
  configureComposerOutboxStore,
  getComposerOutboxStoreFile,
  setComposerOutboxQueueItems,
  getComposerOutboxQueueItems,
  setComposerOutboxSteering,
  takeComposerOutboxSteering,
  replaceComposerOutboxQueues,
  flushComposerOutboxSync,
  removeComposerOutboxRecord,
  MAX_COMPOSER_OUTBOX_SESSIONS,
} = store;

function agentDir() {
  return mkdtempSync(join(tmpdir(), 'pi-desk-outbox-'));
}

test('a queued prompt written by one process is read back by the next', () => {
  const dir = agentDir();
  configureComposerOutboxStore(dir);
  setComposerOutboxQueueItems('session-a', [{ id: 'item-1', message: 'the file list panel project pick', images: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }] }]);
  flushComposerOutboxSync();
  // The process restarts: configure() is the boot, the file is the only memory left.
  configureComposerOutboxStore(dir);
  assert.deepEqual(getComposerOutboxQueueItems('session-a'), [
    { id: 'item-1', message: 'the file list panel project pick', images: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }] },
  ]);
});

test('an empty queue deletes the record so a restart restores nothing', () => {
  const dir = agentDir();
  configureComposerOutboxStore(dir);
  setComposerOutboxQueueItems('session-a', [{ id: 'x', message: 'queued' }]);
  setComposerOutboxQueueItems('session-a', []);
  flushComposerOutboxSync();
  configureComposerOutboxStore(dir);
  assert.deepEqual(getComposerOutboxQueueItems('session-a'), []);
});

test('a steering row survives the restart until it is taken, and the take is one-time', () => {
  const dir = agentDir();
  configureComposerOutboxStore(dir);
  setComposerOutboxSteering('session-b',
    [{ id: 'steer-1', message: 'one more thing, also fix this', images: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }] }],
    [{ id: 'follow-1', message: 'after the run' }]);
  flushComposerOutboxSync();
  configureComposerOutboxStore(dir);
  const taken = takeComposerOutboxSteering('session-b');
  assert.equal(taken.steering.length, 1);
  assert.equal(taken.steering[0].message, 'one more thing, also fix this');
  assert.deepEqual(taken.steering[0].images, [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }]);
  assert.equal(taken.followUp[0].message, 'after the run');
  // A second open of the same session must not show the row twice.
  flushComposerOutboxSync();
  configureComposerOutboxStore(dir);
  const second = takeComposerOutboxSteering('session-b');
  assert.deepEqual(second.steering, []);
  assert.deepEqual(second.followUp, []);
});

test('an empty steering write clears the record; a queue-only record survives it', () => {
  const dir = agentDir();
  configureComposerOutboxStore(dir);
  setComposerOutboxSteering('session-c', [{ id: 's', message: 'steer' }], []);
  setComposerOutboxSteering('session-c', [], []);
  flushComposerOutboxSync();
  configureComposerOutboxStore(dir);
  assert.deepEqual(takeComposerOutboxSteering('session-c').steering, []);

  setComposerOutboxQueueItems('session-c', [{ id: 'q', message: 'queued' }]);
  setComposerOutboxSteering('session-c', [{ id: 's', message: 'steer' }], []);
  setComposerOutboxSteering('session-c', [], []);
  flushComposerOutboxSync();
  configureComposerOutboxStore(dir);
  assert.equal(getComposerOutboxQueueItems('session-c').length, 1, 'the queue record is not collateral of the steering clear');
});

test('a corrupt file is an empty store, and the next write replaces it', () => {
  const dir = agentDir();
  mkdirSync(join(dir, 'pi-desk'), { recursive: true });
  writeFileSync(getComposerOutboxStoreFile(dir), '{not json');
  configureComposerOutboxStore(dir);
  assert.deepEqual(getComposerOutboxQueueItems('anything'), []);
  setComposerOutboxQueueItems('session-d', [{ id: 'q', message: 'queued' }]);
  flushComposerOutboxSync();
  configureComposerOutboxStore(dir);
  assert.equal(getComposerOutboxQueueItems('session-d').length, 1);
});

test('the store is bounded: the oldest sessions are the first to fall off disk', () => {
  const dir = agentDir();
  configureComposerOutboxStore(dir);
  for (let i = 0; i < MAX_COMPOSER_OUTBOX_SESSIONS + 5; i += 1) {
    setComposerOutboxQueueItems(`session-${i}`, [{ id: `q${i}`, message: `queued ${i}` }]);
  }
  flushComposerOutboxSync();
  configureComposerOutboxStore(dir);
  assert.ok(getComposerOutboxQueueItems(`session-${MAX_COMPOSER_OUTBOX_SESSIONS + 4}`).length === 1);
  assert.ok(getComposerOutboxQueueItems('session-0').length === 0);
});

test('replaceComposerOutboxQueues follows the memory-pressure valve', () => {
  const dir = agentDir();
  configureComposerOutboxStore(dir);
  setComposerOutboxQueueItems('keep', [{ id: 'q1', message: 'kept' }]);
  setComposerOutboxQueueItems('drop', [{ id: 'q2', message: 'dropped by pressure' }]);
  flushComposerOutboxSync();
  replaceComposerOutboxQueues([['keep', [{ id: 'q1', message: 'kept' }]]]);
  flushComposerOutboxSync();
  configureComposerOutboxStore(dir);
  assert.equal(getComposerOutboxQueueItems('keep').length, 1);
  assert.equal(getComposerOutboxQueueItems('drop').length, 0);
});

test('removeComposerOutboxRecord drops the whole session record', () => {
  const dir = agentDir();
  configureComposerOutboxStore(dir);
  setComposerOutboxQueueItems('gone', [{ id: 'q', message: 'queued' }]);
  setComposerOutboxSteering('gone', [{ id: 's', message: 'steer' }], []);
  removeComposerOutboxRecord('gone');
  flushComposerOutboxSync();
  configureComposerOutboxStore(dir);
  assert.deepEqual(getComposerOutboxQueueItems('gone'), []);
  assert.deepEqual(takeComposerOutboxSteering('gone').steering, []);
});

test('the file lands atomically at 0600 under <agentDir>/pi-desk', () => {
  const dir = agentDir();
  configureComposerOutboxStore(dir);
  setComposerOutboxQueueItems('perm', [{ id: 'q', message: 'queued' }]);
  flushComposerOutboxSync();
  const file = getComposerOutboxStoreFile(dir);
  assert.ok(readFileSync(file, 'utf8').includes('perm'));
  assert.equal(statSync(file).mode & 0o777, 0o600);
});
