import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = async (path) => (await readFile(new URL(path, import.meta.url), "utf8")).replace(/\r\n/g, "\n");

test("a phone reads a patch in one column, whatever the diff view setting says (F7)", async () => {
  const source = await read("./MessageView.tsx");
  assert.match(source, /function usePatchLayout\(\): "split" \| "unified" \{[\s\S]*?return isMobile \? "unified" : mode;/);
  assert.match(source, /function ApplyPatchDiffView[\s\S]*?const mode = usePatchLayout\(\);/);
  assert.match(source, /function SplitPatchView[\s\S]*?const mode = usePatchLayout\(\);/);
});

test("the lines a diff leaves out between hunks are marked in both layouts and in the file viewer (F7)", async () => {
  const message = await read("./MessageView.tsx");
  assert.match(message, /if \(row\.type === "gap"\) return \[<DiffGapRow key=\{`\$\{rowIndex\}-g`\} count=\{row\.count\} \/>\];/);
  assert.match(message, /return <DiffGapRow key=\{rowIndex\} count=\{row\.count\} spanBoth \/>;/);
  assert.match(message, /count === null \? "⋯" : diffGapLabel\(count, t\)/);
  const viewer = await read("./FileViewer.tsx");
  assert.match(viewer, /if \(row\.type === "gap"\) return \[\{ type: "gap", count: row\.count \}\];/);
  assert.match(viewer, /seg\.count === null \? "⋯" : diffGapLabel\(seg\.count, t\)/);
  const theme = await read("../app/native-theme.css");
  assert.match(theme, /\.patch-diff-gap \{/);
});

test("a diff's rows carry keys, so the list does not warn", async () => {
  // The renderer maps segments, and the collapsed "lines the patch left out" row
  // is one of them: a map that returns an unkeyed element is a console warning on
  // every diff, and a warning the app ships with is one nobody reads later.
  const viewer = await read("./FileViewer.tsx");
  assert.match(viewer, /if \(seg\.hidden\) \{\s*const result = \(\s*<div key=\{si\} className="file-diff-gap">/, "the gap row is keyed");
  assert.match(viewer, /return <div key=\{si\}>\{lines\}<\/div>;/, "the block of lines is keyed");
  assert.match(viewer, /<div\n              key=\{li\}\n              className=\{`file-diff-line/);
});


test("a code block's long lines wrap by default and the button turns that off (C10)", async () => {
  const source = await read("./MermaidBlock.tsx");
  assert.match(source, /const \[wrap, setWrap\] = useState\(true\);/);
  assert.match(source, /\{wrap \? t\("chat\.codeNoWrap"\) : t\("chat\.codeWrap"\)\}/);
});
