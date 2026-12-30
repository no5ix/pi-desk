import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { createFileWatchChannel, FILE_WATCH_STREAM_NAME, MAX_WATCHED_FILES } = await jiti.import("./file-watch-channel.ts");

/**
 * A stand-in for lib/scheduled-tasks/shared-stream.ts: it records what was opened, hands
 * back the event callbacks, and counts the streams still open. The leader election, the
 * BroadcastChannel fan-out and the reconnect are that module's own tests.
 */
function harness({ debounceMs = 10 } = {}) {
  const opened = [];
  const channel = createFileWatchChannel({
    debounceMs,
    openStream: (options) => {
      const stream = {
        url: options.url,
        name: options.name,
        onEvent: options.onEvent,
        onError: options.onError,
        closed: false,
      };
      opened.push(stream);
      // A one-tab page is the leader of its own browser: the shared-stream
      // fallback (no locks, no peers) says so on open and post reaches nobody.
      options.onLeadership?.(true);
      return {
        stop: () => { stream.closed = true; options.onLeadership?.(false); },
        reconnect: (url) => { if (url && !stream.closed) stream.url = url; },
        post: () => undefined,
      };
    },
  });
  const live = () => opened.filter((stream) => !stream.closed);
  return { channel, opened, live };
}

/** Let the channel's debounce run. */
const flush = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

function watchedFilesOf(url) {
  const params = new URL(url, "http://localhost").searchParams;
  assert.equal(params.get("type"), "watch-all");
  return JSON.parse(params.get("paths"));
}

test("one stream carries every file the page watches", async () => {
  const { channel, live } = harness();
  channel.subscribe({ filePath: "/p/a.ts" }, {});
  channel.subscribe({ filePath: "/p/b.ts" }, {});
  channel.subscribe({ filePath: "/p/c.ts" }, {});
  await flush();

  assert.equal(live().length, 1, "one connection for three files");
  assert.deepEqual(
    watchedFilesOf(live()[0].url).map((entry) => entry.filePath).sort(),
    ["/p/a.ts", "/p/b.ts", "/p/c.ts"],
  );
  assert.equal(live()[0].name, FILE_WATCH_STREAM_NAME, "the tabs elect one leader over this name");
  channel.stop();
});

test("the same file in two views is one entry, and one unsubscribe keeps it", async () => {
  const { channel, live } = harness();
  const stopCode = channel.subscribe({ filePath: "/p/a.ts" }, {});
  const stopPreview = channel.subscribe({ filePath: "/p/a.ts" }, {});
  await flush();

  assert.equal(watchedFilesOf(live()[0].url).length, 1);
  stopCode();
  await flush();
  assert.equal(watchedFilesOf(channel.streamUrl()).length, 1, "the preview still watches it");

  stopPreview();
  await flush();
  assert.equal(live().length, 0, "the stream closes with the last viewer");
  assert.equal(channel.streamUrl(), null);
  channel.stop();
});

test("a burst of opens and closes is one reopen", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { channel, live } = harness({ debounceMs: 250 });
    const stops = ["/p/a.ts", "/p/b.ts", "/p/c.ts", "/p/d.ts"].map((filePath) => channel.subscribe({ filePath }, {}));
    assert.equal(live().length, 1, "the first file opens at once, the rest wait for the burst");
    assert.deepEqual(watchedFilesOf(live()[0].url).map((entry) => entry.filePath), ["/p/a.ts"]);

    mock.timers.tick(300);
    assert.equal(live().length, 1, "the burst retired the first stream");
    assert.deepEqual(
      watchedFilesOf(live()[0].url).map((entry) => entry.filePath).sort(),
      ["/p/a.ts", "/p/b.ts", "/p/c.ts", "/p/d.ts"],
    );

    stops.forEach((stop) => stop());
    mock.timers.tick(300);
    assert.equal(live().length, 0);
  } finally {
    mock.timers.reset();
  }
});

test("a change is delivered to the viewers of that file only", async () => {
  const { channel, live } = harness();
  const heard = { a: [], b: [], bOtherSession: [] };
  channel.subscribe({ filePath: "/p/a.ts" }, { onChange: (info) => heard.a.push(info) });
  channel.subscribe({ filePath: "/p/b.ts" }, { onChange: (info) => heard.b.push(info) });
  channel.subscribe({ filePath: "/p/b.ts", sourceSessionId: "s-2" }, { onChange: (info) => heard.bOtherSession.push(info) });
  await flush();

  const stream = live()[0];
  assert.equal(live().length, 1);
  stream.onEvent({ type: "change", filePath: "/p/b.ts", sessionId: null, mtime: "2026-01-01T00:00:00.000Z", size: 12 });
  assert.deepEqual(heard.a, [], "a change of one file is not a change of every file");
  assert.deepEqual(heard.b, [{ mtime: "2026-01-01T00:00:00.000Z", size: 12 }]);
  assert.deepEqual(heard.bOtherSession, [], "a session's copy of a file is its own subscription");

  stream.onEvent({ type: "change", filePath: "/p/b.ts", sessionId: "s-2", size: 7 });
  assert.deepEqual(heard.bOtherSession, [{ mtime: undefined, size: 7 }]);
  channel.stop();
});

// The stamp fields the watcher can carry: the version the file has now, and the
// server saying it wrote those bytes itself. The viewer decides with them — its own
// save is not news about somebody else — and a server that has no version to report
// gets the shape it always had, so the decision is never made on two `undefined`s.
test("a frame names the version it saw, and says who wrote it", async () => {
  const { channel, live } = harness();
  const heard = [];
  channel.subscribe({ filePath: "/p/a.ts" }, { onChange: (info) => heard.push(info) });
  await flush();

  const stream = live()[0];
  stream.onEvent({
    type: "change",
    filePath: "/p/a.ts",
    sessionId: null,
    mtime: "2026-01-01T00:00:00.000Z",
    size: 12,
    mtimeMs: 1_767_225_600_000,
    ctimeMs: 1_767_225_600_001,
    ino: 42,
    version: "v1700000000.12",
    self: true,
  });
  assert.deepEqual(heard, [{
    mtime: "2026-01-01T00:00:00.000Z",
    size: 12,
    mtimeMs: 1_767_225_600_000,
    ctimeMs: 1_767_225_600_001,
    ino: 42,
    version: "v1700000000.12",
    self: true,
  }]);

  heard.length = 0;
  stream.onEvent({ type: "change", filePath: "/p/a.ts", sessionId: null, mtime: "2026-01-01T00:00:01.000Z", size: 13 });
  assert.deepEqual(
    heard,
    [{ mtime: "2026-01-01T00:00:01.000Z", size: 13 }],
    "an older server's frame keeps its shape: no version key invented",
  );
  channel.stop();
});

test("the frames a shared stream forwards drive every viewer", async () => {
  const { channel, live } = harness();
  const seen = [];
  const record = (name) => ({
    onConnected: () => seen.push(`${name}:connected`),
    onRemoved: () => seen.push(`${name}:removed`),
    onDisconnect: () => seen.push(`${name}:disconnected`),
  });
  channel.subscribe({ filePath: "/p/a.ts" }, record("a"));
  channel.subscribe({ filePath: "/p/b.ts" }, record("b"));
  await flush();

  const stream = live()[0];
  // The leader resnapshots on connect, and the tabs that only listen hear the same frame
  // over the BroadcastChannel: both views must re-read, not only the leader's.
  stream.onEvent({ type: "connected", paths: ["/p/a.ts", "/p/b.ts"] });
  stream.onEvent({ type: "removed", filePath: "/p/a.ts", sessionId: null });
  stream.onEvent({ type: "error", message: "Failed to watch a.ts" });
  assert.deepEqual(seen, ["a:connected", "b:connected", "a:removed", "a:disconnected", "b:disconnected"]);

  stream.onError("dropped");
  assert.deepEqual(seen.slice(5), ["a:disconnected", "b:disconnected"]);
  channel.stop();
});

test("a viewer whose handler throws does not stop the others", async () => {
  const { channel, live } = harness();
  const heard = [];
  channel.subscribe({ filePath: "/p/a.ts" }, { onChange: () => { throw new Error("render exploded"); } });
  channel.subscribe({ filePath: "/p/a.ts" }, { onChange: () => heard.push("second") });

  live()[0].onEvent({ type: "change", filePath: "/p/a.ts", sessionId: null, size: 3 });
  assert.deepEqual(heard, ["second"]);
  channel.stop();
});

test("a page that watches more than the server answers sends only what it can", async () => {
  const { channel, live } = harness();
  for (let i = 0; i < MAX_WATCHED_FILES + 10; i++) channel.subscribe({ filePath: `/p/f${i}.ts` }, {});
  await flush();
  // A URL the server refuses (its cap is a 400) would leave the shared stream retrying
  // every few seconds, and the watchers of every tab would go down with it.
  assert.equal(watchedFilesOf(live()[0].url).length, MAX_WATCHED_FILES);
  channel.stop();
});

test("the watched set is sent the way the server parses it", async () => {
  const { channel, live } = harness();
  channel.subscribe({ filePath: "/p/with space/naïve.ts", sourceSessionId: "s-1" }, {});

  const [entry] = watchedFilesOf(live()[0].url);
  assert.deepEqual(entry, { filePath: "/p/with space/naïve.ts", sessionId: "s-1" });
  assert.deepEqual(channel.watchedFiles(), ["/p/with space/naïve.ts"]);
  channel.stop();
});

/**
 * A reconnect is not a modification.
 *
 * The shared stream carries every file the page watches, and its `connected`
 * frame used to name the paths and nothing else. Every viewer therefore re-read
 * on every reconnect: the file's content, its git diff, its session diff, for
 * each open tab, on a page whose six HTTP/1.1 connections are already held by
 * the session's stream, the app's live set, the terminals and the git watchers.
 * The frame now carries the signature each watcher compares against, and the
 * tab compares it with what it last saw.
 */
const sig = (filePath, over = {}) => ({
  filePath,
  sessionId: null,
  exists: true,
  mtimeMs: 1_000,
  ctimeMs: 1_000,
  ino: 7,
  size: 12,
  ...over,
});

function recorder(seen, name) {
  return {
    onConnected: (info) => seen.push(`${name}:${info.changed ? "changed" : "quiet"}`),
    onChange: () => seen.push(`${name}:change`),
    onRemoved: () => seen.push(`${name}:removed`),
    onDisconnect: () => seen.push(`${name}:down`),
  };
}

test("the first connect snapshots; a reconnect with nothing moved does not", async () => {
  const { channel, live } = harness();
  const seen = [];
  channel.subscribe({ filePath: "/p/a.ts" }, recorder(seen, "a"));
  channel.subscribe({ filePath: "/p/b.ts" }, recorder(seen, "b"));
  await flush();

  const stream = live()[0];
  stream.onEvent({ type: "connected", paths: ["/p/a.ts", "/p/b.ts"], files: [sig("/p/a.ts"), sig("/p/b.ts")] });
  assert.deepEqual(seen, ["a:changed", "b:changed"], "the first connect is the snapshot the viewer needs");

  seen.length = 0;
  stream.onError("dropped");
  stream.onEvent({ type: "connected", paths: ["/p/a.ts", "/p/b.ts"], files: [sig("/p/a.ts"), sig("/p/b.ts")] });
  assert.deepEqual(seen, ["a:down", "b:down", "a:quiet", "b:quiet"], "the reconnect re-opened the watchers and changed nothing");
  channel.stop();
});

test("a file that moved while the stream was down is a change on reconnect", async () => {
  // A modification during the gap, and an event lost with the connection, look
  // the same from here: the signature is not the one this tab last saw.
  const { channel, live } = harness();
  const seen = [];
  channel.subscribe({ filePath: "/p/a.ts" }, recorder(seen, "a"));
  channel.subscribe({ filePath: "/p/b.ts" }, recorder(seen, "b"));
  await flush();

  const stream = live()[0];
  stream.onEvent({ type: "connected", paths: ["/p/a.ts", "/p/b.ts"], files: [sig("/p/a.ts"), sig("/p/b.ts")] });
  seen.length = 0;
  stream.onEvent({
    type: "connected",
    paths: ["/p/a.ts", "/p/b.ts"],
    files: [sig("/p/a.ts", { mtimeMs: 2_000, ctimeMs: 2_000, size: 14 }), sig("/p/b.ts")],
  });
  assert.deepEqual(seen, ["a:changed", "b:quiet"], "the moved file re-reads; the file that sat still does not");
  channel.stop();
});

test("a delivered change moves the baseline, so the next reconnect is quiet", async () => {
  const { channel, live } = harness();
  const seen = [];
  channel.subscribe({ filePath: "/p/a.ts" }, recorder(seen, "a"));
  await flush();

  const stream = live()[0];
  stream.onEvent({ type: "connected", paths: ["/p/a.ts"], files: [sig("/p/a.ts")] });
  stream.onEvent({
    type: "change",
    filePath: "/p/a.ts",
    sessionId: null,
    mtime: "1970-01-01T00:16:40.000Z",
    size: 14,
    mtimeMs: 1_000_000,
    ctimeMs: 1_000_000,
    ino: 7,
  });
  assert.deepEqual(seen, ["a:changed", "a:change"]);
  seen.length = 0;

  stream.onEvent({ type: "connected", paths: ["/p/a.ts"], files: [sig("/p/a.ts", { mtimeMs: 1_000_000, ctimeMs: 1_000_000, size: 14 })] });
  assert.deepEqual(seen, ["a:quiet"], "the viewer has the file the watcher is reporting: nothing to re-read");

  // A further real change is still a change: the baseline never swallows news.
  seen.length = 0;
  stream.onEvent({ type: "change", filePath: "/p/a.ts", sessionId: null, mtime: "x", size: 15 });
  stream.onEvent({ type: "change", filePath: "/p/a.ts", sessionId: null, mtime: "x", size: 16 });
  assert.deepEqual(seen, ["a:change", "a:change"], "repeated genuine changes are delivered, not deduplicated away");
  channel.stop();
});

test("watching one more file does not make every open file re-read", async () => {
  // Opening a tab re-opens the shared stream at a new URL, and the reconnect
  // that follows used to be a content read and a git diff read per open file.
  const { channel, live } = harness({ debounceMs: 5 });
  const seen = [];
  channel.subscribe({ filePath: "/p/a.ts" }, recorder(seen, "a"));
  await flush();
  live()[0].onEvent({ type: "connected", paths: ["/p/a.ts"], files: [sig("/p/a.ts")] });
  assert.deepEqual(seen, ["a:changed"]);
  seen.length = 0;

  channel.subscribe({ filePath: "/p/b.ts" }, recorder(seen, "b"));
  await flush();
  const stream = live()[0];
  stream.onEvent({ type: "connected", paths: ["/p/a.ts", "/p/b.ts"], files: [sig("/p/a.ts"), sig("/p/b.ts")] });
  assert.deepEqual(seen, ["a:quiet", "b:changed"], "the open file keeps what it has; the new tab snapshots (the frame's order)");
  channel.stop();
});

test("a watched file the answer does not name keeps what it has", async () => {
  // Past the stream's cap a file is not watched at all, and a reconnect that
  // says nothing about it is not news about it. The viewer's own read on mount is
  // what shows the file; a reconnect must not become a reload loop for it.
  const { channel, live } = harness();
  const seen = [];
  channel.subscribe({ filePath: "/p/a.ts" }, recorder(seen, "a"));
  await flush();
  live()[0].onEvent({ type: "connected", paths: ["/p/a.ts"], files: [sig("/p/a.ts")] });
  seen.length = 0;
  live()[0].onEvent({ type: "connected", paths: [], files: [] });
  assert.deepEqual(seen, []);
  channel.stop();
});

test("a file watched for the first time snapshots, whatever the frame names", async () => {
  const { channel, live } = harness();
  const seen = [];
  channel.subscribe({ filePath: "/p/a.ts" }, recorder(seen, "a"));
  await flush();
  live()[0].onEvent({ type: "connected", paths: [], files: [] });
  assert.deepEqual(seen, ["a:changed"], "the viewer has never seen this file: it reads it");
  seen.length = 0;
  live()[0].onEvent({ type: "connected", paths: [], files: [] });
  assert.deepEqual(seen, [], "and the next silent answer is silent");
  channel.stop();
});

test("a frame with no signatures keeps the old rule", async () => {
  // An older server answers `connected` with the paths only. Nothing is known,
  // so everything snapshots — the behaviour before the signatures existed.
  const { channel, live } = harness();
  const seen = [];
  channel.subscribe({ filePath: "/p/a.ts" }, recorder(seen, "a"));
  channel.subscribe({ filePath: "/p/b.ts" }, recorder(seen, "b"));
  await flush();
  live()[0].onEvent({ type: "connected", paths: ["/p/a.ts", "/p/b.ts"] });
  assert.deepEqual(seen, ["a:changed", "b:changed"]);
  channel.stop();
});

/**
 * The leader's URL has to cover the whole browser, not just the leader tab.
 *
 * Only the leader's `openStream` URL reaches the server: a follower's request
 * only queues for the lock. A file open in no leader tab therefore sat outside
 * the watched list - its `change` frames never arrived - and that viewer showed
 * stale bytes while git stash, git pull or a terminal write rewrote the file
 * under it. The tab-to-tab set protocol (announce + query rounds) is the fix;
 * these tests drive two fake tabs over one fake BroadcastChannel and one lock.
 */
function busHarness({ debounceMs = 10, roundMs = 1000, settleMs = 40 } = {}) {
  const tabs = [];
  const opened = [];
  const queue = [];
  let leader = null;
  const grantNext = () => {
    if (leader) return;
    const next = queue.find((instance) => !instance.stopped && !instance.granted);
    if (!next) return;
    next.granted = true;
    leader = next;
    next.options.onLeadership?.(true);
  };
  const makeTab = (tabId) => {
    const tab = { tabId, options: null };
    tab.deliver = (data) => {
      if (!tab.options) return;
      if (tab.options.onChannelMessage?.(data) === true) return;
      tab.options.onEvent?.(data);
    };
    const openStream = (options) => {
      tab.options = options;
      const instance = { tab, options, url: options.url, stopped: false, granted: false };
      opened.push(instance);
      queue.push(instance);
      setTimeout(grantNext, 0);
      return {
        stop: () => {
          instance.stopped = true;
          if (leader === instance) {
            leader = null;
            options.onLeadership?.(false);
            setTimeout(grantNext, 0);
          }
        },
        reconnect: (url) => { if (url && !instance.stopped) instance.url = url; },
        post: (message) => { for (const other of tabs) if (other !== tab) other.deliver(message); },
      };
    };
    tabs.push(tab);
    tab.channel = createFileWatchChannel({ debounceMs, roundMs, settleMs, tabId, openStream });
    return tab;
  };
  return {
    tabs,
    makeTab,
    liveUrl: () => (leader && !leader.stopped ? leader.url : null),
    // The connection is the leader's open stream; a follower's queued request
    // is no connection at all, exactly as in shared-stream.ts.
    liveCount: () => (leader && !leader.stopped ? 1 : 0),
    // The leader owns the connection: a frame lands on its onEvent and is
    // forwarded to every other tab over the channel, as shared-stream does.
    emit: (frame) => {
      if (!leader) return;
      leader.options.onEvent?.(frame);
      for (const tab of tabs) if (leader.tab !== tab) tab.deliver(frame);
    },
    deliverTo: (tab, data) => tab.deliver(data),
    stopAll: () => { for (const tab of tabs) tab.channel.stop(); },
  };
}
test("the leader's stream watches the union of the tabs, and the follower hears its file", async () => {
  const bus = busHarness();
  const tabA = bus.makeTab("tab-a");
  const tabB = bus.makeTab("tab-b");
  const heard = [];
  tabA.channel.subscribe({ filePath: "/p/a.ts" }, { onChange: (info) => heard.push(["a", info]) });
  tabB.channel.subscribe({ filePath: "/p/b.ts" }, { onChange: (info) => heard.push(["b", info]) });
  await flush(60);
  assert.equal(bus.liveCount(), 1, "one connection for two tabs of one browser");
  assert.deepEqual(
    watchedFilesOf(bus.liveUrl()).map((entry) => entry.filePath).sort(),
    ["/p/a.ts", "/p/b.ts"],
    "the URL the leader opened covers the follower's file too - the regression: only the leader's files were watched, so the follower's git stash / git pull / terminal write was never announced to it",
  );
  bus.emit({ type: "change", filePath: "/p/b.ts", sessionId: null, mtime: "2026-01-01T00:00:00.000Z", size: 9 });
  assert.deepEqual(heard, [["b", { mtime: "2026-01-01T00:00:00.000Z", size: 9 }]], "the change of the follower's file reaches the follower, and only it");
  bus.stopAll();
});
test("a follower's set change moves the leader's union; releasing the last file shrinks it", async () => {
  const bus = busHarness();
  const tabA = bus.makeTab("tab-a");
  const tabB = bus.makeTab("tab-b");
  tabA.channel.subscribe({ filePath: "/p/a.ts" }, {});
  const stopB = tabB.channel.subscribe({ filePath: "/p/b.ts" }, {});
  await flush(60);
  assert.deepEqual(watchedFilesOf(bus.liveUrl()).map((entry) => entry.filePath).sort(), ["/p/a.ts", "/p/b.ts"]);
  stopB();
  await flush(60);
  assert.deepEqual(watchedFilesOf(bus.liveUrl()).map((entry) => entry.filePath), ["/p/a.ts"], "the follower announces the empty set: a follower releasing its last watched file shrinks the union");
  tabB.channel.subscribe({ filePath: "/p/c.ts" }, {});
  await flush(60);
  assert.deepEqual(watchedFilesOf(bus.liveUrl()).map((entry) => entry.filePath).sort(), ["/p/a.ts", "/p/c.ts"], "and it grows again when the follower opens another file");
  bus.stopAll();
});
test("the survivor keeps its files watched when the leader closes", async () => {
  const bus = busHarness();
  const tabA = bus.makeTab("tab-a");
  const tabB = bus.makeTab("tab-b");
  tabA.channel.subscribe({ filePath: "/p/a.ts" }, {});
  const heard = [];
  tabB.channel.subscribe({ filePath: "/p/b.ts" }, { onChange: (info) => heard.push(info) });
  await flush(60);
  assert.deepEqual(watchedFilesOf(bus.liveUrl()).map((entry) => entry.filePath).sort(), ["/p/a.ts", "/p/b.ts"]);
  tabA.channel.stop();
  await flush(60);
  assert.equal(bus.liveCount(), 1, "the follower's queued request took over the connection");
  assert.deepEqual(watchedFilesOf(bus.liveUrl()).map((entry) => entry.filePath), ["/p/b.ts"], "the new leader's first round folds in only the sets that answer: the dead tab is gone from the URL");
  bus.emit({ type: "change", filePath: "/p/b.ts", sessionId: null, mtime: "2026-01-01T00:00:01.000Z", size: 10 });
  assert.deepEqual(heard, [{ mtime: "2026-01-01T00:00:01.000Z", size: 10 }], "the new leader keeps delivering");
  bus.stopAll();
});
test("a tab that stops answering the query round loses its files from the union", async () => {
  // A closed tab posts nothing: its entries drop out when the round settles
  // without its answer, so the URL cannot grow forever.
  const bus = busHarness({ roundMs: 60, settleMs: 20 });
  const tabA = bus.makeTab("tab-a");
  tabA.channel.subscribe({ filePath: "/p/a.ts" }, {});
  await flush(30);
  bus.deliverTo(tabA, {
    kind: "pi-web:file-watch-sets",
    t: "sets",
    tabId: "ghost-tab",
    entries: [{ filePath: "/p/ghost.ts", sessionId: null }],
  });
  await flush(30);
  assert.deepEqual(watchedFilesOf(bus.liveUrl()).map((entry) => entry.filePath).sort(), ["/p/a.ts", "/p/ghost.ts"], "the announced set folds into the union");
  await flush(200);
  assert.deepEqual(watchedFilesOf(bus.liveUrl()).map((entry) => entry.filePath), ["/p/a.ts"], "the round's settle drops the silent tab");
  bus.stopAll();
});
