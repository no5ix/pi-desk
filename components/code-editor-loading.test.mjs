import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./CodeEditor.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");

/**
 * A read that has not answered has no text.
 *
 * The viewer's content is its placeholder — an empty string — while a file's first read
 * is in flight. On a dev server that window is long (a route compiled on first use), and
 * an editor that mounts, or remounts, inside it is handed the placeholder as its `value`.
 * Copying that over a buffer is a blank editor for a file that has content, and by the
 * buffer-diffing rule below it is a *dirty* blank: the tab wears an unsaved mark for text
 * nobody typed, and pressing Save writes an empty file over the real one.
 */
test("a read in flight leaves the buffer alone", () => {
  assert.match(source, /loading\?: boolean;/, "the caller says when the file's text is not known yet");
  assert.match(source, /loading = false,/, "and the editor defaults to showing what it is given");
  assert.match(source, /const loadingRef = useRef\(loading\);/, "read from effects that must not re-run");
  assert.match(
    source,
    /if \(loadingRef\.current\) \{[\s\S]*?\n    \}\n[\s\S]*?const current = model\.getValue\(\);/,
    "the buffer effect stops before the placeholder reaches the model",
  );
});
