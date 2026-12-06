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
import { editorOptionsOf, readEditorSettings } from "@/lib/editor/settings/apply";
import { registerDiffEditor } from "@/lib/editor/diff-editor-registry";
import { installCancellationGate } from "@/lib/cancellation-gate";
import { diffModelUri, disposeDiffModels, type DiffModel } from "./monaco-diff-models";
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
 * Load Monaco for the diff editor: the core, the contributions, the tokenizers.
 *
 * A **pair** of languages, because a comparison is two files: `config.json`
 * compared with `defaults.json` is one language, and `a.ts` compared with
 * `notes.md` — the "Select for Compare" gesture across two kinds of file — is two
 * documents, and a right side tokenized as the left's language paints the reader's
 * second file in the first file's colors.
 */
function loadMonacoForDiff(languages: readonly string[]): Promise<MonacoModule> {
  const unique = [...new Set(languages.filter(Boolean))];
  if (monacoPromise) {
    return monacoPromise.then((monaco) => Promise.all(unique.map(loadLanguageTokenizer)).then(() => monaco));
  }
  const request: Promise<MonacoModule> = (async () => {
    ensureMonacoWorkerEnvironment();
    const monaco = await import("monaco-editor/esm/vs/editor/editor.api");
    // `editor.all` carries the diff editor's own contribution, so the widget is
    // registered with the same import the Edit panel already pays for.
    await Promise.all([
      import("monaco-editor/esm/vs/editor/editor.all"),
      ...unique.map(loadLanguageTokenizer),
    ]);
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
  // A failed load is not the page's permanent answer: the next ask tries again,
  // the same rule the Edit panel's loader signs up to.
  request.catch(() => {
    if (monacoPromise === request) monacoPromise = null;
  });
  monacoPromise = request;
  return request;
}

/**
 * The keys that reach a Monaco **model**, not one editor: in the standalone build
 * an editor's options are fed into the page's shared model configuration, so a
 * read-only diff writing its own indentation would move the numbers every other
 * editor's document is measured with — the fight the Edit panel's registration
 * re-asserts against (`lib/editor/settings/apply.ts`). A diff is never typed
 * into, so it carries the typography and drops the indentation.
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
}

export function MonacoDiffView({ original, modified, filePath, modifiedPath }: MonacoDiffViewProps) {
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
      const editor = monaco.editor.createDiffEditor(hostRef.current, {
        originalEditable: false,
        readOnly: true,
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
      modelsRef.current = null;
    };
    // `sideBySide` and `themeId` arrive through updateOptions / setTheme below;
    // neither is a reason to rebuild the widget.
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
    const previous = modelsRef.current ?? [];
    const pairId = ++modelPairSeq;
    const created: DiffModel[] = [];
    for (const side of ["original", "modified"] as const) {
      const sidePath = side === "modified" ? (modifiedPath ?? filePath) : filePath;
      const sideLanguage = side === "modified" ? modifiedLanguage : language;
      try {
        created.push(monaco.editor.createModel(
          side === "original" ? original : modified,
          sideLanguage,
          monaco.Uri.parse(diffModelUri(sidePath, side, pairId)),
        ));
      } catch {
        // A pair is created as a unit. A side that got registered is released and
        // the widget stays on the pair it already had, so a failure never leaves
        // one document of a half-built pair in the registry and never tears the
        // pane down around a live widget. With a fresh pair id per swap this is
        // unreachable in practice: the URI is never one the registry holds.
        disposeDiffModels(created);
        return;
      }
    }
    modelsRef.current = created;
    editor.setModel({ original: created[0], modified: created[1] });
    disposeDiffModels(previous);
  }, [original, modified, filePath, modifiedPath, language, modifiedLanguage, ready]);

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
    for (const side of [editor.getOriginalEditor(), editor.getModifiedEditor()]) {
      side.updateOptions({ ...options, wordWrap: "off" } as never);
    }
    // The record reaches the page's shared editor configuration, and the diff
    // widget reads that configuration too: the layout is re-asserted after the
    // record is applied, so the record's defaults cannot take the split away.
    editor.updateOptions({ renderSideBySide: sideBySide } as never);
  }, [language, filePath, ready, sideBySide]);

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