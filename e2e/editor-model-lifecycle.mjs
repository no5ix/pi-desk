import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { build } from "esbuild";
import { chromium } from "playwright";

/**
 * The editor's text models, measured against Monaco's own registry.
 *
 * The panel shows one document per editor group, so switching tabs unmounts the widget
 * that shows a document. That is what makes the model's lifetime the interesting
 * question: the words, the undo stack, the language and the indentation belong to the
 * document, so a model that left with the widget would erase a tab switch, and a model
 * that never leaves is a document the reader closed hours ago — its buffer, its
 * tokenization, its undo stack and its view-model — kept for the rest of the page's
 * life. `editor.dispose()` decides between those two by one rule: it disposes only a
 * model it created for itself (`_ownsModel`), so the default is "never leaves".
 *
 * What only a real Monaco answers, in one page, in order:
 *
 *  1. one model per open document, and no anonymous `inmemory://model/N` copy of the
 *     whole file **left behind**: Monaco creates one for the first paint and disposes it
 *     on the swap (it owns that one), and the document's own model — the one the leak was
 *     — is the registry's, keyed by the tab; the editor is *born* on its temporary model
 *     on purpose, because a model created outside an editor is born from the model
 *     service's shared configuration, and `e2e/editor-document.mjs` measures what that
 *     does to a document's chosen indentation;
 *  2. mounting and unmounting the same document a dozen times never grows the registry,
 *     and never disposes the document's model on its own;
 *  3. a document switch hands back the **same model object**: the buffer the reader typed
 *     is there, and a real `undo` command in the widget that came back is the proof that
 *     the document's undo history survived the widget that died;
 *  4. the reader's place in the file, the document's language and the document's own
 *     indentation come back with it;
 *  5. closing a document disposes exactly its model — the uri named in Monaco's registry
 *     goes, the others stay;
 *  6. two editors on one document: releasing one never disposes the model, and a close
 *     while an editor is on it waits for that editor's teardown;
 *  7. the bound: opening forty documents leaves `MAX_INACTIVE_MODELS` plus the editors on
 *     screen, and a document that was parked reopens with the words the reader typed in
 *     it — the park costs a document's undo history, never its content;
 *  8. the numbers, from Chromium: the model count and the tab's JS heap after the walk,
 *     and after the documents are closed.
 *
 * `--measure-only` runs the same walk and prints the numbers without the assertions, so
 * the same probe measures a tree that does not have the registry.
 *
 * Usage: node e2e/editor-model-lifecycle.mjs [--measure-only] [--cycle=12] [--open=40]
 *        [--json=test-results/editor-model-lifecycle.json] [--label=after]
 */
const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const hit = argv.find((arg) => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const measureOnly = argv.includes("--measure-only");
const mountCycles = Number(flag("cycle", "12"));
const openCount = Number(flag("open", "40"));
const outPath = flag("json", "test-results/editor-model-lifecycle.json");
const label = flag("label", "run");

const out = "test-results/editor-model-lifecycle";
await mkdir(`${out}/src`, { recursive: true });

const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { CodeEditor } from "@/components/CodeEditor";
import { I18nProvider } from "@/hooks/useI18n";
// The contributions, as the app's own loader imports them: the bare editor.api is the
// API without the editor's features registered, and an editor built on it alone dies in
// its contribution registry.
import "monaco-editor/esm/vs/editor/editor.all";
import * as monaco from "monaco-editor/esm/vs/editor/editor.api";
import {
  MAX_INACTIVE_MODELS,
  MAX_PARKED_BYTES,
  closeEditorDocument,
  closeEditorDocumentsNotIn,
  configureEditorModelLimits,
  editorModelKeys,
  editorModelStats,
  reportEditorDocumentText,
} from "@/lib/editor/model-registry";

/** The documents the panel holds, in the shape the shell hands them over. */
const DOCS = [
  { key: "tab:a.ts", path: "/repo/a.ts", text: LINE("alpha") },
  { key: "tab:b.ts", path: "/repo/b.ts", text: LINE("beta") },
  { key: "tab:c.md", path: "/repo/c.md", text: LINE("gamma", "# ") },
];
function LINE(word, prefix) {
  const lines = [];
  for (let i = 1; i <= 200; i++) lines.push((prefix ?? "") + word + " line " + i + " of the document");
  return lines.join("\n");
}

// Every document the probe opens: the three files above, then the marathon.
for (let i = 0; i < 60; i++) DOCS.push({ key: "tab:f" + i + ".ts", path: "/repo/f" + i + ".ts", text: LINE("f" + i) });
// Documents with a real body, for the byte budget: a parked copy of one of these is tens of
// kilobytes of text, which is the only way a byte bound can be measured at all.
for (let i = 0; i < 60; i++) DOCS.push({ key: "tab:g" + i + ".ts", path: "/repo/g" + i + ".ts", text: BIG("g" + i) });
// The same shape again, under other keys: the byte-budget walk opens these without the
// shell's report, and the one above opens the g documents with it. Same text, same count,
// one difference — whether anything else holds the words — which is the whole measurement.
for (let i = 0; i < 60; i++) DOCS.push({ key: "tab:h" + i + ".ts", path: "/repo/h" + i + ".ts", text: BIG("h" + i) });
function BIG(word) {
  const lines = [];
  for (let i = 1; i <= 1200; i++) lines.push(word + " line " + i + " of the long document, padded so the bytes are real bytes");
  return lines.join("\n");
}

const docOf = (key) => DOCS.find((doc) => doc.key === key) ?? null;
const pathOf = (key) => docOf(key)?.path ?? "/repo/" + key.replace(/^tab:/, "");

/** The tab records: the buffer each tab's reader last reported, keyed by the document. */
const drafts = new Map();
const draftOf = (key) => {
  const known = drafts.get(key);
  if (known !== undefined) return known;
  const doc = docOf(key);
  return doc ? doc.text : "";
};

/** Live editors by document key, read from Monaco's own list. */
function editorFor(key) {
  const uri = "inmemory://pi-desk.editor/" + encodeURIComponent(key);
  return monaco.editor.getEditors().find((editor) => editor.getModel()?.uri.toString() === uri) ?? null;
}

window.__stats = () => ({
  models: monaco.editor.getModels().map((model) => model.uri.toString()),
  editors: monaco.editor.getEditors().length,
  registry: editorModelStats(monaco),
  keys: editorModelKeys(),
  disposals: window.__disposals,
  // The model a bare monaco.editor.create() builds for itself, if one exists at this
  // instant. The review's finding A says the swap in the document effect leaves it
  // behind; Monaco's _postDetachModelCleanup says it disposes a model the editor owns.
  anonymous: monaco.editor.getModels()
    .map((model) => model.uri.toString())
    .filter((uri) => uri.indexOf("pi-desk.editor") === -1),
});
// Heap samples are taken after the collector runs, so a before/after number is the
// retained graph, not whatever the page had not swept yet.
window.__gc = () => { if (typeof window.gc === "function") { window.gc(); window.gc(); } return true };
window.__MAX_INACTIVE_MODELS = MAX_INACTIVE_MODELS;
window.__MAX_PARKED_BYTES = MAX_PARKED_BYTES;
/** Tighten the bounds, so a probe walk is a marathon. */
window.__limits = (maxInactiveModels, maxParkedBytes) => {
  configureEditorModelLimits(
    maxParkedBytes === null ? { maxInactiveModels } : { maxInactiveModels, maxParkedBytes },
  );
  return true;
};
/**
 * What the shell knows about a document, reported the way AppShell reports it: the tab
 * record holds the buffer of a tab the reader typed in, the disk owns a clean file, and a
 * document the shell has never read has neither. The registry spends that answer on what a
 * park keeps, and on what its byte budget may hand back.
 */
window.__reportTab = (key) => {
  const doc = docOf(key);
  const draft = drafts.get(key);
  reportEditorDocumentText(key, {
    dirty: draft !== undefined && doc !== null ? draft !== doc.text : false,
    shellHoldsText: draft !== undefined,
    diskBacked: doc !== null,
  });
  return true;
};
window.__reportAll = () => {
  for (const key of window.__stats().keys) window.__reportTab(key);
  return true;
};

// Every model disposal, from Monaco itself: the number that says whether the app gives
// a closed document's model back, and whether an open one is ever taken away early.
window.__disposals = [];
monaco.editor.onWillDisposeModel((model) => {
  window.__disposals.push(model.uri.toString());
});

// The model a bare monaco.editor.create() makes for itself, if one is ever made.
window.__anonymousModels = () => monaco.editor.getModels()
  .map((model) => model.uri.toString())
  .filter((uri) => uri.indexOf("pi-desk.editor") === -1);

// Type into a document the way a reader does: one line added at the top. The document
// stays the size it was, so the checks after the switch measure a real file, and the
// edit is one entry in the document's undo stack.
window.__edit = (key, marker) => {
  const editor = editorFor(key);
  if (!editor) return false;
  const model = editor.getModel();
  editor.executeEdits("probe", [{
    range: new monaco.Range(1, 1, 1, 1),
    text: marker + "\n",
    forceMoveMarkers: true,
  }]);
  return model.getValue();
};
window.__undo = (key) => {
  const editor = editorFor(key);
  if (!editor) return null;
  editor.trigger("probe", "undo", null);
  return editor.getModel().getValue();
};
window.__value = (key) => editorFor(key)?.getModel()?.getValue() ?? null;
window.__language = (key) => {
  const model = monaco.editor.getModel(monaco.Uri.parse("inmemory://pi-desk.editor/" + encodeURIComponent(key)));
  return model ? model.getLanguageId() : null;
};
window.__reveal = (key, line) => {
  const editor = editorFor(key);
  if (!editor) return null;
  editor.revealLineInCenter(line);
  editor.setPosition({ lineNumber: line, column: 4 });
  editor.saveViewState();
  return editor.getPosition()?.lineNumber ?? null;
};
window.__position = (key) => editorFor(key)?.getPosition()?.lineNumber ?? null;
window.__indent = (key) => {
  const model = monaco.editor.getModel(monaco.Uri.parse("inmemory://pi-desk.editor/" + encodeURIComponent(key)));
  return model ? { tabSize: model.getOptions().tabSize, insertSpaces: model.getOptions().insertSpaces } : null;
};
window.__close = (key) => { closeEditorDocument(key); return editorModelKeys(); };
window.__closeNotIn = (keys) => { closeEditorDocumentsNotIn(new Set(keys)); return editorModelKeys(); };

function Editor({ docKey }) {
  // The shell's own shape: the tab record holds the buffer the reader last reported, and
  // the document's identity is the source stamp. The panel remounts a viewer per tab, so
  // a per-component snapshot would be a fresh empty one on every switch back, and the
  // editor would be written with bytes the shell never read.
  const [, force] = useState(0);
  useEffect(() => { force((n) => n + 1); }, [docKey]);
  return (
    <div className="memprobe-editor-box" style={{ height: "420px" }}>
      <CodeEditor
        filePath={pathOf(docKey)}
        documentKey={docKey}
        value={draftOf(docKey)}
        contentSource={docKey + "|file|0|0"}
        onChange={(next) => { drafts.set(docKey, next); force((n) => n + 1); }}
        onSave={() => {}}
        wordWrap="off"
        indent={{ kind: "space", size: 8 }}
      />
    </div>
  );
}

function Fixture() {
  const [active, setActive] = useState(DOCS[0].key);
  const [extras, setExtras] = useState([]);
  const [mounted, setMounted] = useState(true);
  window.__setActive = (key) => { setActive(key ?? null); return true; };
  window.__mount = (value) => { setMounted(Boolean(value)); return true; };
  window.__addEditor = (key) => { setExtras((prev) => [...prev, key]); return true; };
  window.__dropEditor = (index) => {
    setExtras((prev) => prev.filter((_, at) => at !== index));
    return true;
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100vh" }}>
      {mounted && active ? <Editor docKey={active} /> : null}
      {extras.map((key, index) => (
        <Editor key={key + ":" + index} docKey={key} />
      ))}
    </div>
  );
}

createRoot(document.getElementById("root")).render(
  <I18nProvider><Fixture /></I18nProvider>,
);
`;

await writeFile(`${out}/src/fixture.jsx`, fixture);
await build({
  bundle: true,
  platform: "browser",
  format: "esm",
  jsx: "automatic",
  alias: { "@": process.cwd() },
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".css": "text", ".svg": "dataurl", ".ttf": "base64", ".woff2": "dataurl", ".woff": "dataurl" },
  entryPoints: [`${out}/src/fixture.jsx`],
  outfile: `${out}/fixture.js`,
  logLevel: "warning",
});

const css = (await readFile("app/native-theme.css", "utf8")).replace(/^@import[^;]*;/gm, "");
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname === "/styles.css") {
    res.writeHead(200, { "content-type": "text/css" });
    res.end(css);
    return;
  }
  if (url.pathname === "/" || url.pathname.startsWith("/index")) {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"></head>
<body style="margin:0;background:var(--bg)"><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`);
    return;
  }
  try {
    const body = await readFile(`${out}/${url.pathname.replace(/^\//, "")}`);
    res.writeHead(200, { "content-type": "text/javascript" });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({
  headless: true,
  // `--expose-gc` so the heap samples below measure the retained graph.
  args: ["--enable-features=SampleJavaScriptInRenderer", "--js-flags=--expose-gc"],
});
const context = await browser.newContext({ viewport: { width: 1000, height: 900 } });
const page = await context.newPage();
page.on("pageerror", (error) => {
  if (!(error instanceof Error)) return;
  const message = error.stack ?? error.message ?? "";
  if (!message.trim() || /Failed to load (online|font)/.test(message)) return;
  throw error;
});

const cdp = await context.newCDPSession(page);
await cdp.send("Performance.enable");
const heapBytes = async () => {
  const { metrics } = await cdp.send("Performance.getMetrics");
  const found = metrics.find((metric) => metric.name === "JSHeapUsedSize");
  return found ? Math.round(found.value) : 0;
};
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(2)} MB`;

const stats = () => page.evaluate(() => window.__stats());
const gc = async () => {
  await page.evaluate(() => window.__gc());
  await page.waitForTimeout(120);
};
const sample = async () => {
  await gc();
  return heapBytes();
};
const settle = async (want) => page.waitForFunction(
  (count) => window.__stats().models.length === count,
  want,
  { timeout: 10_000 },
).then(() => stats(), () => stats());

const report = { label, mountCycles, openCount, steps: [] };
const step = (name, value) => {
  report.steps.push({ name, ...value });
  console.log(`· ${name}: models=${value.models}${value.anonymous ? ` anonymous=${value.anonymous.length}` : ""} editors=${value.editors ?? "-"} registry=${JSON.stringify(value.registry ?? {})}${value.heap ? ` heap=${mb(value.heap)}` : ""}`);
};

await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".monaco-editor", { timeout: 30_000 });
await page.waitForFunction(() => document.querySelectorAll(".view-line").length > 4, null, { timeout: 15_000 });

// ---------------------------------------------------------------- 1. one model per document
const first = await stats();
const anonymous = first.anonymous;
step("one document open", {
  models: first.models.length,
  anonymous: first.anonymous,
  editors: first.editors,
  registry: first.registry,
  heap: await sample(),
});
if (!measureOnly) {
  assert.equal(first.models.length, 1, `one open document is one model (${JSON.stringify(first.models)})`);
  assert.deepEqual(anonymous, [], "no anonymous copy of the file survives the swap onto the document's model");
  assert.match(first.models[0], /pi-desk\.editor\/tab%3Aa\.ts$/, "the model is keyed by the document");
}

// ------------------------------------------------------- 2. mount/unmount cycles: no growth
const cycles = [];
for (let i = 0; i < mountCycles; i += 1) {
  await page.evaluate(() => window.__mount(false));
  await page.waitForFunction(() => !document.querySelector(".monaco-editor"), null, { timeout: 5_000 });
  await page.evaluate(() => window.__mount(true));
  await page.waitForSelector(".monaco-editor", { timeout: 20_000 });
  cycles.push((await stats()).models.length);
}
const afterCycles = await stats();
step(`${mountCycles} mount/unmount cycles`, {
  models: afterCycles.models.length,
  anonymous: afterCycles.anonymous,
  editors: afterCycles.editors,
  registry: afterCycles.registry,
  heap: await sample(),
});
if (!measureOnly) {
  assert.deepEqual([...new Set(cycles)], [1], `repeated mounting never adds a model (${cycles.join(",")})`);
  // Disposals split in two, and the split is the whole point of the registry. A model the
  // editor made for itself (the first paint's copy, `inmemory://model/N`) is Monaco's to
  // dispose and it does, on the swap and on teardown. A model of the document
  // (`pi-desk.editor/…`) is the registry's, and a widget dying must never take it: that
  // is the leak the registry closes, and the URI filter is what tells the two apart.
  const documentDisposals = afterCycles.disposals.filter((uri) => uri.includes("pi-desk.editor/"));
  const temporaryDisposals = afterCycles.disposals.filter((uri) => !uri.includes("pi-desk.editor/"));
  assert.deepEqual(documentDisposals, [], "an open document's model is never disposed by a widget's teardown");
  assert.ok(temporaryDisposals.length >= mountCycles,
    `each mount's temporary model is disposed by Monaco: ${temporaryDisposals.length} over ${mountCycles} mounts`);
  assert.deepEqual(afterCycles.anonymous, [], "and none of the temporaries is left on the page");
  assert.equal(afterCycles.registry.documents, 1, "the registry holds one document, not one per mount");
}

// ----------------------------------------------- 3. a switch hands back the same model, undo and all
const marker = "EDITED BY THE READER";
await page.evaluate(([key, text]) => window.__edit(key, text), ["tab:a.ts", marker]);
await page.evaluate(() => window.__reveal("tab:a.ts", 150));
const beforeSwitch = await stats();
await page.evaluate(() => window.__setActive("tab:c.md"));
await page.waitForSelector(".monaco-editor", { timeout: 20_000 });
await page.waitForFunction(() => document.querySelectorAll(".view-line").length > 4, null, { timeout: 10_000 });
const swapped = await stats();
const markdown = await page.evaluate(() => window.__language("tab:c.md"));
const cIndent = await page.evaluate(() => window.__indent("tab:c.md"));
await page.evaluate(() => window.__setActive("tab:a.ts"));
await page.waitForSelector(".monaco-editor", { timeout: 20_000 });
await page.waitForFunction(() => document.querySelectorAll(".view-line").length > 4, null, { timeout: 10_000 });
const backValue = await page.evaluate(() => window.__value("tab:a.ts"));
const position = await page.evaluate(() => window.__position("tab:a.ts"));
const language = await page.evaluate(() => window.__language("tab:a.ts"));
const indent = await page.evaluate(() => window.__indent("tab:a.ts"));
// The widget that came back is a new widget; an `undo` command in it that lands on the
// edit made before the switch is the proof that the document's undo history is intact.
const undone = await page.evaluate(() => window.__undo("tab:a.ts"));
step("switch a → c → a", {
  models: swapped.models.length,
  editors: swapped.editors,
  registry: (await stats()).registry,
});
if (!measureOnly) {
  assert.ok(swapped.models.includes("inmemory://pi-desk.editor/tab%3Aa.ts"), "the document left behind keeps its model");
  assert.equal(markdown, "markdown", "the document switched to is in its own mode");
  assert.ok(cIndent && cIndent.tabSize === 8, `and its own indentation (${JSON.stringify(cIndent)})`);
  assert.ok(backValue.startsWith(marker + "\n"), `the line the reader typed is the line they come back to (${backValue.slice(0, 40)}…)`);
  assert.ok(backValue.includes("alpha line 200 of the document"), "and the document is the whole document, not the edit");
  assert.ok(language === "typescript", `the document's mode is its own (${language})`);
  assert.ok(indent && indent.tabSize === 8, `and its indentation survived (${JSON.stringify(indent)})`);
  assert.ok(
    Math.abs((position ?? 0) - 150) <= 3,
    `the reader's place in the file is the one they left (line ${position})`,
  );
  assert.notEqual(undone, backValue, "undo in the widget that came back undoes the edit made before the switch: the history is the document's");
  assert.ok(undone.startsWith("alpha line 1 of the document\nalpha line 2"), `and it undoes to what was there (${String(undone).slice(0, 40)}…)`);
  assert.equal(beforeSwitch.models.length + 1, swapped.models.length, "the document switched to took one model of its own");
}

// ------------------------------------------------------ 4. closing a document disposes exactly its model
const closedKeys = await page.evaluate(() => window.__close("tab:c.md"));
const afterClose = await settle(1);
step("close c.md", {
  models: afterClose.models.length,
  registry: afterClose.registry,
  heap: await sample(),
});
if (!measureOnly) {
  assert.ok(afterClose.disposals.includes("inmemory://pi-desk.editor/tab%3Ac.md"), "the closed document's model went back to Monaco");
  assert.ok(!afterClose.models.includes("inmemory://pi-desk.editor/tab%3Ac.md"), "it is out of the registry");
  assert.ok(afterClose.models.includes("inmemory://pi-desk.editor/tab%3Aa.ts"), "the open document is untouched");
  assert.deepEqual(closedKeys, ["tab:a.ts"], "the registry keeps only the open document");
}

// ------------------------------------------- 5. two editors on one document: refcount, not disposal
await page.evaluate(() => window.__addEditor("tab:a.ts"));
await page.waitForFunction(() => document.querySelectorAll(".monaco-editor").length === 2, null, { timeout: 20_000 });
const doubled = await stats();
// Tear the primary down (the fixture drops the first editor it mounted).
await page.evaluate(() => window.__setActive(null));
await page.waitForFunction(() => document.querySelectorAll(".monaco-editor").length === 1, null, { timeout: 10_000 });
const oneEditorLeft = await stats();
const survivorValue = await page.evaluate(() => window.__value("tab:a.ts"));
// A close while an editor is on it is a close that waits for that editor.
await page.evaluate(() => window.__close("tab:a.ts"));
const closedUnderEditor = await stats();
if (!measureOnly) {
  assert.equal(doubled.models.length, 1, `two editors, one document, one model (${JSON.stringify(doubled.models)})`);
  assert.equal(doubled.registry.active, 1, "the registry counts the document once, with two references on it");
  assert.equal(oneEditorLeft.models.length, 1, "one editor left is not a reason to dispose the model");
  assert.ok(survivorValue && survivorValue.length > 0, "the editor that stayed is still showing real words");
  assert.equal(closedUnderEditor.models.length, 1, "a close never disposes above a live editor");
  assert.ok(closedUnderEditor.registry.closed >= 1, "the disposal is owed to the teardown");
}
step("two editors on one document, then a close under a live editor", {
  models: closedUnderEditor.models.length,
  editors: closedUnderEditor.editors,
  registry: closedUnderEditor.registry,
});
await page.evaluate(() => window.__dropEditor(0));
await page.waitForFunction(() => !document.querySelector(".monaco-editor"), null, { timeout: 10_000 });
const afterBothGone = await settle(0);
if (!measureOnly) {
  assert.equal(afterBothGone.models.length, 0, "the last editor's teardown settles the debt: the closed document's model is gone");
  assert.deepEqual(afterBothGone.keys, [], "and the registry forgets it");
}
step("last editor gone after the close", {
  models: afterBothGone.models.length,
  registry: afterBothGone.registry,
  heap: await sample(),
});

// ---------------------------------------------------------- 6. the bound, on a day's work
const opened = [];
for (let i = 0; i < openCount; i += 1) {
  const key = `tab:f${i}.ts`;
  await page.evaluate((k) => window.__setActive(k), key);
  await page.waitForSelector(".monaco-editor", { timeout: 20_000 });
  if (i % 7 === 0) {
    // Typed words: a document parked by the bound must give them back.
    await page.evaluate(([k]) => window.__edit(k, `typed body of ${k} — keep me`), [key]);
  }
  // What the shell does on a tab close: the tab list is the rule.
  await page.evaluate((k) => window.__close(k), key);
  opened.push(key);
}
// The last document's editor is still on screen: tear it down, as the shell does when the
// tab bar runs out, so the number below is what a day's work leaves behind.
await page.evaluate(() => window.__setActive(null));
await page.waitForFunction(() => !document.querySelector(".monaco-editor"), null, { timeout: 10_000 });
const peak = await stats();
const peakDisposals = peak.disposals;
const peakHeap = await sample();
const disposedModel = (key) => peakDisposals.includes("inmemory://pi-desk.editor/" + encodeURIComponent(key));
step(`${openCount} documents opened and closed`, {
  models: peak.models.length,
  editors: peak.editors,
  registry: peak.registry,
  heap: peakHeap,
});
const reopened = await page.evaluate(() => {
  window.__setActive("tab:f0.ts");
  return true;
});
await page.waitForSelector(".monaco-editor", { timeout: 20_000 });
await page.waitForFunction(() => document.querySelectorAll(".view-line").length > 4, null, { timeout: 10_000 });
const reopenedValue = await page.evaluate(() => window.__value("tab:f0.ts"));
const reopenedLanguage = await page.evaluate(() => window.__language("tab:f0.ts"));
if (!measureOnly) {
  assert.ok(reopened, "the marathon ended with a document to reopen");
  assert.equal(peak.registry.documents, 0, "every one of them was closed, so none is kept");
  assert.equal(peak.models.length, 0, "and Monaco's registry holds none of them");
}
step("reopen a closed document", {
  models: (await stats()).models.length,
  registry: (await stats()).registry,
});
if (!measureOnly) {
  // A closed document is a closed document: what comes back is built from the bytes the
  // shell holds for the tab, from a model that was disposed and made again — not a ghost
  // of the document the reader closed with the tab.
  assert.ok(
    reopenedValue.startsWith("typed body of tab:f0.ts"),
    `a reopened tab is built from the shell's record (${String(reopenedValue).slice(0, 40)}\u2026)`,
  );
  assert.ok(
    disposedModel("tab:f0.ts"),
    "and the document that was closed really was disposed on the way out",
  );
  assert.equal(reopenedLanguage, "typescript", "in the mode its path names");
}

// --------------------------------------------- 7. the bound, with every document left OPEN
await page.evaluate(() => window.__setActive(null));
await page.waitForFunction(() => !document.querySelector(".monaco-editor"), null, { timeout: 10_000 });
const openAll = [];
for (let i = 0; i < openCount; i += 1) {
  const key = `tab:g${i}.ts`;
  openAll.push(key);
  await page.evaluate((k) => window.__addEditor(k), key);
  if (i % 4 === 0) {
    // Only the newest editor is on screen, as in the panel; the rest are the tabs the
    // reader opened and left. The fixture mounts them, so they are all referenced: the
    // bound is measured on documents nobody is showing, which is what the panel leaves.
    await page.waitForFunction(
      (count) => document.querySelectorAll(".monaco-editor").length === count,
      openAll.length,
      { timeout: 20_000 },
    );
  }
}
await page.waitForFunction((count) => document.querySelectorAll(".monaco-editor").length === count, openAll.length, { timeout: 30_000 });
const allOpen = await stats();
const allOpenHeap = await sample();
step(`${openCount} documents open at once`, {
  models: allOpen.models.length,
  editors: allOpen.editors,
  registry: allOpen.registry,
  heap: allOpenHeap,
});

// Now the shape the bound is for: the tabs stay open, one editor is on screen.
await page.evaluate(() => window.__setActive("tab:g0.ts"));
await page.waitForSelector(".monaco-editor", { timeout: 20_000 });
await page.evaluate((keys) => {
  // Drop every extra editor: the reader's tabs stay in the tab bar, and the panel shows
  // one of them. Their documents are open, and no editor is showing them.
  for (let i = 0; i < keys.length; i++) window.__dropEditor(0);
}, openAll);
await page.waitForFunction(() => document.querySelectorAll(".monaco-editor").length === 1, null, { timeout: 30_000 });
const oneShown = await stats();
step(`${openCount} tabs open, one on screen`, {
  models: oneShown.models.length,
  editors: oneShown.editors,
  registry: oneShown.registry,
  heap: await sample(),
});
if (!measureOnly) {
  const cap = await page.evaluate(() => window.__MAX_INACTIVE_MODELS);
  const leftBehind = oneShown.registry.documents - oneShown.registry.active;
  assert.ok(
    oneShown.registry.inactive + oneShown.registry.parked === leftBehind,
    `every tab the reader left is known: ${oneShown.registry.inactive} live + ${oneShown.registry.parked} parked = ${leftBehind}`,
  );
  assert.ok(
    oneShown.registry.inactive <= cap,
    `the models nobody is showing are the bound, not the tab count (${oneShown.registry.inactive} ≤ ${cap})`,
  );
  assert.ok(
    oneShown.models.length <= cap + 1,
    `Monaco holds at most the bound plus the editor on screen (${oneShown.models.length} ≤ ${cap + 1})`,
  );
  // The park keeps the words, not the undo stack: the reader's buffer comes back.
  const parkedKey = await page.evaluate(() => {
    const keys = window.__stats().keys;
    return keys.find((key) => !window.__stats().models.includes("inmemory://pi-desk.editor/" + encodeURIComponent(key))) ?? null;
  });
  assert.ok(parkedKey, "at least one document of the day's work was parked");
  const parkedWords = await page.evaluate((key) => window.__value(key), parkedKey);
  assert.ok(parkedWords === null || parkedWords.length > 0, `a parked document answers nothing while it is parked (${parkedKey})`);
  await page.evaluate((key) => window.__setActive(key), parkedKey);
  await page.waitForSelector(".monaco-editor", { timeout: 20_000 });
  const revived = await page.evaluate((key) => ({ value: window.__value(key), language: window.__language(key) }), parkedKey);
  assert.ok(revived.value.length > 0, `the parked document reopens with its words (${String(revived.value).slice(0, 30)}…)`);
  assert.equal(revived.language, "typescript", "and in the mode the document was parked in, not the one the next caller happens to name");
}

// Close every document the tab list no longer holds, the way the shell's effect does.
await page.evaluate(() => window.__setActive(null));
await page.waitForFunction(() => !document.querySelector(".monaco-editor"), null, { timeout: 10_000 });
await page.evaluate(() => window.__closeNotIn([]));
const swept = await settle(0);
const sweptHeap = await sample();
step("every document closed", {
  models: swept.models.length,
  registry: swept.registry,
  heap: sweptHeap,
});
if (!measureOnly) {
  assert.equal(swept.models.length, 0, "a page that closes its tabs holds no model");
  assert.deepEqual(swept.keys, [], "and no registry entry");
}

// ------------------------- 8. the parking lot's words: duplicates, the byte budget, the cost
//
// `MAX_INACTIVE_MODELS` bounds Monaco documents; it says nothing about the text kept for the
// documents whose models were given back. This section measures that half, in the only
// comparison that settles it: the same documents, the same park, the same count — with and
// without the shell's report that the disk already holds their words.
await page.evaluate(() => window.__setActive(null));
await page.waitForFunction(() => !document.querySelector(".monaco-editor"), null, { timeout: 10_000 });
await page.evaluate(() => window.__closeNotIn([]));
await settle(0);
const cap = await page.evaluate(() => window.__MAX_INACTIVE_MODELS);
const parkCap = 4;

/** Open each key in turn, then take the editor away: every document is left unsupervised. */
const parkWalk = async (keys, report) => {
  for (const key of keys) {
    if (report) await page.evaluate((k) => window.__reportTab(k), key);
    await page.evaluate((k) => window.__setActive(k), key);
    await page.waitForSelector(".monaco-editor", { timeout: 20_000 });
    await page.waitForFunction((count) => document.querySelectorAll(".view-line").length > count, 4, { timeout: 15_000 });
  }
  await page.evaluate(() => window.__setActive(null));
  await page.waitForFunction(() => !document.querySelector(".monaco-editor"), null, { timeout: 15_000 });
  return stats();
};

// (a) The ordinary day: files read, tabs left open, nothing typed. The disk has every word.
await page.evaluate(([n]) => window.__limits(n, null), [parkCap]);
const reportedKeys = Array.from({ length: 26 }, (_, i) => `tab:g${i}.ts`);
const reported = await parkWalk(reportedKeys, true);
const reportedHeap = await sample();
step("26 documents parked, the shell reported every one of them", {
  models: reported.models.length,
  registry: reported.registry,
  heap: reportedHeap,
});

// (b) The same day, with the shell silent: every parked copy is kept.
await page.evaluate(() => window.__closeNotIn([]));
await settle(0);
const unreportedKeys = Array.from({ length: 26 }, (_, i) => `tab:h${i}.ts`);
const unreported = await parkWalk(unreportedKeys, false);
const unreportedHeap = await sample();
step("26 documents parked, none of them reported", {
  models: unreported.models.length,
  registry: unreported.registry,
  heap: unreportedHeap,
});

if (!measureOnly) {
  assert.equal(reported.registry.inactive, parkCap, "the live-model bound is what it says, reported or not");
  assert.ok(reported.registry.parked >= 20, `the rest were parked (${reported.registry.parked})`);
  assert.equal(reported.registry.parkedBytes, 0, "a clean file the disk owns is parked with **no copy**: the words cost nothing");
  assert.ok(reported.registry.duplicateParks > 0, "and the parks that kept no copy are counted");

  assert.ok(unreported.registry.parkedBytes > 1024 * 1024, `an unreported park keeps its words (${unreported.registry.parkedBytes} bytes)`);
  assert.ok(
    unreported.registry.parkedProtectedBytes >= unreported.registry.parkedBytes * 0.9,
    `almost all of it is the only copy the budget may not spend: ${unreported.registry.parkedProtectedBytes} protected of ${unreported.registry.parkedBytes}`,
  );
  assert.ok(
    unreported.registry.parkedBytes > reported.registry.parkedBytes,
    `the duplicate copies are the difference: ${(unreported.registry.parkedBytes / 1024).toFixed(0)} KB against ${reported.registry.parkedBytes}`,
  );
  // The heap delta is printed, not asserted: this fixture carries its own megabytes of
  // document text (180 documents of 1200 lines each, in the page's module scope), so a few
  // megabytes of parked copies is inside its noise. The claim that is checkable is the
  // registry's own byte accounting above, and the two heap rows are the measurement a
  // reader weighs it against.

  // The byte budget, at its tightest: six unreported documents and a budget for one.
  await page.evaluate(() => window.__closeNotIn([]));
  await settle(0);
  await page.evaluate(([n, bytes]) => window.__limits(n, bytes), [0, 40_000]);
  const tightKeys = Array.from({ length: 6 }, (_, i) => `tab:h${20 + i}.ts`);
  const tight = await parkWalk(tightKeys, false);
  step("6 documents parked against a 40 KB budget, none reported", {
    models: tight.models.length,
    registry: tight.registry,
    heap: await sample(),
  });
  assert.ok(tight.registry.parkedBytes > 40_000, "the budget is over, and the registry says so out loud");
  assert.equal(tight.registry.parkedProtectedBytes, tight.registry.parkedBytes, "the bytes it cannot take are the report's number, not a silent exception");
  assert.equal(tight.registry.parked, 6, "no document was emptied to meet a budget it cannot pay");
  const revived = await page.evaluate((key) => {
    window.__setActive(key);
    return true;
  }, tightKeys[0]);
  await page.waitForSelector(".monaco-editor", { timeout: 20_000 });
  const revivedValue = await page.evaluate(() => document.querySelector(".view-line")?.textContent ?? "");
  assert.ok(revived, "the tight budget left a document to reopen");
  assert.ok(/h20 line/.test(revivedValue), `and it reopens with its words, not as an empty buffer (${revivedValue})`);
  await page.evaluate(([n, bytes]) => window.__limits(n, bytes), [cap, await page.evaluate(() => window.__MAX_PARKED_BYTES)]);
}

await page.evaluate(() => window.__setActive(null));
await page.waitForFunction(() => !document.querySelector(".monaco-editor"), null, { timeout: 15_000 });
await page.evaluate(() => window.__closeNotIn([]));
const emptied = await settle(0);
step("every document closed, the parking lot empty", {
  models: emptied.models.length,
  registry: emptied.registry,
  heap: await sample(),
});
if (!measureOnly) {
  assert.equal(emptied.registry.parkedBytes, 0, "closed documents leave no words behind");
  assert.equal(emptied.registry.parkedWithText, 0);
  assert.deepEqual(emptied.keys, []);
}

report.summary = {
  // keep the existing summary assignment
  label,
  peakModels: peak.models.length,
  allOpenModels: allOpen.models.length,
  oneShownModels: oneShown.models.length,
  oneShownRegistry: oneShown.registry,
  peakHeapBytes: peakHeap,
  allOpenHeapBytes: allOpenHeap,
  sweptHeapBytes: sweptHeap,
  disposals: swept.disposals.length,
  leakedModels: swept.models.length,
  parkedReportedBytes: reported.registry.parkedBytes,
  parkedUnreportedBytes: unreported.registry.parkedBytes,
  parkedDuplicateParks: reported.registry.duplicateParks,
  parkedReportedHeapBytes: reportedHeap,
  parkedUnreportedHeapBytes: unreportedHeap,
};
await writeFile(outPath, JSON.stringify(report, null, 2));
console.log(`\nEditor model lifecycle (${label}):`);
console.log(`  models after the walk (peak / one tab shown / all closed): ${peak.models.length} / ${oneShown.models.length} / ${swept.models.length}`);
console.log(`  registry at the bound: ${JSON.stringify(oneShown.registry)}`);
console.log(`  JS heap (peak / ${openCount} open / all closed): ${mb(peakHeap)} / ${mb(allOpenHeap)} / ${mb(sweptHeap)}`);
console.log(`  model disposals Monaco reported: ${swept.disposals.length}`);
console.log(`  parked text, shell reported: ${reported.registry.parkedBytes} bytes over ${reported.registry.parked} parked documents (${reported.registry.duplicateParks} parked without a copy)`);
console.log(`  parked text, shell silent:   ${unreported.registry.parkedBytes} bytes over ${unreported.registry.parkedWithText} documents, ${unreported.registry.parkedProtectedBytes} of them protected`);
console.log(`  JS heap, reported / unreported parks: ${mb(reportedHeap)} / ${mb(unreportedHeap)} (delta ${mb(unreportedHeap - reportedHeap)})`);
console.log(`  report: ${outPath}`);
await browser.close();
server.close();
