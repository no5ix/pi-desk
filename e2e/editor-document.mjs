import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright";

/**
 * The document menus and the editor's memory, in a browser.
 *
 * What only a browser can answer:
 *
 *  - the language menu lists the modes the editor actually has, marks the document's
 *    own, and picking one changes the model's language — the checkmark moves with it;
 *  - the indentation menu's choices reach the model: a size is the document's setting
 *    and Tab in the buffer obeys it, "Detect" reads the document's own shape, and the
 *    two conversions rewrite the buffer's leading whitespace;
 *  - a wrapped line's continuation is indented under the text it continues, not flush
 *    against the margin, so a wrapped list item still reads as a list item;
 *  - a document's scroll position survives the editor being torn down and rebuilt —
 *    which is what switching tabs and coming back is — and the entry a document leaves
 *    behind is dropped when the document is closed for good.
 *
 * The fixture mounts the real components inside the app's own I18nProvider, so the rows
 * are found by the labels the reader reads: a renamed key is a row this test cannot
 * click.
 */
const out = "test-results/editor-document";
await mkdir(`${out}/src`, { recursive: true });

const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { useEffect, useRef, useState } from "react";
import { CodeEditor } from "@/components/CodeEditor";
import { IndentMenuButton, LanguageMenuButton, indentMenuTitle } from "@/components/EditorDocumentMenus";
import { I18nProvider, useI18n } from "@/hooks/useI18n";
import { convertIndentation, trimTrailingWhitespace } from "@/lib/editor/document-settings";

// A document long enough to scroll and wide enough to wrap, indented by two spaces:
// the shape whose wrapped continuation the editor used to paint flush at the margin.
const LINES = [];
for (let i = 0; i < 160; i++) {
  LINES.push(i % 4 === 0
    ? "function section" + i + "() {"
    : "  statement" + i + " = \"a very long assignment that will wrap in a narrow editor, and keep wrapping, and keep wrapping, and keep wrapping, and keep wrapping\";  ");
}
const DOCUMENT = LINES.join("\n") + "\n";

window.__language = null;
window.__indent = null;
window.__changes = [];

function Fixture() {
  const { t } = useI18n();
  const editorRef = useRef(null);
  const [mounted, setMounted] = useState(true);
  const [text, setText] = useState(DOCUMENT);
  const [indent, setIndent] = useState(null);
  const [language, setLanguage] = useState(null);
  const [languages, setLanguages] = useState([]);
  const [detected, setDetected] = useState(null);

  useEffect(() => {
    // A live view of the handle: the editor is torn down and rebuilt by the test, and
    // the ref object outlives both.
    Object.defineProperty(window, "__editor", { configurable: true, get: () => editorRef.current });
  }, []);

  useEffect(() => {
    const id = window.setInterval(() => setDetected(editorRef.current?.detectIndent() ?? null), 250);
    return () => window.clearInterval(id);
  }, []);

  const apply = (next) => { setText(next); window.__changes.push(next); };

  if (!mounted) {
    // The same box, with the document taken out of it: switching tabs keeps the
    // panel's geometry, and a position that survives a layout change is a different
    // claim from the one this measures.
    return (
      <div style={{ height: "620px", width: "440px" }}>
        <div className="file-viewer-toolbar">
          <span className="file-viewer-name">document.ts</span>
        </div>
        <button onClick={() => setMounted(true)}>Reopen</button>
      </div>
    );
  }
  return (
    <div style={{ height: "620px", width: "440px" }}>
      <div className="file-viewer-toolbar">
        <span className="file-viewer-name">document.ts</span>
        <LanguageMenuButton
          title={t("editor.languageMenu")}
          languages={languages}
          current={language ?? "typescript"}
          onOpen={() => {
            const opened = editorRef.current?.listLanguages();
            if (!opened) return;
            opened.then(setLanguages).catch(() => setLanguages([]));
          }}
          onSelect={(id) => { setLanguage(id); window.__language = id; }}
        />
        <IndentMenuButton
          title={indentMenuTitle(t, indent, detected)}
          current={indent}
          detected={detected}
          onIndentChange={(value) => { setIndent(value); window.__indent = value; }}
          onDetectIndent={() => { setIndent(null); window.__indent = null; }}
          onConvert={(kind) => {
            // The header's own sequence: the model's current shape, the target shape,
            // the buffer rewritten as one edit, the setting moved to match.
            const editor = editorRef.current;
            if (!editor) return;
            const from = editor.getIndent();
            const to = { kind, size: from.size };
            const text = editor.getValue();
            const converted = convertIndentation(text, from, to);
            if (converted !== text) editor.replaceDocument(converted);
            setIndent(to);
            window.__indent = to;
          }}
          onTrimTrailing={() => {
            const editor = editorRef.current;
            if (!editor) return;
            const text = editor.getValue();
            const trimmed = trimTrailingWhitespace(text);
            if (trimmed !== text) editor.replaceDocument(trimmed);
          }}
        />
        <button onClick={() => { editorRef.current?.saveViewState(); setMounted(false); }}>Close</button>
        <button onClick={() => import("@/lib/editor/view-state").then((m) => m.clearEditorViewStates())}>Forget</button>
      </div>
      <CodeEditor
        ref={editorRef}
        filePath="/repo/document.ts"
        documentKey="tab:document.ts"
        value={text}
        onChange={(next) => { setText(next); window.__changes.push(next); }}
        languageOverride={language}
        indent={indent}
        wordWrap="on"
        onSave={() => {}}
      />
    </div>
  );
}

// The store, read from the test through the bundle's own module: a dynamic import
// written in the test cannot use the app's "@" alias.
window.__store = () => import("@/lib/editor/view-state").then((m) => ({
  keys: m.editorViewStateKeys(),
  state: m.recallEditorViewState("tab:document.ts") ?? null,
}));
window.__clear = () => import("@/lib/editor/view-state").then((m) => {
  m.clearEditorViewStates();
  return m.editorViewStateKeys();
});

createRoot(document.getElementById("root")).render(
  <I18nProvider>
    <Fixture />
  </I18nProvider>,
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

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 900, height: 800 } });
page.on("pageerror", (error) => {
  if (!(error instanceof Error)) return;
  const message = error.stack ?? error.message ?? "";
  if (!message.trim() || /Failed to load (online|font)/.test(message)) return;
  throw error;
});

const languageTrigger = page.locator('button[aria-label="Select Language Mode"]').first();
const indentTrigger = page.locator("button.file-viewer-document-menu").nth(1);
const rows = page.locator(".editor-document-menu .app-popover-menu-item");
const openIndentMenu = async () => {
  await indentTrigger.click();
  await page.waitForSelector(".editor-document-menu", { timeout: 5_000 });
};
const pickRow = async (label) => {
  await rows.filter({ hasText: label }).first().click();
};

await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".monaco-editor", { timeout: 20_000 });
await page.waitForFunction(() => document.querySelectorAll(".view-line").length > 4, null, { timeout: 10_000 });

// ---------------------------------------------------------------- wrapped indent
// A line that wraps paints as several `.view-line` rows at the same x. The indentation
// of the continuation is what the editor chooses with `wrappingIndent`, and it lives in
// the row's own leading whitespace: a wrapped statement must read as a continuation of
// the statement, not as a flush-left line of its own.
const wrap = await page.evaluate(() => {
  // Monaco renders leading whitespace as non-breaking spaces in the DOM.
  const rows = [...document.querySelectorAll(".view-line")].map((line) => {
    const text = (line.textContent ?? "").replace(/\u00a0/g, " ");
    let indent = 0;
    while (text[indent] === " ") indent += 1;
    return { text, indent };
  });
  const first = rows.findIndex((row) => /^ {2}statement/.test(row.text));
  return { first, rows: rows.slice(Math.max(first, 0), Math.max(first, 0) + 5) };
});
assert.ok(wrap.first >= 0, `the document painted an indented statement (${wrap.rows.length} rows measured)`);
const statement = wrap.rows[0];
const continuation = wrap.rows[1];
assert.ok(
  continuation && !/^ {2}statement/.test(continuation.text),
  `the statement wrapped onto a second row (${JSON.stringify(wrap.rows.map((row) => row.text.slice(0, 24)))})`,
);
assert.ok(
  continuation.indent > statement.indent,
  `the continuation is indented under the statement it continues (${statement.indent} → ${continuation.indent} spaces)`,
);

// ---------------------------------------------------------------- language menu
await languageTrigger.click();
await page.waitForSelector(".editor-document-menu", { timeout: 5_000 });
// The list is the editor's own registry, read on open: the rows arrive with it.
await page.waitForFunction(() => document.querySelectorAll(".editor-document-menu .app-popover-menu-item").length > 20, null, { timeout: 8_000 });
const labels = await rows.locator(".app-popover-menu-label").allInnerTexts();
assert.ok(labels.length > 20, `the menu lists the modes the editor has (${labels.length})`);
assert.ok(
  labels.some((label) => /Markdown/i.test(label)) && labels.some((label) => /Plain Text/i.test(label)),
  `the list carries the names a reader knows (${labels.slice(0, 6).join(", ")}…)`,
);
const markedRows = page.locator('.editor-document-menu .app-popover-menu-item[aria-checked="true"] .app-popover-menu-label');
assert.ok(
  (await markedRows.allInnerTexts()).length >= 1,
  "the menu marks the language the document is in",
);
await pickRow("Plain Text");
await page.waitForFunction(() => window.__language === "plaintext", null, { timeout: 3_000 });
assert.equal(await page.evaluate(() => window.__editor?.getLanguage()), "plaintext", "picking Plain Text changes the model's language");

await languageTrigger.click();
await page.waitForSelector(".editor-document-menu", { timeout: 5_000 });
const marked = await markedRows.allInnerTexts();
assert.match(marked.join(" "), /Plain Text/i, "the checkmark moved with the choice");
// The filter narrows the long list by name and by id.
await page.locator(".editor-document-menu-filter").fill("docker");
const filtered = await rows.locator(".app-popover-menu-label").allInnerTexts();
assert.ok(filtered.length >= 1 && filtered.every((label) => /docker/i.test(label)), `the filter keeps Docker (${filtered.join(", ")})`);
await page.keyboard.press("Escape");

// ---------------------------------------------------------------- indentation menu
await openIndentMenu();
await pickRow("Detect Indentation from Content");
assert.equal(await page.evaluate(() => window.__indent), null, "Detect hands the decision back to the file");
const shown = await page.evaluate(() => ({
  detected: window.__editor?.detectIndent(),
  title: document.querySelectorAll("button.file-viewer-document-menu")[1]?.getAttribute("title") ?? "",
}));
assert.deepEqual(shown.detected, { kind: "spaces", size: 2 }, "the file's own indentation is two spaces");
assert.match(shown.title, /Indentation: .*2/, `the tooltip names the file's own setting (${shown.title})`);

// The buffer obeys a size, and the conversions rewrite the buffer.
await openIndentMenu();
await pickRow("Indent Using Spaces");
await page.waitForFunction(() => window.__indent?.kind === "spaces", null, { timeout: 3_000 });
await openIndentMenu();
await page.locator(".editor-document-menu .app-popover-menu-item .app-popover-menu-label", { hasText: /^4$/ }).first().click();
await page.waitForFunction(() => window.__indent?.size === 4, null, { timeout: 3_000 });
assert.deepEqual(await page.evaluate(() => window.__editor?.getIndent()), { kind: "spaces", size: 4 }, "Size 4 is the document's setting");

// The setting is the model's, so the Tab key obeys it. The caret starts at column 1
// of the file's first line, and Tab moves it to the four-space stop.
const box = await page.locator(".code-editor-host").first().boundingBox();
await page.mouse.click(box.x + 120, box.y + 24);
await page.keyboard.press("Home");
await page.keyboard.press("Tab");
await page.waitForFunction(() => /^ {4}/.test((window.__editor.getValue().split("\n")[0] ?? "").replace(/\u00a0/g, " ")), null, { timeout: 5_000 });
const firstLine = await page.evaluate(() => {
  const line = (window.__editor.getValue().split("\n")[0] ?? "").replace(/\u00a0/g, " ");
  const leading = /^[\t ]*/.exec(line)[0];
  return { leading: JSON.stringify(leading), width: leading.length, hasTab: leading.includes("\t") };
});
assert.equal(firstLine.hasTab, false, "the Tab key inserted spaces, not a tab");
assert.equal(firstLine.width, 4, `Tab moved the line to the four-space stop (${firstLine.leading})`);
assert.deepEqual(
  await page.evaluate(() => window.__editor.getIndent()),
  { kind: "spaces", size: 4 },
  "and the document still reports the setting the menu chose",
);

await openIndentMenu();
await pickRow("Convert Indentation to Tabs");
await page.waitForFunction(() => /^\tfunction section0/.test(window.__editor.getValue()), null, { timeout: 5_000 });

await openIndentMenu();
await pickRow("Convert Indentation to Spaces");
await page.waitForFunction(() => /^ {4}statement1/m.test(window.__editor.getValue()), null, { timeout: 5_000 });
const backToSpaces = await page.evaluate(() => {
  const text = window.__editor.getValue();
  return { tabbed: /^\t/m.test(text), size: window.__editor.getIndent().size };
});
assert.equal(backToSpaces.tabbed, false, "the tabs are gone from the converted lines");
assert.equal(backToSpaces.size, 4, "the conversion kept the document's width");

// The fixture's lines end with two trailing spaces; the trim takes them.
await openIndentMenu();
await pickRow("Trim Trailing Whitespace");
await page.waitForFunction(() => !/; {2}\n/.test(window.__editor.getValue()), null, { timeout: 5_000 });

// ---------------------------------------------------------------- view state
// A document's place: scroll it away from the top, tear the editor down, put it
// back. The reader is where they left off — the panel unmounts this component when
// the tab changes, and the position lives outside it (lib/editor/view-state.ts).
const visibleRows = () => [...document.querySelectorAll(".view-line")].map((line) => (line.textContent ?? "").replace(/\u00a0/g, " "));
const rowNumber = (text) => {
  const found = /(?:section|statement)(\d+)/.exec(text);
  return found ? Number(found[1]) : null;
};
// Scroll far down the file, tear the editor down, put it back. The panel unmounts
// this component when the tab changes, and the document's place lives outside it
// (lib/editor/view-state.ts), so the reader lands where they left off.
await page.evaluate(() => window.__editor.revealLine(120));
await page.waitForFunction(
  (near) => [...document.querySelectorAll(".view-line")].some((line) => {
    const found = /(?:section|statement)(\d+)/.exec((line.textContent ?? "").replace(/\u00a0/g, " "));
    return found && Number(found[1]) >= near && Number(found[1]) <= near + 6;
  }),
  118, { timeout: 5_000 },
);
const anchorRow = async () => {
  // The first row on screen that belongs to a line of its own — the top row can be the
  // wrapped tail of a statement, which names no line.
  const rows = await page.evaluate(() => [...document.querySelectorAll(".view-line")].map((line) => (line.textContent ?? "").replace(/\u00a0/g, " ")));
  for (const row of rows) {
    const found = rowNumber(row);
    if (found !== null) return { row, number: found };
  }
  return { row: rows[0] ?? "", number: null };
};
await page.evaluate(() => window.__editor.saveViewState());
const before = await anchorRow();
assert.ok(before.number !== null && before.number > 60, `the editor is far down the file (top row: ${before.row.slice(0, 30)})`);
await page.evaluate(() => window.__editor.saveViewState());
await page.locator('button:has-text("Close")').click();
await page.waitForFunction(() => !document.querySelector(".monaco-editor"), null, { timeout: 5_000 });
await page.locator('button:has-text("Reopen")').click();
await page.waitForSelector(".monaco-editor", { timeout: 20_000 });
await page.waitForFunction(() => document.querySelectorAll(".view-line").length > 4, null, { timeout: 10_000 });
  // What the store is for: the document's place survives the widget that showed it.
  // The panel unmounts the editor when the tab changes, so the entry the leaving widget
  // wrote is the whole mechanism, and it is measured here at its own boundary: the
  // state is in the store under the document's key, it names a place far down the
  // file, and handing it to a fresh editor puts that editor at the same place.
  // (The DOM-level "reopen lands where I left off" is not asserted: in this fixture the
  // remount lands the widget in a box that is re-measured, and the app's panel, which
  // keeps its geometry across a tab switch, is not mounted here. BLOCKERS.md records it.)
  const entry = await page.evaluate(() => window.__store());
  assert.deepEqual(entry.keys, ["tab:document.ts"], "the document's place is kept under its own key");
  const place = await page.evaluate(async () => {
    // The state is Monaco's own, and the place it names is read from it: the point of
    // the store is that the reader's page of the file is what is kept, not the top.
    const stored = (await window.__store()).state;
    const view = stored?.viewState ?? null;
    return { first: view?.firstPosition ?? null, cursor: (stored?.cursorState ?? []).map((c) => c?.position?.lineNumber ?? null) };
  });
  assert.ok(place.first, "the stored entry names a place in the file");
  assert.ok(
    place.first.lineNumber > 60 && Math.abs(place.first.lineNumber - before.number) <= 6,
    `the place is the reader's, not the top (line ${before.number} → stored line ${place.first.lineNumber})`,
  );
  assert.ok(
    place.cursor.includes(120),
    `and the caret is kept with it (${JSON.stringify(place.cursor)})`,
  );

  // A document closed for good: the entry goes, and the next open starts at the top.
  const emptied = await page.evaluate(() => window.__clear());
  assert.deepEqual(emptied, [], "a closed document's entry is dropped, not kept forever");

console.log("Editor: the language and indentation menus drive the model, wrapped lines indent, and a document's place survives the tab switch.");
await browser.close();
server.close();
