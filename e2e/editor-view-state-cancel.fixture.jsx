/**
 * Fixture for e2e/editor-view-state-cancel.mjs: the real `CodeEditor`, in a
 * panel-sized box, on documents the reader switches between.
 *
 * The rejection under measurement is `Canceled: Canceled`, reported at the view-state
 * restore's `editor.restoreViewState(stored)` call. Monaco's word-highlight
 * contribution owns the path: the restore moves the cursor, which arms the highlighter's
 * 50 ms delayer, and the same restore cancels it — on the promise the highlighter's
 * cursor listener created and discarded. The rejection is Monaco's, and the page's rule
 * for it lives in `lib/cancellation-gate.ts`.
 *
 * The fixture installs that gate the way the app does (the editor module's install then
 * defers to it), and hands the driver the stop, so the same gesture can be measured with
 * the rule in force and with it off.
 */
import { createRoot } from "react-dom/client";
import { useState } from "react";
import * as monaco from "monaco-editor/esm/vs/editor/editor.api";
import { I18nProvider } from "@/hooks/useI18n";
import { CodeEditor } from "@/components/CodeEditor";
import { installCancellationGate } from "@/lib/cancellation-gate";
import { editorViewStateKeys, recallEditorViewState } from "@/lib/editor/view-state";

const ALPHA = Array.from({ length: 300 }, (_, i) =>
  i % 10 === 0
    ? `function computeTotal_${i}(alpha, beta) { return alpha + beta; }`
    : `  const total_${i} = computeTotal(alpha, beta);`,
).join("\n");

const DOCUMENTS = {
  "doc:a": { path: "/repo/alpha.ts", text: ALPHA },
  "doc:c": { path: "/repo/gamma.ts", text: "const gamma = 1;\nconst delta = computeTotal(alpha, beta);\n" },
};

/**
 * Every rejection the page saw. `prevented` is read when the driver asks, not when the
 * event lands: this listener runs first, the gate is attached afterwards, and
 * `defaultPrevented` is only final once the whole dispatch has run.
 */
window.__rejections = [];
window.addEventListener("unhandledrejection", (event) => {
  const reason = event.reason;
  const error = reason instanceof Error || reason instanceof DOMException
    ? reason
    : new Error(String(reason));
  window.__rejections.push({
    name: error.name,
    message: error.message,
    stack: error.stack ?? "",
    event,
  });
});

/** The page's rule, installed by the app's own module path (the editor's Monaco load). */
let stopGate = installCancellationGate();

const host = { key: "doc:a", nonce: 0 };

function App() {
  const [nonce, setNonce] = useState(0);
  host.renonce = () => setNonce((n) => n + 1);
  const doc = DOCUMENTS[host.key];
  return (
    <I18nProvider>
      <div style={{ display: "flex", flexDirection: "column", height: "100vh" }}>
        <div className="file-editor-host" style={{ width: 620, height: 320 }} key={String(nonce)}>
          <CodeEditor filePath={doc.path} documentKey={host.key} value={doc.text} />
        </div>
      </div>
    </I18nProvider>
  );
}

let root = createRoot(document.getElementById("root"));
root.render(<App />);

const editorAt = (index = 0) => monaco.editor.getEditors()[index] ?? null;

window.__driver = {
  /** Show another document in the widget, the tab-switch shape. */
  switchTo(key) {
    host.key = key;
    root.render(<App />);
  },
  /** The widget is torn down and built again: the panel close and reopen shape. */
  unmount() {
    root.unmount();
  },
  mount() {
    root = createRoot(document.getElementById("root"));
    root.render(<App />);
  },
  /** Take the app's rule off the page, and put it back. */
  stopGate() {
    stopGate?.();
    stopGate = null;
    return window.__piCancellationGate ?? null;
  },
  startGate() {
    stopGate = installCancellationGate();
    return window.__piCancellationGate === true;
  },
  rejections: () => window.__rejections.map((entry) => ({
    name: entry.name,
    message: entry.message,
    prevented: entry.event.defaultPrevented,
    stack: entry.stack,
  })),
  /**
   * A listener registered now — after the app's gate, the way the dev overlay's is
   * registered after any app module — and what it is allowed to see. The overlay's
   * report is the `[browser] ⨯ unhandledRejection` line in the developer's terminal, and
   * it forwards every rejection its listener is handed, whether or not the page marked
   * it handled: the only way to keep a cancellation out of it is to take the event out
   * of the chain.
   */
  watchDownstream: () => {
    window.__downstream = [];
    window.addEventListener("unhandledrejection", (event) => {
      const reason = event.reason;
      window.__downstream.push({
        name: reason?.name ?? null,
        message: reason?.message ?? String(reason),
      });
    });
    return true;
  },
  downstream: () => window.__downstream.slice(),
  clearRejections: () => {
    window.__rejections.length = 0;
  },
  /** A rejection the app did not cancel: the gate must leave this one visible. */
  rejectForReal(message) {
    Promise.reject(new Error(message));
  },
  /** The caret and the scroll the reader left, and the ones the widget carries now. */
  place: () => {
    const editor = editorAt(0);
    if (!editor) return null;
    const position = editor.getPosition();
    return {
      line: position?.lineNumber ?? null,
      column: position?.column ?? null,
      scrollTop: Math.round(editor.getScrollTop()),
      word: editor.getModel()?.getWordAtPosition(position ?? { lineNumber: 1, column: 1 })?.word ?? null,
    };
  },
  /** Where in the page a click must land to put the caret inside a word. */
  clickPointFor(line, column) {
    const editor = editorAt(0);
    if (!editor) return null;
    editor.focus();
    editor.revealLineInCenter(line);
    const point = editor.getScrolledVisiblePosition({ lineNumber: line, column });
    const box = editor.getDomNode().getBoundingClientRect();
    if (!point) return null;
    return {
      x: Math.round(box.left + point.left + 2),
      y: Math.round(box.top + point.top + point.height / 2),
    };
  },
  /** The word-highlight decorations on screen: they are what the saved state carries. */
  highlightCount: () => {
    const hostEl = document.querySelectorAll(".file-editor-host")[0];
    return hostEl
      ? hostEl.querySelectorAll(".wordHighlight, .wordHighlightText, .wordHighlightStrong, .selectionHighlight").length
      : -1;
  },
  storedKeys: () => editorViewStateKeys(),
  hasStored: (key) => recallEditorViewState(key) !== null,
};
