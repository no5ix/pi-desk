import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { EventEmitter } from "node:events";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { createFileWatchStream } = await jiti.import("./file-watch-stream.ts");
const { mtimeIso } = await jiti.import("./file-version-stamp.ts");

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-watch-stream-")));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const decoder = new TextDecoder();

/** Open the fan-in stream and hand back a reader that yields parsed frames. */
function openStream(entries, options) {
  const controller = new AbortController();
  const request = new Request("http://localhost/api/files/watch-all", { signal: controller.signal });
  const response = createFileWatchStream(entries, request, options);
  const reader = response.body.getReader();
  let buffer = "";
  const pending = [];
  let waiting = null;

  const pump = async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        if (waiting) {
          clearTimeout(waiting.timer);
          waiting.reject(new Error("the stream closed"));
        }
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split("\n\n");
      buffer = parts.pop() ?? "";
      for (const part of parts) {
        const line = part.split("\n").find((entry) => entry.startsWith("data: "));
        if (!line) continue;
        const frame = JSON.parse(line.slice("data: ".length));
        if (waiting) {
          const waiter = waiting;
          waiting = null;
          clearTimeout(waiter.timer);
          waiter.resolve(frame);
        } else {
          pending.push(frame);
        }
      }
    }
  };
  void pump();

  return {
    next(timeoutMs = 4_000) {
      if (pending.length > 0) return Promise.resolve(pending.shift());
      return new Promise((resolve, reject) => {
        const waiter = { resolve, reject, timer: null };
        waiting = waiter;
        waiter.timer = setTimeout(() => {
          if (waiting !== waiter) return;
          waiting = null;
          reject(new Error("no frame within the timeout"));
        }, timeoutMs);
      });
    },
    stop: () => controller.abort(),
  };
}

/**
 * The stream's answer to a client that asks "what does this file look like right
 * now?"
 *
 * One stream watches every file a browser has open, and its `connected` frame
 * used to name the paths and nothing else. A client that reconnects — a tab
 * opened, a tab closed, a laptop woken — therefore re-read every open file: its
 * content, its git diff, its session diff. The frame now carries the signature
 * each watcher compares against, so the client can tell a reconnect from a
 * modification, and a change lost during a disconnection is caught by the same
 * comparison.
 */
test("the connected frame carries the signature each watcher compares against", async () => {
  const file = path.join(root, "signed.ts");
  fs.writeFileSync(file, "export const one = 1;\n");
  const stream = openStream([{ filePath: file, sessionId: null }]);
  try {
    const frame = await stream.next();
    assert.equal(frame.type, "connected");
    assert.deepEqual(frame.paths, [file], "the paths ride along for the clients that only need the list");
    assert.equal(frame.files.length, 1);
    const stat = fs.statSync(file);
    assert.deepEqual(frame.files[0], {
      filePath: file,
      sessionId: null,
      exists: true,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino,
      size: stat.size,
    }, "the frame is the watcher's own baseline, not a fresh guess");
  } finally {
    stream.stop();
  }
});

test("a write is reported with the signature the next reconnect is measured from", async () => {
  const file = path.join(root, "written.ts");
  fs.writeFileSync(file, "one\n");
  const stream = openStream([{ filePath: file, sessionId: "s-1" }]);
  try {
    assert.equal((await stream.next()).type, "connected");
    fs.writeFileSync(file, "one\ntwo\nthree\n");
    const frame = await stream.next();
    assert.equal(frame.type, "change");
    assert.equal(frame.filePath, file);
    assert.equal(frame.sessionId, "s-1");
    const stat = fs.statSync(file);
    assert.equal(frame.size, stat.size);
    assert.equal(frame.mtimeMs, stat.mtimeMs);
    assert.equal(frame.ino, stat.ino);
    assert.equal(frame.mtime, new Date(stat.mtimeMs).toISOString());
  } finally {
    stream.stop();
  }
});

test("a removed file is a removed frame", async () => {
  const file = path.join(root, "gone.ts");
  fs.writeFileSync(file, "here\n");
  const stream = openStream([{ filePath: file, sessionId: null }]);
  try {
    assert.equal((await stream.next()).type, "connected");
    fs.rmSync(file);
    const frame = await stream.next();
    assert.equal(frame.type, "removed");
    assert.equal(frame.filePath, file);
  } finally {
    stream.stop();
  }
});

test("two streams for the same file sign it the same way", async () => {
  // A browser tab that opens the stream again gets the same answer, so the tab
  // that already read the file hears "nothing moved" and stays put.
  const file = path.join(root, "twice.ts");
  fs.writeFileSync(file, "same\n");
  const first = openStream([{ filePath: file, sessionId: null }]);
  const second = openStream([{ filePath: file, sessionId: null }]);
  try {
    const a = (await first.next()).files[0];
    const b = (await second.next()).files[0];
    assert.deepEqual(a, b);
  } finally {
    first.stop();
    second.stop();
  }
});

test("two streams over one file share one directory watcher and keep their own frames", async () => {
  // The kernel watcher is per directory per server, not per stream: the same file
  // watched by two streams used to take two fs.watch instances on one directory,
  // and every stream paid a watcher per watched file. One shared watcher fans the
  // nudge out to both streams; a release leaves the watcher for the handlers that
  // remain, and the last one closes it.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(root, "shared-")));
  const file = path.join(dir, "one.md");
  fs.writeFileSync(file, "first\n");
  const registry = globalThis[Symbol.for("pi-desk:file-watch-directory-watchers")];
  const a = openStream([{ filePath: file, sessionId: null }]);
  const b = openStream([{ filePath: file, sessionId: null }]);
  try {
    assert.equal((await a.next()).type, "connected");
    assert.equal((await b.next()).type, "connected");
    const shared = registry.get(dir);
    assert.ok(shared, "the directory has a shared watcher");
    assert.equal(shared.handlers.size, 2, "one fs.watch, two stream handlers");
    fs.writeFileSync(file, "second\n");
    assert.equal((await a.next()).type, "change", "the first stream hears the change");
    assert.equal((await b.next()).type, "change", "the second stream hears the same change");
    a.stop();
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(registry.get(dir), "the watcher survives the first stream's release");
    fs.writeFileSync(file, "third\n");
    assert.equal((await b.next()).type, "change", "the remaining stream keeps receiving");
  } finally {
    a.stop();
    b.stop();
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(registry.get(dir), undefined, "the last release closes the shared watcher");
});

test("periodic reconciliation recovers a filesystem notification that was missed", async () => {
  const file = path.join(root, "missed-event.ts");
  fs.writeFileSync(file, "before\n");
  const nativeWatch = fs.watch;
  // Simulate an OS/backend that successfully registers a watcher but never delivers
  // notifications. The periodic signature check must still report the external write.
  let watcher;
  fs.watch = () => {
    watcher = new EventEmitter();
    watcher.close = () => {};
    return watcher;
  };
  const stream = openStream([{ filePath: file, sessionId: null }], { reconcileIntervalMs: 10 });
  try {
    assert.equal((await stream.next()).type, "connected");
    watcher.emit("error", new Error("simulated native watcher failure"));
    fs.writeFileSync(file, "after external command\n");
    const frame = await stream.next(1_000);
    assert.equal(frame.type, "change");
    assert.equal(frame.filePath, file);
    assert.equal(frame.size, fs.statSync(file).size);
  } finally {
    stream.stop();
    fs.watch = nativeWatch;
  }
});

test("the watcher is installed before the initial file signature is captured", async () => {
  const file = path.join(root, "registration-race.ts");
  fs.writeFileSync(file, "before\n");
  const nativeWatch = fs.watch;
  fs.watch = () => {
    // A synchronous replacement during watcher registration lands between the old
    // implementation's stat and fs.watch calls. The new order snapshots it afterwards.
    fs.writeFileSync(file, "changed during watcher registration\n");
    const watcher = new EventEmitter();
    watcher.close = () => {};
    return watcher;
  };
  const stream = openStream([{ filePath: file, sessionId: null }], { reconcileIntervalMs: 0 });
  try {
    const frame = await stream.next();
    assert.equal(frame.type, "connected");
    assert.equal(frame.files[0].size, fs.statSync(file).size);
    assert.equal(frame.files[0].size, Buffer.byteLength("changed during watcher registration\n"));
  } finally {
    stream.stop();
    fs.watch = nativeWatch;
  }
});


test("native events during multi-file setup are delivered only after connected", async () => {
  const firstDir = fs.mkdtempSync(path.join(root, "setup-first-"));
  const secondDir = fs.mkdtempSync(path.join(root, "setup-second-"));
  const firstFile = path.join(firstDir, "first.ts");
  const secondFile = path.join(secondDir, "second.ts");
  fs.writeFileSync(firstFile, "before\n");
  fs.writeFileSync(secondFile, "second\n");

  const nativeWatch = fs.watch;
  let firstListener = null;
  let registrations = 0;
  fs.watch = (_dir, listener) => {
    registrations += 1;
    if (registrations === 1) {
      firstListener = listener;
    } else if (registrations === 2) {
      // The first baseline exists, but connected has not been sent yet. This
      // used to leak a change frame ahead of the baseline frame.
      fs.writeFileSync(firstFile, "changed during setup\n");
      firstListener("change", Buffer.from("first.ts"));
    }
    const watcher = new EventEmitter();
    watcher.close = () => {};
    return watcher;
  };

  const stream = openStream([
    { filePath: firstFile, sessionId: null },
    { filePath: secondFile, sessionId: null },
  ], { reconcileIntervalMs: 0 });
  try {
    const connected = await stream.next();
    assert.equal(connected.type, "connected");
    assert.equal(connected.files.length, 2);
    const change = await stream.next();
    assert.equal(change.type, "change");
    assert.equal(change.filePath, firstFile);
  } finally {
    stream.stop();
    fs.watch = nativeWatch;
    fs.rmSync(firstDir, { recursive: true, force: true });
    fs.rmSync(secondDir, { recursive: true, force: true });
  }
});


test("same-size atomic replacements are reported even when the save version collides", async () => {
  const file = path.join(root, "same-stamp.ts");
  const replacement = path.join(root, "same-stamp-replacement.ts");
  fs.writeFileSync(file, "one\n");
  // Both files must have identical mtime+size stamps; otherwise this test only
  // proves inode detection when the optimistic save version already changed.
  fs.utimesSync(file, 1_700_000_000.7508, 1_700_000_000.7508);
  const before = fs.statSync(file);
  const nativeWatch = fs.watch;
  let listener;
  fs.watch = (_dir, callback) => {
    listener = callback;
    const watcher = new EventEmitter();
    watcher.close = () => {};
    return watcher;
  };

  const stream = openStream([{ filePath: file, sessionId: null }], { reconcileIntervalMs: 0 });
  try {
    assert.equal((await stream.next()).type, "connected");
    fs.writeFileSync(replacement, "two\n");
    fs.utimesSync(replacement, 1_700_000_000.7508, 1_700_000_000.7508);
    fs.renameSync(replacement, file);
    listener("rename", Buffer.from(path.basename(file)));

    const frame = await stream.next();
    assert.equal(frame.type, "change");
    assert.equal(frame.size, before.size);
    assert.equal(frame.mtimeMs, fs.statSync(file).mtimeMs);
    assert.equal(frame.mtime, mtimeIso(before.mtimeMs), "watch events use the shared rounded timestamp format");
    assert.notEqual(frame.ino, before.ino, "the replacement has a new inode");
    assert.equal(
      frame.version,
      `v${Math.trunc(before.mtimeMs).toString(36)}.${before.size.toString(36)}`,
      "the optimistic save version can collide even though the filesystem identity changed",
    );
  } finally {
    stream.stop();
    fs.watch = nativeWatch;
    fs.rmSync(replacement, { force: true });
  }
});


test("a native watcher failure keeps the SSE stream healthy and polling active", async () => {
  const file = path.join(root, "watcher-failure.ts");
  fs.writeFileSync(file, "before\n");
  const nativeWatch = fs.watch;
  let watcher;
  fs.watch = () => {
    watcher = new EventEmitter();
    watcher.close = () => {};
    return watcher;
  };
  const stream = openStream([{ filePath: file, sessionId: null }], { reconcileIntervalMs: 10 });
  try {
    assert.equal((await stream.next()).type, "connected");
    const registry = globalThis[Symbol.for("pi-desk:file-watch-directory-watchers")];
    const shared = registry.get(path.dirname(file));
    assert.ok(shared);
    watcher.emit("error", new Error("simulated native watcher failure"));
    assert.equal(shared.handlers.size, 0, "failed directory watcher releases its handlers");
    fs.writeFileSync(file, "after watcher failure\n");
    const frame = await stream.next(1_000);
    assert.equal(frame.type, "change", "polling recovers without an SSE disconnect frame");
    assert.equal(frame.filePath, file);
  } finally {
    stream.stop();
    fs.watch = nativeWatch;
  }
});
