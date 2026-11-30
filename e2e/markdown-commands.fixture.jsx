import { createRoot } from "react-dom/client";
import { useRef, useState } from "react";
import { CodeEditor } from "@/components/CodeEditor";
import { MarkdownMenuButton } from "@/components/MarkdownMenuButton";
import { I18nProvider } from "@/hooks/useI18n";

/**
 * The Markdown layer over the real editor.
 *
 * The pure modules are tested on strings; this fixture is the only place the
 * bridge is measured against Monaco: the keybindings the registrar installs, the
 * `executeEdits` an answer becomes, the caret an answer leaves, the undo stack
 * that stack collects, and the paste listener that runs before Monaco's own.
 *
 * The buffer is read through `onChange`, the same report the file viewer saves
 * from: what the instrument sees is what a reader's file would become.
 *
 * `__goTo` places the caret at a line's start by *content*, because the scenarios
 * change the file as they go and a line number written in a script goes stale. The
 * keys under test are the ones typed after it.
 */
const INITIAL = [
  "# Notes",
  "",
  "- one",
  "",
  "plain prose",
  "",
  "| a | bbbb |",
  "| - | - |",
  "| 1 | 2222 |",
  "",
].join("\n");

window.__values = [];
window.__notices = [];
window.__saves = 0;

function App() {
  const ref = useRef(null);
  const [value, setValue] = useState(INITIAL);
  window.__text = () => value;
  // The editor model, beside the React state: a state that lags the model means the
  // change report is not keeping up with the edit.
  window.__model = () => ref.current?.getValue() ?? "";
  window.__noticesPush = (notice) => window.__notices.push(notice ?? null);
  window.__run = (id) => window.__noticesPush(ref.current?.runCommand(id));
  window.__set = (text) => {
    window.__values.push(text);
    setValue(text);
  };
  window.__markdown = () => ref.current?.isMarkdown() ?? false;
  window.__has = (id) => ref.current?.hasCommand(id) ?? false;
  window.__range = () => ref.current?.getSelectionRange() ?? null;
  window.__cursor = () => ref.current?.getCursor() ?? null;
  window.__goTo = (needle) => {
    const lines = (ref.current?.getValue() ?? "").split("\n");
    const index = lines.findIndex((line) => line.includes(needle));
    if (index < 0) return false;
    ref.current?.revealLine(index + 1);
    return true;
  };
  return (
    <I18nProvider>
      <div style={{ height: "720px", width: "940px" }}>
        {/* The header's menu, as the shell mounts it: one button, and the rows run
            the editor's commands through the editor's handle. The notices the rows
            answer with are collected the way the app's notice shelf collects them. */}
        <MarkdownMenuButton
          run={(id) => {
            window.__notices.push(ref.current?.runCommand(id) ?? null);
          }}
        />
        <CodeEditor
          ref={ref}
          filePath="/repo/notes.md"
          value={value}
          onChange={(next) => {
            window.__values.push(next);
            setValue(next);
          }}
          onSave={() => { window.__saves += 1; }}
        />
      </div>
    </I18nProvider>
  );
}

createRoot(document.getElementById("root")).render(<App />);
