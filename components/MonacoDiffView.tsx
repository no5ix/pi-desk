"use client";

// The diff editor widget's own stylesheet. The widget module reaches its CSS
// through a dynamic `import()`, and a dynamically imported chunk's CSS is never
// injected on its own — measured: the diff rendered with no washes, no signs'
// gutter ink, nothing. The explicit import puts the rules in the page's own
// sheet graph, where every bundler here (Turbopack, webpack, esbuild) emits and
// injects them.
import "monaco-editor/esm/vs/editor/browser/widget/diffEditor/style.css";
import { useEffect, useRef, useState } from "react";
import { EDITOR_THEME, EDITOR_THEME_LIGHT, editorThemeIdFor, loadLanguageTokenizer } from "./CodeEditor";
import { ayuMonokaiMonacoColors, ayuMonokaiMonacoRules, ayuMonokaiLightMonacoColors, ayuMonokaiLightMonacoRules } from "@/lib/editor/ayu-monokai";
import { useTheme } from "@/hooks/useTheme";
import { useI18n } from "@/hooks/useI18n";
import { languageForPath } from "@/lib/editor/language";
import { useDiffViewMode } from "@/hooks/useDiffViewMode";
import { useIsMobile } from "@/hooks/useIsMobile";
import { editorOptionsOf, readEditorSettings, registerEditorCommands } from "@/lib/editor/settings/apply";
import { registerDiffEditor } from "@/lib/editor/diff-editor-registry";
import { installCancellationGate } from "@/lib/cancellation-gate";
import { diffModelUri, disposeDiffModels, guardDiffModelLineReads, type DiffModel } from "./monaco-diff-models";
import { ensureMonacoWorkerEnvironment } from "./monaco-worker-environment";
/**
 * The file panel's Diff view, painted by Monaco's own diff editor.
 *
 * The Diff tab used to render through `DiffView` — the app's patch-to-DOM
 * renderer, the same technology the Source tab's rows ride on. A large file's
 * patch is a large column of DOM rows, and the tab that never finished loading
 * was that column. Monaco virtualizes: one diff, whatever its size, and the
 * diff algorithm runs in the editor worker, off the render path.
 *
 * It takes both sides as text — the server's answer carries them
 * (`original` / `modified` on `/api/git/diff`, `aContent` / `bContent` on
 * `/api/files/compare`) — and Monaco computes the changes itself, so the patch
 * string is never the thing painted. Surfaces that only have a patch (a
 * session's own record of a file) stay on `DiffView`; the FileViewer picks the
 * renderer by what the answer carries.
 *
 * The ink is the editor's: the same two Ayu Monokai themes the `Edit` panel
 * defines (its loader defines them once per page; this defines them here too
 * when the diff opens first, and Monaco's registry makes the second definition
 * the same object), following the app's light/dark theme, with the diff's own
 * washes (`diffEditor.insertedTextBackground` and the rest) already in the
 * generated palette.
 *
 * **The right column can be the file.** A working-tree diff's right side is the
 * file as it lies on disk, so the pane that shows it is the place to fix it: with
 * `editable` the right column takes keystrokes, every change is handed to the
 * viewer as the buffer's words (auto save, Cmd/S+S, the tab's unsaved dot — the
 * whole save machine of the `Edit` tab, with no second writer of the file), and the
 * left column stays the record the diff was read from. The baseline is never typed
 * in, in any shape of this widget.
 */

/**
 * The widget width at or below which the split layout folds to one column.
 *
 * 300px is the number the reference diff viewer (kaishuu0123/text-diff-view)
 * ships: two columns below it stop being readable, and a diff that cannot be read
 * is a column of noise. Monaco applies a rule of its own —
 * `renderSideBySideInlineBreakpoint`, default 900px — which is wider than a file
 * panel: that is why the panel's Diff tab rendered inline at 620px, 520px and 360px
 * while the app's layout setting said Split. Monaco's rule is switched off
 * (`renderSideBySideInlineBreakpoint: 0`) and this number, measured on the widget's
 * own box, decides.
 */
const DIFF_SPLIT_MIN_WIDTH = 300;

type MonacoModule = typeof import("monaco-editor/esm/vs/editor/editor.api");
type MonacoDiffEditor = import("monaco-editor/esm/vs/editor/editor.api").editor.IStandaloneDiffEditor;
let monacoPromise: Promise<MonacoModule> | null = null;
let themesConfigured = false;

/**
 * This loader asks for the page's Monaco worker environment
 * (`components/monaco-worker-environment.ts`) before importing the core, and it
 * must. The text-diff algorithm runs in `editorWorkerService`, and Monaco's
 * fallback when nothing defines that environment is to run the service **on the
 * main thread**. Measured on `app/native-theme.css` (795 KB, 24,050 lines) with
 * 8,017 lines changed: the diff editor's first paint is 47ms with the worker and
 * 362ms without it, with a 368ms long task on the main thread. A Diff tab opened
 * before any `Edit` tab has loaded is exactly the case where no other loader has
 * defined the global, so the diff loader defines it — and the panel's Diff view
 * is the surface that diffs whole files at once.
 *
 * What it must not do is hand a silent worker to `editorWorkerService` —
 * measured: a stub for that label makes the diff computation never answer, and
 * the pane renders both sides with no changes painted. The shared environment
 * gives the stub only to the *language* labels, and the real worker to the
 * editor.
 */

/**
 * Load Monaco core and diff contributions. Language tokenizers start alongside
 * the core but are deliberately not awaited by this loader.
 *
 * A **pair** of languages, because a comparison is two files: `config.json`
 * compared with `defaults.json` is one language, and `a.ts` compared with
 * `notes.md` — the "Select for Compare" gesture across two kinds of file — is two
 * documents, and a right side tokenized as the left's language paints the reader's
 * second file in the first file's colors.
 */
function loadMonacoForDiff(languages: readonly string[]): Promise<MonacoModule> {
  const unique = [...new Set(languages.filter(Boolean))];
  // Tokenizers affect syntax colouring, never whether the diff editor can open.
  const registerTokenizers = () => {
    void Promise.all(unique.map(loadLanguageTokenizer)).catch(() => {
      // A failed tokenizer leaves Monaco fallback tokenization in place.
    });
  };
  if (monacoPromise) {
    registerTokenizers();
    return monacoPromise;
  }
  const request: Promise<MonacoModule> = (async () => {
    ensureMonacoWorkerEnvironment();
    // Start tokenizer chunks beside the core entry, but do not await them.
    registerTokenizers();
    const monaco: MonacoModule = await import("monaco-editor/esm/vs/editor/edcore.main");
    if (!themesConfigured) {
      themesConfigured = true;
      installCancellationGate();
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
    }
    return monaco;
  })();
  // A failed core load is not the page permanent answer: the next ask retries.
  request.catch(() => {
    if (monacoPromise === request) monacoPromise = null;
  });
  monacoPromise = request;
  return request;
}

/** Warm Monaco when the diff request begins, in parallel with fetching file data. */
export function preloadMonacoDiffForPaths(paths: readonly string[]): void {
  const languages = paths.map((filePath) => languageForPath(filePath));
  void loadMonacoForDiff(languages).catch(() => {
    // The mounted widget retries and surfaces initialization failures.
  });
}

/**
 * The keys that reach a Monaco **model**, not one editor: in the standalone build
 * an editor's options are fed into the page's shared model configuration, so a
 * read-only diff writing its own indentation would move the numbers every other
 * editor's document is measured with — the fight the Edit panel's registration
 * re-asserts (`lib/editor/settings/apply.ts`). A diff carries the typography and
 * drops the indentation: the numbers belong to the document, and the Edit tab (or,
 * for an editable Diff, the right column of this same widget) is the surface that
 * owns them.
 */
const INDENTATION_OPTION_KEYS = new Set(["tabSize", "insertSpaces", "indentSize", "detectIndentation"]);

function diffEditorOptionsOf(options: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options)) {
    if (INDENTATION_OPTION_KEYS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * One model pair per Diff view, named by a page-wide counter.
 *
 * The address of a pair's two documents, and their release, are the rules in
 * `monaco-diff-models.ts` — a Diff view's models live in Monaco's page-global
 * registry, keyed by URI, and only their owner disposes them. The counter is here
 * because it is this page's: every pair the widget builds takes the next number, so
 * two views of one path (the same file in two editor groups, a comparison beside a
 * git diff) and every refresh of a pair get addresses nobody holds.
 */
let modelPairSeq = 0;

export interface MonacoDiffViewProps {
  /** The file as it was: the index's blob, the commit's parent, or the compare pair's first side. */
  original: string;
  /** The file as it is now (or the compare pair's second side). */
  modified: string;
  /** The file's path — the tokenizer's language and the models' names come from it. */
  filePath: string | null;
  /**
   * The comparison's **right** file, when this view is a pair: its language
   * tokenizes the right document and its path names that model. Empty for a git
   * or session diff, where both sides are the same file.
   */
  modifiedPath?: string | null;
  /**
   * The **right** side is the reader's own document, and they can type in it.
   *
   * A working-tree diff's right column is the file as it lies on disk, and a buffer
   * diff's is the reader's unsaved words: in both cases the pane is showing the
   * document the reader is editing, so the pane is the place to edit it — the report
   * that a file opened in `Diff` is read-only while its right column *is* the file.
   * The left side stays a baseline in every shape: it is the record the diff was read
   * from, never a buffer.
   */
  editable?: boolean;
  /** The right side's text, as the reader changed it. */
  onModifiedChange?: (value: string) => void;
  /** The gesture that writes the buffer: the editor's own Cmd/Ctrl+S. */
  onModifiedSave?: () => void;
  /**
   * The pane's undo and redo, handed to the viewer so its window-level key gesture can
   * reach them. Monaco's own chord cannot: its `undo` is a `MultiCommand` whose first
   * implementation asks the code editor service which editor has text focus, and in a
   * standalone page that service does not know a diff editor's sub-editors, so the keystroke
   * falls through to the browser's textarea undo (`UNDO_COMMAND_ID`). `null` when the widget
   * has nothing to offer: a read-only column.
   */
  onUndoRedoHandle?: (handle: { undo: () => void; redo: () => void } | null) => void;
}

/** The app's save command, the id `CodeEditor` registers in the `Edit` tab. */
const SAVE_FILE_COMMAND_ID = "pi.editor.save";
/**
 * The app's undo and redo, offered in the Diff pane's right column.
 *
 * Monaco's core `undo` is a `MultiCommand` whose first implementation asks the **code
 * editor service** which editor has text focus. In a standalone page that service does not
 * know a diff editor's two sub-editors, so the keystroke falls through to the
 * `generic-dom-input-textarea` implementation and runs the browser's `execCommand('undo')`
 * on Monaco's hidden textarea. Measured in the Diff pane's right column: twelve
 * `Cmd/Ctrl+Z` pressings, `model.canUndo()` true throughout, nothing given back — and the
 * textarea's native undo can hand an old snapshot of one line back to the buffer, which is
 * a mangling, not an undo.
 *
 * The command asked of the editor directly works, and so does the document's own stack, so
 * the pane registers the app's commands on the writable side, on the chords the Keyboard
 * Shortcuts record gives them (`PI_DESK_COMMANDS`). A side that is not writable registers
 * neither: nothing moves the baseline.
 */
const UNDO_COMMAND_ID = "pi.editor.undo";
const REDO_COMMAND_ID = "pi.editor.redo";

/**
 * The undo stack, which Monaco's public `ITextModel` does not declare: the standalone API
 * types a model by its read and write surface, while the stack belongs to the document
 * (`model.canUndo()` answers at runtime, and the e2e reads it). One named cast is the door
 * the Diff pane's undo and redo go through, so the cast is in one place and says why.
 */
type UndoableTextModel = { undo?: () => unknown; redo?: () => unknown };

/**
 * Whether the right column takes keystrokes.
 *
 * The pane's `editable` is the app's decision about this document, and the Settings ›
 * Editor record's `editor.readOnly` is the reader's standing order about every editor
 * in the app. Both must agree, so an editable Diff column is exactly as writable as
 * the `Edit` tab of the same file — never a pane advertising a document the reader's
 * own record said not to type into.
 */
function modifiedSideEditable(editable: boolean): boolean {
  return editable && readEditorSettings().global["editor.readOnly"] !== true;
}

export function MonacoDiffView({
  original,
  modified,
  filePath,
  modifiedPath,
  editable = false,
  onModifiedChange,
  onModifiedSave,
  onUndoRedoHandle,
}: MonacoDiffViewProps) {
  const { t } = useI18n();
  const { theme: appTheme } = useTheme();
  const themeId = editorThemeIdFor(appTheme);
  const mode = useDiffViewMode().mode;
  const isMobile = useIsMobile();
  const language = languageForPath(filePath ?? "");
  // The comparison's right file, when the view is one: its own tokenizer, and the
  // address built from its own path. A git or session diff has one file, so the
  // left side's language is the pair's language and nothing changes there.
  const modifiedLanguage = modifiedPath ? languageForPath(modifiedPath) : language;
  const languageKey = `${language}\u0000${modifiedLanguage}`;

  const hostRef = useRef<HTMLDivElement | null>(null);
  // The widget box, measured — not the window. The layout's phone clamp
  // (`useIsMobile`) is a viewport rule, and the diff lives in a panel: a 1500px
  // window with the right panel open leaves a ~600px header, and the same window
  // leaves a ~600px diff. Measured: with the viewport rule alone, a 620px panel on
  // a desktop window rendered one merged column while the setting said Split — the
  // report that the tab "should be split, and is not". This is the same rule the
  // header's row learned (`components/AppShell.tsx`: the window is not the header).
  const [hostWidth, setHostWidth] = useState(0);
  const editorRef = useRef<MonacoDiffEditor | null>(null);
  // The Resource dashboard's count of live diff widgets. A release callback, not a ref to the
  // widget: the registry that holds an editor is a registry that keeps it and its two models alive.
  const releaseDiffEditorRef = useRef<(() => void) | null>(null);
  const monacoRef = useRef<MonacoModule | null>(null);
  const modelsRef = useRef<DiffModel[] | null>(null);
  // Pairs handed over by a swap, released on a macrotask. Monaco retires the
  // old view model the same way (`setTimeout(..., 0)` in `setDiffModel`), and
  // disposing a pair's models before that races the asynchronous diff worker:
  // a render can still be asking the old pair for its result after its models
  // have been disposed, producing "no diff result available" on a fast
  // refresh. A pair in this list is never the widget's current pair, so it is
  // safe to release once the macrotask lands; the unmount cleanup releases
  // whatever is still waiting here.
  const retiredPairsRef = useRef<DiffModel[][]>([]);
  const retirePair = (pair: DiffModel[]) => {
    retiredPairsRef.current.push(pair);
    setTimeout(() => {
      const at = retiredPairsRef.current.indexOf(pair);
      if (at >= 0) retiredPairsRef.current.splice(at, 1);
      disposeDiffModels(pair);
    }, 0);
  };
  /**
   * The right side's text as this widget last reported it, and the flag that marks a
   * programmatic write to the pair.
   *
   * A keystroke in the right column travels the long way: the widget reports it, the
   * viewer puts it in the buffer, the buffer comes back as the pane's `modified`.
   * Rebuilding the pair on that round trip takes the caret, the selection and the undo
   * stack away from the hand that typed, so the pair recognises its own text and lets
   * only the baseline move. The flag keeps the widget's own `setValue` from being
   * reported back to the viewer as a keystroke.
   */
  const selfReportedRef = useRef<string | null>(null);
  const applyingRef = useRef(false);
  // The viewer's callbacks, through refs: the widget's listeners are Monaco's and are
  // created once, and a listener closed over a render's arrow reports into a stale
  // render.
  const onModifiedChangeRef = useRef(onModifiedChange);
  const onModifiedSaveRef = useRef(onModifiedSave);
  const onUndoRedoHandleRef = useRef(onUndoRedoHandle);
  onModifiedChangeRef.current = onModifiedChange;
  onModifiedSaveRef.current = onModifiedSave;
  onUndoRedoHandleRef.current = onUndoRedoHandle;
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);

  // The reader's layout, with the two rules that can take two columns away: the
  // phone (the app's own clamp, kept) and a box too narrow to read two columns in.
  // Before the first measurement the setting wins, so a panel that opens does not
  // flash a column.
  const sideBySide = mode === "split"
    && !isMobile
    && (hostWidth === 0 || hostWidth >= DIFF_SPLIT_MIN_WIDTH);

  // One observer, two jobs: the layout decision above, and Monaco's own relayout.
  // The panel opens, resizes, splits and expands, and a diff built on the box the
  // host had at mount is a diff laid out for a box it no longer has.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = () => setHostWidth(Math.round(host.getBoundingClientRect().width));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, [filePath]);

  // The widget, created once per file: the language is baked into the models'
  // URIs at creation, and a file switch is a new diff, not a new option on the
  // old one. The content arrives through the model effect below, so a refresh
  // of the same file swaps the models and keeps the widget — the reader's
  // scroll, expanded regions and split ratio survive a watcher's refetch.
  useEffect(() => {
    let cancelled = false;
    setReady(false);
    setFailed(false);
    loadMonacoForDiff(languageKey.split("\u0000")).then((monaco) => {
      if (cancelled || !hostRef.current) return;
      monacoRef.current = monaco;
      // Start with the same editor record as the Edit tab, including its
      // padding. Monaco's diff default is zero bottom padding; the settings
      // effect below keeps later record changes live.
      const options = diffEditorOptionsOf(
        editorOptionsOf(readEditorSettings(), {
          languageId: language,
          fileName: filePath ?? undefined,
        }),
      );
      const editor = monaco.editor.createDiffEditor(hostRef.current, {
        ...options,
        originalEditable: false,
        // The left side is a baseline and is never typed in. The right side is the
        // file the reader has open whenever the pane says so, and Monaco's `readOnly`
        // reaches the right column (the left one is forced read-only by
        // `originalEditable`), so the one option is the whole difference between a
        // diff you read and a diff you fix.
        readOnly: !modifiedSideEditable(editable),
        renderSideBySide: sideBySide,
        // Monaco has a rule of its own for dropping a split layout to a single
        // merged column (`renderSideBySideInlineBreakpoint`, default 900px), and
        // 900px is wider than a file panel: the panel's Diff tab rendered inline
        // at 620px, 520px and 360px while the app's layout setting said Split. The
        // rule is switched off here and the panel's measured box decides
        // (`DIFF_SPLIT_MIN_WIDTH`, and the layout effect below).
        renderSideBySideInlineBreakpoint: 0,
        // The widget follows the panel: the panel opens, resizes, splits and
        // expands, and a diff built on the box the host had at mount is a diff
        // laid out for a box it no longer has.
        automaticLayout: true,
        // A change that is only whitespace is a change. Monaco's default ignores
        // trailing whitespace, so a reader who edits a line by adding a space at
        // its end — the way the CSS comments are padded here — opens the Diff tab
        // on two identical columns and no marks: the report that the diff "is not
        // correct". The patch view never had this rule (`git diff` shows it), and
        // the reference diff viewer sets this the same way.
        ignoreTrimWhitespace: false,
        // The region collapsing is the patch view's gap rows, done by the editor:
        // long unchanged stretches fold to a clickable line instead of painting
        // thousands of rows the reader skips anyway.
        hideUnchangedRegions: { enabled: true, contextLineCount: 3, minimumLineCount: 3 },
        diffWordWrap: "off",
        wordWrap: "off",
        renderOverviewRuler: false,
        enableSplitViewResizing: true,
      });
      editorRef.current = editor;
      releaseDiffEditorRef.current = registerDiffEditor();
      monaco.editor.setTheme(themeId);
      setReady(true);
    }).catch(() => {
      if (!cancelled) setFailed(true);
    });
    return () => {
      cancelled = true;
      editorRef.current?.dispose();
      editorRef.current = null;
      releaseDiffEditorRef.current?.();
      releaseDiffEditorRef.current = null;
      monacoRef.current = null;
      // The widget's disposal releases the pair from the editor; the documents
      // themselves are this component's, created with `createModel`, and Monaco
      // keeps a model in its page-global registry until its owner disposes it.
      // Dropping the reference here (the shape this file had) left one pair per
      // Diff tab opened, and re-opening the same file's Diff tab asked for the
      // URI the leak still held.
      disposeDiffModels(modelsRef.current ?? []);
      for (const pair of retiredPairsRef.current) disposeDiffModels(pair);
      retiredPairsRef.current = [];
      modelsRef.current = null;
    };
    // `sideBySide` and `themeId` arrive through updateOptions / setTheme below; neither is
    // a reason to rebuild the widget. `editable` is read at creation for its first verdict,
    // and a verdict that moves (the read lands truncated, the record's read-only switch is
    // flipped) is a live option, taken by the effect below — the reader's caret and undo
    // stack are the widget's, not the verdict's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath, modifiedPath, languageKey]);

  // The two sides. Every swap owns the pair it hands over and releases the pair
  // it replaces, and the component releases the last pair when it goes away — a
  // model left in Monaco's registry is a document the page can never free, and a
  // URI the registry still holds is a key the next pair cannot take.
  useEffect(() => {
    const monaco = monacoRef.current;
    const editor = editorRef.current;
    if (!monaco || !editor || !ready) return;
    const current = modelsRef.current;
    if (editable && current) {
      const [currentOriginal, currentModified] = current;
      // The incoming right side is this widget's own text: the reader's keystroke
      // made it, the viewer put it in the buffer, and the buffer has come back as a
      // prop. A pair rebuilt here is a caret, a selection and an undo stack taken
      // away in the middle of a word, so the pair stays and only the baseline moves
      // (`setValue` on the left document is enough: Monaco recomputes the diff on a
      // model change).
      if (modified === (selfReportedRef.current ?? currentModified.getValue())) {
        applyingRef.current = true;
        try {
          if (currentOriginal.getValue() !== original) currentOriginal.setValue(original);
        } finally {
          applyingRef.current = false;
        }
        return;
      }
    }
    // A pair is created as a unit. A side that got registered is released and
    // the widget stays on the pair it already had, so a failure never leaves
    // one document of a half-built pair in the registry and never tears the
    // pane down around a live widget. With a fresh pair id per swap this is
    // unreachable in practice: the URI is never one the registry holds.
    const createPair = (): DiffModel[] | null => {
      const pairId = ++modelPairSeq;
      const created: DiffModel[] = [];
      for (const side of ["original", "modified"] as const) {
        const sidePath = side === "modified" ? (modifiedPath ?? filePath) : filePath;
        const sideLanguage = side === "modified" ? modifiedLanguage : language;
        try {
          // Guarded at the one place the pair's documents are born: the worker's diff
          // lags the text, so a keystroke that deletes lines leaves the widget's change
          // gutter naming lines the document has given up (`monaco-diff-models.ts`).
          created.push(guardDiffModelLineReads(monaco.editor.createModel(
            side === "original" ? original : modified,
            sideLanguage,
            monaco.Uri.parse(diffModelUri(sidePath, side, pairId)),
          )));
        } catch {
          disposeDiffModels(created);
          return null;
        }
      }
      return created;
    };
    const handOverPair = (created: DiffModel[]) => {
      modelsRef.current = created;
      applyingRef.current = true;
      try {
        editor.setModel({ original: created[0], modified: created[1] });
      } finally {
        applyingRef.current = false;
      }
      // The pair's right document is now the widget's own text, whatever it was
      // before: the recognition above answers to this value and to nothing older.
      selfReportedRef.current = modified;
    };
    // An external change — the agent edited the file, the watcher refetched
    // it, the diff answer moved — hands the widget a fresh pair, never a
    // `setValue` on the live one. `setValue` destroys the models' decorations,
    // and Monaco's unchanged-region state transfer reads those decoration
    // ranges to decide what stays collapsed: with none left it treats the
    // whole file as visible and expands every identical stretch on the next
    // recompute. A fresh pair carries no region state, so
    // `hideUnchangedRegions` collapses from scratch and the update the reader
    // sees is the edit, not a re-paint of the whole file. The retired pair is
    // released on a macrotask, after Monaco has retired the old view model.
    if (current) {
      const [currentOriginal, currentModified] = current;
      if (currentOriginal.getValue() === original && currentModified.getValue() === modified) {
        selfReportedRef.current = modified;
        return;
      }
      const created = createPair();
      if (!created) return;
      handOverPair(created);
      retirePair(current);
      return;
    }
    const created = createPair();
    if (!created) return;
    handOverPair(created);
  }, [original, modified, filePath, modifiedPath, language, modifiedLanguage, ready, editable]);

  // The right column's keystrokes, handed to the viewer as the buffer's words.
  // The listener is on the **editor**, so it follows a model swap: a watcher's
  // refetch hands over a new pair and the next keystroke is reported just the same.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !ready || !editable) return;
    const sub = editor.getModifiedEditor().onDidChangeModelContent(() => {
      if (applyingRef.current) return;
      const value = editor.getModifiedEditor().getValue();
      selfReportedRef.current = value;
      onModifiedChangeRef.current?.(value);
    });
    return () => sub.dispose();
  }, [editable, ready]);

  // The reader's gestures inside the widget, on the side that owns the buffer. The ids are
  // the app's (`PI_DESK_COMMANDS`), so the Keyboard Shortcuts page owns every chord: the save
  // is the id `CodeEditor` registers in the `Edit` tab, and the window's capture-phase
  // `Cmd/S+S` answers first, so the command is the second door to the one write path and never
  // a press that does nothing. The undo and the redo run the document's own stack, and are
  // handed up to the viewer, whose capture-phase gesture is the door that answers the key
  // (`UNDO_COMMAND_ID` for why Monaco's own chord is not).
  useEffect(() => {
    const widget = editorRef.current;
    if (!widget || !ready || !editable) return;
    const modified = widget.getModifiedEditor();
    const writable = modifiedSideEditable(editable);
    // The model is read when the gesture is made, never captured: a refresh swaps the pair
    // under this widget, and an undo asked of a model the swap released is an undo that
    // answers nothing (or throws in a page that has just closed a Diff tab).
    const step = (direction: "undo" | "redo") => {
      (modified.getModel() as UndoableTextModel | null)?.[direction]?.();
    };
    const undo = () => step("undo");
    const redo = () => step("redo");
    const unregister = registerEditorCommands(modified, [
      {
        id: SAVE_FILE_COMMAND_ID,
        label: t("editor.command.save"),
        precondition: "editorTextFocus",
        contextMenuGroupId: "1_modification",
        contextMenuOrder: 5,
        run: () => onModifiedSaveRef.current?.(),
      },
      ...(writable
        ? [
            {
              id: UNDO_COMMAND_ID,
              label: t("editor.command.undo"),
              precondition: "editorTextFocus",
              contextMenuGroupId: "1_undo",
              contextMenuOrder: 1,
              run: undo,
            },
            {
              id: REDO_COMMAND_ID,
              label: t("editor.command.redo"),
              precondition: "editorTextFocus",
              contextMenuGroupId: "1_undo",
              contextMenuOrder: 2,
              run: redo,
            },
          ]
        : []),
    ]);
    // The viewer's window-level gesture is the door that answers the key (see
    // `onUndoRedoHandle`); the registration above is the menu's and the palette's.
    onUndoRedoHandleRef.current?.(writable ? { undo, redo } : null);
    return () => {
      onUndoRedoHandleRef.current?.(null);
      unregister();
    };
  }, [editable, ready, t]);

  // The pane's verdict on this document can move under a live widget: the file's
  // read lands truncated, or the record's read-only switch is flipped. `readOnly` is
  // a live option, so the column changes without throwing the reader's caret away.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !ready) return;
    editor.updateOptions({ readOnly: !modifiedSideEditable(editable) } as never);
  }, [editable, ready]);

  // The layout switch moves the render mode in place — a rebuild would throw
  // away the reader's scroll and expanded regions. `sideBySide` is the reader's
  // setting with the two rules that can take two columns away: the phone, and a
  // measured box narrower than two readable columns.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !ready) return;
    editor.updateOptions({ renderSideBySide: sideBySide } as never);
    // The box changed as well as the setting: ask the widget for the new one.
    editor.layout();
  }, [sideBySide, ready, hostWidth]);

  // The app's theme repaints the diff the same way it repaints the editors.
  useEffect(() => {
    const monaco = monacoRef.current;
    if (!monaco || !ready) return;
    monaco.editor.setTheme(themeId);
  }, [themeId, ready]);

  // The Settings › Editor record, on the widget's own two editors: one font,
  // one line height, one tab size across the panel and the diff of the same
  // file. The diff wraps nothing — a wrapped diff row is two rows wearing one
  // number — so the record's `editor.wordWrap` does not reach it.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !ready) return;
    const file = readEditorSettings();
    const options = diffEditorOptionsOf(editorOptionsOf(file, { languageId: language, fileName: filePath ?? undefined }));
    const sideEditable = modifiedSideEditable(editable);
    for (const [side, sideEditor] of [
      ["original", editor.getOriginalEditor()],
      ["modified", editor.getModifiedEditor()],
    ] as const) {
      // The record's `editor.readOnly` is the app-wide standing order; the pane's
      // editable fact is the local one. The widget recomputes the left column's
      // read-only state from `originalEditable`, and stating both here keeps a
      // record-wide read-only switch from being undone by an editable right column.
      sideEditor.updateOptions({
        ...options,
        wordWrap: "off",
        readOnly: side === "original" ? true : !sideEditable,
      } as never);
    }
    // The record reaches the page's shared editor configuration, and the diff
    // widget reads that configuration too: the layout is re-asserted after the
    // record is applied, so the record's defaults cannot take the split away.
    editor.updateOptions({ renderSideBySide: sideBySide, readOnly: !sideEditable } as never);
  }, [language, filePath, ready, sideBySide, editable]);

  if (failed) {
    return <div className="file-diff-empty">{t("files.diffDenied.unresolvable")}</div>;
  }

  return (
    <div className="file-diff-monaco">
      {!ready ? <div className="file-viewer-loading">{t("i18n.loading")}</div> : null}
      {/* The widget fills its host, and Monaco's automatic layout reads the host's
          measured box — a host whose height comes only from a flex chain the pane
          does not carry measures as nothing (5px measured), and the diff renders
          as an invisible sliver. The host is the one box with an explicit size. */}
      <div ref={hostRef} className="file-diff-monaco-host" style={{ height: "100%" }} />
    </div>
  );
}