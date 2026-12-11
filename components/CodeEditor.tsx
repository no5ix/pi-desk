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
  AYU_MONOKAI_LIGHT_NAME,
  ayuMonokaiMonacoColors,
  ayuMonokaiMonacoRules,
  ayuMonokaiLightMonacoColors,
  ayuMonokaiLightMonacoRules,
} from "@/lib/editor/ayu-monokai";
import { useTheme } from "@/hooks/useTheme";
import { completeWords, collectDocumentWords, prefixAtCaret } from "@/lib/editor/word-completions";
import { markdownHeadingLevelsOfText } from "@/lib/editor/markdown-headings";
import { useI18n } from "@/hooks/useI18n";
import { languageForPath } from "@/lib/editor/language";
import { APP_GRAMMARS, appGrammarFor, registerAppGrammar, type AppGrammar } from "@/lib/editor/app-grammars";
import {
  DEFAULT_INDENT,
  detectIndentSetting,
  indentModelOptions,
  type IndentSetting,
} from "@/lib/editor/document-settings";
import { recallEditorViewState, saveEditorViewState } from "@/lib/editor/view-state";
import { installCancellationGate } from "@/lib/cancellation-gate";
import { ensureMonacoWorkerEnvironment } from "./monaco-worker-environment";
import { documentValueNeedsApply, documentValueSyncOf } from "@/lib/editor/document-sync";
import { perf } from "@/lib/perf-marks";
import { buildStaleHardReloadUrl, classifyEditorStartFailure, installStaleEditorGate, reloadForStaleEditorModules, resetStaleReloadBudget, STALE_EDITOR_ERROR_EVENT, stripStaleHardReloadParam, type EditorStartFailure, type StaleEditorGateDetail } from "@/lib/editor/start-failure";
import { APP_PREF_KEYS, getPrefJson, setPrefJson } from "@/lib/app-prefs";
import {
  applyMarkdownSaveHooks,
  createMonacoBridge,
  handleMarkdownPaste,
  registerMarkdownCommands,
} from "@/lib/editor/markdown/bridge";
import { MARKDOWN_COMMANDS, runMarkdownCommand } from "@/lib/editor/markdown/commands";
import { useMarkdownSettings } from "@/hooks/useMarkdownSettings";
import {
  applyEditorSettingsTo,
  editorOptionsOf,
  readEditorSettings,
  registerEditorCommands,
  registerMonacoEditor,
  syncMonacoWithEditorSettings,
} from "@/lib/editor/settings/apply";
import {
  acquireEditorModel,
  releaseEditorModel,
} from "@/lib/editor/model-registry";
import { markdownChordOverrides, subscribeKeybindings } from "@/lib/editor/settings/keybindings";
import { formatJsonDocument } from "@/lib/editor/json-format";

/** How long a revealed line keeps its flash, matching the source view's own flash. */
const REVEAL_FLASH_MS = 1400;
/**
 * How long the editor waits after the last scroll or caret move before it records the
 * document's place in the store (see the mount effect). The window is short because the
 * reader's next click — on a tab, in the sidebar — blurs the editor, and the blur writes
 * at once.
 */
const VIEW_STATE_WRITE_DELAY_MS = 100;

/** The one theme name this app registers, built from the vendored theme file. */
/**
 * Monaco's theme id. It is a slug, not the palette's display name: Monaco
 * rejects a theme name with a space, and `Ayu Monokai` is the display name the
 * generated file carries. The palette itself comes from there; this is only the
 * id this app registers it under.
 */
export const EDITOR_THEME = "ayu-monokai";
/**
 * The same palette on paper: the light theme's token rules and surface are the
 * `--code-*` / `--editor-*` tokens of `app/native-theme.css`'s light block, so a
 * file open in `Edit` wears the colours its `Source` tab already paints — one file,
 * one reader, one ink. Generated beside the dark theme, in the same run.
 */
export const EDITOR_THEME_LIGHT = "ayu-monokai-light";
/**
 * Which palette the `Edit` panel wears, for the app's theme.
 *
 * The app's theme is the answer: a light page with a dark editor card is the one
 * surface in the app that does not follow it, and it is the surface the reader
 * looks at longest.
 */
export function editorThemeIdFor(appTheme: "light" | "dark"): string {
  return appTheme === "dark" ? EDITOR_THEME : EDITOR_THEME_LIGHT;
}

/**
 * Open **Monaco's own** Find and Replace widget over this editor.
 *
 * The `pi.editor.find` command (the record's ⌘/Ctrl+F chord), the context menu row
 * and the shell's `openFind()` all come through here, so one gesture opens one
 * widget and it is the editor's: its field, its case / whole-word / regex switches,
 * its `x of n`, its query history, Find in selection, and Replace all. Its Replace
 * goes through the editor's own edit operations, so it edits the **model** — the
 * buffer as the reader sees it — the tab takes its unsaved mark, and nothing touches
 * disk until the reader saves. Monaco seeds the field from the caret's word
 * (`editor.find.seedSearchStringFromSelection`, `always` by default) and hides the
 * replace half of the widget in a read-only editor, both of which the app used to
 * hand-roll.
 */
function openMonacoFind(
  editor: import("monaco-editor/esm/vs/editor/editor.api").editor.IStandaloneCodeEditor | null,
): void {
  if (!editor) return;
  // The widget opens over the focused editor, so the caret's word is the seed and
  // Escape (the widget's own key) returns the focus there.
  editor.focus();
  void editor.getAction("actions.find")?.run();
}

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
 * Workers: `components/monaco-worker-environment.ts` is the one place that
 * answers Monaco's worker ask, and this loader asks for it before importing the
 * core. A worker that fails to construct is not fatal — Monaco falls back to
 * running the service on the main thread — so the editor keeps working in a
 * build where the worker chunks are unavailable, at the cost of a busier main
 * thread. The environment is shared with the panel's Diff view
 * (`MonacoDiffView.tsx`) because the loader that defines the page global is the
 * one that decides where the text services run — and for the diff editor that
 * service is the diff algorithm.
 */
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
  bat: () => import("monaco-editor/esm/vs/basic-languages/bat/bat.contribution"),
  // Monaco's C++ module registers the `c` language too (`cpp.contribution` names
  // both ids and one loader), so a `.c` file asks for it by its own id.
  c: () => import("monaco-editor/esm/vs/basic-languages/cpp/cpp.contribution"),
  clojure: () => import("monaco-editor/esm/vs/basic-languages/clojure/clojure.contribution"),
  cpp: () => import("monaco-editor/esm/vs/basic-languages/cpp/cpp.contribution"),
  csharp: () => import("monaco-editor/esm/vs/basic-languages/csharp/csharp.contribution"),
  css: () => import("monaco-editor/esm/vs/basic-languages/css/css.contribution"),
  dart: () => import("monaco-editor/esm/vs/basic-languages/dart/dart.contribution"),
  dockerfile: () => import("monaco-editor/esm/vs/basic-languages/dockerfile/dockerfile.contribution"),
  elixir: () => import("monaco-editor/esm/vs/basic-languages/elixir/elixir.contribution"),
  go: () => import("monaco-editor/esm/vs/basic-languages/go/go.contribution"),
  graphql: () => import("monaco-editor/esm/vs/basic-languages/graphql/graphql.contribution"),
  hcl: () => import("monaco-editor/esm/vs/basic-languages/hcl/hcl.contribution"),
  html: () => import("monaco-editor/esm/vs/basic-languages/html/html.contribution"),
  ini: () => import("monaco-editor/esm/vs/basic-languages/ini/ini.contribution"),
  java: () => import("monaco-editor/esm/vs/basic-languages/java/java.contribution"),
  javascript: () => import("monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution"),
  kotlin: () => import("monaco-editor/esm/vs/basic-languages/kotlin/kotlin.contribution"),
  less: () => import("monaco-editor/esm/vs/basic-languages/less/less.contribution"),
  lua: () => import("monaco-editor/esm/vs/basic-languages/lua/lua.contribution"),
  markdown: () => import("monaco-editor/esm/vs/basic-languages/markdown/markdown.contribution"),
  "objective-c": () => import("monaco-editor/esm/vs/basic-languages/objective-c/objective-c.contribution"),
  perl: () => import("monaco-editor/esm/vs/basic-languages/perl/perl.contribution"),
  php: () => import("monaco-editor/esm/vs/basic-languages/php/php.contribution"),
  powershell: () => import("monaco-editor/esm/vs/basic-languages/powershell/powershell.contribution"),
  protobuf: () => import("monaco-editor/esm/vs/basic-languages/protobuf/protobuf.contribution"),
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
 * Languages neither Monaco nor this app tokenizes.
 *
 * `plaintext` is the only one: it names no grammar, and loading the whole set of
 * tokenizers for it colours nothing. The ids that used to sit here — `json`,
 * `diff`, `makefile`, `erlang`, `groovy`, `vim`, `c` — are the everyday files,
 * and flat ink for a `package.json` is what the `Source` panel of the same file
 * never showed. `lib/editor/app-grammars.ts` tokenizes the six Monaco has no
 * grammar for, and `cpp.contribution` covers `c`.
 */
const LANGUAGES_WITHOUT_TOKENIZER = new Set(["plaintext"]);

/**
 * Ids Monaco registers that are not languages a reader can choose.
 *
 * `monaco.languages.getLanguages()` is the truth about what the editor can colour, and
 * it also lists the ids Monaco's own features use internally — the tokens of its
 * bracket-pair and folding machinery, and the inline hosts of its HTML and CSS modes.
 * The language menu is built from that list, so the internal names are filtered here
 * rather than offered as choices that colour nothing.
 */
const INTERNAL_LANGUAGE_IDS = new Set([
  "inm", "bithost", "bittable", "ident", "scaninfo", "scm", "code-typescript",
  "htmlInlineByLanguage", "css.contribution.internal", "scss.contribution.internal",
  "less.contribution.internal",
]);

function isMenuLanguage(id: string): boolean {
  return !!id
    && !id.includes("/")
    && !id.includes(".")
    && !id.startsWith("reflow")
    && !INTERNAL_LANGUAGE_IDS.has(id);
}

/** One row of the language menu: Monaco's id, and the name the menu shows. */
export interface EditorLanguageInfo {
  id: string;
  label: string;
}

let languageCatalog: EditorLanguageInfo[] | null = null;

/**
 * Every language the menu can offer.
 *
 * The list is Monaco's own registry, not a table this app keeps: an id the menu lists
 * is an id the editor can be told, and an id the editor can be told is an id the menu
 * lists. The full basic-languages set **and** this app's own grammars
 * (`lib/editor/app-grammars.ts` — `json`, `diff`, `makefile`, `erlang`,
 * `groovy`, `vim`) are registered on the first ask, so the list is the languages
 * the app can colour, and not the handful of tokenizers this page happens to have
 * fetched. The app's six live in no Monaco bundle: without registering them here the
 * menu listed them only after a file of that language had already been opened — the
 * report "there is no `json` in the language menu". Their registration is one
 * module the editor already loaded plus structural data, and each id registers once.
 */
async function listMenuLanguages(monaco: MonacoModule): Promise<EditorLanguageInfo[]> {
  if (languageCatalog) return languageCatalog;
  // The everyday languages Monaco ships no grammar for are this app's own: a reader
  // who has never opened a `.json` file must still find `JSON` in the menu, so the
  // menu asks for them before it reads the registry. A bundle that fails leaves the
  // menu without it — the same graceful answer the basic-languages import gives.
  await Promise.allSettled([
    import("monaco-editor/esm/vs/basic-languages/monaco.contribution"),
    ...Object.values(APP_GRAMMARS).map((grammar) => registerAppGrammarForLanguage(grammar)),
  ]);
  const seen = new Map<string, string>();
  for (const info of monaco.languages.getLanguages()) {
    if (!isMenuLanguage(info.id)) continue;
    const label = info.aliases?.find((alias) => alias.length > 2) ?? info.id;
    if (!seen.has(info.id)) seen.set(info.id, label);
  }
  if (!seen.has("plaintext")) seen.set("plaintext", "Plain text");
  languageCatalog = [...seen]
    .map(([id, label]) => ({ id, label }))
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
  return languageCatalog;
}

/**
 * The document's indentation, applied to its model.
 *
 * A model owns its own indentation, which is what makes the setting per document: two
 * files in one panel keep their own tab stops, and a tab switch carries nobody's
 * settings onto anybody else's file.
 *
 * A document with no choice is left on Monaco's own detection, so a file that opens
 * with four-space indents is indented that way without the reader being asked — the
 * behaviour worth keeping. A choice replaces the detection, and the content listener
 * re-applies it after every edit, because Monaco reads the document's indentation again
 * when its content changes: a choice that lasted until the next Tab press was not a
 * choice.
 */
function applyIndentToModel(
  model: import("monaco-editor/esm/vs/editor/editor.api").editor.ITextModel,
  indent: IndentSetting | null | undefined,
): void {
  // `detectIndentation` is a creation option in this Monaco's typings and the update
  // type does not name it, while the implementation does read it. The cast says which
  // of the two is trusted here.
  if (indent) {
    model.updateOptions({ detectIndentation: false, ...indentModelOptions(indent) } as never);
    return;
  }
  model.updateOptions({ detectIndentation: true } as never);
}

/**
 * The grammars this page has asked Monaco for, as the **request**, not the flag.
 *
 * A `Set` of ids marked a language registered the moment the request started, so a
 * second editor asking for the same language was told "done" while the first
 * import was still in the air, created its model on a language Monaco did not know
 * yet, and painted it in flat ink — the report that a file "sometimes opens without
 * syntax highlighting until the page is reloaded". A `Map` of id → promise is the
 * same memory with the honest shape: every editor asking for one language awaits
 * the one registration, and the grammar is registered before any model is told to
 * use it.
 *
 * A registration that fails leaves no mark behind: the entry is dropped, so the
 * next editor asks again, and the promise still resolves — a file whose grammar
 * cannot load is a file in the editor's default ink, never an editor that never
 * loads.
 */
const languageRegistrations = new Map<string, Promise<void>>();

/**
 * Teach Monaco one of this app's grammars.
 *
 * `lib/editor/app-grammars.ts` keeps its grammars as plain structural data, so
 * `lib/editor/app-grammars.test.mjs` reads them in plain Node — importing
 * `monaco-editor` there is impossible (its ESM files import each other by
 * extensionless specifiers, which Node cannot resolve). The two Monaco calls
 * therefore need Monaco's own names, and this is the one place that knows them.
 *
 * `editor.api` is the module this loader is already a consumer of, so its promise
 * is the one the page resolved and the registration itself is three synchronous
 * calls.
 */
async function registerAppGrammarForLanguage(grammar: AppGrammar): Promise<void> {
  const monaco = await import("@/lib/editor/monaco-entry");
  const languages = monaco.languages;
  registerAppGrammar(
    {
      register: (language) => languages.register(language),
      setLanguageConfiguration: (languageId, conf) => languages.setLanguageConfiguration(
        languageId,
        conf as Parameters<typeof languages.setLanguageConfiguration>[1],
      ),
      setMonarchTokensProvider: (languageId, monarch) => languages.setMonarchTokensProvider(
        languageId,
        monarch as Parameters<typeof languages.setMonarchTokensProvider>[1],
      ),
    },
    grammar,
  );
}

async function registerLanguageTokenizer(language: string): Promise<void> {
  const grammar = appGrammarFor(language);
  if (grammar) {
    await registerAppGrammarForLanguage(grammar);
    return;
  }
  const load = LANGUAGE_LOADERS[language];
  if (load) {
    // A tokenizer that fails to load leaves the file in the editor's default ink,
    // which is what a plain text file looks like today.
    await load();
    return;
  }
  if (LANGUAGES_WITHOUT_TOKENIZER.has(language)) return;
  // An id this map does not know: the whole set, as before. The map covers every
  // language `lib/editor/language.ts` names and Monaco ships a tokenizer for, so
  // this is the path a hand-added extension takes, not the everyday one.
  await import("monaco-editor/esm/vs/basic-languages/monaco.contribution");
}

/**
 * Await the one registration this page has for `language`, started on demand.
 *
 * Exported because the panel's Diff view (`MonacoDiffView`) colours its models
 * with the same per-language tokenizers: one registry, one promise per language,
 * one map of literal specifiers. A second copy of that map is how a language the
 * map learned would be coloured in one tab and not the other.
 */
export function loadLanguageTokenizer(language: string): Promise<void> {
  const running = languageRegistrations.get(language);
  if (running) return running;
  // The promise is recorded first, and its own cleanup compares the map against
  // the promise it was handed: a failure leaves nothing marked, so the next editor
  // of this language asks again instead of trusting a registration that never ran.
  const request = registerLanguageTokenizer(language).catch(() => {
    if (languageRegistrations.get(language) === request) languageRegistrations.delete(language);
  });
  languageRegistrations.set(language, request);
  return request;
}

function loadMonaco(language: string): Promise<MonacoModule> {
  if (monacoPromise) {
    // The core is loaded once; the file's tokenizer is asked for every time.
    return monacoPromise.then((monaco) => loadLanguageTokenizer(language).then(() => monaco));
  }
  const request: Promise<MonacoModule> = (async () => {
    // Monaco's worker environment is the shared one (`monaco-worker-environment.ts`),
    // the same ask the panel's Diff view makes. Whoever loads Monaco first owns the
    // page global, and the text services — folding, the word inspector, the diff
    // algorithm — run in the worker the installed answer hands Monaco.
    ensureMonacoWorkerEnvironment();
    // The page's one Monaco entry (`lib/editor/monaco-entry.ts`): the API and every
    // editor contribution out of a single module graph, so the services the
    // contributions register with `registerSingleton` land in the same instantiation
    // registry the editor is built with. Loading the two halves as two independent
    // entries is what produced the split graph behind
    // `[createInstance] … depends on UNKNOWN service …`: two registries, registrations
    // in one and the editor reading the other.
    //
    // The tokenizer is the one half that stays lazy, and it starts beside the entry so
    // the first paint pays one round trip, not two.
    const entry = import("@/lib/editor/monaco-entry");
    const tokenizer = loadLanguageTokenizer(language);
    const monaco: MonacoModule = await entry;
    await tokenizer;
    if (!configured) {
      configured = true;
      // Monaco's cancellations, marked handled before they reach the page's report. The
      // view-state restore below is one of the paths that makes one: Monaco cancels its
      // own word-highlight delayer there, on a promise its cursor listener discarded.
      // `lib/cancellation-gate.ts` is the rule, the narrow shape it accepts, and why the
      // document's head carries the same script.
      installCancellationGate();
      // The stale module graph's asynchronous half, installed with Monaco for the page
      // that hosts the editor without the root layout's head script: a contribution
      // whose service is missing throws out of an idle callback, not out of `create()`,
      // and the gate is what keeps that exception out of the page's uncaught report and
      // hands it to the reporter below (`lib/editor/start-failure.ts`).
      installStaleEditorGate();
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
      // The paper theme, registered beside it. The base is Monaco's own light
      // theme, so the keys the palette does not name (a widget's shadow, a focus
      // ring, the minimap) are light defaults and never the dark ones.
      monaco.editor.defineTheme(EDITOR_THEME_LIGHT, {
        base: "vs",
        inherit: true,
        rules: ayuMonokaiLightMonacoRules.map((rule) => ({
          token: rule.token,
          foreground: rule.foreground.replace("#", ""),
          ...(rule.fontStyle ? { fontStyle: rule.fontStyle } : {}),
        })),
        colors: ayuMonokaiLightMonacoColors as Record<string, string>,
      });
      registerWordCompletion(monaco);
    }
    return monaco;
  })();
  // A load that failed is not the page's permanent answer. `monacoPromise` is the
  // shared promise every later editor awaits, so a rejection left in it makes the
  // first failed start the last one: every file opened afterwards reports the same
  // dead modules, including the files whose tokenizers are fine. Clearing it on a
  // rejection is the rule this file already states for `languageRegistrations` — a
  // request that failed leaves nothing marked, so the next editor asks again, and the
  // row's `Try again` has something to ask with.
  request.catch(() => {
    if (monacoPromise === request) monacoPromise = null;
  });
  monacoPromise = request;
  return request;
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
  /**
   * Open the Find widget. The shell's Cmd/Ctrl+F, the context menu and the viewer
   * all ask for this, and it runs Monaco's built-in find action — so the key and
   * the control open the one widget that exists.
   */
  openFind(): void;
  /**
   * The syntax the document is shown in, as Monaco names it. The header's language
   * row and the checks that the menu took effect both read this, so a menu that
   * updates a label without moving the model is caught.
   */
  getLanguage(): string;
  /**
   * Show this document in another syntax. Nothing is saved and nothing reopens: the
   * language is a way of reading the file, and a file that reads in colour is not a
   * file that has been written to.
   */
  setLanguage(language: string): void;
  /** Every language the menu can offer, with the names it shows. */
  listLanguages(): Promise<EditorLanguageInfo[]>;
  /** The document's indentation as the menu states it. */
  getIndent(): IndentSetting;
  /**
   * The document's indentation. A tab stop and the Tab key's shape, applied to this
   * document's model: no byte of the file is rewritten, so the caret moves and the
   * indent guides move and the file on disk stays as it is.
   */
  setIndent(setting: IndentSetting): void;
  /** The indentation the document's own leading whitespace shows, or null. */
  detectIndent(): IndentSetting | null;
  /**
   * Replace the whole document as one edit (the Convert and Trim actions). The change
   * lands in the buffer and marks the tab dirty, as a typed change does: these are
   * edits the reader asked for, and an undo must be able to take them back.
   */
  replaceDocument(text: string): void;
  /**
   * The widget's scroll, caret and selection. The panel unmounts this component when
   * the tab changes, and the document's position is kept outside it — see
   * `lib/editor/view-state.ts`.
   */
  saveViewState(): unknown;
  restoreViewState(state: unknown): void;
}

interface Props {
  filePath: string;
  /** The text on disk (or in the buffer). A new value replaces the buffer only
   *  when the file changed underneath, never while the user is mid-edit. */
  value: string;
  onChange?: (value: string) => void;
  onSave?: () => void;
  readOnly?: boolean;
  /**
   * The view's own word wrap for this editor, as the file header's toggle says it.
   *
   * Three states, and the third is the one that used to be missing:
   *
   *  - `true` — wrap. Monaco's `wordWrap: "on"`.
   *  - `false` — **do not wrap**: Monaco's `wordWrap: "off"`, written to the editor.
   *    Not "no opinion". A caller that hands over a definite boolean owns the switch
   *    for this tab, in both directions, so a record that sets `editor.wordWrap: "on"`
   *    can be turned off from the header. Handing the record its value back on `false`
   *    is what made the button look dead: with the record saying "on", every gesture
   *    — on and off alike — left the text wrapped.
   *  - `undefined` — this caller has no wrap switch, so the Settings › Editor record
   *    decides, exactly as before. A viewer with no toggle (a fixture, a side chat)
   *    passes nothing and keeps the record's value.
   */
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
   * Which reveal request this is. A line is an address and the token is the asking, so
   * pressing the same search result twice moves the caret twice instead of restating a
   * line the document already carries.
   */
  revealToken?: number;
  /**
   * The open file's Find and Replace is **Monaco's own widget**, opened over this
   * buffer by the record's `pi.editor.find` chord (⌘/Ctrl+F). Its Replace edits the
   * **model**, so a draft the reader typed is replaced as it stands, the tab's
   * dirty mark follows the change, and nothing reaches disk until they save.
   */
  /**
   * The document's identity, for its model and its view state. Defaults to
   * `filePath`.
   *
   * A buffer with no path has no path to key by, and two of them keyed by the empty
   * string are one document: typing in the second tab rewrites the first. The shell
   * passes the tab id, which is the one thing that identifies a document here.
   */
  documentKey?: string;
  /** The syntax the reader chose, over the one the file's extension implies. */
  languageOverride?: string | null;
  /** The indentation the reader chose, over the document's own detected shape. */
  indent?: IndentSetting | null;
  /**
   * The name of the bytes the parent is showing, and the only thing that tells a
   * document change from an old snapshot of this editor's own words.
   *
   * The parent owns it and moves it when, and only when, its text comes from a new
   * read of the document (the first read, a reload, a watcher's change, a document
   * switch). Typing, a save's settle and a clear of the draft do not move it. A prop
   * whose source is the one this editor already applied is therefore text the model
   * owns, and the model keeps it; a prop with a new source is the document moving, and
   * it is applied. `lib/editor/document-sync.ts` is the rule and its reasoning.
   *
   * Omitted is the old contract: everything that is not this editor's own report is
   * applied.
   */
  contentSource?: string | null;
  /**
   * Open this file's **GitHub** blame page, from the editor's right-click menu.
   *
   * The editor owns no repository: it hands the press to the viewer, which knows the
   * folder the file was opened from and reports what the server answered. Omitted leaves
   * the menu item out — a viewer with no folder behind the file has no page to open, and
   * an item that can only fail teaches the reader not to press it.
   */
  onGitBlame?: () => void;
  minHeight?: number;
}

export const CodeEditor = forwardRef<CodeEditorHandle, Props>(function CodeEditor({
  filePath,
  value,
  onChange,
  onSave,
  readOnly = false,
  wordWrap,
  loading = false,
  revealLine,
  revealToken,
  documentKey,
  languageOverride,
  indent,
  contentSource,
  onGitBlame,
  minHeight = 240,
}, ref) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  /** The wrapper the editor is mounted in. The paste listener goes here, one level
   *  above the container Monaco owns — see the registration effect. */
  const editorShellRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<import("monaco-editor/esm/vs/editor/editor.api").editor.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<MonacoModule | null>(null);
  // The app's theme is the editor's theme. `lib/editor/ayu-monokai.ts` ships both
  // palettes; this is the only place that decides which one a file is read in.
  const { theme: appTheme } = useTheme();
  const editorThemeId = editorThemeIdFor(appTheme);
  // The editor is created after Monaco resolves, which is a frame the app's theme can
  // move in. The create reads the current answer from the ref, so a switch during the
  // load is not painted over with the theme the page wore at mount.
  const editorThemeIdRef = useRef(editorThemeId);
  editorThemeIdRef.current = editorThemeId;
  const modelFileRef = useRef<string | null>(null);
  /** The document whose stored scroll and caret this widget has already taken back. */
  const restoredRef = useRef<string | null>(null);
  /**
   * The text this editor last handed the parent. A `value` equal to it is our own
   * words coming back one beat later — React has not finished with the report while
   * the reader is already typing again. Writing that text to the model rewinds every
   * edit made since the report: an Enter that continued a list item vanished under the
   * word typed next, and the file flashed back to the pre-edit lines.
   */
  const reportedRef = useRef<string | null>(null);
  /**
   * The bytes this editor last took from its parent, by name. A `value` whose source
   * is this one is an older snapshot of a document the model has loaded and typed on,
   * and the model is the one that wins — see `lib/editor/document-sync.ts`.
   */
  const appliedSourceRef = useRef<string | null>(null);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  /** The blame page is opened from the menu Monaco built at the editor's creation, so the
   *  handler is read through a ref: a viewer's handler is a new function on every render,
   *  and a command that re-registered with it would rebuild Monaco's menu under the reader. */
  const onGitBlameRef = useRef(onGitBlame);
  onGitBlameRef.current = onGitBlame;
  const [failed, setFailed] = useState<EditorStartFailure | null>(null);
  /**
   * Whether the app has already spent its own reloads on this page.
   *
   * The row's sentence differs by it. Before the budget is spent the news is "this
   * page's modules are the older compile's, and a reload rebuilds them", and the app is
   * taking that reload itself. After it, the same sentence is a promise the page has
   * already broken twice: the reader has to be told the repair is no longer a refresh
   * of this page (`lib/editor/start-failure.ts`).
   */
  const [reloadSpent, setReloadSpent] = useState(false);
  const [ready, setReady] = useState(false);
  /**
   * Bumped by the row's `Try again`: the one gesture that re-runs the start in this
   * page. It is worth having because a failed load is no longer sticky in
   * `loadMonaco`, so a chunk that failed to fetch (a server mid-restart) really can
   * be retried; the stale-graph case never benefits from a retry and offers Reload.
   */
  const [startNonce, setStartNonce] = useState(0);
  /**
   * Report a failed start, from either half of it, in the one place that decides
   * what the reader is told and what the app does about it.
   *
   * A stale module graph is not news the reader can act on better than the app can:
   * the page's modules are rebuilt by a reload and by nothing else, and the box stays
   * empty while the page waits for a click in a corner. So the app reloads the page on
   * its own, within the budget `lib/editor/start-failure.ts` keeps per browser; only a
   * page that has spent that budget leaves the row behind, because two fresh compiles
   * that both fail is a build directory to clear, not a page to refresh.
   */
  function reportStartFailure(error: unknown): void {
    const failure = classifyEditorStartFailure(error);
    setReloadSpent(false);
    setFailed(failure);
    if (failure.reason === "stale-modules") {
      // The one repair a stale graph has, taken on the reader's behalf and bounded per
      // browser by `lib/editor/start-failure.ts`. A page that has spent its budget
      // reloads nothing and keeps the row above, which is the whole UI at that point.
      const repaired = reloadForStaleEditorModules({
        now: () => Date.now(),
        read: () => getPrefJson<unknown>(APP_PREF_KEYS.editorStaleReload),
        write: (record) => setPrefJson(APP_PREF_KEYS.editorStaleReload, record),
        reload: () => window.location.reload(),
      });
      // Spent: the page in front of the reader is the third fresh compile that failed,
      // so the row stops promising a refresh and names what is left.
      if (!repaired) setReloadSpent(true);
    }
  }
  /**
   * The reporter, and the one-shot guard for the asynchronous half, as refs.
   *
   * `reportStartFailure` closes over `setFailed` (stable) and module helpers, so the
   * ref only exists so the gate's listener — added once — calls the current reporter
   * instead of the first render's. `staleRepairStartedRef` is the dedupe: a stale page
   * can fail several contributions in one idle batch (code lens cache, inlay-hints
   * cache, suggest memories, …), each an uncaught exception and each a gate notice, and
   * one page load gets one repair — the reload navigates away, and a spent budget leaves
   * the row, not a second reload behind the first.
   */
  const reportStartFailureRef = useRef(reportStartFailure);
  reportStartFailureRef.current = reportStartFailure;
  const staleRepairStartedRef = useRef(false);
  /**
   * The asynchronous half of a failed start, from the gate (`lib/editor/start-failure.ts`).
   *
   * A contribution that fails outside `editor.create()` — after the first render, before
   * the first interaction — is rethrown by Monaco in a `setTimeout`, so it reaches the
   * page as an uncaught `error` event instead of a rejection this component's `catch`
   * sees. The head script's gate (and the module's, for a page without it) marks that
   * exception handled and raises `STALE_EDITOR_ERROR_EVENT`; this is the other half: the
   * notice becomes the same report the synchronous half makes, so the reader gets the
   * row and the bounded reload instead of a console stack and a half-built editor.
   */
  useEffect(() => {
    const onStaleEditor = (event: Event): void => {
      const detail = (event as CustomEvent<StaleEditorGateDetail>).detail;
      if (!detail || staleRepairStartedRef.current) return;
      staleRepairStartedRef.current = true;
      reportStartFailureRef.current(new Error(detail.message));
    };
    window.addEventListener(STALE_EDITOR_ERROR_EVENT, onStaleEditor);
    return () => window.removeEventListener(STALE_EDITOR_ERROR_EVENT, onStaleEditor);
  }, []);
  /**
   * Arrive by the reader's forced reload: take the stamp off the URL and start the page
   * with a whole reload budget.
   *
   * The row's Reload navigates to this route under `piEditorReload` (`buildStaleHardReloadUrl`)
   * because a plain reload of a cached document names the same chunks it always named, and
   * that is the loop the reader reports: refresh, same sentence. The stamp is the app's
   * own, so this is the half that cleans up after the gesture — before the start effect
   * below, so a page that fails again meets the fresh budget the gesture paid for, and the
   * address bar never keeps the stamp.
   */
  useEffect(() => {
    const stripped = stripStaleHardReloadParam(window.location.href);
    if (stripped === null) return;
    window.history.replaceState(window.history.state, "", stripped);
    resetStaleReloadBudget((record) => setPrefJson(APP_PREF_KEYS.editorStaleReload, record));
  }, []);
  /** The one line a reveal request jumped to, painted until the flash ends. */
  const revealDecorationsRef = useRef<ReturnType<NonNullable<typeof editorRef.current>["createDecorationsCollection"]> | null>(null);
  const revealTimerRef = useRef<number | null>(null);
  /** The reveal request this widget has already carried out. */
  const revealAskRef = useRef<number | null>(null);
  /** The pending write of this document's scroll and caret; see the mount effect. */
  const viewStateTimerRef = useRef<number | null>(null);
  const viewStateSubscriptionsRef = useRef<{ dispose(): void }[]>([]);
  const modelRef = useRef<import("monaco-editor/esm/vs/editor/editor.api").editor.ITextModel | null>(null);
  /**
   * The indentation the reader chose for the document on screen, or null for "the file's
   * own". A ref because the content listener must see the current choice without being
   * rebuilt on every change, and Monaco re-detects indentation as the text moves.
   */
  const indentRef = useRef<IndentSetting | null>(null);
  /**
   * The teardowns of the editor's registrations (the settings registry, the
   * commands, the module sync). Kept in a ref because the create effect runs once
   * and its cleanup must be able to reach them after an async load.
   */
  const stopRefs = useRef<(() => void)[]>([]);
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;
  // Read by effects that must not write the buffer, without those effects re-running
  // when the flag changes.
  const loadingRef = useRef(loading);
  loadingRef.current = loading;
  /**
   * The header's word-wrap toggle for this tab.
   *
   * A layer above the Settings › Editor record, and it has to be read as a layer:
   * `registerMonacoEditor` hands the record to the editor the moment it is created,
   * so a `wordWrap: "on"` written only at creation is reset to the record's `off`
   * before the first paint, and the toolbar's wrap button did nothing in Edit while
   * it worked in the read view. The ref is the registry's override layer (it is read
   * on every apply, long after the create effect's closure) and the value the update
   * effect below writes.
   *
   * The layer speaks in both directions: a definite boolean writes `wordWrap: "on"`
   * **or** `"off"` over the record, and only `undefined` (a caller with no toggle)
   * says nothing and leaves the record in charge. See the prop's doc.
   */
  const wordWrapRef = useRef(wordWrap);
  wordWrapRef.current = wordWrap;

  const language = useMemo(
    () => languageOverride ?? languageForPath(filePath),
    [filePath, languageOverride],
  );
  /** The key the model and the view state are kept under: the document, not the panel. */
  const documentId = documentKey ?? filePath;
  const { t } = useI18n();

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
  const filePathRef = useRef(filePath);
  filePathRef.current = filePath;
  const jsonFileContextRef = useRef<{ set(value: boolean): void } | null>(null);

  // The formatter follows the active language mode, not the backing path: untitled
  // buffers have no .json suffix, but choosing JSON mode must still expose the command.
  useEffect(() => {
    jsonFileContextRef.current?.set(language === "json");
  }, [language]);

  /** The bridge for the current editor: cheap and stateless, built per command. */
  function markdownBridge() {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco) return null;
    return createMonacoBridge(editor, {
      clipboardText: () => clipboardRef.current,
      // The editor's cursor objects are class instances, so they are built here,
      // where Monaco is loaded: the bridge passes them through untouched.
      // Monaco's `Selection` is an *orientation*, (anchor, caret), not a (start, end)
      // range: the layer's `selection` is ordered, so a selection dragged bottom-up
      // carries its caret at the range's start. Handing over start/caret there names
      // one place twice and collapses the reader's selection to a caret, while a
      // top-down drag looks fine. The anchor is the end the caret is not.
      makeCursor: (state) => {
        const { start, end } = state.selection;
        const caret = state.active;
        const caretIsEnd = caret.line === end.line && caret.column === end.column;
        const anchor = caretIsEnd ? start : end;
        return new monaco.Selection(
          anchor.line + 1,
          anchor.column + 1,
          caret.line + 1,
          caret.column + 1,
        );
      },
    });
  }

  useEffect(() => {
    let disposed = false;
    let subscription: { dispose(): void } | null = null;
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
        if (!disposed) reportStartFailure(error);
        return;
      }
      if (disposed || !hostRef.current) return;
      monacoLoadedOnce = true;
      monacoRef.current = monaco;
      // Settings › Editor owns the editor's options. The record is read at creation
      // and every live editor is registered with `lib/editor/settings/apply.ts`, so a
      // change in the panel reaches this editor through `updateOptions` — not through
      // a rebuild, which would drop the cursor, the selection and the undo stack.
      const doneCreate = perf.start("editor.create", { language, lines: value.split("\n").length });
      const settingsFile = readEditorSettings();
      const options = editorOptionsOf(settingsFile, { languageId: language, fileName: filePath });
      // The document's model is attached by the document effect on the tick after
      // creation, exactly as it was before the registry existed, and the reason to keep
      // that ordering is measured, not stylistic. A model the editor is **born with** is
      // one `createModel()` built; a model the editor builds for itself is built from the
      // construction options it is being handed, and that is the configuration the app's
      // indentation layers key to. Born on a registry model, `e2e/editor-document.mjs`
      // fails: a file whose document menu chose "Spaces: 4" indents with **2** — the model
      // service re-applies its own detection default to a model it watched appear outside
      // an editor, and `apply.ts`'s reply to that is gated on a settings *layer* decision,
      // not on the document menu's claim, so nothing writes the 4 back.
      //
      // The temporary model therefore stays. Monaco owns it (`_ownsModel` is true for a
      // model `create()` made) and disposes it on the swap in `_postDetachModelCleanup`, so
      // it was never a leak. What leaked, and what the registry now owns, is the document
      // model: `createModel()` registers it globally and `editor.dispose()` deliberately
      // leaves a model it does not own alone.
      const editor = monaco.editor.create(hostRef.current, {
        ...options,
        value,
        language,
        theme: editorThemeIdRef.current,
        // The app knows when a file is not to be written, and a view-level wrap
        // toggle is the reader's gesture for the open file: both sit above the
        // record, which sets the baseline every editor starts from.
        readOnly: readOnly || settingsFile.global["editor.readOnly"] === true,
        wordWrap: wordWrap === undefined
          ? (options["wordWrap"] as "on" | "off" | "wordWrapColumn" | "bounded")
          : wordWrap ? "on" : "off",
        ariaLabel: `Editing ${filePath}`,
      });
      editorRef.current = editor;
      // Follow the selected language mode rather than the path: untitled buffers
      // can be formatted after the reader chooses JSON from the language menu.
      jsonFileContextRef.current = editor.createContextKey(
        "piJsonFile",
        languageRef.current === "json",
      );
      doneCreate({ readOnly });
      // Pi Desk's two editor commands. Their chords are not written here: the
      // record in Settings › Editor › Keyboard Shortcuts names them, and the
      // registration takes them from there, so a rebind has one way to happen and an
      // unbind leaves the command in the palette with no key.
      const unregisterCommands = registerEditorCommands(editor, [
        {
          id: "pi.editor.save",
          label: t("editor.command.save"),
          precondition: "editorTextFocus",
          contextMenuGroupId: "1_modification",
          contextMenuOrder: 5,
          run: () => {
            // The Markdown layer's one silent contribution to a save: refresh an
            // existing table of contents when the switch says so. A command that
            // answers nothing leaves the buffer untouched, so a plain save stays plain.
            if (languageRef.current === "markdown") {
              const bridge = markdownBridge();
              if (bridge) applyMarkdownSaveHooks(bridge, markdownSettingsRef.current);
            }
            onSaveRef.current?.();
          },
        },
        {
          // Find belongs to the editor, and the widget is Monaco's own: the command
          // runs `actions.find`, so the field, the case/word/regex switches, the match
          // count, the query history and Replace all come from the widget that already
          // knows this buffer. The app draws no find row of its own — a second one was
          // a second surface with a subset of the keys and switches.
          id: "pi.editor.find",
          label: t("editor.command.find"),
          precondition: "editorTextFocus",
          contextMenuGroupId: "1_modification",
          contextMenuOrder: 6,
          run: () => {
            openMonacoFind(editorRef.current);
          },
        },
        {
          // One undoable model edit: formatting marks the buffer dirty but never saves it.
          // The context key excludes JSONC/JSONL, which strict JSON.parse cannot format.
          id: "pi.editor.jsonFormat",
          label: t("editor.command.jsonFormat"),
          precondition: "editorTextFocus && editorLangId == json && piJsonFile",
          contextMenuGroupId: "1_modification",
          contextMenuOrder: 7,
          run: () => {
            const activeEditor = editorRef.current;
            const model = activeEditor?.getModel();
            if (!activeEditor || !model) return;
            const options = model.getOptions();
            const indent = options.insertSpaces ? " ".repeat(options.tabSize) : "\t";
            const current = model.getValue();
            const formatted = formatJsonDocument(current, indent);
            // Invalid JSON is left exactly as it was; there is no partial rewrite.
            if (formatted === null || formatted === current) return;
            activeEditor.pushUndoStop();
            activeEditor.executeEdits("pi.editor.jsonFormat", [{
              range: model.getFullModelRange(),
              text: formatted,
              forceMoveMarkers: true,
            }]);
            activeEditor.pushUndoStop();
          },
        },
        {
          // The file's blame page on GitHub, read from the checkout's own remote and
          // ref (`lib/git/github-url.ts`). No chord: it is a gesture of the menu the
          // reader is already in, and Settings › Editor lists no key for it. The label
          // is the file menu's own words, so the row in the tree and the row in the
          // editor say the same thing about the same page.
          id: "pi.editor.gitBlame",
          label: t("files.gitBlame"),
          precondition: "editorTextFocus",
          contextMenuGroupId: "1_modification",
          contextMenuOrder: 8,
          run: () => {
            onGitBlameRef.current?.();
          },
        },
      ]);
      // This editor, and every other one on the page, is registered so a settings
      // change lands on all of them; the sync is one per Monaco module.
      const unregisterEditor = registerMonacoEditor(monaco, editor, () => {
        const model = editor.getModel();
        const uri = model?.uri;
        return {
          languageId: model?.getLanguageId() ?? languageRef.current,
          // The **real** path, first. A model is keyed by the document, not the path, so
          // its uri is `inmemory://pi-desk.editor/<document key>` and a `*.ts` files
          // layer of the record would match nothing; the uri stays as the answer for the
          // buffers that have no path at all.
          fileName: filePath || uri?.path,
        };
      }, () =>
        // The wrap toggle sits over the record for this editor alone. Read on every
        // apply — registration, a settings change, a model switch — so an apply of the
        // record never erases the tab's own choice. A definite boolean names the value,
        // `off` included: an off that said nothing left a record of `wordWrap: "on"`
        // wrapping the text through every gesture. Only `undefined` — a caller with no
        // wrap switch — says nothing and leaves the record in charge.
        (wordWrapRef.current === undefined
          ? {}
          : { wordWrap: wordWrapRef.current ? "on" : "off" }));
      const stopSync = syncMonacoWithEditorSettings(monaco);
      // The page's subscription is deliberately not in the teardown list: the sync is
      // one per Monaco module, and every editor mounting gets the *same* stop back.
      // Closing one file's viewer would otherwise unsubscribe the whole page, and the
      // editor that stayed open would stop following the record. `stopSync` is kept in
      // scope so the reader can see it is a page-scoped handle, not this editor's.
      void stopSync;
      stopRefs.current = [unregisterCommands, unregisterEditor];
      modelRef.current = editor.getModel();
      subscription = editor.onDidChangeModelContent(() => {
        const model = editor.getModel();
        const text = model?.getValue() ?? "";
        reportedRef.current = text;
        onChangeRef.current?.(text);
        // A chosen indentation outranks the file's habit, and Monaco re-reads the
        // document's indentation when its content changes. Re-applying the choice after
        // the edit is what keeps a reader's "Tab: 4" from turning back into the file's
        // own four spaces the moment they indent a line.
        if (model && indentRef.current) applyIndentToModel(model, indentRef.current);
      });
      // The scroll position is not reported to the parent. The panel unmounts this
      // widget when the tab changes, and a position carried through a prop belongs to
      // whichever viewer mounted last: the tab the reader left and the tab they
      // returned to are the same prop write, so one of the two is always wrong. The
      // position lives in the store keyed by the document — see the model effect.
      //
      // The store is written **as the reader moves**, not when the widget dies. Measured
      // in the browser: by the time this component unmounts, Monaco's layout has already
      // shrunk with the panel, and the caret is kept visible inside the smaller
      // viewport — so a view state captured at unmount names a scroll the reader never
      // had, three lines off on a document with wrapped lines. A write on the editor's
      // own changes, and an immediate one when the editor loses focus (clicking a tab
      // bar row blurs the editor first), records the frame the reader was looking at.
      const recordViewState = () => {
        const key = modelFileRef.current;
        if (!key) return;
        saveEditorViewState(key, editor.saveViewState());
      };
      const scheduleViewState = () => {
        if (viewStateTimerRef.current !== null) window.clearTimeout(viewStateTimerRef.current);
        viewStateTimerRef.current = window.setTimeout(() => {
          viewStateTimerRef.current = null;
          recordViewState();
        }, VIEW_STATE_WRITE_DELAY_MS);
      };
      viewStateSubscriptionsRef.current = [
        editor.onDidScrollChange(scheduleViewState),
        editor.onDidChangeCursorPosition(scheduleViewState),
        // The tab bar, the sidebar, a dialog: leaving the editor is the moment worth
        // capturing exactly, and it is one event before any of that work starts.
        editor.onDidBlurEditorText(() => {
          if (viewStateTimerRef.current !== null) {
            window.clearTimeout(viewStateTimerRef.current);
            viewStateTimerRef.current = null;
          }
          recordViewState();
        }),
      ];
      setReloadSpent(false);
      setReady(true);
      setFailed(null);
    })().catch((error) => {
      // Monaco's construction is not a promise the app may leave unhandled: every
      // editor contribution is built inside `editor.create()`, so a contribution
      // whose service is missing from the page's module graph throws out of the
      // create call. The widget does not exist, the box stays empty, and the only
      // trace is a console line in a dev terminal the reader is not looking at.
      // Say what happened, and offer the one gesture that repairs a page whose
      // modules no longer match the server's (`lib/editor/start-failure.ts`).
      if (!disposed) reportStartFailure(error);
    });
    return () => {
      disposed = true;
      stopRefs.current.forEach((stop) => stop());
      stopRefs.current = [];
      subscription?.dispose();
      if (revealTimerRef.current !== null) window.clearTimeout(revealTimerRef.current);
      revealDecorationsRef.current?.clear();
      revealDecorationsRef.current = null;
      // The recorded position is already in the store, written as the reader moved. The
      // widget is not asked for its view state here: at this point its layout has been
      // resized by the panel and the caret has been pulled into the smaller viewport, so
      // what it would report is not the place the reader left.
      if (viewStateTimerRef.current !== null) {
        window.clearTimeout(viewStateTimerRef.current);
        viewStateTimerRef.current = null;
      }
      for (const sub of viewStateSubscriptionsRef.current) sub.dispose();
      viewStateSubscriptionsRef.current = [];
      editorRef.current?.dispose();
      editorRef.current = null;
      // The document outlives the widget: the panel unmounts this viewer when the tab
      // changes, and the tab's words, its caret and its undo stack are the reason the
      // model is keyed by the document and not by the editor. Releasing is the registry's
      // cue that nobody is showing it, and the only cue that may ever park it.
      if (modelFileRef.current) releaseEditorModel(modelFileRef.current);
      modelFileRef.current = null;
    };
    // The editor is created once; file and option changes are applied below. The one
    // thing that rebuilds it is the row's `Try again`, which bumps `startNonce` — a
    // failed start leaves no widget behind, so remounting costs nothing the reader had.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startNonce]);
  // The app's theme moving mid-session repaints every open editor. Monaco's theme
  // service is global, so this is the whole switch: `updateOptions` on each editor
  // would be the same call, and a rebuild is unthinkable — the cursor, the
  // selection, the scroll and the undo stack are what a reader would lose.
  useEffect(() => {
    const monaco = monacoRef.current;
    if (!monaco) return;
    monaco.editor.setTheme(editorThemeId);
  }, [editorThemeId]);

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

  // A new document replaces the model, so the undo history, the caret, the folding and
  // the scroll belong to one document rather than to the panel.
  //
  // The key is the **document**, not its path. A temp file and a file the browser picked
  // have no path, and keying them by `Uri.file("")` gave every pathless tab one shared
  // model: text typed in `Untitled-2` appeared in `Untitled-1`, and the Markdown layer
  // read the wrong document. The shell passes the tab id, the one thing that identifies
  // a document here.
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco || !ready) return;
    let frame = 0;
    if (modelFileRef.current !== documentId) {
      const previous = modelFileRef.current;
      // The document this widget was showing is going away: its position goes to the
      // store, and the widget that shows it next takes the position back.
      if (previous) saveEditorViewState(previous, editor.saveViewState());
      modelFileRef.current = documentId;
      // A new document: the previous one's last report says nothing about this one.
      reportedRef.current = null;
      // The document's model, from the registry: a model this page already made for it
      // comes back with its text, its undo stack, its language and its indentation
      // exactly as the reader left them, and a document nobody has shown yet takes the
      // bytes the parent is holding.
      const model = acquireEditorModel(monaco, documentId, { value, language });
      editor.setModel(model);
      modelRef.current = model;
      // The document left behind stops being this widget's problem the moment the new
      // one is on screen: its model stays alive (the tab is open, and its words and
      // undo history are what the next viewer of that tab needs), and it becomes the
      // registry's least-recently-shown candidate from here.
      if (previous) releaseEditorModel(previous);
      // The model was built from, or swapped to, the bytes the parent is showing: the
      // same fact the value effect records when it writes one, so a later render of
      // the same source is known to be a snapshot of what is already here.
      appliedSourceRef.current = contentSource ?? null;
      // The document's chosen indentation, applied the moment the model exists: Monaco's
      // own detection is on at birth, and a choice replaces it before the first paint.
      applyIndentToModel(model, indent);
      // A new document is a new settings scope: the record's language and files layers
      // hang off the model that is now in the editor. The document's own indentation was
      // written just above, and it outranks them — see `claimModelIndentation`.
      applyEditorSettingsTo(editor);
    }
    if (revealLine && revealAskRef.current !== (revealToken ?? revealLine)) {
      revealAskRef.current = revealToken ?? revealLine;
      // The panel's box is still being measured on the frame a tab opens in, and a scroll
      // asked of a layout that is not final is clamped to the smaller viewport: the jump
      // lands a few lines off, or not at all. Applied now and again once the box settled.
      const apply = () => {
        editor.layout();
        editor.revealLineInCenter(revealLine);
        editor.setPosition({ lineNumber: revealLine, column: 1 });
        editor.focus();
        flashRevealedLine(revealLine);
      };
      apply();
      frame = window.requestAnimationFrame(apply);
      restoredRef.current = documentId;
    } else if (restoredRef.current !== documentId) {
      // The document's place, taken back from the store — once. The panel's remount
      // lands the widget in a box that is still being measured: a scroll applied to a
      // layout that is not final is clamped to the smaller viewport, and Monaco keeps
      // the caret visible inside it, so the reader lands a few lines off. Applied
      // immediately and again on the frame the box is settled, and guarded by the ref
      // because a later dependency change re-runs this effect, whose cleanup cancels a
      // frame that was queued — the position must not be lost with it.
      const stored = recallEditorViewState(documentId);
      if (stored) {
        // Monaco restores the cursor through its own contributions, and the word-highlight
        // one cancels the 50 ms delayer that this very cursor move armed, on a promise it
        // never observed. The `CancellationError` that leaves is Monaco's, not the app's;
        // `lib/cancellation-gate.ts` reports it as the cancellation it is.
        const apply = () => {
          editor.layout();
          editor.restoreViewState(stored as never);
        };
        apply();
        frame = window.requestAnimationFrame(apply);
      }
      restoredRef.current = documentId;
    }
    return () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documentId, ready, language, revealLine, revealToken, indent]);

  // A reload (an external change accepted by the user) sets the buffer; typing
  // never flows back here, because the parent's `value` is the buffer itself.
  //
  // That holds only while the parent's text really is the buffer. A render that
  // carries an older snapshot of the document — a save's settle that clears the draft
  // before it states the disk's bytes, a read that was in the air while the reader
  // typed on, a parent whose state lands in two passes — is a string the model has
  // never carried, so the report test below cannot see it, and the document is
  // replaced in the middle of typing: the keystrokes vanish, the caret is put back at
  // a column the older text does not have, and the next character lands inside the
  // word (`test` typed fast becomes `tset`). `contentSource` is the parent's word for
  // what its bytes are, and `lib/editor/document-sync.ts` is the rule that reads it.
  useEffect(() => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!editor || !model || modelFileRef.current !== documentId) return;
    if (loadingRef.current) {
      // The file's text has not arrived: `value` is the viewer's placeholder, not the
      // file. Monaco's model keeps what it has — usually nothing, because the model was
      // made from the same placeholder — and this effect is re-run when the read lands.
      //
      // The read's answer and the `loading` flag are two React passes, not one: a read
      // that lands while the flag is still true is accounted for by this branch, which
      // marks nothing (the placeholder is not a document the editor applied), so the
      // pass that clears the flag has to re-run this effect — hence `loading` in the
      // deps below. Without it, the read's bytes were never given to a model built from
      // the placeholder, and the buffer the reader then typed into (and auto save then
      // wrote) was the placeholder plus their keystrokes: the file's own text gone.
      return;
    }
    // The keystroke's own shape, answered without touching the document.
    //
    // The parent is presenting bytes under the source this editor has already accounted
    // for, and every answer the rule has for that shape writes nothing: the model already
    // carries the text (`none`), the text is the editor's own report coming back (`echo`),
    // the bytes are an older snapshot of it (`stale`). Reading the whole document to learn
    // that is a full copy of the file on every keystroke, in the middle of typing, for a
    // sentence that is already known — and the copy is the same one the change listener
    // just made on the way out. `lib/editor/document-sync.test.mjs` pins the lemma: under
    // an accounted-for source, no answer is a write.
    //
    // A source the editor has NOT accounted for — the file's bytes arriving after the
    // placeholder, a reload, a watcher's change — still pays the full evaluation, because
    // only the document's own text can tell those shapes apart.
    if (contentSource != null && contentSource === appliedSourceRef.current) return;
    const current = model.getValue();
    const sync = documentValueSyncOf({
      value,
      current,
      reported: reportedRef.current,
      contentSource,
      appliedSource: appliedSourceRef.current,
    });
    // The parent's bytes are accounted for, in every branch: the model already
    // carries them (`none`), they are this editor's own report coming back (`echo`),
    // they are older than the model and the model stands (`stale`), or they are the
    // document and are written below (`external`). Marking them here is what makes a
    // later render of the same source a known snapshot instead of a fresh document —
    // including the render whose text the model happened to match, which is how the
    // disk's older bytes arrive the first time.
    if (contentSource != null) appliedSourceRef.current = contentSource;
    if (!documentValueNeedsApply(sync)) return;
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
  }, [value, documentId, contentSource, loading]);

  // The syntax the document is shown in, applied to its model. The language is a
  // property of one document, and it changes when the reader picks one in the header's
  // menu; the tokenizer for the new id is fetched first, so the colours land with the
  // choice and not on the next repaint.
  useEffect(() => {
    const monaco = monacoRef.current;
    const model = modelRef.current;
    if (!monaco || !model || modelFileRef.current !== documentId) return;
    if (model.getLanguageId() === language) return;
    void loadLanguageTokenizer(language).then(() => {
      if (modelRef.current === model && editorRef.current) monaco.editor.setModelLanguage(model, language);
    });
  }, [language, documentId, ready]);

  // The indentation the document is shown with, applied to its model. Kept separate
  // from the language so the two controls cannot disturb each other.
  useEffect(() => {
    const model = modelRef.current;
    indentRef.current = indent ?? null;
    if (!model || modelFileRef.current !== documentId) return;
    applyIndentToModel(model, indent);
  }, [indent, documentId, ready]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    // The record is the baseline; the app's two overrides sit on top of it. The
    // registry covers a settings change, and this effect covers the props and the
    // file the editor moved to.
    const file = readEditorSettings();
    const options = editorOptionsOf(file, { languageId: language, fileName: filePath });
    editor.updateOptions({
      ...options,
      readOnly: readOnly || file.global["editor.readOnly"] === true,
      // The toggle is authoritative in both directions for a viewer that passes one;
      // only `undefined` hands the record's `editor.wordWrap` back.
      wordWrap: wordWrap === undefined ? (options["wordWrap"] as string) : (wordWrap ? "on" : "off"),
    } as never);
  }, [readOnly, wordWrap, filePath, language]);

  /**
   * Bumped when the keybinding record changes, so the Markdown effect below
   * re-registers its commands with the user's chords. The bridge's own trigger is
   * the DOM (a keyboard widget opening); a rebind changes no class, so the record
   * is what has to wake this up.
   */
  const [keybindingVersion, setKeybindingVersion] = useState(0);
  useEffect(() => subscribeKeybindings(() => setKeybindingVersion((version) => version + 1)), []);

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
   *
   * A command the shortcuts page has rebound is registered with the user's chord,
   * not the built-in one: an action's keybinding is registered at this moment, so
   * the chord written here is the chord that wins. A command the page unbound is
   * registered with no key at all and stays in the command palette.
   */
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !ready) return;
    if (language !== "markdown" || readOnly) return;

    const bridge = markdownBridge();
    if (!bridge) return;
    const monaco = monacoRef.current;
    if (!monaco) return;
    const registration = registerMarkdownCommands(editor, bridge, markdownSettings, monaco, MARKDOWN_COMMANDS, markdownChordOverrides());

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
  }, [ready, filePath, language, readOnly, markdownSettings, keybindingVersion]);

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
      flashRevealedLine(line);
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
    openFind() {
      openMonacoFind(editorRef.current);
    },
    getLanguage() {
      return modelRef.current?.getLanguageId() ?? languageRef.current;
    },
    setLanguage(next: string) {
      const editor = editorRef.current;
      const monaco = monacoRef.current;
      const model = modelRef.current;
      if (!editor || !monaco || !model) return;
      if (model.getLanguageId() === next) return;
      // The tokenizer first, then the model: a language set before its tokenizer is
      // registered paints in the editor's default ink until something else repaints,
      // which is the half-change a reader reads as "the menu did nothing".
      void loadLanguageTokenizer(next).then(() => {
        if (modelRef.current === model && editorRef.current) monaco.editor.setModelLanguage(model, next);
      });
    },
    listLanguages() {
      const monaco = monacoRef.current;
      if (!monaco) return Promise.resolve([]);
      return listMenuLanguages(monaco);
    },
    getIndent() {
      const model = modelRef.current;
      if (!model) return DEFAULT_INDENT;
      const options = model.getOptions();
      return { kind: options.insertSpaces ? "spaces" : "tabs", size: options.tabSize };
    },
    setIndent(setting: IndentSetting) {
      const model = modelRef.current;
      if (model) applyIndentToModel(model, setting);
    },
    detectIndent() {
      const model = modelRef.current;
      if (!model) return null;
      return detectIndentSetting(model.getValue());
    },
    replaceDocument(text: string) {
      const editor = editorRef.current;
      const model = modelRef.current;
      if (!editor || !model) return;
      const position = editor.getPosition();
      const scrollTop = editor.getScrollTop();
      // One edit over the full range, as the reload path does: the change is undoable,
      // the content listener reports it, and the tab takes its unsaved mark.
      model.applyEdits([{ range: model.getFullModelRange(), text }]);
      if (position) editor.setPosition(position);
      editor.setScrollTop(scrollTop);
    },
    saveViewState() {
      return editorRef.current?.saveViewState() ?? null;
    },
    restoreViewState(state: unknown) {
      const editor = editorRef.current;
      if (!editor || state === null || state === undefined) return;
      editor.restoreViewState(state as never);
    },
    // The handle is built once with the editor: it reaches the editor through
    // stable refs and module helpers only, so it needs no rebuild when the props
    // move (and `openFind` cannot go stale against an editor that was replaced).
  }), []);

  return (
    <div ref={editorShellRef} className="code-editor-host" style={{ minHeight }}>
      <div ref={hostRef} className="code-editor-monaco" />
      {failed ? (
        <div className="file-viewer-message code-editor-failed" role="alert">
          <span>
            {t("editor.startFailed", {
              message: failed.reason === "stale-modules"
                ? (reloadSpent
                  ? t("editor.startFailed.staleModules.spent")
                  : t("editor.startFailed.staleModules"))
                : (failed.detail || t("editor.startFailed.unknown")),
            })}
          </span>
          {failed.reason === "stale-modules" ? (
            <button
              type="button"
              className="native-button native-button-primary"
              onClick={() => {
                // The reader is asking the server for a fresh compile, so the page this
                // gesture produces starts with its own repair budget. Inheriting the chain
                // that produced this row is the dead end the reader meets here: Reload
                // clicked, whole page refreshed, the same row — every reload met a spent
                // record and gave the fresh page nothing to try.
                resetStaleReloadBudget((record) => setPrefJson(APP_PREF_KEYS.editorStaleReload, record));
                if (reloadSpent) {
                  // …and the plain reload is the repair the app already took twice. The
                  // reader's gesture has to be the stronger one: this route under a stamp
                  // no cache has answered, so the document — and the chunks it names — are
                  // fetched rather than replayed (`lib/editor/start-failure.ts`).
                  window.location.replace(buildStaleHardReloadUrl(window.location.href, Date.now()));
                  return;
                }
                window.location.reload();
              }}
            >
              {t("editor.startFailed.reload")}
            </button>
          ) : (
            <button
              type="button"
              className="native-button native-button-primary"
              onClick={() => {
                setFailed(null);
                setStartNonce((nonce) => nonce + 1);
              }}
            >
              {t("editor.startFailed.retry")}
            </button>
          )}
        </div>
      ) : null}
      <span className="sr-only">{appTheme === "dark" ? AYU_MONOKAI_NAME : AYU_MONOKAI_LIGHT_NAME} theme</span>
    </div>
  );
});
