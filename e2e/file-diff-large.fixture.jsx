/* @jsx runtime:automatic */
import { createRoot } from "react-dom/client";
import { I18nProvider } from "../hooks/useI18n";
import { FileViewer } from "../components/FileViewer";

/**
 * The file panel's Diff tab on a **large** file, mounted for real.
 *
 * The file is the app's own `app/native-theme.css` (795 KB, 24,050 lines), served
 * by the harness at `/large.css` — the same bytes the reader had modified.
 *
 * `/api/git/diff` answers the way the server answers for a file past the patch's
 * size cap: the two sides, and **no patch**. That is the shape the Diff tab used
 * to throw away — the viewer accepted an answer only when it carried a patch —
 * and the tab then fell through to the Source view's DOM: 24,000 rows of the
 * technology the Diff tab was replaced to escape, which is the report that the
 * tab "is very laggy, and it didn't use Monaco's diff editor".
 *
 * Nothing here defines Monaco's worker environment: `MonacoDiffView` installs it,
 * and the harness bundles the worker asset that installation asks for. A fixture
 * that installed the environment itself would hide the rule it is meant to catch
 * — the diff algorithm is that worker's work, and without it the computation
 * never answers here.
 */
const CONTENT = await (await fetch("/large.css")).text();
// Two changes, because the reader's own test was the second one:
//  - a value change, which any diff renderer marks;
//  - a **trailing space** at the end of a comment line, exactly the edit made
//    here when the CSS comments are padded. Monaco's default
//    `ignoreTrimWhitespace: true` reports that change as no change at all, and
//    the tab then shows two identical columns with no marks — the report that the
//    diff "is not correct". The file panel's Diff view sets the option false.
const ORIGINAL = CONTENT
  .replace("  --accent: #1d1d1f;", "  --accent: #1d1d1e;")
  .replace("answer on each one.\n", "answer on each one. \n");
if (ORIGINAL === CONTENT) throw new Error("the fixture's changed line is not in the served file");

const MTIME = new Date("2026-12-05T16:00:00Z").toISOString();
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input?.url ?? input), "http://fixture.local");
  if (url.pathname === "/api/git/diff") {
    // The large-file answer: the pair, and no patch.
    return new Response(JSON.stringify({
      supported: true,
      status: "modified",
      original: ORIGINAL,
      modified: CONTENT,
    }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url.pathname.startsWith("/api/files/")) {
    if (url.searchParams.get("type") === "watch") {
      return new Response("", { status: 501, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify({
      content: CONTENT,
      language: "css",
      size: CONTENT.length,
      nextOffset: CONTENT.length,
      truncated: false,
      mtime: MTIME,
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

try { localStorage.setItem("pi-theme", "dark"); } catch { /* private mode */ }
document.documentElement.dataset.theme = "dark";
document.documentElement.classList.toggle("dark", true);

// `?panel=<px>` reproduces the app's real shape: a wide window with the right
// panel open, where the diff's box is the panel and not the window. The layout's
// phone clamp is a viewport rule, so a narrow *viewport* is a phone; a narrow
// *panel* on a desktop window is the case that has to stay split.
const PANEL = Number(new URLSearchParams(location.search).get("panel") ?? 0);
const host = document.createElement("div");
host.id = "file-panel";
host.style.cssText = PANEL > 0
  ? `flex:0 0 ${PANEL}px;width:${PANEL}px;min-height:0;display:block`
  : "flex:1;min-height:0;display:block";
const root = document.getElementById("root");
root.style.cssText = "display:flex;flex-direction:column;height:100vh";
root.appendChild(host);

const t0 = performance.now();

/**
 * The moments that matter, recorded in the page's own clock: the first line the
 * widget painted, and the first change it painted. The reader's symptom was a tab
 * that never finishes, so a report taken at the widget's *creation* would pass on
 * a widget that paints nothing — the line is the answer, and the diff's marks
 * (a change computed in the worker) land a moment after it.
 */
window.__painted = { linesAt: null, signsAt: null };
const watch = setInterval(() => {
  const now = Math.round(performance.now() - t0);
  if (window.__painted.linesAt === null && document.querySelectorAll(".view-line").length > 0) {
    window.__painted.linesAt = now;
  }
  if (window.__painted.signsAt === null
    && document.querySelectorAll(".insert-sign, .delete-sign, .line-insert, .line-delete").length > 0) {
    window.__painted.signsAt = now;
  }
  if (window.__painted.linesAt !== null && window.__painted.signsAt !== null) clearInterval(watch);
}, 16);

createRoot(host).render(
  <I18nProvider>
    <FileViewer
      filePath="/repo/app/native-theme.css"
      cwd="/repo"
      initialDisplayMode="diff"
      watchEnabled={false}
    />
  </I18nProvider>,
);

window.__report = () => ({
  mounted: true,
  bytes: CONTENT.length,
  monaco: Boolean(document.querySelector(".monaco-diff-editor")),
  linesAt: window.__painted.linesAt,
  signsAt: window.__painted.signsAt,
  lines: document.querySelectorAll(".monaco-diff-editor .view-lines .view-line").length,
  inserts: document.querySelectorAll(".monaco-diff-editor .line-insert").length,
  deletes: document.querySelectorAll(".monaco-diff-editor .line-delete").length,
  // The regression's signature: the Source tab's column of rows, painted inside
  // the Diff tab.
  sourceRows: document.querySelectorAll(".file-source-view, .file-source-line, .file-viewer-content .token").length,
  // And the other way the answer went missing: a refusal, or the empty state, on
  // a file the repository says is modified.
  diffDenied: document.querySelectorAll(".file-diff-denied, .file-diff-empty").length,
  // The layout the widget actually painted: Monaco drops to inline (one merged
  // column) below `renderSideBySideInlineBreakpoint`, which is 900px by default —
  // narrower than a file panel, so a Split setting can silently render inline.
  sideBySide: document.querySelectorAll(".monaco-diff-editor.side-by-side").length,
  widgetClass: document.querySelector(".monaco-diff-editor")?.className ?? null,
  widgetWidth: Math.round(document.querySelector(".monaco-diff-editor")?.getBoundingClientRect().width ?? 0),
  panelWidth: PANEL,
  hostWidth: Math.round(host.getBoundingClientRect().width),
  editorWidths: [...document.querySelectorAll(".monaco-diff-editor .editor")].map((el) => Math.round(el.clientWidth)),
});
