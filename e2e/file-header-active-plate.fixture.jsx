/* @jsx runtime:automatic */
import { createRoot } from "react-dom/client";
import { I18nProvider } from "../hooks/useI18n";
import { FileViewer } from "../components/FileViewer";

/**
 * A markdown file open in the file panel, mounted for real, for one measurement: what a
 * header control wears when it is **on**.
 *
 * The file header's row carries the document's switches: the one `File Mode` button — the
 * current view's glyph, the words, a caret, and `<>` Source / the eye Preview / the pencil
 * Edit in a list under it — and beside it the outline's toggle, which opens the column that
 * stands beside the document. The button wears no background in any state and lights its glyph
 * in the row's accent while its list is open, while the outline's toggle is the row's
 * plate-paying switch in the dark theme and bare in the light one. Only the browser knows: the
 * plates are `color-mix(…)` films — `color-mix(in srgb, var(--text) 13%, transparent)` over the
 * file's page `--editor-bg`, against the outline column's `--file-list-bg` — and the inks are
 * the row's own tokens.
 *
 * `Source` is the mode: it draws the file without Monaco, so the page is the header and
 * the document, and the header's controls are the subject. `?theme=dark` runs the same
 * page in the dark palette, where a film of dark ink is invisible over near-black and the
 * fill that reads is the raised surface.
 */
const MARKDOWN = [
  "# Done and merged",
  "",
  "A paragraph with `npm ci` in it, long enough to scroll the document.",
  "",
  "## The plate",
  "### Deeper than the column",
  "#### One fill for the row",
  "##### The pointer's plate",
  "###### The press",
  "",
].join("\n");

const disk = { content: MARKDOWN, mtime: new Date("2026-11-20T10:00:00Z").toISOString() };

const theme = new URLSearchParams(location.search).get("theme") === "dark" ? "dark" : "light";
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
host.style.minWidth = "0";
host.style.minHeight = "0";
host.style.display = "block";
const root = document.getElementById("root");
root.style.display = "flex";
root.style.height = "100vh";
root.appendChild(host);

createRoot(host).render(
  <I18nProvider>
    <FileViewer
      filePath="/tmp/notes/notes.md"
      cwd="/tmp/notes"
      initialDisplayMode="source"
      watchEnabled={false}
      onDirtyChange={() => {}}
    />
  </I18nProvider>,
);
