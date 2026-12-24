import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createJiti } from "jiti";

/**
 * The app's page-wide streams share one connection (`lib/app-events/topics.ts` says
 * why: a browser allows about six open connections to one host over HTTP/1.1, and the
 * streams were spending them all, so the file tree's listing and the Git view's reads
 * queued inside the browser for minutes). This file is the server half of that claim:
 * one response, three topics, each keeping its own publisher, its own snapshot and its
 * own frames.
 */

const base = mkdtempSync(join(tmpdir(), "pi-web-app-events-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = join(base, "agent");
mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});

const { GET } = await jiti.import("./route.ts");
const { setBackgroundTasksRunningForTests, listBackgroundTasksRunning } = await jiti.import("../../../lib/runtime-client.ts");
const { emitScheduledTaskEvent } = await jiti.import("../../../lib/scheduled-tasks/index.ts");
const { listPageStreams } = await jiti.import("../../../lib/page-stream-registry.ts");

test.after(() => {
  setBackgroundTasksRunningForTests({});
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(base, { recursive: true, force: true });
});

const decoder = new TextDecoder();

function openEvents(topics, signal) {
  const query = topics ? `?topics=${encodeURIComponent(topics)}` : "";
  return GET(new Request(`http://localhost/api/app-events${query}`, { signal }));
}

/**
 * One reader per response, handed around: `getReader()` locks the stream, so a helper that
 * took the response and called it twice would fail on the second call
 * (`ReadableStream is locked`) — and a stream the test cannot read is a stream it cannot
 * prove is closed.
 */
function readerOf(response) {
  return response.body.getReader();
}

async function framesFrom(reader, count, timeoutMs = 4000) {
  const frames = [];
  let buffer = "";
  const deadline = Date.now() + timeoutMs;
  while (frames.length < count && Date.now() < deadline) {
    const raced = await Promise.race([
      reader.read(),
      delay(Math.max(50, deadline - Date.now())).then(() => ({ done: true, timedOut: true })),
    ]);
    if (raced.done) break;
    buffer += decoder.decode(raced.value, { stream: true });
    let cut = buffer.indexOf("\n\n");
    while (cut >= 0) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const dataLine = block.split("\n").find((line) => line.startsWith("data: "));
      if (dataLine) frames.push(JSON.parse(dataLine.slice("data: ".length)));
      cut = buffer.indexOf("\n\n");
    }
  }
  return frames;
}

async function collect(reader, ms) {
  const frames = [];
  let buffer = "";
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const raced = await Promise.race([reader.read(), delay(Math.max(50, deadline - Date.now())).then(() => ({ done: true }))]);
    if (raced.done) break;
    buffer += decoder.decode(raced.value, { stream: true });
    let cut = buffer.indexOf("\n\n");
    while (cut >= 0) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const dataLine = block.split("\n").find((line) => line.startsWith("data: "));
      if (dataLine) frames.push(JSON.parse(dataLine.slice("data: ".length)));
      cut = buffer.indexOf("\n\n");
    }
  }
  return frames;
}

test("one response carries the app-wide topics, each with a snapshot", async () => {
  const controller = new AbortController();
  const response = await openEvents(null, controller.signal);
  const reader = readerOf(response);
  const frames = await framesFrom(reader, 4);
  controller.abort();

  assert.equal(response.headers.get("content-type"), "text/event-stream");
  assert.match(response.headers.get("cache-control"), /no-transform/, "a gzipper with no per-chunk flush would hold every frame");

  const topics = frames.map((frame) => frame.topic);
  assert.deepEqual([...new Set(topics)].sort(), ["backgroundTasks", "running", "runtime", "scheduled"]);
  const runtime = frames.find((frame) => frame.topic === "runtime");
  assert.equal(runtime.type, "runtime");
  assert.equal(typeof runtime.state, "string", "the runtime topic snapshots the connection state");
  const running = frames.find((frame) => frame.topic === "running");
  assert.equal(running.type, "running");
  assert.ok(Array.isArray(running.runningSessionIds), "the running topic snapshots the running set");
  assert.equal(typeof running.sessionUiStateRevision, "number", "a pin in another window reaches every sidebar");
  const scheduled = frames.find((frame) => frame.topic === "scheduled");
  assert.equal(scheduled.type, "scheduler_owner");
  const background = frames.find((frame) => frame.topic === "backgroundTasks");
  assert.equal(background.type, "running");
  assert.equal(typeof background.sessions, "object");
});

test("a publisher's change arrives on the shared connection, stamped with its topic", async () => {
  const controller = new AbortController();
  const response = await openEvents("backgroundTasks,scheduled,running", controller.signal);
  const reader = readerOf(response);
  await framesFrom(reader, 3, 4000);

  setBackgroundTasksRunningForTests({ "app-events-test-session": { running: 2, unseenFailed: 0, observedAt: 1000 } });
  emitScheduledTaskEvent({ type: "task_changed", taskId: "app-events-test-task" });

  const frames = await framesFrom(reader, 2, 4000);
  const background = frames.find((frame) => frame.topic === "backgroundTasks");
  assert.ok(background, "the background-task index publishes on the bus");
  assert.equal(background.sessions["app-events-test-session"].running, 2);
  const scheduled = frames.find((frame) => frame.topic === "scheduled");
  assert.equal(scheduled.type, "task_changed");
  assert.equal(scheduled.taskId, "app-events-test-task");

  controller.abort();
  setBackgroundTasksRunningForTests({});
});

test("?topics= publishes a subset, and a topic nobody asked for stays silent", async () => {
  const controller = new AbortController();
  const response = await openEvents("backgroundTasks", controller.signal);
  const reader = readerOf(response);
  const snapshots = await framesFrom(reader, 1, 4000);
  assert.deepEqual(snapshots.map((frame) => frame.topic), ["backgroundTasks"]);

  emitScheduledTaskEvent({ type: "task_changed", taskId: "app-events-quiet-task" });
  const after = await collect(reader, 300);
  assert.deepEqual(after.filter((frame) => frame.topic === "scheduled"), [], "the route does not subscribe to a topic no tab asked for");

  controller.abort();
});

test("the client going away releases every publisher and the page's stream count", async () => {
  const before = listPageStreams().filter((stream) => stream.kind === "app-events").length;
  const controller = new AbortController();
  const response = await openEvents(null, controller.signal);
  const reader = readerOf(response);
  await framesFrom(reader, 4, 4000);
  const during = listPageStreams().filter((stream) => stream.kind === "app-events").length;
  assert.equal(during, before + 1, "the bus is one connection of the page's pool, and the Debug panel counts it");

  controller.abort();
  for (let i = 0; i < 40; i += 1) {
    if (listPageStreams().filter((stream) => stream.kind === "app-events").length === before) break;
    await delay(25);
  }
  assert.equal(listPageStreams().filter((stream) => stream.kind === "app-events").length, before);

  setBackgroundTasksRunningForTests({ "app-events-test-session": { running: 5, unseenFailed: 0, observedAt: 2000 } });
  assert.deepEqual(listBackgroundTasksRunning(), { "app-events-test-session": { running: 5, unseenFailed: 0, observedAt: 2000 } }, "the mirror still works for the next client");
  setBackgroundTasksRunningForTests({});
});
