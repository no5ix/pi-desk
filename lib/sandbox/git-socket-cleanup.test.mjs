import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, chmodSync, symlinkSync, renameSync } from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:net';
import { cleanupStaleSessionGitSockets } from './git-socket-cleanup.mjs';

function listen(server, socketPath) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
}
function close(server) {
  return new Promise((resolve) => server.close(resolve));
}
// macOS sockaddr_un.sun_path is short (104 bytes including NUL). Keep
// test socket paths under /tmp rather than the much longer per-user tmpdir.
function makeShortTempDir(prefix) {
  return mkdtempSync(path.join('/tmp', prefix));
}

function fixture() {
  const root = makeShortTempDir('pgs-');
  const sessionDir = path.join(root, 'session-a');
  mkdirSync(sessionDir, { mode: 0o700 });
  return { root, sessionDir };
}

test('stale per-session Git sockets are removed without touching unrelated files', async (t) => {
  const { root, sessionDir } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stalePath = path.join(sessionDir, 'git-0123456789abcdef.sock');
  const boundPath = path.join(sessionDir, 'bound-stale.sock');
  const staleServer = createServer();
  await listen(staleServer, boundPath);
  renameSync(boundPath, stalePath);
  chmodSync(stalePath, 0o600);
  await close(staleServer);
  assert.equal(existsSync(stalePath), true);
  const ordinaryFile = path.join(sessionDir, 'git-not-a-socket.sock');
  writeFileSync(ordinaryFile, 'keep');
  assert.equal(await cleanupStaleSessionGitSockets(root), 1);
  assert.equal(existsSync(stalePath), false);
  assert.equal(existsSync(ordinaryFile), true);
});

test('live broker sockets are preserved and later become cleanable', async (t) => {
  const { root, sessionDir } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const socketPath = path.join(sessionDir, 'git-fedcba9876543210.sock');
  const boundPath = path.join(sessionDir, 'bound-live.sock');
  const server = createServer();
  await listen(server, boundPath);
  renameSync(boundPath, socketPath);
  chmodSync(socketPath, 0o600);
  assert.equal(await cleanupStaleSessionGitSockets(root), 0);
  assert.equal(existsSync(socketPath), true);
  await close(server);
  assert.equal(await cleanupStaleSessionGitSockets(root), 1);
  assert.equal(existsSync(socketPath), false);
});

test('symlinked session directories and unsafe session names are ignored', async (t) => {
  const { root } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outside = makeShortTempDir('pgso-');
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const stalePath = path.join(outside, 'git-0123456789abcdef.sock');
  const boundPath = path.join(outside, 'bound-stale.sock');
  const server = createServer();
  await listen(server, boundPath);
  renameSync(boundPath, stalePath);
  chmodSync(stalePath, 0o600);
  await close(server);
  symlinkSync(outside, path.join(root, 'linked-session'));
  mkdirSync(path.join(root, 'unsafe..session'), { mode: 0o700 });
  assert.equal(await cleanupStaleSessionGitSockets(root), 0);
  assert.equal(existsSync(stalePath), true);
});
