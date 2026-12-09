import { createRoot } from "react-dom/client";
import { useState } from "react";
import * as monaco from "monaco-editor/esm/vs/editor/editor.api";
import { FileViewer } from "@/components/FileViewer";
import { I18nProvider } from "@/hooks/useI18n";
import { writeEditorAutoSave } from "@/lib/editor/auto-save-settings";

/**
 * The Diff tab of a file whose right column **is the file**, in the app's real
 * viewer, over a disk this page owns.
 *
 * The report: a file opened in `Diff` could not be edited. Its right column was the
 * working tree's bytes — the file — and the pane refused keystrokes, so the change the
 * reader had come to read could not be fixed where it was written. The rule under
 * measurement is that the pane types into that column and the viewer's own save
 * machine writes it: auto save, Cmd/S+S, the tab's unsaved mark, the baseline that
 * never moves.
 *
 * The disk is a string and every write in this page lands on it, so "auto save wrote
 * the typed bytes" is a fact the page states, not a chip that lit. Monaco's own model
 * is read the same way: the pair's two addresses, both texts, the caret, and each
 * side's `readOnly` option. A pair rebuilt in the middle of typing shows up here as a
 * new URI (the address names the pair), which is the shape that takes the caret and
 * the undo stack away.
 *
 * `?compare=1` is the pair of files on disk: the reading view whose columns belong to
 * neither the reader nor the working tree, where the right column must stay closed.
 */
const COMPARE = new URLSearchParams(location.search).has("compare");
/** A file big enough that the worker's diff takes real time — the staleness window. */
const BIG = new URLSearchParams(location.search).has("big");
/** The commit a Diff tab was opened from: its pair is history, not the working file. */
const COMMIT = new URLSearchParams(location.search).get("commit");
const FILE_PATH = COMPARE ? "/repo/a.json" : "/repo/README.md";
const PAIR_PATH = "/repo/b.json";

/** Many lines, with change blocks every few lines: the diff is real work for the worker. */
const many = (from, count, marker, every) =>
  Array.from({ length: count }, (_, i) => (i % every === 0 ? `${marker} ${i + from}` : `line ${i + from}`));
/** HEAD's copy, the baseline the Diff pane shows on the left. */
const HEAD_TEXT = BIG
  ? ["line 0", "line 1", ...many(2, 398, "HEAD", 11)].join("\n") + "\n"
  : "line one\nline two\nline three\nline four\nline five\n";
/**
 * The working tree's copy: the file, changed.
 *
 * In the big pair the first change block is **five lines** (lines 3..7), so the change
 * list's first mapping spans several modified lines. Delete from inside that block to the
 * end of the file and the file is left with fewer lines than that mapping names: exactly
 * the stale range the widget's change gutter renders and the model cannot answer. The
 * scattered changes below keep the worker busy, so the list lags by a real beat.
 */
let disk = BIG
  ? ["line 0", "line 1", "TOP A", "TOP B", "TOP C", "TOP D", "TOP E", ...many(7, 419, "DISK", 9)].join("\n") + "\n"
  : "line one\nline two\nthe file, as it lies on disk\nline four\nline five\nline six\n";
let pairDisk = "{\n  \"b\": 2\n}\n";
let version = 1;

const writes = [];
const diskOf = (path) => (path === PAIR_PATH ? pairDisk : disk);
const setDisk = (path, value) => {
  if (path === PAIR_PATH) pairDisk = value;
  else disk = value;
};

window.__writes = () => writes.slice();
window.__disk = () => disk;
window.__draft = () => (window.__draftValue === undefined ? null : window.__draftValue);
window.__dirty = () => document.querySelector("[data-dirty]")?.getAttribute("data-dirty") ?? null;
window.__notes = () => Array.from(document.querySelectorAll(".file-diff-source-note")).map((el) => el.textContent ?? "");
window.__saveChip = () => Boolean(document.querySelector(".file-viewer-save-button"));
/** Settings' switch, moved by the store's own writer, so the row's controls are told. */
window.__setAutoSave = (enabled) => writeEditorAutoSave(enabled === true);

/**
 * The widget, in its own facts.
 *
 * `modifiedUri` names the pair, so it is the pair's identity: a swap of the pair is a
 * new URI. `modifiedReadOnly` is the option the reader's keystrokes answer to.
 */
window.__diffState = () => {
  const widget = monaco.editor.getDiffEditors()[0];
  if (!widget) return null;
  const modified = widget.getModifiedEditor();
  const original = widget.getOriginalEditor();
  const position = modified.getPosition();
  return {
    modifiedUri: modified.getModel()?.uri.toString() ?? null,
    originalUri: original.getModel()?.uri.toString() ?? null,
    modified: modified.getValue(),
    original: original.getValue(),
    modifiedReadOnly: modified.getOption(monaco.editor.EditorOption.readOnly),
    originalReadOnly: original.getOption(monaco.editor.EditorOption.readOnly),
    lineNumber: position?.lineNumber ?? null,
    column: position?.column ?? null,
    lineCount: modified.getModel()?.getLineCount() ?? null,
    sideBySide: Boolean(document.querySelector(".monaco-diff-editor.side-by-side")),
  };
};

/**
 * Select from one line of the right column to the end of the file, so the runner's
 * Backspace deletes a whole tail in one core editing command — the shape the report's
 * stack shows (`_executeCursorEdit` → the change gutter's render).
 */
window.__selectTail = (startLine) => {
  const widget = monaco.editor.getDiffEditors()[0];
  if (!widget) return null;
  const modified = widget.getModifiedEditor();
  const model = modified.getModel();
  if (!model) return null;
  modified.focus();
  modified.setSelection({
    startLineNumber: startLine,
    startColumn: 1,
    endLineNumber: model.getLineCount(),
    endColumn: 1,
  });
  return { lines: model.getLineCount() };
};

/**
 * The widget's own change gutter, in facts/**
 * The widget's own change gutter, in facts: the item count, its box, and its display.
 * It is the renderer that asks about the stale line, so a gutter with no box renders
 * nothing and the crash cannot reach the page.
 */
window.__gutter = () => {
  const root = document.querySelector(".monaco-diff-editor .gutter");
  if (!root) return { present: false, items: 0, height: 0, display: null };
  return {
    present: true,
    items: root.querySelectorAll("div:not(.scroll-decoration)").length,
    height: root.clientHeight,
    display: getComputedStyle(root).display,
  };
};

/**
 * The document asked for a line the text has given up — the call that takes Monaco's
 * change gutter down: `EditorGutter.render` reads the change list the worker computed
 * for the **previous** text, and `getBottomForLineNumber(end - 1)` asks the model
 * `getLineMaxColumn(line)`. A Diff pane whose right column is the file shrinks under
 * the reader's own Delete, so the stale ask is a fact of the surface, and the answer
 * is what decides whether the pane survives it.
 */
window.__askLine = (lineNumber) => {
  const model = monaco.editor.getDiffEditors()[0]?.getModifiedEditor()?.getModel();
  if (!model) return null;
  try {
    return { ok: true, value: model.getLineMaxColumn(lineNumber), lines: model.getLineCount() };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error), lines: model.getLineCount() };
  }
};

/**
 * The undo stack's own facts, read where the keystroke lands: is the right column the
 * focused editor, does its document have anything to give back, and is it writable.
 * A Cmd/Ctrl+Z that does nothing is one of those three, and the report has to say which.
 */
window.__undoFacts = () => {
  const widget = monaco.editor.getDiffEditors()[0];
  if (!widget) return null;
  const modified = widget.getModifiedEditor();
  const model = modified.getModel();
  const active = document.activeElement;
  return {
    textFocus: modified.hasTextFocus(),
    active: active ? (active.className || active.tagName) : null,
    canUndo: typeof model?.canUndo === "function" ? model.canUndo() : null,
    readOnly: modified.getOption(monaco.editor.EditorOption.readOnly),
    line: (model?.getValue() ?? "").split("\n")[2] ?? null,
  };
};

/**
 * The three ways to ask for an undo, probed one at a time: the keystroke (taken by the
 * runner), Monaco's own command, and the document's stack. They answer the same question
 * by different doors, so which one is shut names the layer that is broken.
 */
window.__undoProbe = (mode) => {
  const widget = monaco.editor.getDiffEditors()[0];
  if (!widget) return null;
  const modified = widget.getModifiedEditor();
  const model = modified.getModel();
  const before = (model?.getValue() ?? "").split("\n")[2] ?? null;
  if (mode === "command") modified.trigger("probe", "undo", null);
  if (mode === "model") model?.undo?.();
  return {
    mode: mode ?? "facts",
    before,
    after: (model?.getValue() ?? "").split("\n")[2] ?? null,
    dominant: typeof modified.getHasDominantTextualInput === "function"
      ? modified.getHasDominantTextualInput()
      : null,
    canUndo: model?.canUndo?.() ?? null,
  };
};

const json = (value) => new Response(JSON.stringify(value), {
  status: 200,
  headers: { "content-type": "application/json" },
});

const stamp = () => {
  const mtime = new Date(Date.UTC(2026, 11, 5, 8, 0, version)).toISOString();
  return { mtime, mtimeMs: Date.parse(mtime), version: `v${version}` };
};

const readPath = (url) => decodeURIComponent(url.pathname.replace(/^\/api\/files\//, "").replace(/\/$/, ""));

globalThis.fetch = async (input, init) => {
  const url = new URL(String(typeof input === "string" ? input : input.url), window.location.origin);
  if (url.pathname === "/api/git/diff") {
    if (COMPARE) return json({ supported: false });
    const at = url.searchParams.get("ref");
    // A commit tab's pair is the commit's copy beside its parent's: neither is the
    // working file, so the pane reads it and never types into it.
    const sides = at
      ? { original: HEAD_TEXT, modified: `${HEAD_TEXT}the commit's own copy\n` }
      : { original: HEAD_TEXT, modified: disk };
    return json({
      supported: true,
      status: "modified",
      patch: "--- a/README.md\n+++ b/README.md\n@@ -1,5 +1,6 @@\n",
      ...sides,
    });
  }
  if (url.pathname.startsWith("/api/files/")) {
    if (url.searchParams.get("type") === "watch") {
      return new Response("", { status: 501, headers: { "content-type": "text/event-stream" } });
    }
    if (url.pathname === "/api/files/compare") {
      // A pair of files on disk: the reading view, whose columns belong to no buffer.
      return json({
        supported: true,
        identical: false,
        patch: `--- a/${url.searchParams.get("a")}\n+++ b/${url.searchParams.get("b")}\n@@ -1,6 +1,3 @@\n`,
        aContent: disk,
        bContent: pairDisk,
      });
    }
    if (url.searchParams.get("type") !== "read") return json({});
    const path = readPath(url);
    const text = diskOf(path);
    if ((init?.method ?? "GET").toUpperCase() === "PUT") {
      const body = JSON.parse(String(init.body));
      version += 1;
      setDisk(path, body.content);
      writes.push({ path, content: body.content });
      const now = stamp();
      return json({ ...now, size: body.content.length });
    }
    const now = stamp();
    return json({
      content: text,
      language: path.endsWith(".json") ? "json" : "markdown",
      size: text.length,
      nextOffset: text.length,
      truncated: false,
      ...now,
    });
  }
  return json({});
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

/**
 * The panel's box: 900px, so the layout is split and both columns are on screen. The
 * diff's box is the panel, never the window, and the harness measures it that way.
 */
const host = document.createElement("div");
host.id = "file-panel";
host.style.cssText = "flex:0 0 900px;width:900px;min-height:0;display:block";
const root = document.getElementById("root");
root.style.cssText = "display:flex;flex-direction:column;height:100vh";
root.appendChild(host);

function Panel() {
  const [dirty, setDirty] = useState(false);
  const [draft, setDraft] = useState(null);
  return (
    <div data-dirty={String(dirty)} style={{ height: "100%", minHeight: 0, display: "flex", flexDirection: "column" }}>
      <FileViewer
        filePath={FILE_PATH}
        cwd="/repo"
        compareWith={COMPARE ? PAIR_PATH : null}
        diffCommitSha={COMMIT}
        initialDisplayMode="diff"
        watchEnabled={false}
        documentKey={`file:${FILE_PATH}`}
        tabId={`file:${FILE_PATH}`}
        initialDraft={draft}
        onDraftChange={(next) => {
          window.__draftValue = next;
          setDraft(next);
          setDirty(next !== null);
        }}
        onDirtyChange={(next) => setDirty(next)}
      />
    </div>
  );
}

createRoot(host).render(
  <I18nProvider>
    <Panel />
  </I18nProvider>,
);
