import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const {
  clearSelfWrites,
  isSelfWrite,
  noteSelfWrite,
  selfWriteIdFor,
  selfWriteEntries,
} = await jiti.import("./file-self-writes.ts");

/**
 * The registry of the app's own writes.
 *
 * `fs.watch` reports every write to a folder, the editor's own saves included. A frame
 * for a save the viewer just made is read as "the file changed on disk", and the viewer
 * answers its own typing with a Reload offer — the second half of the false-conflict
 * report. The frame carries `self` for a write this process performed, and the client
 * decides what to do with it.
 *
 * What this file pins: the write is recognised by **path and version together** (a
 * second window's save of the same file is a real outside writer, and its version is
 * different), the link and the file behind it are one file, and the knowledge is brief
 * — a save from this morning is not a reason to ignore a change this afternoon.
 */

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-self-writes-")));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

function file(name, contents = "x") {
  const target = path.join(base, name);
  fs.writeFileSync(target, contents);
  return target;
}

test("a write this server made is recognised by its path and its version", () => {
  clearSelfWrites();
  const target = file("a.txt");
  noteSelfWrite(target, "v1", "editor-request-1");
  assert.equal(isSelfWrite(target, "v1"), true);
  assert.equal(selfWriteIdFor(target, "v1"), "editor-request-1");
  assert.equal(selfWriteIdFor(target, "v2"), null);
});

test("a different version at the same path is not our write", () => {
  // Two windows on one file: the other window's save is a real outside change to this
  // one, and the viewer's own save base is a different version. Dropping that frame on
  // the server would leave the first window with bytes it never saw.
  clearSelfWrites();
  const target = file("b.txt");
  noteSelfWrite(target, "v1", "another-window-request");
  assert.equal(isSelfWrite(target, "v2"), false);
  assert.equal(selfWriteIdFor(target, "v1"), "another-window-request");
  assert.equal(isSelfWrite(target, null), false, "a frame with no version claims nothing");
  assert.equal(isSelfWrite(target, undefined), false);
});

test("a path that was never written is not our write", () => {
  clearSelfWrites();
  const target = file("c.txt");
  noteSelfWrite(file("other.txt"), "v1");
  assert.equal(isSelfWrite(target, "v1"), false);
});

test("a link and the file behind it are one file", () => {
  clearSelfWrites();
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(base, "linked-")));
  const target = path.join(directory, "real.txt");
  fs.writeFileSync(target, "x");
  const linkDirectory = path.join(base, "link-root");
  try {
    fs.symlinkSync(directory, linkDirectory, "dir");
  } catch {
    // A filesystem that will not make a link cannot test the link: the real path is
    // the path, and the assertion below is about the pair.
    return;
  }
  const viaLink = path.join(linkDirectory, "real.txt");
  // The writer resolves and records the real path; the watcher asks about the path the
  // client named. Miss that pair and the frame is a false "changed on disk".
  noteSelfWrite(target, "v1");
  assert.equal(isSelfWrite(viaLink, "v1"), true);
});

test("the knowledge is brief: a save from an hour ago is no reason to ignore a change now", () => {
  clearSelfWrites();
  const target = file("d.txt");
  const realNow = Date.now;
  noteSelfWrite(target, "v1");
  try {
    // The registry's own clock: the frame fires within milliseconds of the write, and
    // nothing older than that window is taken for it.
    Date.now = () => realNow() + 60_000;
    assert.equal(isSelfWrite(target, "v1"), false, "the window has passed");
    assert.deepEqual(selfWriteEntries(), [], "and the entry is gone, not kept forever");
  } finally {
    Date.now = realNow;
  }
});

test("the registry is bounded, so a session that writes a thousand files does not grow", () => {
  clearSelfWrites();
  const names = Array.from({ length: 700 }, (_, i) => `bulk-${i}.txt`);
  for (const name of names) noteSelfWrite(file(name), "v1");
  const entries = selfWriteEntries();
  assert.ok(entries.length <= 512, `the registry holds ${entries.length}, its cap is 512`);
  // The oldest leaves first, and the newest write is the one a watcher reports.
  assert.equal(isSelfWrite(path.join(base, names[names.length - 1]), "v1"), true);
  assert.equal(isSelfWrite(path.join(base, names[0]), "v1"), false);
  clearSelfWrites();
});
