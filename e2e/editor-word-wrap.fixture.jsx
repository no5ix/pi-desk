/* @jsx runtime:automatic */
import { createRoot } from "react-dom/client";
import { I18nProvider } from "../hooks/useI18n";
import { FileViewer } from "../components/FileViewer";

/**
 * The real file viewer, mounted in the panel's box, opened in the `Edit` tab, with
 * the header's word-wrap button as the reader's gesture.
 *
 * A long-line Markdown document on purpose: prose is what the viewer wraps by
 * default, so the button starts pressed and the gestures measured are the ones the
 * reader makes on a file they are editing — off, and back on.
 *
 * `?mode=` picks the tab the viewer opens in (the harness opens `edit`), and
 * `?record=on` seeds a Settings › Editor record of `editor.wordWrap: "on"` so the
 * gestures are measured over a record that wants the text wrapped.
 */
const LINES = [];
for (let i = 0; i < 40; i++) {
  LINES.push(`Paragraph ${i} is a long line of prose that only breaks into several rows when the editor wraps it, so keep writing, keep writing, keep writing.`);
}
const CONTENT = `# Heading\n\n${LINES.join("\n")}\n`;

const disk = { content: CONTENT, mtime: new Date("2026-11-20T10:00:00Z").toISOString() };

const theme = "dark";
try { localStorage.setItem("pi-theme", theme); } catch { /* private mode */ }
document.documentElement.dataset.theme = theme;
document.documentElement.classList.toggle("dark", true);

/**
 * `?record=on` writes the reader's own Settings › Editor record before the viewer
 * mounts: a global `editor.wordWrap: "on"`, the setting that made the header's wrap
 * button look dead. The view's `off` used to say *nothing* and hand the record its
 * value back, so with the record saying "on" the text stayed wrapped through every
 * gesture, on and off alike.
 */
if (new URLSearchParams(location.search).get("record") === "on") {
  try {
    localStorage.setItem("pi-web:editor-settings", JSON.stringify({
      version: 1,
      global: { "editor.wordWrap": "on" },
      language: {},
      files: {},
    }));
  } catch { /* private mode */ }
}

const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input?.url ?? input), "http://fixture.local");
  const method = String(init?.method ?? "GET").toUpperCase();
  if (url.pathname.startsWith("/api/files/") && method === "GET" && url.searchParams.get("type") === "watch") {
    return new Response("", { status: 501, headers: { "content-type": "text/event-stream" } });
  }
  if (url.pathname.startsWith("/api/files/") && method === "GET") {
    return new Response(JSON.stringify({
      content: disk.content,
      language: "markdown",
      size: disk.content.length,
      nextOffset: disk.content.length,
      truncated: false,
      mtime: disk.mtime,
    }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url.pathname.startsWith("/api/files/")) {
    return new Response(JSON.stringify({ ok: true, mtime: disk.mtime }), { status: 200, headers: { "content-type": "application/json" } });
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
host.style.minWidth = "0";
host.style.display = "block";
const root = document.getElementById("root");
root.style.display = "flex";
root.style.flexDirection = "column";
root.style.width = "520px";
root.style.height = "100vh";
root.appendChild(host);

createRoot(host).render(
  <I18nProvider>
    <FileViewer
      filePath="/repo/docs/notes.md"
      cwd="/repo"
      initialDisplayMode={new URLSearchParams(location.search).get("mode") ?? "edit"}
      watchEnabled={false}
    />
  </I18nProvider>,
);
