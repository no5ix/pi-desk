import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { openSharedEventStream, openSharedEventStreamHandle } = await createJiti(import.meta.url).import("./shared-stream.ts");

/** An in-memory stand-in for the browser's lock manager and BroadcastChannel, shared by "tabs". */
function makeBrowser() {
  const queue = [];
  let held = false;
  const channels = new Set();
  const sources = [];

  const grantNext = () => {
    if (held) return;
    const next = queue.shift();
    if (!next) return;
    held = true;
    Promise.resolve(next.callback()).finally(() => { held = false; grantNext(); });
  };

  return {
    sources,
    openSources: () => sources.filter((s) => !s.closed),
    tab(retryMs = 5) {
      return {
        locks: {
          request(name, { signal }, callback) {
            return new Promise((resolve, reject) => {
              const entry = { callback: () => callback().then(resolve) };
              signal?.addEventListener("abort", () => {
                const index = queue.indexOf(entry);
                if (index !== -1) { queue.splice(index, 1); reject(new DOMException("aborted", "AbortError")); }
              });
              queue.push(entry);
              grantNext();
            });
          },
        },
        createChannel() {
          const channel = {
            onmessage: null,
            postMessage(data) { for (const other of channels) if (other !== channel) other.onmessage?.({ data }); },
            close() { channels.delete(channel); },
          };
          channels.add(channel);
          return channel;
        },
        createSource(url) {
          const source = { url, readyState: 1, closed: false, onopen: null, onmessage: null, onerror: null, close() { this.closed = true; this.readyState = 2; } };
          sources.push(source);
          return source;
        },
        closedState: 2,
        retryMs,
      };
    },
  };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 15));
const frame = (event) => ({ data: JSON.stringify(event) });

test("with several tabs only the leader opens the stream, and every tab hears its events", async () => {
  const browser = makeBrowser();
  const heard = [[], [], []];
  const stops = heard.map((into) => openSharedEventStream({
    url: "/events", name: "scheduled", onEvent: (event) => into.push(event), env: browser.tab(),
  }));
  await tick();
  assert.equal(browser.openSources().length, 1, "one connection for three tabs");

  browser.sources[0].onmessage(frame({ type: "run_finished", n: 1 }));
  assert.deepEqual(heard.map((events) => events.length), [1, 1, 1]);
  stops.forEach((stop) => stop());
});

test("when the leader closes, the next tab takes over and keeps receiving", async () => {
  const browser = makeBrowser();
  const heard = [[], []];
  const stopLeader = openSharedEventStream({ url: "/events", name: "s", onEvent: (e) => heard[0].push(e), env: browser.tab() });
  const stopFollower = openSharedEventStream({ url: "/events", name: "s", onEvent: (e) => heard[1].push(e), env: browser.tab() });
  await tick();
  assert.equal(browser.sources.length, 1);

  stopLeader();
  await tick();
  assert.equal(browser.sources[0].closed, true, "the old leader's stream is closed");
  assert.equal(browser.openSources().length, 1, "and exactly one new one is open");

  browser.openSources()[0].onmessage(frame({ n: 2 }));
  assert.deepEqual(heard[1], [{ n: 2 }]);
  stopFollower();
});

test("a tab that stops while still waiting never opens a stream", async () => {
  const browser = makeBrowser();
  const stopLeader = openSharedEventStream({ url: "/e", name: "s", onEvent: () => undefined, env: browser.tab() });
  const stopWaiting = openSharedEventStream({ url: "/e", name: "s", onEvent: () => undefined, env: browser.tab() });
  await tick();
  stopWaiting();
  stopLeader();
  await tick();
  assert.equal(browser.sources.length, 1, "the waiting tab was dropped from the queue");
});

test("the leader reports each (re)connection and survives a malformed frame", async () => {
  const browser = makeBrowser();
  let opened = 0;
  const heard = [];
  const stop = openSharedEventStream({ url: "/e", name: "s", onEvent: (e) => heard.push(e), onOpen: () => { opened += 1; }, env: browser.tab() });
  await tick();
  const [source] = browser.sources;
  source.onopen({});
  source.onmessage({ data: "{ not json" });
  source.onmessage(frame({ ok: true }));
  assert.equal(opened, 1);
  assert.deepEqual(heard, [{ ok: true }]);
  stop();
});

test("a stream the browser gave up on is reopened after a pause", async () => {
  const browser = makeBrowser();
  const stop = openSharedEventStream({ url: "/e", name: "s", onEvent: () => undefined, env: browser.tab(5) });
  await tick();
  const first = browser.sources[0];
  first.readyState = 2;
  first.onerror({});
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(browser.sources.length, 2);
  stop();
  assert.equal(browser.openSources().length, 0);
});

test("without Web Locks every tab opens its own stream", async () => {
  const browser = makeBrowser();
  const { locks, ...withoutLocks } = browser.tab();
  void locks;
  const a = openSharedEventStream({ url: "/e", name: "s", onEvent: () => undefined, env: withoutLocks });
  const b = openSharedEventStream({ url: "/e", name: "s", onEvent: () => undefined, env: browser.tab() && withoutLocks });
  assert.equal(browser.sources.length, 2);
  a(); b();
  assert.equal(browser.openSources().length, 0);
});

test("the stream's error is reported to the tab that holds the connection", async () => {
  const browser = makeBrowser();
  const leader = [];
  const follower = [];
  const stopLeader = openSharedEventStream({
    url: "/e", name: "s", onEvent: () => undefined, onError: (event) => leader.push(event), env: browser.tab(),
  });
  const stopFollower = openSharedEventStream({
    url: "/e", name: "s", onEvent: () => undefined, onError: (event) => follower.push(event), env: browser.tab(),
  });
  await tick();

  const [source] = browser.openSources();
  source.onerror({ type: "hiccup" });
  assert.deepEqual(leader, [{ type: "hiccup" }], "the viewer of the stream is told it dropped");
  assert.deepEqual(follower, [], "a tab that only listens has no connection to report");
  // A hiccup the browser recovers from leaves the stream open; the connected frame that
  // follows is what tells the page to re-read what it missed.
  assert.equal(browser.openSources().length, 1);

  source.readyState = 2;
  source.onerror({ type: "gave-up" });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(browser.sources.length, 2, "a stream the browser gave up on is opened again");
  assert.equal(leader.length, 2);

  stopLeader();
  stopFollower();
  assert.equal(browser.openSources().length, 0);
});

test("a stopped stream reports nothing further", async () => {
  const browser = makeBrowser();
  const errors = [];
  const stop = openSharedEventStream({
    url: "/e", name: "s", onEvent: () => undefined, onError: () => errors.push("error"), env: browser.tab(),
  });
  await tick();
  const [source] = browser.openSources();
  stop();
  source.onerror({});
  assert.deepEqual(errors, [], "a viewer that unsubscribed is not notified by a stream it no longer has");
});

test("reconnect() reopens the leader's stream and asks nothing of a follower", async () => {
  const browser = makeBrowser();
  const leader = openSharedEventStreamHandle({ url: "/e", name: "s", onEvent: () => undefined, env: browser.tab() });
  const follower = openSharedEventStreamHandle({ url: "/e", name: "s", onEvent: () => undefined, env: browser.tab() });
  await tick();
  assert.equal(browser.sources.length, 1, "one connection for the browser");

  // A tab that became visible, or came back online, asks for a fresh connection: an
  // EventSource can stall for good after the local server restarts (the desktop shell).
  follower.reconnect();
  assert.equal(browser.sources.length, 1, "a follower has no connection to reopen");

  leader.reconnect();
  assert.equal(browser.sources.length, 2, "the leader opens a fresh connection");
  assert.equal(browser.sources[0].closed, true, "and lets go of the stalled one");

  leader.stop();
  await tick();
  assert.equal(browser.sources.length, 3, "the follower takes over when the leader stops");
  follower.stop();
  assert.equal(browser.openSources().length, 0);
});

test("without Web Locks a tab reconnects its own stream", () => {
  const browser = makeBrowser();
  const { locks, ...withoutLocks } = browser.tab();
  void locks;
  const tab = openSharedEventStreamHandle({ url: "/e", name: "s", onEvent: () => undefined, env: withoutLocks });
  assert.equal(browser.sources.length, 1);
  tab.reconnect();
  assert.equal(browser.sources.length, 2, "a tab that owns its stream owns its reconnect");
  tab.stop();
  assert.equal(browser.openSources().length, 0);
});

test("a stopped stream ignores reconnect", async () => {
  const browser = makeBrowser();
  const tab = openSharedEventStreamHandle({ url: "/e", name: "s", onEvent: () => undefined, env: browser.tab() });
  await tick();
  tab.stop();
  tab.reconnect();
  assert.equal(browser.sources.length, 1);
  assert.equal(browser.openSources().length, 0);
});

test("onLeadership fires when a tab takes and releases the lock", async () => {
  const browser = makeBrowser();
  const seen = [[], []];
  const leader = openSharedEventStreamHandle({ url: "/e", name: "s", onEvent: () => undefined, onLeadership: (leading) => seen[0].push(leading), env: browser.tab() });
  const follower = openSharedEventStreamHandle({ url: "/e", name: "s", onEvent: () => undefined, onLeadership: (leading) => seen[1].push(leading), env: browser.tab() });
  await tick();
  assert.deepEqual(seen[0], [true], "the lock grant is leadership");
  assert.deepEqual(seen[1], [], "the follower does not lead");
  leader.stop();
  await tick();
  assert.deepEqual(seen[0], [true, false], "the releasing leader is told before the channel goes");
  assert.deepEqual(seen[1], [true], "the follower takes the lock when the leader releases it");
  follower.stop();
  assert.deepEqual(seen[1], [true, false]);
});
test("post() reaches a peer's onChannelMessage; a consumed message is never a frame", async () => {
  const browser = makeBrowser();
  const leaderFrames = [];
  const leaderProtocol = [];
  const leader = openSharedEventStreamHandle({
    url: "/e",
    name: "s",
    onEvent: (event) => leaderFrames.push(event),
    onChannelMessage: (data) => {
      if (data && data.kind === "sets") {
        leaderProtocol.push(data);
        return true;
      }
      return false;
    },
    env: browser.tab(),
  });
  const followerFrames = [];
  const follower = openSharedEventStreamHandle({ url: "/e", name: "s", onEvent: (event) => followerFrames.push(event), env: browser.tab() });
  await tick();
  follower.post({ kind: "sets", tabId: "b" });
  assert.deepEqual(leaderProtocol, [{ kind: "sets", tabId: "b" }], "the peer's protocol message reaches the leader's handler");
  assert.deepEqual(leaderFrames, [], "a consumed message never reaches onEvent as a frame");
  browser.sources[0].onmessage(frame({ n: 1 }));
  assert.deepEqual(leaderFrames, [{ n: 1 }], "a real frame still reaches the leader");
  assert.deepEqual(followerFrames, [{ n: 1 }], "and the leader's forwarded frame reaches the follower (no protocol kind: delivered as a frame)");
  leader.stop();
  follower.stop();
});
test("without locks the tab is the leader and post is a no-op", () => {
  const seen = [];
  const handle = openSharedEventStreamHandle({
    url: "/e",
    name: "s",
    onEvent: () => undefined,
    onLeadership: (leading) => seen.push(leading),
    env: { createSource: () => ({ readyState: 1, onopen: null, onmessage: null, onerror: null, close() { this.readyState = 2; } }), closedState: 2, retryMs: 5 },
  });
  assert.deepEqual(seen, [true], "no locks, no peers: this tab leads");
  handle.post({ kind: "x" });
  handle.stop();
  assert.deepEqual(seen, [true, false]);
});

test("reconnectIfUnhealthy leaves healthy and browser-retrying sources alone", async () => {
  const browser = makeBrowser();
  const tab = openSharedEventStreamHandle({ url: "/e", name: "s", onEvent: () => undefined, env: browser.tab() });
  await tick();
  const source = browser.sources[0];
  tab.reconnectIfUnhealthy();
  assert.equal(browser.sources.length, 1, "an open stream is not replaced");
  source.readyState = 0;
  tab.reconnectIfUnhealthy();
  assert.equal(browser.sources.length, 1, "a CONNECTING stream is left to EventSource retry");
  source.readyState = 2;
  tab.reconnectIfUnhealthy();
  assert.equal(browser.sources.length, 2, "a permanently closed source is reopened");
  tab.stop();
});

test("reconnectIfUnhealthy works without Web Locks", () => {
  const browser = makeBrowser();
  const { locks, ...withoutLocks } = browser.tab();
  void locks;
  const tab = openSharedEventStreamHandle({ url: "/e", name: "s", onEvent: () => undefined, env: withoutLocks });
  const source = browser.sources[0];
  tab.reconnectIfUnhealthy();
  assert.equal(browser.sources.length, 1);
  source.readyState = 2;
  tab.reconnectIfUnhealthy();
  assert.equal(browser.sources.length, 2);
  tab.stop();
});

test("reconnectIfUnhealthy repairs a CONNECTING stream only after its error has gone stale", async () => {
  const browser = makeBrowser();
  const env = { ...browser.tab(), staleConnectingMs: 0 };
  const tab = openSharedEventStreamHandle({ url: "/e", name: "s", onEvent: () => undefined, env });
  await tick();
  const source = browser.sources[0];
  source.readyState = 0;
  source.onerror?.({ type: "error" });
  tab.reconnectIfUnhealthy();
  assert.equal(browser.sources.length, 2, "a stalled CONNECTING source is replaced after an error");
  tab.stop();
});

test("custom stream URLs survive retries and replaced sources cannot deliver stale callbacks", async () => {
  const browser = makeBrowser();
  let opened = 0;
  const heard = [];
  const tab = openSharedEventStreamHandle({ url: "/default", name: "s", onEvent: (event) => heard.push(event), onOpen: () => { opened += 1; }, env: browser.tab(5) });
  await tick();
  const original = browser.sources[0];
  tab.reconnect("/watch?paths=one,two");
  const replacement = browser.sources[1];
  assert.equal(replacement.url, "/watch?paths=one,two");
  // A queued callback from a source that has already been replaced must be ignored.
  original.onopen?.({});
  original.onmessage?.(frame({ stale: true }));
  assert.equal(opened, 0);
  assert.deepEqual(heard, []);
  replacement.onopen?.({});
  assert.equal(opened, 1);
  assert.equal(replacement.closed, false);
  replacement.readyState = 2;
  replacement.onerror?.({ type: "closed" });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(browser.sources.length, 3);
  assert.equal(browser.sources[2].url, "/watch?paths=one,two", "automatic retry keeps the latest dynamic URL");
  tab.stop();
});
