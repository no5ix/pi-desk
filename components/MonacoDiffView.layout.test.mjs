import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./MonacoDiffView.tsx", import.meta.url), "utf8");

test("the Diff tab paints the layout the app-wide setting chose, in Split and Unified", () => {
  // The reader switches Split/Unified once, in the header's menu, and the file
  // panel's Diff tab is a diff of the same repository: it reads the app-wide
  // setting through the hook (never a local switch), and the setting moves the
  // live widget through `updateOptions`, so a switch keeps the reader's scroll.
  assert.match(source, /from "@\/hooks\/useDiffViewMode"/);
  assert.doesNotMatch(source, /setMode\s*[=:,}]/, "the Diff tab carries no layout switch of its own");
  assert.match(source, /editor\.updateOptions\(\{ renderSideBySide: sideBySide \} as never\)/);
});

test("the layout is decided on the panel's measured box, not the window", () => {
  // Monaco's own rule (`renderSideBySideInlineBreakpoint`, default 900px) is
  // wider than a file panel, and the layout's phone clamp is a viewport rule;
  // the diff lives in a panel. Both made a Split setting render one merged
  // column in a panel narrower than the window (measured: inline at 620px,
  // 520px and 360px). So Monaco's rule is switched off and the widget's own box
  // is measured.
  assert.match(source, /renderSideBySideInlineBreakpoint: 0/);
  assert.match(source, /new ResizeObserver\(/, "the panel's box is measured");
  assert.match(source, /const \[hostWidth, setHostWidth\] = useState\(0\)/);
  // The phone keeps the app's own clamp: two columns are not painted on a phone.
  assert.match(source, /const isMobile = useIsMobile\(\)/);
  assert.match(
    source,
    /const sideBySide = mode === "split"\s*\n\s*&& !isMobile\s*\n\s*&& \(hostWidth === 0 \|\| hostWidth >= DIFF_SPLIT_MIN_WIDTH\)/,
  );
  // A box narrower than two readable columns folds to one (the reference app's
  // number), and the layout effect re-layouts when the box changes.
  assert.match(source, /const DIFF_SPLIT_MIN_WIDTH = 300;/);
  assert.match(source, /editor\.layout\(\);\s*\n\s*\}, \[sideBySide, ready, hostWidth\]/);
});

test("a whitespace-only change is marked, as git and the app's diff stat count it", () => {
  // `git diff` counts a trailing-space change as a real one, and the app's
  // changed-files list shows the file; Monaco's default ignores whitespace, so
  // the reader opened a file the list called modified and saw no marks.
  assert.match(source, /ignoreTrimWhitespace: false/);
});

test("the widget follows the panel", () => {
  // The panel opens, resizes, splits and expands. A diff laid out on the box the
  // host had at mount is a diff laid out for a box it no longer has.
  assert.match(source, /automaticLayout: true/);
});

test("the widget is created once per file and the content arrives as models", () => {
  // A refresh of the same file swaps the models and keeps the widget, so the
  // reader's scroll, expanded regions and split ratio survive a watcher's
  // refetch. `originalEditable` stays false: the left pane is a baseline.
  assert.match(source, /monaco\.editor\.createDiffEditor\(/);
  assert.match(source, /editor\.setModel\(\{ original: created\[0\], modified: created\[1\] \}\)/, "one atomic pair per file, handed to the editor in one call");
  assert.match(source, /originalEditable: false/);
});

test("the diff starts with the editor record's padding", () => {
  // Monaco's diff default is zero bottom padding. The normal editor's record
  // supplies the 8px top/bottom padding, so the last diff line has the same
  // clearance instead of sitting against the panel's bottom edge.
  assert.ok(source.includes("const options = diffEditorOptionsOf("));
  assert.ok(source.includes("editorOptionsOf(readEditorSettings(),"));
  assert.ok(source.includes("createDiffEditor(hostRef.current, {"));
  assert.ok(source.includes("...options,"));
  assert.match(source, /wordWrap: "off"/, "the record must not re-enable wrapped diff rows");
});

test("a pair's two documents are tokenized as the two files they are", () => {
  // "Select for Compare" is a gesture across kinds of file: `config.json` beside
  // `schema.ts` is one pair and two languages. Painting the right file in the left
  // one's tokenizer is a second file the reader cannot read.
  assert.match(source, /modifiedPath\?: string \| null;/, "the view is told the right file");
  assert.match(source, /const modifiedLanguage = modifiedPath \? languageForPath\(modifiedPath\) : language;/);
  assert.match(source, /function loadMonacoForDiff\(languages: readonly string\[\]\)/, "both tokenizers are loaded");
  assert.match(source, /unique\.map\(loadLanguageTokenizer\)/, "and a pair of one language is loaded once");
  assert.match(source, /const sidePath = side === "modified" \? \(modifiedPath \?\? filePath\) : filePath;/,
    "the right model is addressed by the right path");
  assert.match(source, /sideLanguage,/);
  assert.match(source, /\[filePath, modifiedPath, languageKey\]/,
    "the widget is rebuilt for a pair whose languages changed, and the key is a string, not a fresh array");
});

test("Monaco core readiness is independent of tokenizer readiness", () => {
  const loader = source.match(/function loadMonacoForDiff\([\s\S]*?\n\}/)?.[0] ?? "";
  assert.ok(loader, "the shared diff loader exists");
  assert.match(loader, /void Promise\.all\(unique\.map\(loadLanguageTokenizer\)\)/);
  assert.doesNotMatch(loader, /await tokenizers|await Promise\.all\(unique\.map\(loadLanguageTokenizer\)\)/);
  assert.match(source, /export function preloadMonacoDiffForPaths\(paths: readonly string\[\]\)/);
});

test("both editor surfaces use Monaco's direct shared entry, without a local HMR barrel", async () => {
  const codeEditor = await read("./CodeEditor.tsx");
  const entry = 'monaco-editor/esm/vs/editor/edcore.main';
  assert.match(codeEditor, new RegExp('import\\("' + entry.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\test("both editor surfaces use Monaco's direct shared entry, without a local HMR barrel", async () => {
  const codeEditor = await read("./CodeEditor.tsx");
  assert.match(codeEditor, /import\("@\/lib\/editor\/monaco-entry"\)/);
  assert.match(source, /import\("@\/lib\/editor\/monaco-entry"\)/);
});') + '"\\)'));
  assert.match(source, new RegExp('import\\("' + entry.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\test("both editor surfaces use Monaco's direct shared entry, without a local HMR barrel", async () => {
  const codeEditor = await read("./CodeEditor.tsx");
  assert.match(codeEditor, /import\("@\/lib\/editor\/monaco-entry"\)/);
  assert.match(source, /import\("@\/lib\/editor\/monaco-entry"\)/);
});') + '"\\)'));
  assert.doesNotMatch(codeEditor, /@\\/lib\\/editor\\/monaco-entry/);
  assert.doesNotMatch(source, /@\\/lib\\/editor\\/monaco-entry/);
});
