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
import { useEffectiveDiffViewMode } from "@/hooks/useDiffViewMode";
import { editorOptionsOf, readEditorSettings } from "@/lib/editor/settings/apply";
import { registerDiffEditor } from "@/lib/editor/diff-editor-registry";
import { installCancellationGate } from "@/lib/cancellation-gate";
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

type MonacoModule = typeof import("monaco-editor/esm/vs/editor/editor.api");
type MonacoDiffEditor = import("monaco-editor/esm/vs/editor/editor.api").editor.IStandaloneDiffEditor;
type MonacoTextModel = import("monaco-editor/esm/vs/editor/editor.api").editor.ITextModel;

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

/** Load Monaco for the diff editor: the core, the contributions, the file's tokenizer. */
function loadMonacoForDiff(language: string): Promise<MonacoModule> {
  if (monacoPromise) {
    return monacoPromise.then((monaco) => loadLanguageTokenizer(language).then(() => monaco));
  }
  const request: Promise<MonacoModule> = (async () => {
    ensureMonacoWorkerEnvironment();
    const monaco = await import("monaco-editor/esm/vs/editor/editor.api");
    // `editor.all` carries the diff editor's own contribution, so the widget is
    // registered with the same import the Edit panel already pays for.
    await Promise.all([
      import("monaco-editor/esm/vs/editor/editor.all"),
      loadLanguageTokenizer(language),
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

function modelUri(filePath: string | null, side: "original" | "modified"): string {
  const base = filePath && filePath.length > 0 ? filePath.split("/").pop() || filePath : side;
  return side === "original"
    ? `diff-original://${encodeURIComponent(base)}`
    : `file://${encodeURIComponent(base)}`;
}

export interface MonacoDiffViewProps {
  /** The file as it was: the index's blob, the commit's parent, or the compare pair's first side. */
  original: string;
  /** The file as it is now (or the compare pair's second side). */
  modified: string;
  /** The file's path — the tokenizer's language and the models' names come from it. */
  filePath: string | null;
}

export function MonacoDiffView({ original, modified, filePath }: MonacoDiffViewProps) {
  const { t } = useI18n();
  const { theme: appTheme } = useTheme();
  const themeId = editorThemeIdFor(appTheme);
  const layout = useEffectiveDiffViewMode();
  const sideBySide = layout === "split";
  const language = languageForPath(filePath ?? "");

  const hostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<MonacoDiffEditor | null>(null);
  // The Resource dashboard's count of live diff widgets. A release callback, not a ref to the
  // widget: the registry that holds an editor is a registry that keeps it and its two models alive.
  const releaseDiffEditorRef = useRef<(() => void) | null>(null);
  const monacoRef = useRef<MonacoModule | null>(null);
  const modelsRef = useRef<{ original: MonacoTextModel; modified: MonacoTextModel } | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);

  // The widget, created once per file: the language is baked into the models'
  // URIs at creation, and a file switch is a new diff, not a new option on the
  // old one. The content arrives through the model effect below, so a refresh
  // of the same file swaps the models and keeps the widget — the reader's
  // scroll, expanded regions and split ratio survive a watcher's refetch.
  useEffect(() => {
    let cancelled = false;
    setReady(false);
    setFailed(false);
    loadMonacoForDiff(language).then((monaco) => {
      if (cancelled || !hostRef.current) return;
      monacoRef.current = monaco;
      const editor = monaco.editor.createDiffEditor(hostRef.current, {
        originalEditable: false,
        readOnly: true,
        renderSideBySide: sideBySide,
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
      modelsRef.current = null;
    };
    // `sideBySide` and `themeId` arrive through updateOptions / setTheme below;
    // neither is a reason to rebuild the widget.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath, language]);

  // The two sides. Every swap owns the models it hands over and disposes the
  // pair it replaces — a model left in Monaco's registry is a document the
  // page can never release.
  useEffect(() => {
    const monaco = monacoRef.current;
    const editor = editorRef.current;
    if (!monaco || !editor || !ready) return;
    const previous = modelsRef.current;
    const originalModel = monaco.editor.createModel(original, language, monaco.Uri.parse(modelUri(filePath, "original")));
    const modifiedModel = monaco.editor.createModel(modified, language, monaco.Uri.parse(modelUri(filePath, "modified")));
    modelsRef.current = { original: originalModel, modified: modifiedModel };
    editor.setModel({ original: originalModel, modified: modifiedModel });
    if (previous) {
      // The widget may have taken ownership of the pair it replaced; a second
      // dispose of an already-disposed model is a no-op in Monaco, but a
      // disposed model must never throw out of this effect.
      try {
        previous.original.dispose();
        previous.modified.dispose();
      } catch {
        // Already gone with the widget's swap. Nothing to release.
      }
    }
  }, [original, modified, filePath, language, ready]);

  // The layout switch moves the render mode in place — a rebuild would throw
  // away the reader's scroll and expanded regions.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !ready) return;
    editor.updateOptions({ renderSideBySide: sideBySide } as never);
  }, [sideBySide, ready]);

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
  }, [language, filePath, ready]);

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