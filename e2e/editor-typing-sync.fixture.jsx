import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { useState } from "react";
import { FileViewer } from "@/components/FileViewer";
import { CodeEditor } from "@/components/CodeEditor";
import { AppNoticeShelf } from "@/components/AppNoticeShelf";
import { I18nProvider } from "@/hooks/useI18n";
import * as monaco from "monaco-editor/esm/vs/editor/editor.api";

/**
 * The documents the typing-sync test types into.
 *
 * Two hosts, because the two halves of the flow are measured apart:
 *
 *  - `viewer`: the real `FileViewer` for a real path, with the app's own auto-save
 *    machine, the app's own draft/content contract, and a files API this page owns.
 *    The read and the write answer at a latency the test sets, which is the only way
 *    to put a save response in the middle of typing;
 *  - `probe`: the bare `CodeEditor` under a parent that plays FileViewer's contract
 *    (`value={draft ?? content}`), with the parent's renders and saves driven from
 *    the test. This is where "React renders with an older snapshot" is asked of the
 *    editor on its own, with no fetch in the way.
 *
 * Every mutation of every model is recorded with its range (`window.__log`), because
 * a keystroke and a document replacement are the same event with a different range:
 * the range is what names who wrote the text.
 */
const FILE_PATH = "/repo/typing.ts";
const WATCHED_PATH = "/repo/watched.ts";

/** The disks, as this page's server. The write moves them; the response may be late. */
const newDisk = (content) => ({ content, version: 1, mtimeMs: Date.parse("2026-01-01T00:00:00Z") });
const disks = new Map([
  [FILE_PATH, newDisk("test\n")],
  [WATCHED_PATH, newDisk("watched\n")],
]);
const diskFor = (path) => disks.get(path) ?? disks.get(FILE_PATH);
// The app encodes a path as its segments, so the URL carries `repo/watched.ts` for
// `/repo/watched.ts`. Put the leading slash back before looking the disk up.
const pathOfRequest = (url) => {
  const decoded = decodeURIComponent(url.pathname.slice("/api/files/".length));
  const full = decoded.startsWith("/") ? decoded : `/${decoded}`;
  return disks.has(full) ? full : FILE_PATH;
};
const realFetch = window.fetch.bind(window);

window.__putDelay = 0;
window.__getDelay = 0;
window.__writes = [];
window.__reads = [];
window.__conflicts = [];
window.__log = [];
window.__reports = [];
window.__parentRenders = [];

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { "content-type": "application/json" },
});
const sleep = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());
const stampOf = (disk) => ({
  version: `v${disk.version}`,
  mtime: new Date(disk.mtimeMs).toISOString(),
  mtimeMs: disk.mtimeMs,
});

/** An outside writer moves a disk: new bytes, new version, new modification time. */
window.__setDisk = (content, path = FILE_PATH) => {
  const disk = diskFor(path);
  disk.content = content;
  disk.version += 1;
  disk.mtimeMs += 1000;
  return { ...disk };
};
window.__disk = (path = FILE_PATH) => ({ ...diskFor(path) });

/**
 * The watcher's frames, pushed into the harness's own `?type=watch-all` stream: the
 * node server keeps that EventSource open and relays whatever is posted to it.
 *
 * This is how the watcher's rule is measured instead of asserted. An outside change to
 * a buffer with nothing of ours in it is taken; one to a buffer that has something of
 * ours is only offered, and the reader's words stay in the editor either way.
 */
window.__pushFrame = async (frame) => {
  const response = await fetch(`/__push-frame?t=${Date.now()}`, {
    method: "POST",
    body: JSON.stringify(frame),
  });
  return response.ok;
};
/**
 * A formatter: the write lands, and the bytes on disk are not the bytes that went out.
 * The save's confirmation read is the editor's word that the file moved, and the reader
 * sees the formatted text.
 */
window.__formatOnWrite = false;
window.__connectedFrame = (path = WATCHED_PATH) => ({
  type: "connected",
  paths: [path],
  files: [(() => {
    const disk = diskFor(path);
    return {
      filePath: path,
      sessionId: null,
      exists: true,
      mtimeMs: disk.mtimeMs,
      ctimeMs: disk.mtimeMs,
      ino: 1,
      size: disk.content.length,
    };
  })()],
});
window.__changeFrame = (path = WATCHED_PATH) => {
  const disk = diskFor(path);
  return {
    type: "change",
    filePath: path,
    sessionId: null,
    mtime: new Date(disk.mtimeMs).toISOString(),
    mtimeMs: disk.mtimeMs,
    size: disk.content.length,
    version: `v${disk.version}`,
  };
};

window.fetch = async (input, init) => {
  const url = new URL(String(typeof input === "string" ? input : input.url), window.location.origin);
  // The frame relay is the harness's own server, and the watcher's stream is an
  // EventSource: neither is the app's files API, so both go to the real fetch.
  if (!url.pathname.startsWith("/api/files/")) return realFetch(input, init);
  if (url.searchParams.get("type") !== "read") return json({});
  const disk = diskFor(pathOfRequest(url));
  if ((init?.method ?? "GET").toUpperCase() === "PUT") {
    const body = JSON.parse(String(init.body));
    if (body.baseVersion && body.baseVersion !== `v${disk.version}` && body.allowOverwrite !== true) {
      window.__conflicts.push({ baseVersion: body.baseVersion, disk: `v${disk.version}` });
      return json({ error: "The file changed on disk.", code: "CONFLICT" }, 409);
    }
    // The bytes land when the request lands; only the answer is late. That is the
    // shape of a slow server, and the shape a response has to be ready for.
    disk.content = window.__formatOnWrite ? `${body.content}// formatted\n` : body.content;
    disk.version += 1;
    disk.mtimeMs += 1000;
    window.__writes.push({ content: body.content, at: Math.round(performance.now()) });
    await sleep(window.__putDelay);
    return json({ ...stampOf(disk), size: disk.content.length });
  }
  window.__reads.push({ content: disk.content, at: Math.round(performance.now()) });
  await sleep(window.__getDelay);
  return json({ content: disk.content, size: disk.content.length, ...stampOf(disk) });
};

/** The model behind a document key, and a recorder of everything that writes it. */
const modelOf = (documentKey) => monaco.editor.getModel(
  monaco.Uri.parse(`inmemory://pi-desk.editor/${encodeURIComponent(documentKey)}`),
);
const editorOf = (documentKey) => {
  const model = modelOf(documentKey);
  if (!model) return null;
  return (monaco.editor.getEditors?.() ?? []).find((item) => item.getModel() === model) ?? null;
};

function watchModel(documentKey) {
  const model = modelOf(documentKey);
  if (!model) return false;
  model.onDidChangeContent((event) => {
    const removed = event.changes.reduce((total, change) => total + change.rangeLength, 0);
    const inserted = event.changes.reduce((total, change) => total + change.text.length, 0);
    const lengthBefore = model.getValueLength() + removed - inserted;
    // A whole-document write is one that removes everything the document held. A
    // keystroke removes nothing (or one character), so the two are told apart here.
    const full = event.isFlush === true || (lengthBefore > 0 && removed >= lengthBefore);
    window.__log.push({
      t: Math.round(performance.now()),
      key: documentKey,
      value: model.getValue(),
      full,
      changes: event.changes.map((change) => ({
        range: [change.range.startLineNumber, change.range.startColumn, change.range.endLineNumber, change.range.endColumn],
        text: change.text,
        removed: change.rangeLength,
      })),
    });
  });
  return true;
}
window.__watch = watchModel;
window.__model = (documentKey) => modelOf(documentKey)?.getValue() ?? null;
window.__caret = (documentKey) => {
  const editor = editorOf(documentKey);
  const position = editor?.getPosition();
  return position ? { line: position.lineNumber, column: position.column } : null;
};
window.__reset = () => {
  window.__log.length = 0;
  window.__writes.length = 0;
  window.__reads.length = 0;
  window.__reports.length = 0;
  window.__parentRenders.length = 0;
};
/** Where the log stands now, so a check can look only at what happened after. */
window.__markLog = () => window.__log.length;

/**
 * The parent as `FileViewer` plays it: the buffer is the draft, a save states the
 * disk's content and clears the draft, and a read reports the bytes the disk holds.
 *
 * The save is scripted, so the test can ask for the order the viewer uses today
 * (`setData` and the clear in one pass) and the order that produced the original
 * report (the clear first, the content a beat later), and see which one the editor
 * survives.
 */
const INITIAL = "test\n";

function Probe() {
  const [content, setContent] = useState(INITIAL);
  /**
   * The identity of the bytes the parent is showing, owned by the parent: it moves
   * when the text comes from the disk (a read, a reload, a save's answer) and never
   * when the text is what the editor just reported. That is the whole contract the
   * editor needs to tell "the file moved" from "an older snapshot of my own words".
   */
  const [contentSource, setContentSource] = useState(0);
  const [draft, setDraft] = useState(null);
  const [forced, setForced] = useState(null);

  const readAnswer = (text) => {
    setContent(text);
    setContentSource((source) => source + 1);
  };

  // The parent's API for the test. Every one of these is something a real render of
  // the app does: a save's settle, a read's answer, an explicit reload, and a render
  // that carries a snapshot from before the last keystroke.
  window.__settle = (order = "viewer") => {
    const buffer = draft ?? content;
    if (order === "viewer") {
      readAnswer(buffer);
      setDraft(null);
    } else {
      setDraft(null);
      setTimeout(() => readAnswer(buffer), 60);
    }
    return buffer;
  };
  window.__readAnswer = (text) => readAnswer(text);
  window.__reload = (text) => {
    setDraft(null);
    readAnswer(text);
  };
  window.__renderStale = (text) => setForced(text);
  window.__renderStaleSync = (text) => flushSync(() => setForced(text));
  window.__renderCurrent = () => setForced(null);
  window.__renderCurrentSync = () => flushSync(() => setForced(null));

  /**
   * Type one character at a time, and make the parent render a snapshot one
   * keystroke behind between every two of them.
   *
   * That interleaving is not exotic: a render lands between two fast keystrokes all
   * the time, and a save's settle is the render that carries the document's *older*
   * text (the disk's bytes) while the model carries the newer one. `flushSync` is
   * what makes the order deterministic, which is the whole point of the check.
   */
  window.__typeWithStaleRenders = (text) => {
    window.__renderCurrent();
    const model = modelOf("probe:typing");
    const editor = editorOf("probe:typing");
    if (!model || !editor) return false;
    model.setValue("");
    const textarea = editor.getDomNode()?.querySelector("textarea");
    if (!textarea) return false;
    textarea.focus();
    // The load above is a document load, not the reader's typing: the measurement is
    // the keystrokes that follow.
    window.__log.length = 0;
    for (let index = 0; index < text.length; index += 1) {
      document.execCommand("insertText", false, text[index]);
      flushSync(() => setForced(text.slice(0, index)));
    }
    flushSync(() => setForced(null));
    return true;
  };

  window.__save = () => {
    window.__settle("viewer");
    return true;
  };

  return (
    <div style={{ height: "320px", width: "100%" }}>
      <CodeEditor
        filePath="/repo/probe.ts"
        documentKey="probe:typing"
        contentSource={`probe:${contentSource}`}
        value={forced ?? draft ?? content}
        onChange={(next) => {
          window.__reports.push(next);
          setDraft(next === content ? null : next);
        }}
        onSave={() => window.__save()}
      />
    </div>
  );
}

function App() {
  const [probeMounted, setProbeMounted] = useState(true);
  // Unmounting and mounting the editor is what switching a tab and coming back is:
  // the widget goes, Monaco's model of the document stays, and the parent is free to
  // come back holding an older snapshot of it.
  window.__setProbeMounted = (next) => setProbeMounted(next);
  return (
    <div style={{ display: "flex", flexDirection: "column", height: "1300px" }}>
      <div data-panel="viewer" style={{ height: "420px", minHeight: 0, display: "flex", flexDirection: "column", borderBottom: "1px solid var(--border)" }}>
        <FileViewer
          filePath={FILE_PATH}
          fileLabel="typing.ts"
          documentKey="file:/repo/typing.ts"
          tabId="file:/repo/typing.ts"
          initialDisplayMode="edit"
          watchEnabled={false}
          initialDraft={null}
        />
      </div>
      <div data-panel="watched" style={{ height: "300px", minHeight: 0, display: "flex", flexDirection: "column", borderBottom: "1px solid var(--border)" }}>
        <FileViewer
          filePath={WATCHED_PATH}
          fileLabel="watched.ts"
          documentKey="file:/repo/watched.ts"
          tabId="file:/repo/watched.ts"
          initialDisplayMode="edit"
          initialDraft={null}
        />
      </div>
      <div data-panel="probe" style={{ height: "340px", minHeight: 0, display: "flex", flexDirection: "column" }}>
        {probeMounted ? <Probe /> : null}
      </div>
      <AppNoticeShelf />
    </div>
  );
}

createRoot(document.getElementById("root")).render(
  <I18nProvider>
    <App />
  </I18nProvider>,
);
