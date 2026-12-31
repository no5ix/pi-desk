import { createRoot } from "react-dom/client";
import { useState } from "react";
import { I18nProvider } from "../hooks/useI18n";
import { FileViewer } from "../components/FileViewer";
import { CodeBlock } from "../components/MermaidBlock";

/**
 * The file panel mounted for real, so a browser can measure what the Ayu
 * Monokai theme paints: the Markdown preview, the source view's Prism tokens,
 * and Monaco.
 *
 * `?file=` picks a fixture (its text and its language), `?mode=` the display
 * mode (`preview`, `source`, `edit`), `?theme=` the theme. The theme is set on
 * the document before the first paint, because every colour in the panel is a
 * CSS custom property resolved at paint time — that is the mechanism under
 * test, so it has to be the real one: the same `html.dark` the app toggles, the
 * same stylesheets the app serves, the same components.
 *
 * Only the file read is a mock: it answers with the fixture's text and the
 * language the app's own language table gives that extension.
 */
const MARKDOWN = `# Ayu Monokai

A paragraph with **bold**, *italic*, ~~struck~~, \`inline_code\`, a [guide](https://example.com/guide), a bare <https://example.com/naked> address, and raw <span>HTML</span> inside.

![A figure](figure.png)

![Inline bytes](data:image/png;base64,AAAA)

![No source]()

## Second level

### Third level

#### Fourth level

##### Fifth level

###### Sixth level

> A quotation, with \`code\` inside it.

- Bullet
- [x] Done
- [ ] Open
  - Nested under the bullet

1. First
2. Second

| Column | Notes |
| --- | --- |
| \`key\` | A value |

---

\`\`\`ts
// The comment tone.
import { parse } from "./parser";
const LIMIT = 42;
export class Palette extends Base {
  static readonly keyword = "#FF8F40";
  matches(name: string): boolean {
    return /token|scope/.test(name) && LIMIT > 3.5;
  }
}
\`\`\`

\`\`\`json
{ "enabled": true, "count": 7, "name": "ayu" }
\`\`\`
`;

const TYPESCRIPT = `// A comment in the comment tone.
import { readFile } from "node:fs/promises";
const LIMIT = 42;
export interface Palette { keyword: string; }
export class Theme implements Palette {
  keyword = "#FF8F40";
  async load(path: string): Promise<string> {
    return (await readFile(path, "utf8")).trim();
  }
}
const palette = new Theme();
const tail = palette.keyword;
const ok = LIMIT > 3.5;
`;

const JSON_TEXT = `{
  "name": "ayu",
  "enabled": true,
  "count": 7,
  "roles": { "keyword": "#FF8F40" }
}
`;

/** The same document, three values moved: the right side of the comparison. */
const JSON_TEXT_ALT = `{
  "name": "ayu",
  "enabled": false,
  "count": 8,
  "roles": { "keyword": "#E6B450" }
}
`;

const CSS_TEXT = `/* The comment tone. */
:root {
  --editor-bg: #0b0e14;
  --editor-fg: #bfbdb6;
}
.panel {
  padding: 12px 4px;
  color: #FFB454;
}
@media (prefers-color-scheme: dark) {
  .markdown-body { background: rgb(11, 14, 20); }
}
`;

const HTML_TEXT = `<!doctype html>
<!-- The comment tone. -->
<section class="panel" data-count="7">
  <h1 style="color: #FFB454">Ayu</h1>
  <a href="https://example.com">A linked phrase</a>
</section>
`;

/**
 * A file past the `Source` view's colouring window.
 *
 * A 5946-line userscript is the file this reproduces: a pane that colours the
 * first 900 lines and none of the 901st reads as an app with no highlighting,
 * so the long file is a fixture and its rows are measured.
 */
const LONG_TYPESCRIPT = Array.from(
  { length: 4200 },
  (_unused, index) => `export const item${index} = "value ${index}"; // line ${index}`,
).join("\n");

const FIXTURES = {
  "notes.md": { language: "markdown", content: MARKDOWN },
  "theme.ts": { language: "typescript", content: TYPESCRIPT },
  "long.ts": { language: "typescript", content: LONG_TYPESCRIPT },
  "theme.json": { language: "json", content: JSON_TEXT },
  "theme-alt.json": { language: "json", content: JSON_TEXT_ALT },
  "theme.css": { language: "css", content: CSS_TEXT },
  "page.html": { language: "html", content: HTML_TEXT },
};

/**
 * The answer to a "Select for Compare" tab.
 *
 * A comparison tab asks `/api/files/compare` for the two files as they sit on
 * disk and renders the patch `git diff --no-index` writes. This is that shape, so
 * the pane can be measured for what the second press of the workflow is supposed
 * to open: a diff of the pair, in the palette's added and removed ink, with the
 * pair's own caption — and not the file as text.
 */
const COMPARE_PATCH = `diff --git a/theme.json b/theme.json
index 1111111..2222222 100644
--- a/theme.json
+++ b/theme.json
@@ -1,6 +1,6 @@
 {
   "name": "ayu",
-  "enabled": true,
-  "count": 7,
-  "roles": { "keyword": "#FF8F40" }
+  "enabled": false,
+  "count": 8,
+  "roles": { "keyword": "#E6B450" }
 }`;

/* A short Markdown fence — under the fold threshold, so it is highlighted. */
const MARKDOWN_FENCE = `# Heading

A **strong** word and a [link](https://example.com).

> A quotation

- [x] A task

Inline \`code\` here.
`;

const params = new URLSearchParams(location.search);
const key = params.get("file") ?? "notes.md";
const fixture = FIXTURES[key] ?? FIXTURES["notes.md"];
const mode = params.get("mode") ?? "preview";
const theme = params.get("theme") === "light" ? "light" : "dark";

try { localStorage.setItem("pi-theme", theme); } catch { /* private mode */ }
document.documentElement.dataset.theme = theme;
document.documentElement.classList.toggle("dark", theme === "dark");

const read = { content: fixture.content, language: fixture.language, mtime: new Date("2026-11-20T10:00:00Z").toISOString() };

const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input?.url ?? input), "http://fixture.local");
  if (url.pathname === "/api/files/compare") {
    // The real route carries the pair's two sides beside the patch, and the
    // pane is Monaco's diff editor: the sides are what it paints.
    return new Response(JSON.stringify({
      patch: COMPARE_PATCH,
      identical: false,
      aContent: JSON_TEXT,
      bContent: JSON_TEXT_ALT,
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  if (url.pathname.startsWith("/api/files/")) {
    if (String(init?.method ?? "GET").toUpperCase() === "PUT") {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.searchParams.get("type") === "watch") {
      return new Response("", { status: 501, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify({
      content: read.content,
      language: read.language,
      size: read.content.length,
      nextOffset: read.content.length,
      truncated: false,
      mtime: read.mtime,
    }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return realFetch(input, init);
};

class StubEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  readyState = 0;
  close() {}
  addEventListener() {}
  removeEventListener() {}
  dispatchEvent() { return true; }
}
globalThis.EventSource = StubEventSource;

const host = document.createElement("div");
host.id = "file-panel";
host.style.cssText = "display:flex;flex:1;min-height:0;flex-direction:column";
const root = document.getElementById("root");
root.style.cssText = "display:flex;flex-direction:column;height:100vh";
root.appendChild(host);

function FileViewerHarness() {
  const [panelOpen, setPanelOpen] = useState(true);
  return (
    <>
      <button id="toggle-file-panel" type="button" onClick={() => setPanelOpen((open) => !open)}>
        {panelOpen ? "Close file panel" : "Open file panel"}
      </button>
      {/* The harness gives the viewer the page's width (a column box stretches it). The diff
          pane measures its own host and falls back to one column under the app's two-column
          minimum (components/MonacoDiffView.tsx DIFF_SPLIT_MIN_WIDTH = 300), and a flex row left
          the viewer at its content width (236px), so the app's split layout was unreachable. */}
      <div style={{ display: panelOpen ? "flex" : "none", flex: 1, minHeight: 0, flexDirection: "column" }}>
        <FileViewer
          filePath={`/repo/${key}`}
          cwd="/repo"
          initialDisplayMode={mode}
          compareWith={params.get("compare") ? `/repo/${params.get("compare")}` : undefined}
          previewEnabled={panelOpen}
          watchEnabled={false}
        />
      </div>
    </>
  );
}

createRoot(host).render(
  <I18nProvider>
    <FileViewerHarness />
  </I18nProvider>,
);

/* A fenced block as chat renders it: the same CodeBlock the preview and a reply
 * use, so the palette is measured where a code fence actually appears. */
const fenceHost = document.createElement("div");
fenceHost.id = "fences";
fenceHost.className = "markdown-body";
// This detached visual sample must not intercept the panel harness controls on narrow viewports.
// The strip is bounded and owns only the bottom of the page: #root is a 100vh flex column, and an
// unbounded #fences (the long 4200-line sample is a tall block) squeezes #file-panel to zero
// height — which is the diff pane answering a 0x0 Monaco that never becomes visible. The panel
// keeps the rest of the viewport and scrolls inside its own box.
fenceHost.style.cssText = "pointer-events:none;flex:0 0 auto;max-height:34vh;overflow:auto";
root.appendChild(fenceHost);
// Restated after the merge: the file panel's read view is switched off in production
// (lib/file-viewer-state.ts `SOURCE_VIEW_ENABLED = false`), and the asked mode falls back
// (components/FileViewer.tsx `effectiveDisplayMode`), so no tab lands in `.file-source-view` any more
// and the Prism palette the source view painted has no DOM left to measure. The app's Prism surface
// today is the code fence — `components/MermaidBlock.tsx` `CodeBlock`, which reads through the very
// same sheets (`markdownCodeTheme` for Markdown, `calmCodeTheme` for code). Every text below is the
// text the file fixture carries, so the harness measures the same words in the same sheet. The order
// is the harness's regions: 1 short Markdown fence, 2 the theme.ts text, 3 the notes.md document,
// 4 theme.json, 5 theme.css, 6 page.html, 7 the long file.
createRoot(fenceHost).render(
  <I18nProvider>
    <CodeBlock code={MARKDOWN_FENCE} lang="md" />
    <CodeBlock code={TYPESCRIPT} lang="ts" />
    {/* The Markdown sheet is chosen by the language key: components/MermaidBlock.tsx:393
        reads /^markdown?$/ — "md" is Prism's alias for the grammar, not the sheet's key, so the
        document rides lang="markdown" and its tokens get markdownCodeTheme, the sheet the source
        view read with. */}
    <CodeBlock code={MARKDOWN} lang="markdown" />
    <CodeBlock code={JSON_TEXT} lang="json" />
    <CodeBlock code={CSS_TEXT} lang="css" />
    <CodeBlock code={HTML_TEXT} lang="html" />
    <CodeBlock code={LONG_TYPESCRIPT} lang="ts" />
  </I18nProvider>,
);
