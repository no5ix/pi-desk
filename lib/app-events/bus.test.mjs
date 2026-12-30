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
    const handle = { options, stopped: false, closed: false, reconnects: 0, stop() { this.stopped = true; log.stops += 1; }, reconnect() { this.reconnects += 1; }, reconnectIfUnhealthy() { if (this.closed) this.reconnect(); } };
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
  // The URL is fixed so one tab can lead them all. The runtime topic is part of it: the runtime
  // connection is app-wide news, and a page must learn it over the stream the tab already has -
  // never a connection of its own, because the browser's pool is the scarce resource here.
  assert.equal(APP_EVENTS_URL, "/api/app-events?topics=runtime,backgroundTasks,scheduled,running", "every tab asks for the same URL, so one tab can lead them all");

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

test("a control that mounts after the news gets the newest frame, not silence", async () => {
  const { subscribeAppEvent, lastAppEventFrame } = await loadBus();
  const log = { opens: 0, stops: 0 };
  const { opened, openStream } = fakeStream(log);

  const runningFrame = { topic: "backgroundTasks", type: "running", sessions: { "s-1": { running: 1, unseenFailed: 0, cwd: "/repo/p" } } };
  const early = [];
  subscribeAppEvent("backgroundTasks", { onEvent: (frame) => early.push(frame) }, { openStream });
  const leader = opened[0].options;
  leader.onEvent(runningFrame);
  assert.equal(early.length, 1, "the subscriber that was there heard it");

  // The title row's chip mounts later — a page reload, or the reader was on another page when
  // the counts started, and nothing new happens until the next task changes. A subscriber that
  // only listens forward paints 0, and the chip hides while the tasks run.
  const late = [];
  subscribeAppEvent("backgroundTasks", { onEvent: (frame) => late.push(frame) }, { openStream });
  assert.deepEqual(late, [runningFrame], "the newest frame is handed to the subscriber on subscribe");

  // The cache is a state, not a queue: the second frame replaces the first.
  const settled = { topic: "backgroundTasks", type: "running", sessions: {} };
  leader.onEvent(settled);
  const newest = [];
  subscribeAppEvent("backgroundTasks", { onEvent: (frame) => newest.push(frame) }, { openStream });
  assert.deepEqual(newest, [settled], "a mount after the work stopped sees the work stopped");
  assert.deepEqual(lastAppEventFrame("backgroundTasks"), settled, "and the newest frame is readable by name");

  // A topic that has never spoken has nothing to replay: the consumer paints its own empty state,
  // and a stale frame of a *different* topic is never borrowed for it.
  const quiet = [];
  subscribeAppEvent("scheduled", { onEvent: (frame) => quiet.push(frame) }, { openStream });
  assert.deepEqual(quiet, [], "no frame of its own, nothing replayed");
  assert.equal(lastAppEventFrame("scheduled"), null, "and nothing to read");
});

function installPageGlobals() {
  const listeners = { document: new Map(), window: new Map() };
  const reg = (store) => (type, fn) => {
    if (!store.has(type)) store.set(type, new Set());
    store.get(type).add(fn);
  };
  const unreg = (store) => (type, fn) => { store.get(type)?.delete(fn); };
  globalThis.document = {
    visibilityState: "visible",
    addEventListener: reg(listeners.document),
    removeEventListener: unreg(listeners.document),
  };
  globalThis.window = {
    addEventListener: reg(listeners.window),
    removeEventListener: unreg(listeners.window),
  };
  return {
    fire(target, type, event = {}) {
      for (const fn of [...(listeners[target].get(type) ?? [])]) fn(event);
    },
  };
}

test("a back/forward-cache restore re-arms the shared stream on pageshow", async () => {
  const page = installPageGlobals();
  try {
    const { subscribeAppEvent } = await loadBus();
    const log = { opens: 0, stops: 0 };
    const { opened, openStream } = fakeStream(log);

    const release = subscribeAppEvent("running", { onEvent: () => {} }, { openStream });
    assert.equal(opened[0].reconnects, 0);

    // The restore's own signal: sockets were torn down while the page was
    // frozen, so the leader reopens even though no frame has arrived.
    page.fire("window", "pageshow", { persisted: true });
    assert.equal(opened[0].reconnects, 1, "a BFCache restore forces a fresh connection");

    page.fire("document", "visibilitychange");
    page.fire("window", "online");
    assert.equal(opened[0].reconnects, 1, "visibility and online do not churn a live connection");

    page.fire("window", "pageshow", { persisted: false });
    assert.equal(opened[0].reconnects, 1, "a normal pageshow does not replace a healthy source");

    opened[0].closed = true;
    page.fire("document", "visibilitychange");
    assert.equal(opened[0].reconnects, 2, "a permanently closed source is repaired when visible");

    release();
    page.fire("window", "pageshow", { persisted: true });
    assert.equal(opened[0].reconnects, 2, "the last release removes the listeners");
  } finally {
    delete globalThis.document;
    delete globalThis.window;
  }
});
