// `?type=watch-dir` is a live `fs.watch` plus a debounce timer per open stream. It had a
// `cancel()` and the writer's close, and nothing else: no `aborted` pre-check, no abort
// listener, and no entry in the watch count or the page-stream registry. So a client that
// went away without cancelling the body (a phone off the network, a tab that stopped
// reading) kept the fd and its timer for the life of the process, in no registry — invisible
// to the debug panel's watch list and to `streams.queued` in the memory report.
//
// The per-file `?type=watch` above it in the same route already had all of it, which is the
// rule this pins for the directory stream too.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { NextRequest } from "next/server.js";
import { createJiti } from "jiti";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-watch-dir-")));
process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { GET } = await jiti.import("./[...path]/route.ts");
const { allowFileRoot } = await jiti.import("../../../lib/allowed-roots.ts");
const { countFileWatches } = await jiti.import("../../../lib/file-watch-registry.ts");
const { listPageStreams, listPageStreamQueues } = await jiti.import("../../../lib/page-stream-registry.ts");
allowFileRoot(root);

const directory = path.join(root, "watched-dir");
fs.mkdirSync(directory);

const decoder = new TextDecoder();
const dirStreams = () => listPageStreams().filter((entry) => entry.kind === "dir:watch").length;
const dirQueues = () => listPageStreamQueues().filter((entry) => entry.kind === "dir:watch");

async function open(signal) {
  const segments = directory.replace(/\\/g, "/").split("/").filter(Boolean);
  const response = await GET(
    new NextRequest("http://localhost/api/files/x?type=watch-dir", signal ? { signal } : undefined),
    { params: Promise.resolve({ path: segments }) },
  );
  assert.equal(response.status, 200);
  return response.body.getReader();
}

test("the directory stream is counted, metered, and released by a cancel", async () => {
  const baseline = { watches: countFileWatches(), streams: dirStreams() };

  const reader = await open();
  assert.match(decoder.decode((await reader.read()).value), /^event: connected\n/);
  assert.equal(countFileWatches(), baseline.watches + 1, "the open stream is counted in the watch list");
  assert.equal(dirStreams(), baseline.streams + 1, "and listed under the page that opened it");
  const queues = dirQueues();
  assert.equal(queues.length, 1, "the meter can see it (a stream registered without a meter reports 0 bytes)");
  assert.equal(typeof queues[0].queuedBytes, "number");

  await reader.cancel();
  assert.equal(countFileWatches(), baseline.watches, "a cancel closed the watcher");
  assert.equal(dirStreams(), baseline.streams, "and released the page-stream entry");
});

test("a request that is already gone arms nothing", async () => {
  const baseline = { watches: countFileWatches(), streams: dirStreams() };
  const controller = new AbortController();
  controller.abort();

  const reader = await open(controller.signal);
  await reader.read().catch(() => {});
  const closed = await reader.read().catch(() => ({ done: true }));
  assert.equal(closed.done, true, "the pre-check closes the stream");
  assert.equal(countFileWatches(), baseline.watches, "no fs.watch slot survived it");
  assert.equal(dirStreams(), baseline.streams, "and no page-stream entry");
});

test("an abort without a cancel releases the watcher", async () => {
  const baseline = { watches: countFileWatches(), streams: dirStreams() };
  const controller = new AbortController();

  const reader = await open(controller.signal);
  assert.match(decoder.decode((await reader.read()).value), /^event: connected\n/);
  assert.equal(countFileWatches(), baseline.watches + 1);

  // The consumer vanished: the request signal aborts and the body is never cancelled.
  controller.abort();
  await reader.read().catch(() => {});

  assert.equal(countFileWatches(), baseline.watches, "the abort closed the watcher (the fd, and its place in the count)");
  assert.equal(dirStreams(), baseline.streams, "and released the page-stream entry");
});
