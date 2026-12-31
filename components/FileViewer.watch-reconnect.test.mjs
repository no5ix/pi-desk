import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./FileViewer.tsx", import.meta.url), "utf8");

function functionBlock(name, nextName) {
  const start = source.indexOf(`function ${name}(`);
  const end = nextName ? source.indexOf(`function ${nextName}(`, start) : source.length;
  assert.notEqual(start, -1, `${name} not found`);
  assert.notEqual(end, -1, `${nextName} not found after ${name}`);
  return source.slice(start, end);
}

/**
 * A reconnect of the shared stream is not a modification of every open file.
 *
 * One stream carries every file a browser watches (`lib/file-watch-channel.ts`),
 * and it reconnects for reasons that have nothing to do with the files: a tab
 * opened, a tab closed, a dropped connection, a laptop woken. The frame used to
 * name the paths and nothing else, so each viewer re-read its content, its git
 * diff and its session diff — every tab, every reconnect, queued behind the
 * session's stream, the app's live set, the terminals and the git watchers, on a
 * browser that allows six connections per host.
 *
 * `lib/file-watch-channel.test.mjs` proves the channel says which files moved.
 * These assertions keep the viewers listening: a viewer marks itself watching on
 * every connect, and reads only on a change.
 */
for (const [name, nextName] of [
  ["ImageViewer", "formatDuration"],
  ["AudioViewer", "VideoViewer"],
  ["VideoViewer", "DocumentViewer"],
  ["DocumentViewer", "FileViewer"],
  ["TextFileViewer", null],
]) {
  test(`${name} re-reads only a file whose signature moved`, () => {
    const block = functionBlock(name, nextName);
    const watch = block.indexOf("useFileWatch(");
    assert.ok(watch >= 0, "the shared watcher is missing");
    const connected = block.indexOf("onConnected: ({ changed }) => {", watch);
    assert.ok(connected > watch, "the connected handler takes the channel's { changed }");
    const watching = block.indexOf("setWatching(true)", connected);
    const synchronize = block.indexOf("if (changed) synchronize();", connected);
    assert.ok(watching > connected, "the live-watching chip is set on every connect, quiet or not");
    assert.ok(synchronize > watching, "and the read is gated on the file having moved");
  });
}

test("the hook carries the channel's info to the viewer", () => {
  const block = functionBlock("useFileWatch", "DownloadLink");
  assert.match(block, /onConnected: \(info: \{ changed: boolean \}\) => void;/);
  assert.match(block, /onConnected: \(info\) => handlersRef\.current\.onConnected\(info\),/);
  // A removed file is still a change to nothing, and a drop is still a drop.
  assert.match(block, /onRemoved: \(\) => handlersRef\.current\.onChange\(\{ size: 0 \}\)/);
  assert.match(block, /onDisconnect: \(\) => handlersRef\.current\.onDisconnected\(\)/);
});

test("a quiet reconnect never re-reads the git diff", () => {
  const block = functionBlock("TextFileViewer", null);
  const connected = block.indexOf("onConnected: ({ changed }) => {");
  const end = block.indexOf("onChange:", connected);
  const handler = block.slice(connected, end);
  assert.doesNotMatch(handler, /fetchGitDiff/, "the diff rides `synchronize`, so a quiet connect costs no git read");
  assert.doesNotMatch(handler, /fetchContent/, "and the content read is gated in the same place");
});

test("an unsaved buffer still wins over a change on disk", () => {
  const block = functionBlock("TextFileViewer", null);
  const change = block.indexOf("onChange: (info) => {");
  assert.ok(change > 0, "the watcher's change handler is where the buffer's protection lives");
  const handler = block.slice(change, block.indexOf("onDisconnected:", change));
  assert.match(handler, /if \(draftRef\.current !== null\) \{[\s\S]*?setExternalChange\(true\);\s*return;\s*\}/,
    "a real change under a dirty buffer offers the reload; it never replaces the buffer");
  // The app's own save reaches this watcher exactly like a stranger's write does
  // (`fs.watch` on the folder). The frame names the version on disk and the viewer knows
  // the version it wrote, so a frame naming that version is the editor's own save: no
  // Reload offer, no re-read, no save base moved to the past. That is the second half of
  // the false "changed on disk". The version is the test, not `self` alone: a second
  // window's save is a real change to this one, and it must still be answered.
  assert.match(handler, /frameStamp\.version === known\.version && !hasFilesystemIdentity\) return;/,
    "the frame that names the version this viewer wrote is its own save, and is dropped");
  assert.match(handler, /autoSaveRef\.current\?\.base\(\)/, "the known version is the machine's base, not a timestamp in a ref");
  // The preview's reload is for real changes only, as the note in the file says.
  assert.match(handler, /setHtmlPreviewRevision\(\(revision\) => revision \+ 1\)/);
});
