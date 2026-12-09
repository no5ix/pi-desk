import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The shell's tab bar is wider than the shell's editors. One `Tab[]` lists files,
// terminals, artifacts, side chats and the Git view, and three of those carry a
// `filePath`: a terminal tab's is the shell's cwd, the Git view's is the project. So
// "has a path" is not "is a document", and the panel's content renderer has to know
// the difference.
//
// It used to ask only `tab.filePath || tab.kind === "untitled"`. A load that restored
// a terminal tab (the panel keeps its tabs in sessionStorage) therefore mounted a text
// viewer for a *directory*, and the viewer's dirty report named a tab id the shell has
// no file tab for. The shell answered that report with a new tab array — `prev.map` is
// a new array on every call — the array rendered the shell, the render handed the
// viewer a fresh report callback, and the effect fired again. React called it
// "Maximum update depth exceeded" and the page spent every frame in that cycle, with
// the Git panel's own reads caught in the same flush.

const source = (await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const viewerSource = (await readFile(new URL("./FileViewer.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const tabState = (await readFile(new URL("./file-tab-state.ts", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

function bodyBlock() {
  const start = source.indexOf("const renderPanelGroupBody = (group: EditorGroup) => {");
  const end = source.indexOf("\n  };\n", start);
  assert.notEqual(start, -1, "the panel's content renderer is there");
  assert.notEqual(end, -1, "and it is a function with an end");
  return source.slice(start, end);
}

test("a column shows a viewer for an editor tab, not for any tab with a path", () => {
  const block = bodyBlock();
  assert.match(
    block,
    /const editorTab = !shellTab && tab && \(tab\.kind === "untitled" \|\| \(!tab\.kind && tab\.filePath\)\) \? tab : null;/,
    "an editor is a file tab (no kind) with a path, or a temp buffer; a terminal, Git, artifact or side tab is not",
  );
  assert.match(block, /if \(!content && editorTab\) \{/, "the viewer branch is gated on that");
  assert.match(block, /filePath=\{editorTab\.filePath\}/, "and the viewer reads the editor tab it was gated on");
  assert.equal(block.match(/<FileViewer/g)?.length, 1, "one viewer in the renderer, per column");
  assert.doesNotMatch(block, /if \(tab && \(tab\.filePath \|\| tab\.kind === "untitled"\)\)/,
    "the path-alone gate is gone: it is what read a directory");
});

test("a comparison tab hands the viewer the whole pair", () => {
  // "Select for Compare" then "Compare with X" is the workflow, and the tab it
  // opens carries the pair: the baseline on the tab's `compareWith`, the file in
  // the panel's body. The viewer is the one that reads `/api/files/compare`, and
  // a renderer that hands it only the left side opens a plain text editor — the
  // second press of the workflow drawing the first press's file, which is the
  // failure `lib/file-compare-ui.ts` names in its own header.
  const block = bodyBlock();
  assert.match(block, /compareWith=\{editorTab\.compareWith\}/,
    "the comparison's second path travels with the file's own props, into the viewer");
  assert.match(viewerSource, /compareWith\?: string \| null;/, "and the viewer takes it as a prop");
});
test("a terminal tab's column mounts the shell, and mounts no viewer for it", () => {
  const block = bodyBlock();
  const shellGate = block.indexOf('const shellTab = tabId ? shells.find((item) => item.id === tabId) ?? null : null;');
  const viewerGate = block.indexOf("if (!content && editorTab) {");
  assert.notEqual(shellGate, -1,
    "the column knows which of its shells it is showing: one pty, mounted by the one column that holds the tab — that is what lets a shell sit in a split column beside a document");
  assert.notEqual(viewerGate, -1, "the editor branch is there");
  assert.ok(shellGate < viewerGate,
    "the shell is known before the editor gate: the panel's tab record carries the shell's cwd as a filePath, so the editor branch would take it");
  assert.match(block, /className="panel-terminal-host"/, "the shell's host is inside this column, not a layer under all of them");
  assert.match(block, /hidden=\{shell\.id !== group\.activeTabId\}/,
    "a shell the column is not showing is hidden, not unmounted: its command keeps running");
  assert.equal(block.match(/<FileViewer/g)?.length, 1, "and the column still mounts one viewer, for an editor tab");
});

test("an answer with no tab behind it changes nothing, in the tab-state module", () => {
  // One rule, in the module the shell delegates to, so a future caller cannot restore
  // the loop by writing `prev.map` inline.
  assert.match(tabState, /export function setTabDraft\(tabs: Tab\[\], tabId: string, draft: string \| null\): Tab\[\] \{\s*const current = tabs\.find\(\(tab\) => tab\.id === tabId\);\s*const dirty = draft !== null;\s*if \(!current \|\| \(current\.draft === draft && Boolean\(current\.dirty\) === dirty\)\) return tabs;/);
  assert.match(tabState, /return tabs\.map\(\(tab\) => \(tab\.id === tabId \? \{ \.\.\.tab, draft, dirty \} : tab\)\);/,
    "the buffer's report carries the flag: they are one fact, and a flag reported on its own was a flag a tab switch never received");
  assert.match(tabState, /export function setTabDirty\(tabs: Tab\[\], tabId: string, dirty: boolean\): Tab\[\] \{\s*const current = tabs\.find\(\(tab\) => tab\.id === tabId\);\s*if \(!current \|\| Boolean\(current\.dirty\) === dirty\) return tabs;/);
  for (const name of ["setTabDraft", "setTabDirty"]) {
    const start = tabState.indexOf(`export function ${name}`);
    const block = tabState.slice(start, tabState.indexOf("\n}", start) + 2);
    assert.doesNotMatch(block, /return tabs\.map\([\s\S]*?return tabs;/, `${name} never answers a new array for a tab it does not know`);
  }
  assert.match(source, /setFileTabs\(\(prev\) => setTabDraft\(prev, tabId, draft\)\);/);
  assert.match(source, /setFileTabs\(\(prev\) => setTabDirty\(prev, tabId, dirty\)\);/);
});

test("the viewer reports the dirty flag on the flag, not on the shell's callback identity", () => {
  // The shell hands the report as a fresh arrow per render (it closes over the tab), so
  // a report effect that lists the callback in its dependencies re-fires on every shell
  // render. The report goes through a ref, as the viewer's state report already does.
  assert.match(viewerSource, /const onDirtyChangeRef = useRef\(onDirtyChange\);/);
  assert.match(viewerSource, /onDirtyChangeRef\.current = onDirtyChange;/);
  assert.match(viewerSource, /useEffect\(\(\) => \{\s*onDirtyChangeRef\.current\?\.\(dirty\);\s*\}, \[dirty\]\);/,
    "the effect answers to `dirty` alone");
  assert.doesNotMatch(viewerSource, /\}, \[dirty, onDirtyChange\]\);/,
    "the callback is not a dependency: a fresh closure per render is a report per render");
});
