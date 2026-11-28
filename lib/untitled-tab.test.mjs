import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// The tab bar's temp file (`Untitled-1`) and the URL a web "Open Folder" opens.
// The shell owns the tabs, the viewer owns the buffer, and the rules worth
// pinning are the small ones: the next name is one past the highest tab open
// (never a name already in use), the tab id stays out of the `file:<path>`
// namespace, and a project tab opens with its file list and takes the flag out
// of its own URL.

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const {
  buildProjectTabUrl,
  isUntitledTabId,
  nextUntitledIndex,
  stripFileListParam,
  untitledTabId,
  untitledIndexOfTabId,
} = await jiti.import("./untitled-tab.ts");

test("the next temp file is numbered past every tab open, so two tabs never share a name", () => {
  assert.equal(nextUntitledIndex([]), 1);
  assert.equal(nextUntitledIndex(["untitled:1"]), 2);
  // Closing Untitled-1 while Untitled-2 is open must not hand "Untitled-1" to a
  // second buffer: two tabs with one name is a tab bar nobody can read.
  assert.equal(nextUntitledIndex(["untitled:2", "file:/tmp/README.md"]), 3);
  assert.equal(nextUntitledIndex(["untitled:0", "untitled:10", "file:/tmp/notes.md"]), 11);
  assert.equal(nextUntitledIndex(["untitled:", "untitled:x", "untitled:1x"]), 1);
});

test("the count reads tab ids, because the label is translated", () => {
  // `未命名-1` is the same tab in Chinese. A counter that only understood the
  // English label would number the next buffer 1 as well, and two tabs would
  // wear one name.
  assert.equal(untitledIndexOfTabId("untitled:7"), 7);
  assert.equal(untitledIndexOfTabId("file:/tmp/a.ts"), null);
  assert.equal(untitledIndexOfTabId("untitled:0"), null);
  assert.equal(nextUntitledIndex(["untitled:4"]), 5);
  // The English label is accepted too, for a caller that has only the label.
  assert.equal(nextUntitledIndex(["Untitled-3"]), 4);
});

test("a temp tab's id lives beside, not inside, the file namespace", () => {
  assert.equal(untitledTabId(3), "untitled:3");
  assert.equal(isUntitledTabId("untitled:3"), true);
  assert.equal(isUntitledTabId("file:/tmp/a.txt"), false);
  assert.equal(isUntitledTabId(""), false);
});

test("the web's new project tab opens at the project, with the file list asked for", () => {
  const url = buildProjectTabUrl("/Users/lynx/My Project");
  const [path, query] = url.split("?");
  assert.equal(path, "/");
  const params = new URLSearchParams(query);
  assert.equal(params.get("cwd"), "/Users/lynx/My Project");
  assert.equal(params.get("files"), "1");
});

test("the flag leaves the URL once it has been applied, and the query is clean", () => {
  assert.equal(stripFileListParam("?cwd=%2Frepo&files=1"), "?cwd=%2Frepo");
  // Nothing left behind, not even a bare `?`.
  assert.equal(stripFileListParam("?files=1"), "");
  assert.equal(stripFileListParam("?session=abc"), "?session=abc");
  assert.equal(stripFileListParam(""), "");
});
