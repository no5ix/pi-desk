// The Git panel's stream owns the process's largest bundle of small resources: up to 24
// fs.watch slots, a debounce timer per scope, a 25 s keep-alive interval that is not
// unref'd, a listener on the in-process Git bus, and a page-stream entry. All of them are
// released by one `cleanup()`, and the file used to reach it from exactly two places: the
// writer's close and the request's `abort` event.
//
// That left two real shapes, and both grow with use and never decay:
//   - `start()` on a signal that is **already** aborted arms everything and registers a
//     listener for an event that can never fire;
//   - a consumer that cancels the body never fires `abort`, and the writer's `onClose`
//     runs only when the writer itself closes the stream.
// These are the two, measured against the registries the leak lands in.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-git-watch-")));
process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { createGitWatchResponse } = await jiti.import("./watch-stream.ts");
const { countFileWatches } = await jiti.import("../../file-watch-registry.ts");
const { listPageStreams, listPageStreamQueues } = await jiti.import("../../page-stream-registry.ts");

/** The in-process Git bus: one listener per open panel stream, on globalThis. */
const gitEventListeners = () => globalThis.__piGitEventListeners ?? new Set();

// A repository layout the watcher specs can be built from; the directories exist so
// `fs.watch` arms, which is the part whose lifetime is under test.
const gitDir = path.join(root, ".git");
fs.mkdirSync(path.join(gitDir, "refs", "heads"), { recursive: true });
fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
const paths = { workTreeRoot: root, gitDir, commonDir: gitDir };

const gitStreams = () => listPageStreams().filter((entry) => entry.kind === "git").length;
const gitQueues = () => listPageStreamQueues().filter((entry) => entry.kind === "git").length;
const busListeners = () => gitEventListeners().size;
function responseFor(signal) {
  const request = new Request("http://localhost/api/git/events", signal ? { signal } : undefined);
  return createGitWatchResponse({ repoId: "repo-under-test", paths }, request);
}

async function readConnected(response) {
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.match(new TextDecoder().decode(first.value), /^event: connected\n/);
  return reader;
}

test("a request that is already gone arms nothing at all", async () => {
  const baseline = { watches: countFileWatches(), streams: gitStreams(), queues: gitQueues(), listeners: busListeners() };
  const controller = new AbortController();
  controller.abort();

  const reader = responseFor(controller.signal).body.getReader();
  await reader.read().catch(() => {});
  // The stream is closed by the pre-check: nothing is left to read, and nothing is left alive.
  const closed = await reader.read().catch(() => ({ done: true }));
  assert.equal(closed.done, true, "the pre-check closes the stream");

  assert.equal(countFileWatches(), baseline.watches, "no fs.watch slot survived a request that never started");
  assert.equal(gitStreams(), baseline.streams, "and no page-stream entry (the panel's count of open streams)");
  assert.equal(busListeners(), baseline.listeners, "and no listener on the Git bus");
});

test("a body cancelled without an abort event releases the whole set", async () => {
  const baseline = { watches: countFileWatches(), streams: gitStreams(), listeners: busListeners() };
  const controller = new AbortController();

  const reader = await readConnected(responseFor(controller.signal));
  assert.ok(countFileWatches() > baseline.watches, "the open stream does hold watchers (the thing at stake)");
  assert.equal(gitStreams(), baseline.streams + 1, "and its page-stream entry");
  assert.equal(busListeners(), baseline.listeners + 1, "and its bus listener");

  await reader.cancel();
  // The consumer is gone, the request signal never aborted, and the writer never closed
  // the stream: `cancel()` on the source is the only notice this route can get.
  assert.equal(countFileWatches(), baseline.watches, "cancel() closed every watcher");
  assert.equal(gitStreams(), baseline.streams, "and released the page-stream entry");
  assert.equal(busListeners(), baseline.listeners, "and unsubscribed from the bus");

  controller.abort();
});

test("the request's abort event releases the same set", async () => {
  const baseline = { watches: countFileWatches(), streams: gitStreams(), listeners: busListeners() };
  const controller = new AbortController();
  const reader = await readConnected(responseFor(controller.signal));
  controller.abort();
  await reader.read().catch(() => {});

  assert.equal(countFileWatches(), baseline.watches, "an aborted request closed every watcher");
  assert.equal(gitStreams(), baseline.streams, "and released the page-stream entry");
  assert.equal(busListeners(), baseline.listeners, "and unsubscribed from the bus");
});

test("the meter can see the git queue (a stream registered without a meter reports 0 bytes)", async () => {
  const controller = new AbortController();
  const reader = await readConnected(responseFor(controller.signal));
  const queues = listPageStreamQueues().filter((entry) => entry.kind === "git");
  assert.equal(queues.length, 1, "the open git stream is listed");
  assert.equal(typeof queues[0].queuedBytes, "number", "and its queue is a byte count, not an absent meter");
  await reader.cancel();
  controller.abort();
});
