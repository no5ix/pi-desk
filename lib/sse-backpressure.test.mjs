import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  createSseWriter,
  sseQueuingStrategy,
  SSE_HIGH_WATER_MARK_BYTES,
  DEFAULT_SSE_BACKLOG_LIMIT_BYTES,
  resolveSseBacklogLimitBytes,
} = await jiti.import("./sse-backpressure.ts");

const encoder = new TextEncoder();
const KB = (n) => n * 1024;

/** A stream whose reader never reads, so the queue is exactly what we enqueued. */
function stalled(highWaterMarkBytes) {
  const writerRef = { current: null };
  const closes = [];
  let errored = null;
  const stream = new ReadableStream(
    {
      start(controller) {
        writerRef.current = createSseWriter(controller, {
          label: "test",
          highWaterMarkBytes,
          onClose: (reason) => closes.push(reason),
        });
      },
    },
    sseQueuingStrategy(highWaterMarkBytes),
  );
  return {
    stream,
    writer: () => writerRef.current,
    closes,
    get errored() {
      return errored;
    },
    attach() {
      const reader = stream.getReader();
      reader.closed.catch((error) => {
        errored = error;
      });
      return reader;
    },
  };
}

test("the queuing strategy makes desiredSize mean bytes", () => {
  const strategy = sseQueuingStrategy(KB(4));
  assert.equal(strategy.highWaterMark, KB(4));
  assert.equal(strategy.size(encoder.encode("héllo")), 6, "sized in UTF-8 bytes, not characters");

  const probe = { bytes: null };
  const stream = new ReadableStream(
    {
      start(controller) {
        controller.enqueue(encoder.encode("1234567890")); // 10 bytes
        probe.bytes = controller.desiredSize;
      },
    },
    strategy,
  );
  stream.getReader();
  assert.equal(probe.bytes, KB(4) - 10, "a 10-byte frame leaves the mark minus 10 bytes");
});

test("a frame is dropped above the high-water mark only when it is droppable", () => {
  const hwm = KB(1);
  const stalled1 = stalled(hwm);
  stalled1.attach();
  const writer = stalled1.writer();

  // Fill the queue past the mark with a non-droppable frame.
  assert.equal(writer.send(encoder && "data: " + "x".repeat(KB(2)) + "\n\n"), true);
  assert.ok(writer.queuedBytes() > hwm, "the backlog is now over the mark");
  assert.equal(writer.send("data: later\n\n", { droppable: true }), false, "the droppable frame is dropped");
  assert.equal(writer.droppedEvents(), 1);
  assert.equal(writer.send("data: notice\n\n"), true, "a frame nothing repeats is never dropped");
  assert.equal(stalled1.closes.length, 0, "dropping does not close anything");
});

test("the stream ends, not grows, at the backlog limit", async () => {
  const hwm = KB(1);
  const limit = KB(4);
  const box = { writer: null, closes: [] };
  const stream = new ReadableStream(
    {
      start(controller) {
        box.writer = createSseWriter(controller, {
          label: "test-backlog",
          highWaterMarkBytes: hwm,
          backlogLimitBytes: limit,
          onClose: (reason) => box.closes.push(reason),
        });
      },
    },
    sseQueuingStrategy(hwm),
  );
  const reader = stream.getReader();
  const writer = box.writer;

  let sent = 0;
  let maxQueued = 0;
  for (let i = 0; i < 100; i++) {
    const accepted = writer.send("data: " + "y".repeat(KB(1)) + "\n\n");
    maxQueued = Math.max(maxQueued, writer.queuedBytes());
    if (!accepted) break;
    sent += 1;
  }
  assert.ok(sent >= 3, `the stream accepted ${sent} frames before acting`);
  assert.ok(maxQueued > limit, `the queue grew past ${limit} bytes before the guard (${maxQueued})`);
  assert.ok(maxQueued <= limit + KB(1), `it stopped at the limit, not far past it (${maxQueued})`);
  assert.deepEqual(box.closes, ["backlog"], "the route is told once, with the reason");

  await assert.rejects(() => reader.read(), /client backlog/);
  // Every further send is a no-op, and the publishers stay released.
  assert.equal(writer.send("data: more\n\n"), false);
  assert.deepEqual(box.closes, ["backlog"]);
});

test("a controller that refuses the frame closes the writer once", () => {
  const closes = [];
  const writer = createSseWriter(
    {
      desiredSize: SSE_HIGH_WATER_MARK_BYTES,
      enqueue() {
        throw new Error("stream is closed");
      },
      error() {},
    },
    { label: "test", onClose: (reason) => closes.push(reason) },
  );
  assert.equal(writer.send("data: x\n\n"), false);
  assert.equal(writer.send("data: y\n\n"), false);
  assert.deepEqual(closes, ["closed"]);
});

test("a closed controller (desiredSize null) releases the publishers", () => {
  const closes = [];
  const writer = createSseWriter(
    { desiredSize: null, enqueue() {}, error() {} },
    { label: "test", onClose: (reason) => closes.push(reason) },
  );
  assert.equal(writer.sendJson({ a: 1 }), false);
  assert.deepEqual(closes, ["closed"]);
  assert.equal(writer.isClosed(), true);
});

test("the backlog limit honours the same switch the agent stream reads", () => {
  const saved = process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES;
  try {
    process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES = String(KB(64));
    assert.equal(resolveSseBacklogLimitBytes(), KB(64));
    // Below the floor the switch is ignored: a 16 KB stream limit would close
    // healthy clients on a slow link.
    process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES = "1024";
    assert.equal(resolveSseBacklogLimitBytes(), DEFAULT_SSE_BACKLOG_LIMIT_BYTES);
    delete process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES;
    assert.equal(resolveSseBacklogLimitBytes(), DEFAULT_SSE_BACKLOG_LIMIT_BYTES);
  } finally {
    if (saved === undefined) delete process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES;
    else process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES = saved;
  }
});

// ---- the class rule: every SSE stream in the app bounds its queue ----

const guardedStreams = {
  // Their own byte strategy plus their own guard, predating the shared helper.
  "lib/agent-event-stream.ts": "STREAM_HIGH_WATER_MARK_BYTES",
  // The named bound, not the literal: the strategy enforces it and the memory meter reports
  // the queue against the same name, so the two cannot drift apart.
  "app/api/terminal/[id]/events/route.ts": "highWaterMark: TERMINAL_QUEUE_BYTES",
};

const sharedGuardStreams = [
  "app/api/app-events/route.ts",
  "app/api/agent/running/events/route.ts",
  "app/api/background-tasks/events/route.ts",
  "app/api/background-tasks/running/events/route.ts",
  "app/api/scheduled-tasks/events/route.ts",
  "app/api/auth/login/[provider]/route.ts",
  "app/api/files/[...path]/route.ts",
  "lib/file-watch-stream.ts",
  "lib/git/watch-stream.ts",
];

function source(file) {
  return readFileSync(new URL("../" + file, import.meta.url), "utf8");
}

test("every SSE route measures its queue in bytes and bounds it", () => {
  for (const [file, marker] of Object.entries(guardedStreams)) {
    const text = source(file);
    assert.ok(text.includes("new ReadableStream"), `${file} is a stream`);
    assert.ok(text.includes(marker), `${file} keeps its documented byte guard`);
    assert.ok(/size:\s*\(chunk\)/.test(text), `${file} sizes its queue by bytes`);
  }
  for (const file of sharedGuardStreams) {
    const text = source(file);
    assert.ok(text.includes("new ReadableStream"), `${file} is a stream`);
    assert.ok(text.includes("sseQueuingStrategy()"), `${file} passes the byte queuing strategy`);
    assert.ok(text.includes("createSseWriter("), `${file} enqueues through the bounded writer`);
  }
});

test("no route enqueues a frame the way that leaked", () => {
  // The leak's shape: encode + enqueue with nothing watching desiredSize, so a
  // client that stopped reading queued one ArrayBuffer per frame for hours.
  for (const file of [...sharedGuardStreams, ...Object.keys(guardedStreams)]) {
    const text = source(file);
    assert.ok(
      !/controller\.enqueue\(new TextEncoder\(\)\.encode\(/.test(text),
      `${file} enqueues an encoded frame with no backpressure`,
    );
  }
  assert.ok(!/const encoder = new TextEncoder\(\);\n\s*try \{\n\s*controller\.enqueue\(encoder\.encode/.test(source("app/api/app-events/route.ts")));
});

test("a file serve pauses the disk read when the client is behind", () => {
  const text = source("app/api/files/[...path]/route.ts");
  const body = text.slice(text.indexOf("function createFileBodyStream"), text.indexOf("function getServeMime"));
  assert.ok(body.includes("fileStream.pause()"), "the read stops when the queue is full");
  assert.ok(/pull\s*\(/.test(body), "the read resumes when the queue drains");
  assert.ok(/size:\s*\(chunk/.test(body), "the queue is measured in bytes");
});

test("the page streams report their queue to the memory meter", () => {
  const registry = source("lib/page-stream-registry.ts");
  assert.ok(registry.includes("listPageStreamQueues"), "the registry exposes the queues");
  const meter = source("lib/server-memory.ts");
  assert.ok(meter.includes("listPageStreamQueues()"), "the meter counts them");
  for (const file of ["app/api/app-events/route.ts", "lib/file-watch-stream.ts", "lib/git/watch-stream.ts"]) {
    assert.ok(source(file).includes("registerPageStream(pageStreamLabel("), `${file} registers its page stream`);
    assert.ok(source(file).includes("queuedBytes"), `${file} meters its queue`);
  }
});
