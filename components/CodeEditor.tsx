"use client";

import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AYU_MONOKAI_NAME,
  ayuMonokaiMonacoColors,
  ayuMonokaiMonacoRules,
} from "@/lib/editor/ayu-monokai";
import { completeWords, collectDocumentWords, prefixAtCaret } from "@/lib/editor/word-completions";
import { markdownHeadingLevelsOfText } from "@/lib/editor/markdown-headings";
import { languageForPath } from "@/lib/editor/language";
import { perf } from "@/lib/perf-marks";
import {
  applyMarkdownSaveHooks,
  createMonacoBridge,
  handleMarkdownPaste,
  registerMarkdownCommands,
} from "@/lib/editor/markdown/bridge";
import { runMarkdownCommand } from "@/lib/editor/markdown/commands";
import { useMarkdownSettings } from "@/hooks/useMarkdownSettings";

/** The one theme name this app registers, built from the vendored theme file. */
/**
 * Monaco's theme id. It is a slug, not the palette's display name: Monaco
 * rejects a theme name with a space, and `Ayu Monokai` is the display name the
 * generated file carries. The palette itself comes from there; this is only the
 * id this app registers it under.
 */
export const EDITOR_THEME = "ayu-monokai";

/*
 * Monaco, loaded in the shape this panel needs:
 *
 *  - `editor.api` + `editor.all`: the editor and its contributions (the suggest
 *    widget, find, folding, the context menu);
 *  - the language of the file that opened: the basic-language tokenizer, so a
 *    `.ts`, `.py` or `.md` file is coloured without a language service. One
 *    language, not all of them — the whole set is 445 KB of minified JavaScript
 *    (measured: `npm run bench:editor`) and a panel that opens one file reads one
 *    tokenizer. A language this map does not know falls back to the whole set,
 *    exactly as before;
 *  - not the `monaco-editor` root, which pulls in the TypeScript/CSS/HTML/JSON
 *    language services. The plan is no language server, and the completion the
 *    panel offers is the document's own words. Leaving the services in also
 *    registers completion providers that answer nothing, and the list then
 *    waits for them.
 */
type MonacoModule = typeof import("monaco-editor/esm/vs/editor/editor.api");

let monacoPromise: Promise<MonacoModule> | null = null;
let configured = false;
/** Has a page already paid for the editor's modules? Only the first editor says so. */
let monacoLoadedOnce = false;

/**
 * Load Monaco and set it up once per page.
 *
 * Workers: `new Worker(new URL("./relative.js", import.meta.url))` is the form
 * both bundlers here emit a worker asset for — Turbopack (`next dev`) and
 * webpack (`next build --webpack`). A worker that fails to construct is not
 * fatal — Monaco falls back to running the language service on the main
 * thread — so the editor keeps working in a build where the worker chunks are
 * unavailable, at the cost of a busier main thread.
 */
/**
 * A worker that answers nothing. Monaco requires a Worker object; a language
 * feature that talks to it will simply never get an answer, which is the
 * intended state here: no language server, no semantic features. Throwing from
 * `getWorker` is what breaks the editor — Monaco's worker manager lets the error
 * out of the completion path, and the completion list never opens.
 */
let silentWorkerUrl: string | null = null;
function silentWorker(): Worker {
  if (silentWorkerUrl === null) {
    const source = "self.onmessage = () => {};";
    silentWorkerUrl = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  }
  return new Worker(silentWorkerUrl);
}

/**
 * The basic-language tokenizers, one module per language.
 *
 * The specifiers are literal on purpose: a bundler emits a chunk per literal
 * `import()`, so a `.py` file downloads the Python tokenizer and nothing else.
 * A computed specifier would make the bundler keep the whole directory in the
 * graph, which is the cost this map exists to avoid.
 *
 * `lib/editor/language.ts` is the word for extension → language; the check in
 * `components/code-editor-language-loading.test.mjs` fails when a language that
 * file names and Monaco ships a tokenizer for is missing here, so the map cannot
 * quietly fall behind.
 */
const LANGUAGE_LOADERS: Record<string, () => Promise<unknown>> = {
  clojure: () => import("monaco-editor/esm/vs/basic-languages/clojure/clojure.contribution"),
  cpp: () => import("monaco-editor/esm/vs/basic-languages/cpp/cpp.contribution"),
  csharp: () => import("monaco-editor/esm/vs/basic-languages/csharp/csharp.contribution"),
  css: () => import("monaco-editor/esm/vs/basic-languages/css/css.contribution"),
  dart: () => import("monaco-editor/esm/vs/basic-languages/dart/dart.contribution"),
  dockerfile: () => import("monaco-editor/esm/vs/basic-languages/dockerfile/dockerfile.contribution"),
  elixir: () => import("monaco-editor/esm/vs/basic-languages/elixir/elixir.contribution"),
  go: () => import("monaco-editor/esm/vs/basic-languages/go/go.contribution"),
  graphql: () => import("monaco-editor/esm/vs/basic-languages/graphql/graphql.contribution"),
  html: () => import("monaco-editor/esm/vs/basic-languages/html/html.contribution"),
  ini: () => import("monaco-editor/esm/vs/basic-languages/ini/ini.contribution"),
  java: () => import("monaco-editor/esm/vs/basic-languages/java/java.contribution"),
  javascript: () => import("monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution"),
  kotlin: () => import("monaco-editor/esm/vs/basic-languages/kotlin/kotlin.contribution"),
  less: () => import("monaco-editor/esm/vs/basic-languages/less/less.contribution"),
  lua: () => import("monaco-editor/esm/vs/basic-languages/lua/lua.contribution"),
  markdown: () => import("monaco-editor/esm/vs/basic-languages/markdown/markdown.contribution"),
  perl: () => import("monaco-editor/esm/vs/basic-languages/perl/perl.contribution"),
  php: () => import("monaco-editor/esm/vs/basic-languages/php/php.contribution"),
  powershell: () => import("monaco-editor/esm/vs/basic-languages/powershell/powershell.contribution"),
  python: () => import("monaco-editor/esm/vs/basic-languages/python/python.contribution"),
  r: () => import("monaco-editor/esm/vs/basic-languages/r/r.contribution"),
  ruby: () => import("monaco-editor/esm/vs/basic-languages/ruby/ruby.contribution"),
  rust: () => import("monaco-editor/esm/vs/basic-languages/rust/rust.contribution"),
  scala: () => import("monaco-editor/esm/vs/basic-languages/scala/scala.contribution"),
  scss: () => import("monaco-editor/esm/vs/basic-languages/scss/scss.contribution"),
  shell: () => import("monaco-editor/esm/vs/basic-languages/shell/shell.contribution"),
  sql: () => import("monaco-editor/esm/vs/basic-languages/sql/sql.contribution"),
  swift: () => import("monaco-editor/esm/vs/basic-languages/swift/swift.contribution"),
  typescript: () => import("monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution"),
  xml: () => import("monaco-editor/esm/vs/basic-languages/xml/xml.contribution"),
  yaml: () => import("monaco-editor/esm/vs/basic-languages/yaml/yaml.contribution"),
};

/**
 * Languages Monaco has no tokenizer for at all.
 *
 * Loading the whole set for these colours nothing: `json`, `diff`, `c`,
 * `erlang`, `groovy`, `makefile` and `vim` have no basic-language module, so a
 * `.json` file used to pay for 32 tokenizers to be drawn in the editor's default
 * ink. They stay that way, for free.
 */
const LANGUAGES_WITHOUT_TOKENIZER = new Set([
  "plaintext", "json", "diff", "c", "erlang", "groovy", "makefile", "vim",
]);

/** Languages whose tokenizer this page has already registered. */
const loadedLanguages = new Set<string>();

async function loadLanguageTokenizer(language: string): Promise<void> {
  if (loadedLanguages.has(language)) return;
  const load = LANGUAGE_LOADERS[language];
  if (load) {
    loadedLanguages.add(language);
    // A tokenizer that fails to load leaves the file in the editor's default ink,
    // which is what a plain text file looks like today.
    await load().catch(() => {
      loadedLanguages.delete(language);
    });
    return;
  }
  if (LANGUAGES_WITHOUT_TOKENIZER.has(language)) return;
  // An id this map does not know: the whole set, as before. The map covers every
  // language `lib/editor/language.ts` names and Monaco ships a tokenizer for, so
  // this is the path a hand-added extension takes, not the everyday one.
  loadedLanguages.add(language);
  await import("monaco-editor/esm/vs/basic-languages/monaco.contribution");
}

function loadMonaco(language: string): Promise<MonacoModule> {
  if (monacoPromise) {
    // The core is loaded once; the file's tokenizer is asked for every time.
    return monacoPromise.then((monaco) => loadLanguageTokenizer(language).then(() => monaco));
  }
  monacoPromise = (async () => {
    const globalScope = globalThis as typeof globalThis & { MonacoEnvironment?: unknown };
    if (!globalScope.MonacoEnvironment) {
      globalScope.MonacoEnvironment = {
        getWorker(_workerId: string, label: string) {
          // Only the editor worker is asked for: text operations (folding, the
          // word inspector, multi-cursor) run there. The language workers are
          // not — the plan is no language server, and the completion the panel
          // offers is the document's words — so those labels get the stub.
          // The specifier is relative on purpose, and names the file exactly:
          // `new URL` with a *module* specifier is not something Turbopack or
          // webpack turns into an asset, and a `.ts` sibling is not what a
          // `.js` request resolves to (the asset is emitted as JavaScript, so
          // the request never reaches the TypeScript loader). The file beside
          // this one is `./editor-worker.js` — a `.js` source the worker graph
          // can resolve. Anything unresolved here is a build warning and an
          // editor on the main thread.
          if (label !== "editorWorkerService") return silentWorker();
          try {
            return new Worker(
              new URL("./editor-worker.js", import.meta.url),
              { type: "module" },
            );
          } catch {
            // A build that cannot emit the chunk must not take the editor down.
            return silentWorker();
          }
        },
      };
    }
    const monaco = await import("monaco-editor/esm/vs/editor/editor.api");
    // The editor's contributions and this file's tokenizer are independent
    // modules: the tokenizer is a `editor.api` consumer and `editor.all` registers
    // the editor's own features, so neither waits for the other. Fetched one after
    // the other, the first paint of an editor paid two round trips for what the
    // network answers in one.
    await Promise.all([
      import("monaco-editor/esm/vs/editor/editor.all"),
      loadLanguageTokenizer(language),
    ]);
    if (!configured) {
      configured = true;
      monaco.editor.defineTheme(EDITOR_THEME, {
        base: "vs-dark",
        inherit: true,
        rules: ayuMonokaiMonacoRules.map((rule) => ({
          token: rule.token,
          foreground: rule.foreground.replace("#", ""),
          ...(rule.fontStyle ? { fontStyle: rule.fontStyle } : {}),
        })),
        colors: ayuMonokaiMonacoColors as Record<string, string>,
      });
      registerWordCompletion(monaco);
    }
    return monaco;
  })();
  return monacoPromise;
}

/**
 * Document-local word completion, registered for every language so the list is
 * the same behaviour in a `.ts` file and a `.md` one. The vocabulary is the
 * open document; matching and ranking live in `lib/editor/word-completions.ts`.
 *
 * The provider claims the request (`incompleteCompletions` is not set, and no
 * other provider is registered), so the popup holds exactly the document's
 * words. Tab accepts the highlighted entry, Escape closes it, Tab indents when
 * the popup is closed, and Enter is the newline the typist typed — Monaco's own
 * keybindings, with `acceptSuggestionOnEnter` turned off.
 *
 * The `kind` is not decoration. Monaco's suggest model builds a *disabled kinds*
 * set from the `editor.suggest.show*` options and drops every item whose kind is
 * in it — a completion that is silently thrown away, with the popup showing
 * "No suggestions". The words of the document are `CompletionItemKind.Text`, so
 * `suggest.showWords` stays on; the kinds that are off (`Keyword`, `Class`,
 * `Function`, `Variable`, `Snippet`) name the built-in providers this editor does
 * not want, and are never the kind of our own items.
 */
function registerWordCompletion(monaco: MonacoModule) {
  const wordIndexCache = new WeakMap<object, { text: string; index: ReturnType<typeof collectDocumentWords> }>();
  monaco.languages.registerCompletionItemProvider("*", {
    triggerCharacters: [],
    provideCompletionItems(model, position) {
      const text = model.getValue();
      let cached = wordIndexCache.get(model);
      if (!cached || cached.text !== text) {
        cached = { text, index: collectDocumentWords(text) };
        wordIndexCache.set(model, cached);
      }
      const line = model.getLineContent(position.lineNumber);
      const prefix = prefixAtCaret(line.slice(0, position.column - 1));
      if (!prefix) return { suggestions: [] };
      const completions = completeWords(cached.index, prefix, { excludeWord: prefix });
      const word = model.getWordAtPosition(position);
      const range = {
        startLineNumber: position.lineNumber,
        endLineNumber: position.lineNumber,
        startColumn: (word?.startColumn ?? position.column - prefix.length),
        endColumn: word?.endColumn ?? position.column,
      };
      return {
        suggestions: completions.map((entry, order) => ({
          // `Text`, not `Keyword`: see the note above on Monaco's kind filter.
          kind: monaco.languages.CompletionItemKind.Text,
          label: entry.word,
          insertText: entry.word,
          filterText: entry.word,
          range,
          // A word that appears more often wins; the index order breaks ties.
          sortText: String(order).padStart(4, "0"),
          detail: entry.count > 1 ? `${entry.count}× in this document` : "in this document",
        })),
      };
    },
  });
}

export interface CodeEditorHandle {
  focus(): void;
  save(): void;
  revealLine(line: number): void;
  /**
   * The caret, in the layer's 0-based coordinates: what a command sees, and what
   * a command leaves behind. The toolbar's notice and the e2e instrument both read
   * it, and a caret that is not where the command asked is a caret the reader
   * types into.
   */
  getCursor(): { line: number; column: number } | null;
  getValue(): string;
  /**
   * Run one Markdown command by id (the toolbar's buttons). Returns the command's
   * notice key when there is one, `null` when the command ran quietly, and
   * `undefined` when the editor is not a Markdown buffer (the toolbar never asks
   * there, and a command asked outside Markdown must not edit anything).
   */
  runCommand(id: string): string | null | undefined;
  /** Whether the editor carries this Markdown command right now. */
  hasCommand(id: string): boolean;
  /**
   * The selection the Markdown layer is handed: an ordered range in the layer's
   * 0-based coordinates, with the caret at one end and the selected text. A command
   * that needs a selection (paste as link) is only as good as this, so a test can
   * prove what it selected.
   */
  getSelectionRange(): { start: { line: number; column: number }; end: { line: number; column: number }; active: { line: number; column: number }; text: string } | null;
  isMarkdown(): boolean;
}

interface Props {
  filePath: string;
  /** The text on disk (or in the buffer). A new value replaces the buffer only
   *  when the file changed underneath, never while the user is mid-edit. */
  value: string;
  onChange?: (value: string) => void;
  onSave?: () => void;
  readOnly?: boolean;
  wordWrap?: boolean;
  /** True while the file's first read is in flight, so its text is not known yet. The
   * viewer's placeholder is an empty string in that window; copying it over a buffer
   * that already had the file shows a blank editor, and the copy is dirty by this
   * component's own rule — an unsaved mark on text nobody typed, with a Save that would
   * write an empty file over the real one. */
  loading?: boolean;
  /** Line to reveal and focus, for a blame jump. */
  revealLine?: number;
  /** Keeps the panel's scroll position across a tab switch. */
  onScroll?: (top: number) => void;
  minHeight?: number;
}

export const CodeEditor = forwardRef<CodeEditorHandle, Props>(function CodeEditor({
  filePath,
  value,
  onChange,
  onSave,
  readOnly = false,
  wordWrap = false,
  loading = false,
  revealLine,
  onScroll,
  minHeight = 240,
}, ref) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  /** The wrapper the editor is mounted in. The paste listener goes here, one level
   *  above the container Monaco owns — see the registration effect. */
  const editorShellRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<import("monaco-editor/esm/vs/editor/editor.api").editor.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<MonacoModule | null>(null);
  const modelFileRef = useRef<string | null>(null);
  /**
   * The text this editor last handed the parent. A `value` equal to it is our own
   * words coming back one beat later — React has not finished with the report while
   * the reader is already typing again. Writing that text to the model rewinds every
   * edit made since the report: an Enter that continued a list item vanished under the
   * word typed next, and the file flashed back to the pre-edit lines.
   */
  const reportedRef = useRef<string | null>(null);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const [failed, setFailed] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;
  // Read by effects that must not write the buffer, without those effects re-running
  // when the flag changes.
  const loadingRef = useRef(loading);
  loadingRef.current = loading;

  const language = useMemo(() => languageForPath(filePath), [filePath]);

  /**
   * The Markdown editing settings, live. Each switch is a registered keybinding,
   * so a switch that is off must mean the key is not registered at all and the
   * editor keeps its own behaviour for it.
   */
  const markdownSettings = useMarkdownSettings();
  const markdownSettingsRef = useRef(markdownSettings);
  markdownSettingsRef.current = markdownSettings;
  /** The text the paste listener saw. A command (Cmd+K) may use it, and never asks the clipboard itself. */
  const clipboardRef = useRef<string | null>(null);
  const languageRef = useRef(language);
  languageRef.current = language;

  /** The bridge for the current editor: cheap and stateless, built per command. */
  function markdownBridge() {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco) return null;
    return createMonacoBridge(editor, {
      clipboardText: () => clipboardRef.current,
      // The editor's cursor objects are class instances, so they are built here,
      // where Monaco is loaded: the bridge passes them through untouched.
      makeCursor: (state) => new monaco.Selection(
        state.selection.start.line + 1,
        state.selection.start.column + 1,
        state.active.line + 1,
        state.active.column + 1,
      ),
    });
  }

  useEffect(() => {
    let disposed = false;
    let subscription: { dispose(): void } | null = null;
    let scrollSubscription: { dispose(): void } | null = null;
    const host = hostRef.current;
    if (!host) return;
    (async () => {
      let monaco: MonacoModule;
      // The two halves of the first paint of an editable file, measured apart: the
      // modules (the editor core, its contributions, this file's tokenizer) and
      // the construction of the editor itself. A report of "opening a file is
      // slow" that cannot say which of the two is a guess.
      const doneModules = perf.start("editor.monaco.load", { language });
      try {
        monaco = await loadMonaco(language);
        doneModules({ cached: monacoLoadedOnce });
      } catch (error) {
        doneModules({ ok: false });
        if (!disposed) setFailed((error as Error).message || "The editor failed to load.");
        return;
      }
      if (disposed || !hostRef.current) return;
      monacoLoadedOnce = true;
      monacoRef.current = monaco;
      const doneCreate = perf.start("editor.create", { language, lines: value.split("\n").length });
      const editor = monaco.editor.create(hostRef.current, {
        value,
        language,
        theme: EDITOR_THEME,
        readOnly,
        automaticLayout: true,
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        smoothScrolling: true,
        cursorBlinking: "smooth",
        cursorSmoothCaretAnimation: "on",
        renderLineHighlight: "all",
        lineNumbersMinChars: 3,
        glyphMargin: false,
        folding: true,
        foldingStrategy: "indentation",
        bracketPairColorization: { enabled: true },
        guides: { bracketPairs: true, indentation: true },
        matchBrackets: "always",
        wordWrap: wordWrap ? "on" : "off",
        padding: { top: 8, bottom: 8 },
        scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
        overviewRulerBorder: false,
        hideCursorInOverviewRuler: true,
        overviewRulerLanes: 0,
        renderWhitespace: "selection",
        renderControlCharacters: false,
        links: true,
        // The document's own words, nothing else. `showWords` is the filter for
        // the `Text` kind these completions carry, so it stays true: the words
        // provider Monaco would register for it is switched off above
        // (`wordBasedSuggestions: "off"`), and the kinds named below are the
        // built-in lists this editor has no use for.
        wordBasedSuggestions: "off",
        quickSuggestions: { other: true, comments: false, strings: false },
        suggest: {
          showWords: true,
          showKeywords: false,
          showSnippets: false,
          showClasses: false,
          showFunctions: false,
          showVariables: false,
          localityBonus: true,
          preview: false,
        },
        // Sublime's Tab: it completes inside a word and accepts a visible
        // suggestion; with nothing to complete it indents as usual.
        tabCompletion: "on",
        /* Enter is the newline the typist is asking for, never an acceptance: the
         * word list is accepted with Tab and dismissed with Escape, so a line
         * ending mid-suggestion does not silently pick a word. Monaco's own
         * "Enter commits the selected suggestion" is the default that made a typed
         * newline become `formatCommitTime`. */
        acceptSuggestionOnEnter: "off",
        acceptSuggestionOnCommitCharacter: false,
        multiCursorModifier: "alt",
        accessibilitySupport: "auto",
        ariaLabel: `Editing ${filePath}`,
        unicodeHighlight: { ambiguousCharacters: false, invisibleCharacters: false },
        stickyScroll: { enabled: false },
      });
      editorRef.current = editor;
      doneCreate({ readOnly });
      editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
        // The Markdown layer's one silent contribution to a save: refresh an
        // existing table of contents when the switch says so. A command that
        // answers nothing leaves the buffer untouched, so a plain save stays plain.
        if (languageRef.current === "markdown") {
          const bridge = markdownBridge();
          if (bridge) applyMarkdownSaveHooks(bridge, markdownSettingsRef.current);
        }
        onSaveRef.current?.();
      });
      subscription = editor.onDidChangeModelContent(() => {
        const text = editor.getModel()?.getValue() ?? "";
        reportedRef.current = text;
        onChangeRef.current?.(text);
      });
      if (onScroll) {
        scrollSubscription = editor.onDidScrollChange((event) => onScroll(event.scrollTop));
      }
      setReady(true);
      setFailed(null);
    })();
    return () => {
      disposed = true;
      subscription?.dispose();
      scrollSubscription?.dispose();
      editorRef.current?.dispose();
      editorRef.current = null;
      modelFileRef.current = null;
    };
    // The editor is created once; file and option changes are applied below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A new file replaces the model, so undo history, cursor and folding belong
  // to one file rather than to the panel.
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco || !ready) return;
    if (modelFileRef.current === filePath) return;
    modelFileRef.current = filePath;
    // A new file: the previous file's last report says nothing about this one.
    reportedRef.current = null;
    const model = monaco.editor.getModel(monaco.Uri.file(filePath))
      ?? monaco.editor.createModel(value, language, monaco.Uri.file(filePath));
    editor.setModel(model);
    if (revealLine) {
      editor.revealLineInCenter(revealLine);
      editor.setPosition({ lineNumber: revealLine, column: 1 });
      editor.focus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath, ready, language, revealLine]);

  // A reload (an external change accepted by the user) sets the buffer; typing
  // never flows back here, because the parent's `value` is the buffer itself.
  useEffect(() => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!editor || !model || modelFileRef.current !== filePath) return;
    if (loadingRef.current) {
      // The file's text has not arrived: `value` is the viewer's placeholder, not the
      // file. Monaco's model keeps what it has — usually nothing, because the model was
      // made from the same placeholder — and the read's answer re-runs this effect.
      return;
    }
    const current = model.getValue();
    if (current === value) return;
    if (reportedRef.current === value) return;
    const position = editor.getPosition();
    const scrollTop = editor.getScrollTop();
    // Not `model.setValue`. A full-model flush (`_setValueFromTextBuffer`) drops
    // every undo item the buffer collected, so a save whose refetch briefly
    // re-states the older text left Cmd+Z with nothing to undo — and the buffer
    // flashed back to the pre-edit words on the way. An edit over the full range
    // is the same replacement with the history intact: it lands as one undoable
    // change, so the reader can undo the reload too.
    model.applyEdits([{ range: model.getFullModelRange(), text: value }]);
    if (position) editor.setPosition(position);
    editor.setScrollTop(scrollTop);
  }, [value, filePath]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.updateOptions({ readOnly, wordWrap: wordWrap ? "on" : "off" } as never);
  }, [readOnly, wordWrap]);

  /**
   * Markdown All in One: the commands, their keys, and paste-as-link.
   *
   * Everything is registered here and disposed here, because the set depends on
   * the language, the read-only flag and the switches: a keybinding cannot be
   * "half on", so a switch that is off means the key is not registered and the
   * editor keeps its own behaviour. A Markdown command that has nothing to say
   * hands its keystroke back to the editor's own command (`commands.ts`), so Enter
   * in prose, Backspace outside a list and Cmd+] on plain text behave exactly as
   * they did before this layer existed.
   */
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !ready) return;
    if (language !== "markdown" || readOnly) return;

    const bridge = markdownBridge();
    if (!bridge) return;
    const monaco = monacoRef.current;
    if (!monaco) return;
    const registration = registerMarkdownCommands(editor, bridge, markdownSettings, monaco);

    // Paste over a selection whose clipboard is a single URL becomes a link. The
    // listener is on the container in the capture phase, so it runs before
    // Monaco's own textarea handler and can take the paste over.
    // The listener sits one level above the container Monaco is mounted in. Monaco
    // owns paste: it handles the event in the capture phase on its own container and
    // stops it there, so a listener on that container (or lower) never runs. On the
    // wrapper, the capture phase reaches this one first, and the paste can be taken
    // over — or left alone, which is the answer most of the time.
    const node = editorShellRef.current ?? hostRef.current ?? null;
    const onPaste = (event: ClipboardEvent) => {
      const text = event.clipboardData?.getData("text/plain") ?? "";
      clipboardRef.current = text || null;
      if (!text) return;
      if (handleMarkdownPaste(bridge, markdownSettingsRef.current, text)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    node?.addEventListener("paste", onPaste as EventListener, true);
    return () => {
      node?.removeEventListener("paste", onPaste as EventListener, true);
      registration.dispose();
    };
  }, [ready, filePath, language, readOnly, markdownSettings]);

  // The Settings panel writes the switches; the hook listens, and the effect above
  // re-registers the commands when the settings object changes.

  /**
   * Markdown headings, painted by level.
   *
   * Monaco's Markdown tokenizer spells a `#` heading at every level one
   * `keyword.md`, so its tokens cannot tell an h1 from an h4 and the editor put
   * all six levels in the keyword's ink — while the outline beside it drew them
   * in six. The level is read from the model's own lines and painted with the
   * outline's per-level ink (`--heading-level-N`), so one document reads the same
   * in the outline, in the Source view and here. A fenced block's `#` is text and
   * stays text; the scanner is the one that says so.
   */
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco || !ready) return;
    if (language !== "markdown") return;
    const model = editor.getModel();
    if (!model || modelFileRef.current !== filePath) return;
    const collection = editor.createDecorationsCollection([]);
    const paint = () => {
      const levels = markdownHeadingLevelsOfText(model.getValue());
      collection.set([...levels].map(([line, level]) => ({
        range: new monaco.Range(line, 1, line, model.getLineMaxColumn(line)),
        options: { inlineClassName: `editor-heading-${level}` },
      })));
    };
    paint();
    const changed = model.onDidChangeContent(paint);
    return () => {
      changed.dispose();
      // The collection owns the decorations it made; clearing it takes them off the
      // model. A re-render of the same file builds a fresh collection.
      collection.clear();
    };
  }, [ready, filePath, language]);

  useImperativeHandle(ref, () => ({
    focus() {
      editorRef.current?.focus();
    },
    save() {
      onSaveRef.current?.();
    },
    revealLine(line: number) {
      const editor = editorRef.current;
      if (!editor) return;
      editor.revealLineInCenter(line);
      editor.setPosition({ lineNumber: line, column: 1 });
      editor.focus();
    },
    getCursor() {
      const position = editorRef.current?.getPosition();
      if (!position) return null;
      return { line: position.lineNumber - 1, column: position.column - 1 };
    },
    getValue() {
      return editorRef.current?.getValue() ?? "";
    },
    runCommand(id: string) {
      if (languageRef.current !== "markdown") return undefined;
      const bridge = markdownBridge();
      if (!bridge) return undefined;
      return runMarkdownCommand(id, bridge, markdownSettingsRef.current);
    },
    isMarkdown() {
      return languageRef.current === "markdown";
    },
    hasCommand(id: string) {
      return !!editorRef.current?.getAction(id);
    },
    getSelectionRange() {
      const editor = editorRef.current;
      const model = editor?.getModel();
      const selection = editor?.getSelection();
      if (!editor || !model || !selection) return null;
      const start = { line: selection.selectionStartLineNumber - 1, column: selection.selectionStartColumn - 1 };
      const end = { line: selection.positionLineNumber - 1, column: selection.positionColumn - 1 };
      const range = { start, end };
      const ordered = range.start.line < range.end.line
        || (range.start.line === range.end.line && range.start.column <= range.end.column)
        ? range
        : { start: end, end: start };
      return {
        start: ordered.start,
        end: ordered.end,
        active: end,
        text: model.getValueInRange({
          startLineNumber: ordered.start.line + 1,
          startColumn: ordered.start.column + 1,
          endLineNumber: ordered.end.line + 1,
          endColumn: ordered.end.column + 1,
        }),
      };
    },
  }), []);

  return (
    <div ref={editorShellRef} className="code-editor-host" style={{ minHeight }}>
      <div ref={hostRef} className="code-editor-monaco" />
      {failed ? (
        <div className="file-viewer-message code-editor-failed">
          The editor did not start: {failed}
        </div>
      ) : null}
      <span className="sr-only">{AYU_MONOKAI_NAME} theme</span>
    </div>
  );
});
