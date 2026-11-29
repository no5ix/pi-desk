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
import { useI18n } from "@/hooks/useI18n";
import {
  MAX_FILE_PREVIEW_MATCHES,
  compileQuery,
  findMatches,
  replaceMatches,
} from "@/lib/text-search";

import { languageForPath } from "@/lib/editor/language";

/**
 * How many matches the widget paints. Past this the list is cut and the widget
 * says so: Monaco's decorations are DOM, and a query that matches every line of a
 * generated file would take the tab with it.
 */
const FIND_DECORATION_CAP = MAX_FILE_PREVIEW_MATCHES * 50;

/** How long a revealed line keeps its flash, matching the source view's own flash. */
const REVEAL_FLASH_MS = 1400;

/** Why a query cannot run, in the panel's words (the engine names the reason). */
function findNoticeOf(reason: string, message: string): { key: string; params: Record<string, string | number> } {
  if (reason === "invalid-regex") return { key: "search.invalidRegex", params: { message } };
  if (reason === "too-long") return { key: "editor.findQueryTooLong", params: { message } };
  return { key: "search.emptyQuery", params: {} };
}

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
 *  - `basic-languages`: tokenization, so a `.ts`, `.py` or `.json` file is
 *    coloured without a language service;
 *  - not the `monaco-editor` root, which pulls in the TypeScript/CSS/HTML/JSON
 *    language services. The plan is no language server, and the completion the
 *    panel offers is the document's own words. Leaving the services in also
 *    registers completion providers that answer nothing, and the list then
 *    waits for them.
 */
type MonacoModule = typeof import("monaco-editor/esm/vs/editor/editor.api");

let monacoPromise: Promise<MonacoModule> | null = null;
let configured = false;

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

function loadMonaco(): Promise<MonacoModule> {
  if (monacoPromise) return monacoPromise;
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
    await import("monaco-editor/esm/vs/editor/editor.all");
    await import("monaco-editor/esm/vs/basic-languages/monaco.contribution");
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
  getValue(): string;
  /** Open the Find widget (the shell's Cmd/Ctrl+F asks for this). */
  openFind(): void;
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
  /**
   * The open file's Find and Replace. The widget is the app's, not Monaco's: it
   * answers to the same expression rules as the workspace search
   * (`lib/text-search.ts`), and its replace edits the **model** — a draft the
   * reader typed is searched and replaced as it stands, the tab's dirty mark
   * follows the change, and nothing reaches disk until they save. Monaco's own
   * widget knows neither of those rules, and its replace works on the file.
   */
  findOpen?: boolean;
  onFindOpenChange?: (open: boolean) => void;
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
  findOpen,
  onFindOpenChange,
  onScroll,
  minHeight = 240,
}, ref) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<import("monaco-editor/esm/vs/editor/editor.api").editor.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<MonacoModule | null>(null);
  const modelFileRef = useRef<string | null>(null);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const [failed, setFailed] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [findOpenState, setFindOpenState] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findReplacement, setFindReplacement] = useState("");
  const [findCase, setFindCase] = useState(false);
  const [findWord, setFindWord] = useState(false);
  const [findRegex, setFindRegex] = useState(false);
  const [findActive, setFindActive] = useState(0);
  const [findCount, setFindCount] = useState(0);
  const [findNotice, setFindNotice] = useState<{ key: string; params?: Record<string, string | number> } | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const findDataRef = useRef<ReturnType<typeof findMatches> | null>(null);
  const findActiveRef = useRef(0);
  const findStateRef = useRef({ open: false, query: "", replacement: "", caseSensitive: false, wholeWord: false, regex: false });
  const decorationsRef = useRef<string[]>([]);
  /** The one line a reveal request jumped to, painted until the flash ends. */
  const revealDecorationsRef = useRef<ReturnType<NonNullable<typeof editorRef.current>["createDecorationsCollection"]> | null>(null);
  const revealTimerRef = useRef<number | null>(null);
  const modelRef = useRef<import("monaco-editor/esm/vs/editor/editor.api").editor.ITextModel | null>(null);
  const open = findOpen ?? findOpenState;
  findStateRef.current = { open, query: findQuery, replacement: findReplacement, caseSensitive: findCase, wholeWord: findWord, regex: findRegex };
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;
  // Read by effects that must not write the buffer, without those effects re-running
  // when the flag changes.
  const loadingRef = useRef(loading);
  loadingRef.current = loading;

  const language = useMemo(() => languageForPath(filePath), [filePath]);
  const { t } = useI18n();

  const setFindOpen = (next: boolean) => {
    // Controlled when the shell owns the widget (a file tab's Cmd/Ctrl+F reaches
    // it through the viewer), uncontrolled when the editor's own key opened it.
    if (findOpen === undefined) setFindOpenState(next);
    onFindOpenChange?.(next);
  };

  /** The query as the engine compiles it — the same rules the workspace panel uses,
   *  including the inline `(?i)` flags, the word boundaries and the escaping. */
  const compileFind = () => compileQuery({
    query: findQuery,
    caseSensitive: findCase,
    wholeWord: findWord,
    regex: findRegex,
  });

  const revealMatch = (index: number) => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    const match = findDataRef.current?.matches[index];
    if (!editor || !monaco || !match) return;
    editor.revealRangeInCenter(new monaco.Range(
      match.line,
      match.column,
      match.line,
      match.column + Math.max(1, match.matchText.length),
    ));
    editor.setPosition({ lineNumber: match.line, column: match.column });
  };

  const clearFindDecorations = () => {
    const editor = editorRef.current;
    if (!editor) return;
    decorationsRef.current = editor.deltaDecorations(decorationsRef.current, []);
  };

  const drawFindDecorations = () => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    const data = findDataRef.current;
    if (!editor || !monaco) return;
    if (!data || data.matches.length === 0) {
      clearFindDecorations();
      return;
    }
    // The matches are painted up to a cap and the widget says what it stopped at:
    // a query that hits 40k times is 40k DOM decorations, and a tab that hangs on
    // a search is worse than one that admits it drew the first thousand.
    const shown = Math.min(data.matches.length, FIND_DECORATION_CAP);
    const decorations = [];
    for (let index = 0; index < shown; index += 1) {
      const match = data.matches[index]!;
      const active = index === findActiveRef.current;
      decorations.push({
        range: new monaco.Range(
          match.line,
          match.column,
          match.line,
          match.column + Math.max(1, match.matchText.length),
        ),
        options: {
          inlineClassName: active ? "editor-find-match-active" : "editor-find-match",
          className: active ? "editor-find-match-active" : "editor-find-match",
        },
      });
    }
    decorationsRef.current = editor.deltaDecorations(decorationsRef.current, decorations);
  };

  const stepFind = (direction: number) => {
    const matches = findDataRef.current?.matches;
    if (!matches || matches.length === 0) return;
    const next = (findActiveRef.current + direction + matches.length) % matches.length;
    findActiveRef.current = next;
    setFindActive(next);
    revealMatch(next);
    drawFindDecorations();
  };

  /**
   * Replace every match **in the buffer**, in one Monaco edit. The model is the
   * file as the reader sees it, so an unsaved draft is replaced as it stands; the
   * change goes through `executeEdits` (one undo, and the tab's dirty mark), and
   * nothing reaches disk until the reader saves. The characters come from the
   * engine's own `replaceMatches`, so `$1`, `\n` and the kept case shape mean the
   * same thing here as they do in the workspace panel.
   */
  const replaceAllInFile = () => {
    const model = modelRef.current;
    const monaco = monacoRef.current;
    const editor = editorRef.current;
    const state = findStateRef.current;
    if (!model || model.isDisposed() || !monaco || !state.open) return;
    const compiled = compileQuery({
      query: state.query,
      caseSensitive: state.caseSensitive,
      wholeWord: state.wholeWord,
      regex: state.regex,
    });
    if (!compiled.ok) {
      setFindNotice(findNoticeOf(compiled.reason, compiled.message));
      return;
    }
    const result = replaceMatches(model.getValue(), compiled, state.replacement, {
      // A case-insensitive search that replaces `FOO` and `Foo` with one word
      // keeps each source word's shape, rather than flattening both.
      preserveCase: !state.caseSensitive && !state.regex,
    });
    if (result.count === 0) return;
    const edits = result.replacements.map((edit) => {
      const from = model.getPositionAt(edit.start);
      const to = model.getPositionAt(edit.end);
      return {
        range: new monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column),
        text: edit.text,
      };
    });
    editor?.executeEdits("find-replace", edits);
    setFindNotice(null);
  };

  // The matches follow the buffer, the query and the switches. The file is
  // searched exactly as the workspace panel searches it, so the two surfaces
  // cannot disagree about what a query means.
  useEffect(() => {
    if (!open) {
      findDataRef.current = null;
      setFindCount(0);
      clearFindDecorations();
      return;
    }
    const model = modelRef.current;
    // The model is the editor's, and it goes away with the editor: a search that
    // runs against a disposed one throws, and the widget would take the tab down.
    if (!model || model.isDisposed() || !modelFileRef.current || findQuery.length === 0) {
      findDataRef.current = null;
      setFindCount(0);
      clearFindDecorations();
      setFindNotice(null);
      return;
    }
    const compiled = compileFind();
    if (!compiled.ok) {
      findDataRef.current = null;
      setFindCount(0);
      clearFindDecorations();
      setFindNotice(findNoticeOf(compiled.reason, compiled.message));
      return;
    }
    const result = findMatches(model.getValue(), compiled, { limit: FIND_DECORATION_CAP });
    findDataRef.current = result;
    findActiveRef.current = 0;
    setFindActive(0);
    setFindCount(result.matches.length);
    setFindNotice(result.truncated
      ? { key: "editor.findTruncated", params: { shown: FIND_DECORATION_CAP } }
      : null);
    drawFindDecorations();
    if (result.matches.length > 0) revealMatch(0);
    // `value` is the disk text the model was given; a keystroke lands on the model
    // and `onChange` mirrors it into `value`, so the search follows the buffer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, findQuery, findCase, findWord, findRegex, value, ready]);

  useEffect(() => {
    if (!open) {
      clearFindDecorations();
      setFindNotice(null);
      return;
    }
    const timer = window.setTimeout(() => findInputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    let disposed = false;
    let subscription: { dispose(): void } | null = null;
    let scrollSubscription: { dispose(): void } | null = null;
    const host = hostRef.current;
    if (!host) return;
    (async () => {
      let monaco: MonacoModule;
      try {
        monaco = await loadMonaco();
      } catch (error) {
        if (!disposed) setFailed((error as Error).message || "The editor failed to load.");
        return;
      }
      if (disposed || !hostRef.current) return;
      monacoRef.current = monaco;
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
      editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => onSaveRef.current?.());
      // Find belongs to the editor: ⌘F opens the widget and the caret's word is
      // the query, which is the way every editor seeds it.
      editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyF, () => {
        const editor = editorRef.current;
        const selection = editor?.getSelection();
        const word = selection && !selection.isEmpty()
          ? (editor?.getModel()?.getValueInRange(selection) ?? "")
          : "";
        if (word) setFindQuery(word);
        setFindOpen(true);
        findInputRef.current?.focus();
      });
      modelRef.current = editor.getModel();
      editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => onSaveRef.current?.());
      subscription = editor.onDidChangeModelContent(() => {
        const model = editor.getModel();
        onChangeRef.current?.(model?.getValue() ?? "");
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
      if (revealTimerRef.current !== null) window.clearTimeout(revealTimerRef.current);
      revealDecorationsRef.current?.clear();
      revealDecorationsRef.current = null;
      editorRef.current?.dispose();
      editorRef.current = null;
      modelFileRef.current = null;
    };
    // The editor is created once; file and option changes are applied below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Paint the line a reveal request landed on, for the length of the flash.
   *
   * The source view's rows get the same treatment (a class on the row). A jump that
   * lands silently is a jump the reader reads as a failed click: the file did open,
   * the caret did move, and nothing said so.
   */
  const flashRevealedLine = (line: number) => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco) return;
    const model = editor.getModel();
    if (!model) return;
    const collection = revealDecorationsRef.current ?? editor.createDecorationsCollection([]);
    revealDecorationsRef.current = collection;
    const safeLine = Math.min(Math.max(line, 1), Math.max(model.getLineCount(), 1));
    collection.set([{
      range: new monaco.Range(safeLine, 1, safeLine, model.getLineMaxColumn(safeLine)),
      options: { isWholeLine: true, className: "editor-revealed-line" },
    }]);
    if (revealTimerRef.current !== null) window.clearTimeout(revealTimerRef.current);
    revealTimerRef.current = window.setTimeout(() => {
      collection.clear();
      revealTimerRef.current = null;
    }, REVEAL_FLASH_MS);
  };

  // A new file replaces the model, so undo history, cursor and folding belong
  // to one file rather than to the panel.
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco || !ready) return;
    if (modelFileRef.current === filePath) return;
    modelFileRef.current = filePath;
    const model = monaco.editor.getModel(monaco.Uri.file(filePath))
      ?? monaco.editor.createModel(value, language, monaco.Uri.file(filePath));
    editor.setModel(model);
    modelRef.current = model;
    editor.setModel(model);
    if (revealLine) {
      editor.revealLineInCenter(revealLine);
      editor.setPosition({ lineNumber: revealLine, column: 1 });
      editor.focus();
      flashRevealedLine(revealLine);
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
      flashRevealedLine(line);
    },
    getValue() {
      return editorRef.current?.getValue() ?? "";
    },
    openFind() {
      setFindOpen(true);
      findInputRef.current?.focus();
    },
    // The handle is built once with the editor: `setFindOpen` closes over props
    // that only say which side owns the flag, and the refs it touches are stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), []);

  return (
    <div className="code-editor-host" style={{ minHeight }}>
      <div ref={hostRef} className="code-editor-monaco" />
      {failed ? (
        <div className="file-viewer-message code-editor-failed">
          The editor did not start: {failed}
        </div>
      ) : null}
      {open ? (
        <div
          className="editor-find"
          role="search"
          aria-label={t("editor.findToggle")}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setFindOpen(false);
              editorRef.current?.focus();
            }
          }}
        >
          <div className="editor-find-row">
            <input
              ref={findInputRef}
              className="editor-find-input"
              value={findQuery}
              spellCheck={false}
              aria-label={t("editor.findQuery")}
              placeholder={t("editor.findQuery")}
              onChange={(event) => setFindQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                stepFind(event.shiftKey ? -1 : 1);
              }}
            />
            <span className={`editor-find-count${findCount === 0 ? " is-empty" : ""}`} aria-live="polite">
              {findCount === 0
                ? t("editor.findNoMatches")
                : t("editor.findSummary", { current: findActive + 1, total: findCount })}
            </span>
            <button type="button" className={`editor-find-icon${findCase ? " is-active" : ""}`} title={t("editor.findCase")} aria-pressed={findCase} onClick={() => setFindCase((on) => !on)}>Aa</button>
            <button type="button" className={`editor-find-icon${findWord ? " is-active" : ""}`} title={t("editor.findWord")} aria-pressed={findWord} onClick={() => setFindWord((on) => !on)}>W</button>
            <button type="button" className={`editor-find-icon${findRegex ? " is-active" : ""}`} title={t("editor.findRegex")} aria-pressed={findRegex} onClick={() => setFindRegex((on) => !on)}>*.</button>
            <button type="button" className="editor-find-icon" title={t("editor.findPrevious")} onClick={() => stepFind(-1)} disabled={findCount === 0}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 14l6-6 6 6" /></svg>
            </button>
            <button type="button" className="editor-find-icon" title={t("editor.findNext")} onClick={() => stepFind(1)} disabled={findCount === 0}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 10l6 6 6-6" /></svg>
            </button>
            <button type="button" className="editor-find-icon" title={t("editor.findClose")} onClick={() => setFindOpen(false)}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
            </button>
          </div>
          {!readOnly ? (
            <div className="editor-find-row editor-find-row--replace">
              <input
                className="editor-find-input"
                value={findReplacement}
                spellCheck={false}
                aria-label={t("editor.findReplace")}
                placeholder={t("editor.findReplace")}
                onChange={(event) => setFindReplacement(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  replaceAllInFile();
                }}
              />
              <button type="button" className="editor-find-icon" title={t("editor.replaceAllInFile")} onClick={replaceAllInFile} disabled={findCount === 0}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 6h10l6 6-6 6H4" /><path d="M4 12h7" /></svg>
              </button>
            </div>
          ) : null}
          {findNotice ? (
            <div className="editor-find-message">{t(findNotice.key, findNotice.params)}</div>
          ) : null}
        </div>
      ) : null}
      <span className="sr-only">{AYU_MONOKAI_NAME} theme</span>      <span className="sr-only">{AYU_MONOKAI_NAME} theme</span>
    </div>
  );
});
