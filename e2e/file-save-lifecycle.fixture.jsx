import { createRoot } from "react-dom/client";
import { useState } from "react";
import { FileViewer } from "@/components/FileViewer";
import { AppNoticeShelf } from "@/components/AppNoticeShelf";
import { I18nProvider } from "@/hooks/useI18n";
import { writeEditorAutoSave } from "@/lib/editor/auto-save-settings";

/**
 * The documents the disk does not know, in the viewer that shows them.
 *
 * The report was a new file that answered Ctrl+S with nothing, and a file picked
 * from the browser's sheet whose Save rewrote the buffer into a copy. The two are
 * the same missing fact: the app asked the tab's *name* what a Save may promise.
 * `lib/editor/document-persistence.ts` is the answer, the tab carries it, and this
 * page measures what the viewer does with it:
 *
 *  - a scratch buffer: the row names the control "Save As", Ctrl+S asks the shell
 *    for a place exactly once, and the buffer is never written to the files API —
 *    a pathless document has no file to write, and a silent failure is what the
 *    report was;
 *  - a file the browser picked, on a browser that handed over a handle: the row
 *    says "Save", because that is what the gesture does;
 *  - a workspace file: typing marks the tab dirty and the auto-save writes the
 *    typed bytes, and the row shows no saver at all.
 *
 * The reads and writes are this page's own, so every write is a fact that can be
 * counted — and the panel publishes the viewer's unsaved mark as `data-dirty`, the
 * fact the auto save pass measures: with the switch off the disk stays behind, so the
 * mark must stay lit.
 */
const FILE_PATH = "/repo/app/a.ts";

window.__saves = [];
window.__writes = [];
window.__saveAsCalls = [];
/**
 * Settings' switch, flipped the way the page flips it: the store's own writer, so the
 * watchers (the header row's Save button) are told, and not only the machine that asks
 * localStorage at the decision. A bare `localStorage.setItem` is what a *second* window
 * does, and this page is one window — the app's switch is the writer, and measuring the
 * switch means using it.
 */
window.__setAutoSave = (enabled) => writeEditorAutoSave(enabled === true);

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { "content-type": "application/json" },
});

let version = 1;

window.fetch = async (input, init) => {
  const url = new URL(String(typeof input === "string" ? input : input.url), window.location.origin);
  if (!url.pathname.startsWith("/api/files/")) return json({});
  if (url.searchParams.get("type") !== "read") return json({});
  if ((init?.method ?? "GET").toUpperCase() === "PUT") {
    const body = JSON.parse(String(init.body));
    version += 1;
    window.__writes.push({ path: url.pathname, content: body.content });
    const mtime = new Date(Date.UTC(2026, 10, 30, 8, 0, version)).toISOString();
    return json({ mtime, version: `v${version}`, mtimeMs: Date.parse(mtime), size: body.content.length });
  }
  return json({
    content: "export const a = 1;\n",
    size: 20,
    version: `v${version}`,
    mtime: new Date(Date.UTC(2026, 10, 30, 7, 0, version)).toISOString(),
    mtimeMs: Date.parse(new Date(Date.UTC(2026, 10, 30, 7, 0, version)).toISOString()),
  });
};

/**
 * A scratch buffer, and a browser-picked file whose handle the page holds.
 *
 * `onSaveAs` is the shell's: the native panel, the write, the answer. The fixture
 * records the calls and returns true, which is the shell saying it wrote; the
 * viewer's own contract is the mark leaving and the words the row shows.
 */
function Panel({ kind, label, initialText, onSaveAs, saveLabelKey }) {
  const [draft, setDraft] = useState(initialText);
  const [dirty, setDirty] = useState(false);
  return (
    <div style={{ height: "420px", display: "flex", flexDirection: "column", borderBottom: "1px solid var(--border)" }}>
      <div data-panel={kind} data-save-key={saveLabelKey ?? "unset"} data-dirty={String(dirty)} style={{ height: "100%", minHeight: 0, display: "flex", flexDirection: "column" }}>
        <FileViewer
          filePath={kind === "file" ? FILE_PATH : ""}
          fileLabel={label}
          documentKey={kind === "file" ? `file:${FILE_PATH}` : `untitled:${kind}`}
          tabId={kind === "file" ? `file:${FILE_PATH}` : `untitled:${kind}`}
          initialDisplayMode="edit"
          untitled={kind !== "file"}
          untitledName={kind === "scratch" ? "Untitled-1" : kind === "handle" ? "notes.txt" : undefined}
          saveLabelKey={saveLabelKey}
          onSaveAs={onSaveAs}
          initialDraft={draft}
          onDraftChange={(next) => {
            setDraft(next);
            setDirty(next !== null);
          }}
          onDirtyChange={(next) => setDirty(next)}
        />
      </div>
    </div>
  );
}

function App() {
  const scratchSave = async () => {
    window.__saveAsCalls.push("scratch");
    return true;
  };
  const handleSave = async () => {
    window.__saveAsCalls.push("handle");
    return true;
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", height: "1300px" }}>
      <Panel kind="scratch" label="Untitled-1" initialText="a draft with no name" onSaveAs={scratchSave} />
      <Panel kind="handle" label="notes.txt" initialText="bytes the browser handed over" onSaveAs={handleSave} saveLabelKey="files.save" />
      <Panel kind="file" label="a.ts" initialText={null} />
      <AppNoticeShelf />
    </div>
  );
}

createRoot(document.getElementById("root")).render(
  <I18nProvider>
    <App />
  </I18nProvider>,
);
