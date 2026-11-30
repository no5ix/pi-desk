/**
 * Fixture for e2e/editor-settings.mjs: the real `CodeEditor`, in a box the width
 * of the right panel, with the app's stylesheets and Monaco's own CSS.
 *
 * The point is to measure a live editor, not a mock: the record is written the way
 * the Settings page writes it (the store's own writer, which dispatches the change
 * event), and the assertions read what Monaco ended up with — its options, its
 * rendered geometry, its model, and what a keystroke does.
 *
 * A second editor is mounted on demand, so "every live editor at once" and "an
 * editor mounted later reads the same record" are both measured in one page.
 */
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { I18nProvider } from "@/hooks/useI18n";
import { CodeEditor } from "@/components/CodeEditor";
import {
  EMPTY_SETTINGS_FILE,
  readEditorSettings,
  withValue,
  withoutValue,
  writeEditorSettings,
} from "@/lib/editor/settings/store.ts";
import {
  EMPTY_KEYBINDINGS,
  withKeybinding,
  withUnboundChord,
  writeKeybindings,
} from "@/lib/editor/settings/keybindings.ts";
import { keybindingOf } from "@/lib/editor/settings/keys.ts";

const params = new URLSearchParams(window.location.search);
const width = Number(params.get("width") ?? 700);
const height = Number(params.get("height") ?? 520);

// One long line, so word wrap has something to wrap; every indentation in the file
// is a tab, so Monaco's detection has one unambiguous answer; enough lines for a
// minimap and for wrap to be visible in the rendered line count.
const text = [
  "export function widget(a, b) { return a + b; }",
  "\tindented with a tab",
  "\t\tindented twice with tabs, the deepest line of this file",
  "export const long = '" + "the quick brown fox jumps over the lazy dog ".repeat(6) + "';",
  "export function second() {",
  "\treturn 2;",
  "}",
  "export const third = 3;",
  "export const fourth = 4;",
].join("\n");

// The handle the harness uses to mount a second editor. A holder object, not a bare
// `let`: a fixture page is a React component, and reassigning a module variable from
// inside one is the shape the compiler's rule refuses. The property write happens in an
// effect, once, and the harness reaches it through `window.piEditorHarness`.
const secondEditor = { open: () => {} };

/**
 * The keyboard recorder: what the page's own key events look like to Monaco, and
 * what the editor's answer was. The listener is in the bubble phase, after the
 * keybinding service has handled the event, so `defaultPrevented` is the service's
 * own "I took this key" mark, and the selection is read a microtask later.
 */
window.piKeyLog = [];
window.piPageErrors = [];
window.addEventListener("error", (event) => {
  window.piPageErrors.push({
    message: event.message,
    file: event.filename,
    line: event.lineno,
    column: event.colno,
    error: `${event.error?.stack ?? event.error}`.split("\n").slice(0, 4).join(" | "),
  });
});
window.addEventListener("unhandledrejection", (event) => {
  window.piPageErrors.push({ message: `rejection: ${event.reason}`, error: `${event.reason?.stack ?? ""}`.split("\n").slice(0, 4).join(" | ") });
});

async function installKeyRecorder() {
  const { StandardKeyboardEvent } = await import("monaco-editor/esm/vs/base/browser/keyboardEvent");
  document.addEventListener("keydown", (event) => {
    const monacoEvent = new StandardKeyboardEvent(event);
    window.piKeyLog.push({
      key: event.key,
      code: event.code,
      domKeyCode: event.keyCode,
      ctrlKey: event.ctrlKey,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
      keyCode: monacoEvent.keyCode,
      prevented: event.defaultPrevented,
      target: (event.target?.className ?? "").toString().slice(0, 40),
    });
  }, false);
}
void installKeyRecorder();

/**
 * Run a chord through Monaco's keybinding service, on the real key code the browser
 * reported for a letter.
 *
 * Why: a headless Chromium asked for a modifier chord delivers the modifier keydowns
 * and swallows the letter (measured: Control and Alt arrive, the K does not), so a
 * keystroke check in this harness measures Chromium, not the app. The key code comes
 * from a real keydown of the same letter, and the modifiers are the platform's
 * primary modifier plus Alt; from there it is the service's own dispatch, the
 * resolver, the command service and the editor running the command.
 */
window.piDispatchChord = async ({ letter, primary, extra }) => {
  const monaco = await import("monaco-editor/esm/vs/editor/editor.api");
  const { IKeybindingService } = await import("monaco-editor/esm/vs/platform/keybinding/common/keybinding");
  const { StandaloneServices } = await import("monaco-editor/esm/vs/editor/standalone/browser/standaloneServices");
  const { StandardKeyboardEvent } = await import("monaco-editor/esm/vs/base/browser/keyboardEvent");
  const service = StandaloneServices.get(IKeybindingService);
  const real = window.piKeyLog.filter((entry) => entry.code === `Key${letter}` && entry.domKeyCode).at(-1);
  if (!real) return { error: `no real keydown for Key${letter} was recorded` };
  const domEvent = new KeyboardEvent("keydown", {
    code: `Key${letter}`,
    key: letter,
    keyCode: real.domKeyCode,
    ctrlKey: primary === "ctrl",
    metaKey: primary === "meta",
    altKey: extra === "alt",
    shiftKey: extra === "shift",
    bubbles: true,
    cancelable: true,
  });
  const monacoEvent = new StandardKeyboardEvent(domEvent);
  const editor = (monaco.editor.getEditors?.() ?? [])[0];
  editor?.focus();
  const handled = service.dispatchEvent(monacoEvent, editor?.getContainerDomNode?.() ?? editor?.getDomNode?.());
  return {
    from: { domKeyCode: real.domKeyCode, monacoKeyCode: monacoEvent.keyCode },
    primary,
    handled,
    selection: editor?.getSelection()?.toString() ?? null,
  };
};

function App() {
  const [second, setSecond] = useState(false);
  useEffect(() => {
    secondEditor.open = setSecond;
  }, []);
  return (
    <I18nProvider>
      <div style={{ display: "flex", flexDirection: "column", height: "100vh" }}>
        <div className="right-panel-tab-strip" style={{ width }}>
          <div className="file-tab-bar-slot"><div className="file-tab-bar" /></div>
          <button type="button" className="file-workbench-icon-button file-tree-toggle">files</button>
        </div>
        <div className="file-editor-host" style={{ width, height }}>
          <CodeEditor filePath="/repo/src/widget.ts" value={text} />
        </div>
        {second ? (
          <div className="file-editor-host" style={{ width, height: 200 }}>
            <CodeEditor filePath="/repo/notes.md" value={"# notes\n\n- one\n- two\n"} />
          </div>
        ) : null}
      </div>
    </I18nProvider>
  );
}

createRoot(document.getElementById("root")).render(<App />);

/**
 * The driver's controls, on the app's own code paths: the store writes the record
 * and dispatches the change event, exactly as Settings › Editor does. Nothing here
 * reaches into Monaco's option API — that would measure the fixture, not the app.
 */
window.piEditorSettings = {
  /** Set one id in one layer, the way a row's control does. `null` inherits it. */
  set(kind, name, id, value) {
    const file = readEditorSettings();
    writeEditorSettings(value === null
      ? withoutValue(file, kind, name, id)
      : withValue(file, kind, name, id, value));
    return true;
  },
  setKeybinding(command, key) {
    writeKeybindings(withKeybinding(EMPTY_KEYBINDINGS, { key, command, when: null, args: null }));
    return true;
  },
  /** The number the app's codec gives a chord — the same number `addKeybindingRules` takes. */
  keybindingNumber(key) {
    return keybindingOf(key);
  },
  unbindKeybinding(command, key) {
    writeKeybindings(withUnboundChord(EMPTY_KEYBINDINGS, command, key));
    return true;
  },
  resetKeybindings() {
    writeKeybindings(EMPTY_KEYBINDINGS);
    return true;
  },
  resetSettings() {
    writeEditorSettings(EMPTY_SETTINGS_FILE);
    return true;
  },
  mountSecondEditor() {
    secondEditor.open(true);
    return true;
  },
};

window.piKeybindingProbe = async () => {
  const { readKeybindings, keybindingRulesOf, effectiveKeybindings, keybindingConflicts } = await import("@/lib/editor/settings/keybindings.ts");
  const file = readKeybindings();
  return {
    record: file,
    rules: keybindingRulesOf(file),
    effective: effectiveKeybindings(file).filter((entry) => entry.command === "editor.action.selectAll"),
    conflicts: [...keybindingConflicts(effectiveKeybindings(file)).entries()].filter(([, group]) => group.entries.some((entry) => entry.command === "editor.action.selectAll")),
  };
};

/**
 * Chord dispatch, measured where the app's rule has to land: Monaco's resolver.
 *
 * Two shapes of the installed code matter here. The resolver's map is keyed by a
 * chord's **words** (`"shift+Escape"`, `"meta+DownArrow"`), not by the number the
 * API takes, so the probe first asks the service to resolve the record's number
 * into the words of the platform it is running on — that is the same translation a
 * real keystroke goes through. And the service only dispatches when the page has
 * focus, which a headless page usually does not, so the keystroke is measured
 * separately (the recorder in this fixture) and reported with the focus state.
 */
window.piKeybindingDispatch = async (keybinding, needle = "O") => {
  const monaco = await import("monaco-editor/esm/vs/editor/editor.api");
  const { IKeybindingService } = await import("monaco-editor/esm/vs/platform/keybinding/common/keybinding");
  const { StandaloneServices } = await import("monaco-editor/esm/vs/editor/standalone/browser/standaloneServices");
  const service = StandaloneServices.get(IKeybindingService);
  const describe = (item) => ({
    command: item.command ?? item.commandId ?? null,
    chords: (item.chords ?? []).map((chord) => `${chord}`),
    isDefault: Boolean(item.isDefault),
    when: item.when ? `${item.when}` : null,
  });
  // The resolver's map is keyed by a chord's own words ("shift+Escape", "meta+O").
  // The probe lists every key that mentions the letter, so the answer does not
  // depend on the harness guessing Monaco's word for a modifier on this platform.
  const atChord = () => {
    const resolver = service._getResolver?.();
    const hits = [];
    const wanted = new RegExp(`\\+${needle}$`, "i");
    for (const [key, items] of resolver?._map ?? []) {
      if (!wanted.test(`${key}`)) continue;
      for (const item of items) hits.push({ key: `${key}`, ...describe(item) });
    }
    return hits;
  };
  const before = atChord();
  // Is this the resolver the editor uses? Register the same chord from the harness
  // and read it back: if this lands and the app's write did not, the fault is the
  // app's path, not the measurement.
  const direct = monaco.editor.addKeybindingRules([{ keybinding, command: "editor.action.selectAll" }]);
  const directLanded = atChord().some((item) => item.command === "editor.action.selectAll");
  direct.dispose();
  return {
    hasFocus: document.hasFocus(),
    addKeybindingRules: typeof monaco.editor.addKeybindingRules,
    directLanded,
    candidates: before,
  };
};

/**
 * The driver's probe of the app's own decision, at the point a measurement looks
 * wrong: the record as stored, how many editors are registered, the scope each one
 * resolves, and the option object the app computed for it.
 */
window.piEditorProbe = async () => {
  const { layerSetsIndentation, editorOptionsOf, registeredEditorCount, registeredEditors } = await import("@/lib/editor/settings/apply.ts");
  const { readEditorSettings } = await import("@/lib/editor/settings/store.ts");
  const file = readEditorSettings();
  return {
    record: file,
    registered: registeredEditorCount(),
    editors: registeredEditors().map((entry) => {
      const options = editorOptionsOf(file, entry.scope);
      return {
        scope: entry.scope,
        setsIndentation: layerSetsIndentation(file, entry.scope),
        tabSize: options["tabSize"],
        insertSpaces: options["insertSpaces"],
        indentSize: options["indentSize"],
        detectIndentation: options["detectIndentation"],
        fontSize: options["fontSize"],
        wordWrap: options["wordWrap"],
      };
    }),
  };
};

/** Everything the driver measures, read from the live editors. The values are the
 * editor's *rendered* truth — the computed ink, the painted minimap, the geometry of
 * the lines, the model's own options — because that is what a user sees, and it is
 * what an option has to reach to count.
 */
window.piEditorState = async () => {
  const monaco = await import("monaco-editor/esm/vs/editor/editor.api");
  const editors = monaco.editor.getEditors?.() ?? [];
  return editors.map((editor, index) => {
    const element = editor.getDomNode();
    const lines = element ? Array.from(element.querySelectorAll(".view-lines .view-line")) : [];
    const minimap = element?.querySelector(".minimap");
    const model = editor.getModel();
    const widthOf = (node) => (node ? Math.round(node.getBoundingClientRect().width) : 0);
    const viewLines = element?.querySelector(".view-lines") ?? null;
    return {
      index,
      language: model?.getLanguageId() ?? null,
      path: model?.uri?.path ?? null,
      // The rendered ink: what the user's eye gets, measured in CSS pixels.
      renderedFontSizePx: viewLines ? parseFloat(getComputedStyle(viewLines).fontSize) : null,
      lineHeightPx: lines.length ? +lines[0].getBoundingClientRect().height.toFixed(1) : null,
      renderedLines: lines.length,
      bufferLines: model?.getLineCount?.() ?? null,
      viewWidth: widthOf(viewLines),
      // The widest rendered line: with `wordWrap: "off"` a long line is one wide
      // element, with wrap on the lines stop at the editor's edge.
      widestLinePx: lines.length ? Math.max(...lines.map((line) => Math.round(line.getBoundingClientRect().width))) : 0,
      minimapWidth: widthOf(minimap),
      tabSize: model?.getOptions().tabSize ?? null,
      insertSpaces: model?.getOptions().insertSpaces ?? null,
      indentSize: model?.getOptions().indentSize ?? null,
      selection: editor.getSelection()?.toString() ?? null,
      modelText: model?.getLinesContent().join("\n") ?? null,
    };
  });
};
