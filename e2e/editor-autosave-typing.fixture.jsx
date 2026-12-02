import { createRoot } from "react-dom/client";
import { useState } from "react";
import { FileViewer } from "@/components/FileViewer";
import { AppNoticeShelf } from "@/components/AppNoticeShelf";
import { I18nProvider } from "@/hooks/useI18n";
import * as monaco from "monaco-editor/esm/vs/editor/editor.api";

/**
 * The documents fast typing is measured in.
 *
 *  - `small`: the report's shape, a short file typed in word by word.
 *  - `large`: a long Markdown document, so the per-keystroke cost of everything the
 *    viewer derives from the whole buffer (the outline, the draft's report to the
 *    shell, the save's payload, the read-back) is in the measurement, which is what
 *    the report's "sometimes, when typing quickly" points at.
 *
 * The files API is this page's own: the read and the write answer at a latency the
 * test sets, so a save response, a follow-up save, and the read a clean save asks for
 * can all be placed in the middle of typing.
 */
const SMALL_PATH = "/repo/typing.ts";
const LARGE_PATH = "/repo/large.md";

/** A document big enough that a full-document copy is measurable. */
const largeText = (() => {
  const parts = [];
  for (let index = 0; index < 120; index += 1) {
    parts.push(`## Section ${index}\n\nThe quick brown fox jumps over the lazy dog when it rains, and the lazy dog jumps back.\n`);
    parts.push(`- item one for section ${index}\n- item two for section ${index}\n\n`);
    parts.push("```ts\nconst value = " + index + ";\nfunction demo() { return value; }\n```\n\n");
  }
  return parts.join("");
})();

const newDisk = (content) => ({ content, version: 1, mtimeMs: Date.parse("2026-01-01T00:00:00Z") });
const disks = new Map([
  [SMALL_PATH, newDisk("test\n")],
  [LARGE_PATH, newDisk(largeText)],
]);
const diskFor = (path) => disks.get(path) ?? disks.get(SMALL_PATH);
const pathOfRequest = (url) => {
  const decoded = decodeURIComponent(url.pathname.slice("/api/files/".length));
  const full = decoded.startsWith("/") ? decoded : `/${decoded}`;
  return disks.has(full) ? full : SMALL_PATH;
};
const realFetch = window.fetch.bind(window);

/** The latency of the two halves of the save cycle, in milliseconds. */
window.__putDelay = 0;
window.__getDelay = 0;
/**
 * The next N reads fail the way the real app's read fails. `error` answers with the
 * route's own error payload (a 500, a refusal, a file that moved out of the app's
 * folder); `reject` is the transport itself (a dev server that restarted, a starved
 * connection pool, an aborted request). The read a clean save asks for is the read
 * that lands in the middle of typing, so this is how a mid-typing failure of the
 * app's own read is placed in front of the editor.
 */
window.__failNextReads = 0;
window.__failRead = "error";
/**
 * The write answers with **no version and no mtime**, the way an older build or a proxy
 * that answered the route does. That is the case in which the save's own confirmation read
 * is the only word the save machine gets about the disk, and it is the case a save
 * completion used to be allowed to write the editor over.
 */
window.__writeNoVersion = false;
/** Every model mutation, with the range that names who wrote it. */
window.__log = [];
/** Every write body that reached the (fake) server. */
window.__writes = [];
/** Writes the server refused with a conflict: the disk moved under the buffer. */
window.__writeRefusals = [];
/** Every read that reached the (fake) server. */
window.__reads = [];
/** Every draft the viewer reported upward, with its length. */
window.__drafts = [];
/** Long tasks, from the browser's own observer. */
window.__longTasks = [];
/** Frames, so the cost of a keystroke can be read as the gap to the next frame. */
window.__frames = [];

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

/** Settings › Editor › Auto save, as the reader's browser holds it. */
window.__autoSaveKey = "pi-web:editor-auto-save";
window.__setAutoSave = (on) => {
  window.localStorage.setItem(window.__autoSaveKey, String(on === true));
  return window.localStorage.getItem(window.__autoSaveKey);
};
window.__autoSave = () => window.localStorage.getItem(window.__autoSaveKey);

/** The disk moved under the editor (an outside writer). */
window.__setDisk = (content, path = SMALL_PATH) => {
  const disk = diskFor(path);
  disk.content = content;
  disk.version += 1;
  disk.mtimeMs += 1000;
  return { ...disk };
};
window.__disk = (path = SMALL_PATH) => ({ ...diskFor(path) });

window.fetch = async (input, init) => {
  const url = new URL(String(typeof input === "string" ? input : input.url), window.location.origin);
  if (!url.pathname.startsWith("/api/files/")) return realFetch(input, init);
  if (url.searchParams.get("type") !== "read") return json({});
  const disk = diskFor(pathOfRequest(url));
  if ((init?.method ?? "GET").toUpperCase() === "PUT") {
    const body = JSON.parse(String(init.body));
    if (body.baseVersion && body.baseVersion !== `v${disk.version}` && body.allowOverwrite !== true) {
      // A refused write is news the test needs: the row's conflict state is measured from
      // it, and a success log cannot show a request the server said no to.
      window.__writeRefusals.push({
        path: pathOfRequest(url),
        baseVersion: body.baseVersion ?? null,
        diskVersion: `v${disk.version}`,
        at: Math.round(performance.now()),
      });
      return json({ error: "The file changed on disk.", code: "CONFLICT" }, 409);
    }
    // The bytes land when the request lands; only the answer is late.
    disk.content = body.content;
    disk.version += 1;
    disk.mtimeMs += 1000;
    window.__writes.push({ path: pathOfRequest(url), content: body.content, at: Math.round(performance.now()) });
    await sleep(window.__putDelay);
    if (window.__writeNoVersion) return json({ size: disk.content.length });
    return json({ ...stampOf(disk), size: disk.content.length });
  }
  window.__reads.push({ path: pathOfRequest(url), at: Math.round(performance.now()), bytes: disk.content.length });
  if (window.__failNextReads > 0) {
    window.__failNextReads -= 1;
    await sleep(window.__getDelay);
    if (window.__failRead === "reject") throw new TypeError("Failed to fetch");
    return json({ error: "The file could not be read." }, 500);
  }
  return json({ content: disk.content, size: disk.content.length, ...stampOf(disk) });
};

const modelOf = (documentKey) => monaco.editor.getModel(
  monaco.Uri.parse(`inmemory://pi-desk.editor/${encodeURIComponent(documentKey)}`),
);
const editorOf = (documentKey) => {
  const model = modelOf(documentKey);
  if (!model) return null;
  return (monaco.editor.getEditors?.() ?? []).find((item) => item.getModel() === model) ?? null;
};

/**
 * Record every mutation of a model, with the range that names its author.
 *
 * A keystroke removes nothing (or one character) at the caret; a document
 * replacement removes everything the document held. The distinction is the whole
 * instrument: a replacement during typing is the write that can move letters.
 */
function watchModel(documentKey) {
  const model = modelOf(documentKey);
  if (!model) return false;
  model.onDidChangeContent((event) => {
    const removed = event.changes.reduce((total, change) => total + change.rangeLength, 0);
    const inserted = event.changes.reduce((total, change) => total + change.text.length, 0);
    const lengthBefore = model.getValueLength() + removed - inserted;
    const full = event.isFlush === true || (lengthBefore > 0 && removed >= lengthBefore);
    const at = Math.round(performance.now());
    const position = editorOf(documentKey)?.getPosition();
    window.__log.push({
      t: at,
      key: documentKey,
      length: model.getValueLength(),
      full,
      flush: event.isFlush === true,
      removed,
      inserted,
      changes: event.changes.map((change) => ({
        range: [change.range.startLineNumber, change.range.startColumn, change.range.endLineNumber, change.range.endColumn],
        text: change.text.slice(0, 40),
        removed: change.rangeLength,
      })),
      caret: position ? { line: position.lineNumber, column: position.column } : null,
      // The gap from this mutation to the next frame is the main-thread work the
      // app did on its behalf: the keystroke's real cost, in the browser's own units.
      nextFrame: null,
    });
    const entry = window.__log[window.__log.length - 1];
    requestAnimationFrame(() => {
      entry.nextFrame = Math.round(performance.now()) - at;
    });
  });
  return true;
}
window.__watch = watchModel;
window.__model = (documentKey) => modelOf(documentKey)?.getValue() ?? null;
window.__caret = (documentKey) => {
  const position = editorOf(documentKey)?.getPosition();
  return position ? { line: position.lineNumber, column: position.column } : null;
};
window.__reset = () => {
  window.__log.length = 0;
  window.__writes.length = 0;
  window.__writeRefusals.length = 0;
  window.__reads.length = 0;
  window.__drafts.length = 0;
  window.__longTasks.length = 0;
  window.__mounts.length = 0;
  window.__models.length = 0;
  window.__failNextReads = 0;
};
window.__markLog = () => window.__log.length;

/**
 * The architecture instrument: who touches the model, and how.
 *
 * A keystroke and a document replacement are not the same event, and the app must be able
 * to tell them apart in the browser, not in a comment. Every one of these is Monaco's own
 * public API, recorded from the page as the app uses it:
 *
 *  - `model.setValue` / `editor.setValue` — the full flush that also drops the undo stack;
 *  - `model.applyEdits` with a range covering the whole document — the same replacement
 *    with the history kept, which is what the app's own reload path does;
 *  - `editor.setModel`, `createModel`, `dispose` — the model's **identity**, which ordinary
 *    editing and saving must never change;
 *  - the undo depth, measured by walking the stack and putting it back.
 *
 * Keystrokes reach the model through Monaco's own type handler, which is not a public API
 * call, so a clean `__models` list during a typing burst is the assertion that nothing else
 * wrote the document.
 */
window.__models = [];
let modelSerial = 0;
const fullRangeOf = (model, range) =>
  range.startLineNumber <= 1
  && range.startColumn <= 1
  && range.endLineNumber >= model.getLineCount()
  && range.endColumn >= model.getLineMaxColumn(model.getLineCount());

const patchModel = (model) => {
  if (model.__serial != null) return;
  modelSerial += 1;
  model.__serial = modelSerial;
  window.__models.push({ event: "model.create", serial: modelSerial, uri: model.uri.toString() });
};

/**
 * Install the instrument.
 *
 * This is deliberately **not** run at module scope. The editor's contributions and their
 * services are registered by Monaco's own entry point, which the app loads in its own time;
 * touching the editor service from the fixture's module body evaluates the API before those
 * registrations, and the editor then dies on `CodeLensContribution2 depends on UNKNOWN
 * service ICodeLensCache` — an artifact of the harness, not a fact about the app.
 *
 * It also does **not** wrap the editor's or the model's methods. Wrapping `executeEdits`,
 * `applyEdits` or `setValue` on the instances changes what Monaco's own command executor
 * gets back from them (`inverseEditOperations is not iterable`, measured), and an
 * instrument that changes the program it measures is worth nothing here. What is recorded
 * is what Monaco and the app expose without being touched:
 *
 *  - `onDidCreateModel` / `onWillDisposeModel`: the model's identity, born and dead;
 *  - `model.onDidChangeContent` (`watchModel` above): every mutation, with `flush` for a
 *    full-model flush (`_setValueFromTextBuffer`, the one that drops the undo stack) and
 *    `full` for any write that removed everything the document held;
 *  - `window.__identity`: the model a document is showing, right now — a model swap, a
 *    `setModel`, a model rebuilt by a save's state transition all move it.
 *
 * A keystroke reaches the model through Monaco's own type handler, and is recorded as a
 * mutation that removes one character at the caret. The harness's window is clean when
 * nothing else wrote the document.
 */
window.__installProbe = () => {
  if (window.__probeInstalled) return true;
  window.__probeInstalled = true;
  for (const model of monaco.editor.getModels()) patchModel(model);
  monaco.editor.onDidCreateModel(patchModel);
  monaco.editor.onWillDisposeModel((model) => {
    window.__models.push({ event: "model.dispose", serial: model.__serial ?? null });
  });
  return true;
};

/** The document's identity as Monaco holds it: the model, its serial, its version id. */
window.__identity = (documentKey) => {
  const model = modelOf(documentKey);
  if (!model) return null;
  return { uri: model.uri.toString(), serial: model.__serial ?? null, versionId: model.getVersionId() };
};
/** Every recorded model write and identity event, in order, since the last reset. */
window.__modelEvents = () => window.__models.slice();
/**
 * Walk the undo stack to its end and put the document back, in the same number of steps.
 *
 * The depth is the answer, and the cost of measuring it is paid and given back: a save
 * cycle that replaced the document leaves a stack of one, and the reader's next Cmd+Z
 * starts eating their own typing.
 */
const undoSeen = [];
window.__undoSteps = (documentKey) => {
  const editor = editorOf(documentKey);
  const model = modelOf(documentKey);
  if (!editor || !model) return null;
  const start = model.getValue();
  undoSeen.length = 0;
  undoSeen[0] = start;
  let steps = 0;
  while (steps < 60) {
    editor.trigger("probe", "undo", null);
    const text = model.getValue();
    if (text === undoSeen[steps]) break;
    undoSeen[steps + 1] = text;
    steps += 1;
  }
  for (let index = 0; index < steps; index += 1) editor.trigger("probe", "redo", null);
  return { steps, restored: model.getValue() === start };
};


/**
 * Mount and unmount of the editor's DOM, watched from the page.
 *
 * A keystroke lives in the editor's own textarea. A render that replaces the tree
 * around it — the loading card, the error card — takes that textarea away, and every
 * key pressed while it is away is a character the reader typed into the page, not
 * into the document. The count of these events during a typing session is therefore a
 * measurement of the typing surface, not a detail of layout.
 */
window.__mounts = [];
const containsEditor = (node) => node?.nodeType === 1
  && (node.classList?.contains("monaco-editor") || node.querySelector?.(".monaco-editor") != null);
new MutationObserver((records) => {
  for (const record of records) {
    for (const node of record.removedNodes) {
      if (containsEditor(node)) window.__mounts.push({ t: Math.round(performance.now()), op: "unmount", cls: String(node.className) });
    }
    for (const node of record.addedNodes) {
      if (containsEditor(node)) window.__mounts.push({ t: Math.round(performance.now()), op: "mount", cls: String(node.className) });
    }
  }
}).observe(document.body, { childList: true, subtree: true });
/** The card the viewer paints in place of its own tree, if one is on screen. */
window.__replacedTree = () => document.querySelectorAll(".file-viewer-loading").length;
/** What the file's header row says about this panel's editor, if it says anything. */
window.__statusText = (panel) => {
  const panelRoot = document.querySelector(`[data-panel='${panel}']`);
  return panelRoot?.querySelector(".file-editor-status")?.textContent?.trim() ?? null;
};

function Panel({ label, path, documentKey, initialDisplayMode = "edit" }) {
  const onDraftChange = useState(() => (draft) => {
    window.__drafts.push({ label, at: Math.round(performance.now()), bytes: draft === null ? 0 : draft.length });
  })[0];
  return (
    <div data-panel={label} style={{ height: "420px", minHeight: 0, display: "flex", flexDirection: "column", borderBottom: "1px solid var(--border)" }}>
      <FileViewer
        filePath={path}
        fileLabel={path.split("/").pop()}
        documentKey={documentKey}
        tabId={documentKey}
        initialDisplayMode={initialDisplayMode}
        watchEnabled={false}
        initialDraft={null}
        onDraftChange={onDraftChange}
      />
    </div>
  );
}

try {
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      window.__longTasks.push({ t: Math.round(entry.startTime), duration: Math.round(entry.duration) });
    }
  }).observe({ entryTypes: ["longtask"] });
} catch {
  // A browser with no longtask support simply reports no long tasks.
}

createRoot(document.getElementById("root")).render(
  <I18nProvider>
    <div style={{ display: "flex", flexDirection: "column", height: "900px" }}>
      <Panel label="small" path={SMALL_PATH} documentKey={SMALL_PATH} />
      <Panel label="large" path={LARGE_PATH} documentKey={LARGE_PATH} />
      <AppNoticeShelf />
    </div>
  </I18nProvider>,
);
