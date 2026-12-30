import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static sources = [];
  constructor(url) { this.url = url; this.readyState = 0; this.onopen = null; this.onmessage = null; this.onerror = null; this.closed = false; FakeEventSource.sources.push(this); }
  open() { this.readyState = 1; this.onopen?.({}); }
  message(data) { this.onmessage?.({ data: JSON.stringify(data) }); }
  close() { this.closed = true; this.readyState = 2; }
}
const wait = (ms = 130) => new Promise((resolve) => setTimeout(resolve, ms));
const api = await createJiti(import.meta.url, { moduleCache: false }).import("./terminal-event-client.ts");

test("several terminal panels share one EventSource and receive only their own frames", async (t) => {
  const original = globalThis.EventSource;
  globalThis.EventSource = FakeEventSource;
  FakeEventSource.sources = [];
  api.resumeTerminalEventStream();
  t.after(() => { globalThis.EventSource = original; api.pauseTerminalEventStream(); });
  const first = []; const second = [];
  const stopFirst = api.subscribeTerminalEvents("terminal-a", { onEvent: (event) => first.push(event) });
  const stopSecond = api.subscribeTerminalEvents("terminal-b", { onEvent: (event) => second.push(event) });
  await wait();
  assert.equal(FakeEventSource.sources.length, 1);
  const source = FakeEventSource.sources[0];
  const ids = JSON.parse(new URL(source.url, "http://localhost").searchParams.get("ids"));
  assert.deepEqual(ids.sort(), ["terminal-a", "terminal-b"]);
  source.open();
  source.message({ terminalId: "terminal-a", event: { type: "output", data: "a", offset: 1 } });
  source.message({ terminalId: "terminal-b", event: { type: "output", data: "b", offset: 1 } });
  assert.deepEqual(first.map((event) => event.data), ["a"]);
  assert.deepEqual(second.map((event) => event.data), ["b"]);
  stopFirst(); stopSecond();
  await wait();
  assert.equal(source.closed, true);
});

test("membership changes reopen one stream with the last per-terminal cursors", async (t) => {
  const original = globalThis.EventSource;
  globalThis.EventSource = FakeEventSource;
  FakeEventSource.sources = [];
  api.resumeTerminalEventStream();
  t.after(() => { globalThis.EventSource = original; api.pauseTerminalEventStream(); });
  const stopA = api.subscribeTerminalEvents("terminal-c", { onEvent: () => {} });
  await wait();
  const first = FakeEventSource.sources[0];
  first.open();
  first.message({ terminalId: "terminal-c", event: { type: "output", data: "tail", offset: 42 } });
  const stopB = api.subscribeTerminalEvents("terminal-d", { onEvent: () => {} });
  await wait();
  assert.equal(first.closed, true);
  assert.equal(FakeEventSource.sources.length, 2);
  const next = FakeEventSource.sources[1];
  const params = new URL(next.url, "http://localhost").searchParams;
  assert.deepEqual(JSON.parse(params.get("ids")).sort(), ["terminal-c", "terminal-d"]);
  const cursors = JSON.parse(Buffer.from(params.get("cursors"), "base64").toString("utf8"));
  assert.deepEqual(cursors, [42, null], "the compact cursor array follows the requested terminal ID order");
  api.pauseTerminalEventStream();
  assert.equal(next.closed, true);
  api.resumeTerminalEventStream(true);
  assert.equal(FakeEventSource.sources.length, 3, "BFCache restoration opens one replacement");
  stopA(); stopB();
});

test("visibility recovery replaces a terminal stream stuck in CONNECTING after an error", async (t) => {
  const original = globalThis.EventSource;
  const originalNow = Date.now;
  globalThis.EventSource = FakeEventSource;
  FakeEventSource.sources = [];
  api.resumeTerminalEventStream();
  t.after(() => { globalThis.EventSource = original; Date.now = originalNow; api.pauseTerminalEventStream(); });
  const stop = api.subscribeTerminalEvents("terminal-stuck", { onEvent: () => {} });
  await wait();
  const source = FakeEventSource.sources[0];
  source.readyState = FakeEventSource.CONNECTING;
  source.onerror?.({});
  Date.now = () => originalNow() + 31_000;
  api.resumeTerminalEventStream();
  assert.equal(FakeEventSource.sources.length, 2, "a stale CONNECTING source is replaced on resume");
  stop();
});
