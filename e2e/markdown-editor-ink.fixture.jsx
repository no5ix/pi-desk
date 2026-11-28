/* @jsx runtime:automatic */
import { createRoot } from "react-dom/client";
import { I18nProvider } from "../hooks/useI18n";
import { FileViewer } from "../components/FileViewer";

/**
 * The file panel showing a markdown document, mounted for real.
 *
 * `Edit` is the same document as `Source` and `Preview`, so it is read the same
 * way: an `inline code` span carries the palette's code colour, and a heading
 * carries its own level's colour — in the editor and in the outline beside it,
 * which is the ladder's other half.
 *
 * Monaco is loaded as the app loads it, no stub, because the ink is the point:
 * Monaco styles tokens with rules it injects, which can out-rank a line's own
 * colour, and it tokenizes every markdown heading as the same `keyword.md` token,
 * so the per-level colour is drawn from the text (lib/editor/markdown-headings.ts)
 * and can quietly land on a fence's `#` line.
 *
 * The file is served from a fetch mock, markdown and all. `?unfixed=1` flattens
 * the ladder (one colour for every heading, plain ink for inline code) so the
 * check is known to measure the colour it was written for.
 */
const MARKDOWN = [
  "# Level one heading",
  "A paragraph with `npm ci` and `/Users/lynx/pi-web` inside it.",
  "## Level two heading",
  "### Level three heading",
  "#### Level four heading",
  "##### Level five heading",
  "###### Level six heading",
  "```sh",
  "# a fence line, never a heading",
  "```",
  "A [link](https://example.com) and one more `code span`.",
  "",
].join("\n");

const disk = { content: MARKDOWN, mtime: new Date("2026-11-20T10:00:00Z").toISOString() };

const theme = "dark";
try { localStorage.setItem("pi-theme", theme); } catch { /* private mode */ }
document.documentElement.dataset.theme = theme;
document.documentElement.classList.toggle("dark", theme === "dark");

const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input?.url ?? input), "http://fixture.local");
  if (url.pathname.startsWith("/api/files/") && String(init?.method ?? "GET").toUpperCase() === "GET") {
    if (url.searchParams.get("type") === "watch") {
      return new Response("", { status: 501, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify({
      content: disk.content,
      language: "markdown",
      size: disk.content.length,
      nextOffset: disk.content.length,
      truncated: false,
      mtime: disk.mtime,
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
host.style.flex = "1";
host.style.minHeight = "0";
host.style.display = "block";
const root = document.getElementById("root");
root.style.display = "flex";
root.style.height = "100vh";
root.appendChild(host);

createRoot(host).render(
  <I18nProvider>
    <FileViewer
      filePath="/tmp/notes/PLAN.md"
      cwd="/tmp/notes"
      initialDisplayMode="edit"
      watchEnabled={false}
      onDirtyChange={() => {}}
    />
  </I18nProvider>,
);

const INLINE_CODE = /^`[^`]+`$/;

if (new URLSearchParams(location.search).get("unfixed") === "1") {
  // Inline code, flattened: Monaco names token classes a build hash (mtk16 today),
  // so the pass that must show the missing colour paints by the text, not by a
  // class that moves between builds.
  const flatten = () => {
    for (const span of document.querySelectorAll(".view-lines span")) {
      if (INLINE_CODE.test(span.textContent ?? "")) span.style.color = "var(--code-plain)";
    }
  };
  new MutationObserver(flatten).observe(document.body, { childList: true, subtree: true });
  flatten();
  const style = document.createElement("style");
  style.textContent = `
    .file-toc-row.is-level-1 .file-toc-text,
    .file-toc-row.is-level-2 .file-toc-text,
    .file-toc-row.is-level-3 .file-toc-text,
    .file-toc-row.is-level-4 .file-toc-text,
    .file-toc-row.is-level-5 .file-toc-text,
    .file-toc-row.is-level-6 .file-toc-text { color: var(--text-dim) !important; }
    .monaco-editor .view-lines .editor-heading-1,
    .monaco-editor .view-lines .editor-heading-2,
    .monaco-editor .view-lines .editor-heading-3,
    .monaco-editor .view-lines .editor-heading-4,
    .monaco-editor .view-lines .editor-heading-5,
    .monaco-editor .view-lines .editor-heading-6 { color: var(--code-plain) !important; }
  `;
  document.head.appendChild(style);
}
