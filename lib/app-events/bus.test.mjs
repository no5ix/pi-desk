import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});

/**
 * A browser allows about six open connections to one host over HTTP/1.1, and the app's
 * page-wide streams are what spends them. These tests are the reason the three app-wide
 * streams became one: the running set, the scheduled changes and the background-task
 * counts share a single connection per browser, and each topic still reaches its own
 * consumer. With them the file tree's listing and the Git view's reads have sockets left.
 */

async function loadBus() {
  return jiti.import("./bus.ts");
}

function fakeStream(log) {
  const opened = [];
  const openStream = (options) => {
    const handle = { options, stopped: false, reconnects: 0, stop() { this.stopped = true; log.stops += 1; }, reconnect() { this.reconnects += 1; } };
    opened.push(handle);
    log.opens += 1;
    return handle;
  };
  return { opened, openStream };
}

test("the bus opens one stream for every topic a tab wants, on one fixed URL", async () => {
  const { subscribeAppEvent, APP_EVENTS_URL, APP_EVENTS_STREAM_NAME } = await loadBus();
  const log = { opens: 0, stops: 0 };
  const { opened, openStream } = fakeStream(log);

  const running = subscribeAppEvent("running", { onEvent: () => {} }, { openStream });
  const scheduled = subscribeAppEvent("scheduled", { onEvent: () => {} }, { openStream });
  const background = subscribeAppEvent("backgroundTasks", { onEvent: () => {} }, { openStream });

  assert.equal(log.opens, 1, "three subscribers, one connection");
  assert.equal(opened[0].options.url, APP_EVENTS_URL);
  assert.equal(opened[0].options.name, APP_EVENTS_STREAM_NAME);
  assert.equal(APP_EVENTS_URL, "/api/app-events?topics=backgroundTasks,scheduled,running", "every tab asks for the same URL, so one tab can lead them all");

  running();
  scheduled();
  background();
  assert.equal(log.stops, 1, "the last subscriber out closes the connection");
});

test("a frame reaches its own topic and no other", async () => {
  const { subscribeAppEvent } = await loadBus();
  const log = { opens: 0, stops: 0 };
  const { opened, openStream } = fakeStream(log);

  const runningFrames = [];
  const scheduledFrames = [];
  subscribeAppEvent("running", { onEvent: (frame) => runningFrames.push(frame) }, { openStream });
  subscribeAppEvent("scheduled", { onEvent: (frame) => scheduledFrames.push(frame) }, { openStream });

  const leader = opened[0].options;
  leader.onEvent({ topic: "running", type: "running", runningSessionIds: ["a"] });
  leader.onEvent({ topic: "scheduled", type: "run_started", taskId: "t1" });
  leader.onEvent({ type: "no-topic-from-an-older-server" });
  leader.onEvent({ topic: "git", type: "gitStateChanged" });

  assert.deepEqual(runningFrames, [{ topic: "running", type: "running", runningSessionIds: ["a"] }]);
  assert.deepEqual(scheduledFrames, [{ topic: "scheduled", type: "run_started", taskId: "t1" }]);
});

test("a consumer that throws does not stop the stream or the other consumers", async () => {
  const { subscribeAppEvent } = await loadBus();
  const log = { opens: 0, stops: 0 };
  const { opened, openStream } = fakeStream(log);

  const seen = [];
  subscribeAppEvent("running", { onEvent: () => { throw new Error("one consumer's bug"); } }, { openStream });
  subscribeAppEvent("running", { onEvent: (frame) => seen.push(frame) }, { openStream });

  opened[0].options.onEvent({ topic: "running", type: "running", runningSessionIds: [] });
  assert.equal(seen.length, 1, "the second consumer still got its frame");
  opened[0].options.onEvent({ topic: "running", type: "running", runningSessionIds: ["b"] });
  assert.equal(seen.length, 2, "the stream is not the consumer's to break");
});

test("a reconnect tells every topic to re-read what it missed", async () => {
  const { subscribeAppEvent } = await loadBus();
  const log = { opens: 0, stops: 0 };
  const { opened, openStream } = fakeStream(log);

  let runningReloads = 0;
  let scheduledReloads = 0;
  subscribeAppEvent("running", { onEvent: () => {}, onOpen: () => { runningReloads += 1; } }, { openStream });
  subscribeAppEvent("scheduled", { onEvent: () => {}, onOpen: () => { scheduledReloads += 1; } }, { openStream });

  opened[0].options.onOpen();
  assert.equal(runningReloads, 1);
  assert.equal(scheduledReloads, 1);
});

test("the bus reports its own state, and opens a fresh connection after the last release", async () => {
  const { subscribeAppEvent, appEventBusStats } = await loadBus();
  const log = { opens: 0, stops: 0 };
  const { opened, openStream } = fakeStream(log);

  assert.deepEqual(appEventBusStats(), { subscribed: [], connected: false });

  const release = subscribeAppEvent("backgroundTasks", { onEvent: () => {} }, { openStream });
  assert.deepEqual(appEventBusStats(), { subscribed: ["backgroundTasks"], connected: true });

  release();
  assert.deepEqual(appEventBusStats(), { subscribed: [], connected: false });

  subscribeAppEvent("scheduled", { onEvent: () => {} }, { openStream });
  assert.equal(log.opens, 2, "a tab that goes quiet and comes back opens its stream again");
  assert.deepEqual(appEventBusStats(), { subscribed: ["scheduled"], connected: true });
  assert.equal(opened[1].options.url, opened[0].options.url);
});
