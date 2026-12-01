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
  // The app's one diff view lives in its own module now: the file panel, the Git
  // view and a comparison tab all paint through it. The rule it carries is the
  // same one F7 left behind — a gap is a marked band, in the unified column and
  // in the split grid alike.
  const viewer = await read("./DiffView.tsx");
  assert.match(viewer, /if \(row\.type === "gap"\) return \[\{ type: "gap", count: row\.count \}\];/);
  const gapLabels = viewer.match(/count === null \? "⋯" : diffGapLabel\(count, t\)/g) ?? [];
  assert.equal(gapLabels.length, 2, 'both layouts mark the lines the patch left out');
  assert.match(viewer, /className="file-diff-gap file-diff-split-span"/);
  const theme = await read("../app/native-theme.css");
  assert.match(theme, /\.patch-diff-gap \{/);
});

test("a diff's rows carry keys, so the list does not warn", async () => {
  // The renderer maps segments, and the collapsed "lines the patch left out" row
  // is one of them: a map that returns an unkeyed element is a console warning on
  // every diff, and a warning the app ships with is one nobody reads later. The
  // renderer moved out of the file viewer into `components/DiffView.tsx` with the
  // app's one diff view, and it now maps twice — the unified column's segments and
  // the split grid's rows — so the rule is read there, over both layouts.
  const viewer = await read("./DiffView.tsx");
  assert.match(viewer, /return <div className="file-diff-gap" key=\{si\}>/, "the unified gap row is keyed");
  assert.match(viewer, /return \(\s*<div key=\{si\}>/, "the block of lines is keyed");
  assert.match(viewer, /<div className=\{`file-diff-line\$\{kind\}`\} key=\{li\}>/, "every unified line is keyed");
  assert.match(viewer, /<div className="file-diff-gap file-diff-split-span" key=\{rowIndex\}>/, "the split gap band is keyed");
  assert.match(viewer, /<div className="file-diff-split-row" key=\{rowIndex\}>/, "every split row is keyed");
});


test("a code block's long lines wrap by default and the button turns that off (C10)", async () => {
  const source = await read("./MermaidBlock.tsx");
  assert.match(source, /const \[wrap, setWrap\] = useState\(true\);/);
  // The header's two controls became glyphs (2026-12), so the words left the strip: they are
  // the button's accessible name and its tooltip, in both states, and the pressed state is
  // still announced. A glyph with no name is the regression this pins.
  assert.match(source, /title=\{wrap \? t\("chat\.codeNoWrap"\) : t\("chat\.codeWrap"\)\}/);
  assert.match(source, /aria-label=\{wrap \? t\("chat\.codeNoWrap"\) : t\("chat\.codeWrap"\)\}/);
  assert.match(source, /aria-pressed=\{wrap\}/);
  assert.match(source, /<WrapIcon \/>/);
});

test("the code header's copy is a glyph that answers with a check for one second", async () => {
  const source = await read("./MermaidBlock.tsx");
  assert.match(source, /export const COPY_FEEDBACK_MS = 1000;/, "the check's stay is one second, and named");
  assert.match(source, /\{copied \? <CheckIcon \/> : <CopyIcon \/>\}/, "the glyph is the news");
  assert.match(source, /title=\{copied \? t\("i18n\.copied"\) : t\("i18n\.copy"\)\}/, "and the word is the tooltip");
  assert.match(source, /window\.setTimeout\(\(\) => \{[\s\S]*?\}, COPY_FEEDBACK_MS\);/, "the timer is the named one");
  assert.match(source, /copiedTimerRef\.current !== null\) window\.clearTimeout/, "a pending timer is cleared — on the next copy and on unmount");
  const icons = await read("./CodeBlockIcons.tsx");
  assert.match(icons, /aria-hidden="true"/, "the glyph is decoration; the button carries the word");
  assert.match(icons, /stroke="currentColor"/, "and it paints in the ink the control wears");
});
