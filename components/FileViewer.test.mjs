import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React from "react";
import ts from "typescript";
import { SOURCE_HIGHLIGHT_MAX_LINES, sourceHighlightWindow } from "../lib/source-highlight-window.ts";
import { fallbackFileDisplayMode, isFileDisplayModeEnabled, offeredFileDisplayModes, SOURCE_VIEW_ENABLED } from "../lib/file-viewer-state.ts";
import { isEditableExtension } from "../lib/editor/language.ts";

const source = await readFile(new URL("./FileViewer.tsx", import.meta.url), "utf8");
const theme = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");

test("a large source view pays the syntax highlighter for a window, not the file", () => {
  // The limit is measured and lives in one module; restating it here is the
  // second number that moves and opens the cliff again.
  assert.match(source, /from "@\/lib\/source-highlight-window"/);
  assert.doesNotMatch(source, /const SOURCE_HIGHLIGHT_MAX_LINES = /);
  assert.match(source, /const sourceWindow = sourceHighlightWindow\(sourceLines\.length\)/);

  // Both source trees are memoized so unrelated re-renders (panel open/close,
  // selection changes) reuse them instead of rebuilding every line element.
  assert.match(source, /const highlightedSource = useMemo\(/);
  assert.match(source, /const sourceHighlightContent = sourceHighlightCapped\s*\?\s*sourceLines\.slice\(0, sourceWindow\.highlightedLines\)\.join\("\\n"\)/);

  const lightweightStart = source.indexOf("const lightweightSourceLines = useMemo(");
  const lightweightEnd = source.indexOf("[sourceLines, sourceHighlightCapped, sourceWindow.highlightedLines, wrapLines]", lightweightStart);
  assert.notEqual(lightweightStart, -1);
  assert.notEqual(lightweightEnd, -1, "the plain rows' memo must list what it reads");

  const lightweightSource = source.slice(lightweightStart, lightweightEnd);
  assert.match(lightweightSource, /sourceHighlightCapped \? sourceLines\.slice\(sourceWindow\.highlightedLines\)\.map\(\(line, index\) =>/);
  assert.match(lightweightSource, /className="file-source-line"/);
  assert.match(lightweightSource, /className="file-source-line-content"/);
  assert.match(lightweightSource, /style=\{FILE_LINE_NUMBER_STYLE\}/);

  // The window and the tail are both in the JSX, in that order, with the strip
  // that says where colour stops: a pane that stops colouring in silence is read
  // as a broken highlighter.
  const branchStart = source.indexOf(") : sourceHighlightCapped ? (");
  assert.notEqual(branchStart, -1);
  const branch = source.slice(branchStart, source.indexOf("\n      </div>\n", branchStart));
  assert.match(branch, /\{highlightedSource\}/);
  assert.match(branch, /className="file-source-highlight-note"/);
  assert.match(branch, /t\("files\.sourceHighlightStops", \{ lines: SOURCE_HIGHLIGHT_MAX_LINES \}\)/);
  assert.match(branch, /className="file-source-view is-lightweight"/);
  assert.ok(
    branch.indexOf("{highlightedSource}") < branch.indexOf("file-source-highlight-note"),
    "the coloured window is above the strip, the plain rows below it",
  );
});

test("the plain rows are the tail of a capped source view, and nothing else", () => {
  // Execute the source-view calculations without mounting the file-fetching component.
  const file = ts.createSourceFile("FileViewer.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const viewer = file.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "TextFileViewer");
  const calculations = viewer.body.statements.filter((node) =>
    ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) =>
      // The names the windowing calculation reads. The view chain is part of it: which view a
      // file lands in decides whether source rows are drawn at all, so `canEdit`, the offered
      // modes, their fallback and the demote predicate are inputs of this test, not extras.
      ["viewerContent", "sourceLines", "language", "documentLanguage", "isBinary", "isDelimitedTable", "isHtml", "isMarkdown", "hasPreview", "canEdit", "fileViewModes", "displayModes", "fallbackDisplayMode", "preserveRequestedDiff", "diffDemoted", "effectiveDisplayMode", "sourceWindow", "sourceHighlightCapped", "sourceHighlightContent", "lightweightSourceLines"].includes(declaration.name.getText(file)),
    ),
  ).map((node) => node.getText(file)).join("\n");
  const { outputText } = ts.transpileModule(`
    return (data, displayMode, hasDiff = false, isDeletedDiff = false, wrapLines = false) => {
      const FILE_LINE_NUMBER_STYLE = {};
      // A file the editor cannot hold. With the read view switched off (SOURCE_VIEW_ENABLED), the
      // numbered plain rows measured here are drawn for the file that has no other view: the mode
      // answers a view the app shows (the gate never returns the read view), and the body paints
      // the read card — the renderer kept for exactly this file.
      const filePath = "notes.bin";
      // No caller named an opening view: the view under test is the one handed in below, and
      // the diff a tab was opened in is not the diff this file has.
      const initialDisplayMode = undefined;
      const isDelimitedTablePath = (path) => /\\.(csv|tsv)$/i.test(path);
      const languageOverride = null;
      const compareWith = null;
      const untitled = false;
      const isCompareTab = false;
      const diffResolved = true;
      const diffLoading = false;
      const gitDiffDenial = false;
      const compareFailed = false;
      ${calculations}
      return { rows: lightweightSourceLines, content: sourceHighlightContent };
    };
  `, { compilerOptions: { jsx: ts.JsxEmit.React } });
  const render = new Function(
    "React", "useMemo", "sourceHighlightWindow", "SOURCE_HIGHLIGHT_MAX_LINES",
    "isEditableExtension", "offeredFileDisplayModes", "fallbackFileDisplayMode", "isFileDisplayModeEnabled", "SOURCE_VIEW_ENABLED",
    outputText,
  )(React, (calculate) => calculate(), sourceHighlightWindow, SOURCE_HIGHLIGHT_MAX_LINES,
    isEditableExtension, offeredFileDisplayModes, fallbackFileDisplayMode, isFileDisplayModeEnabled, SOURCE_VIEW_ENABLED);
  const lines = (count) => Array.from({ length: count }, () => "line").join("\n");
  const under = { content: lines(SOURCE_HIGHLIGHT_MAX_LINES - 1), language: "text" };
  const over = { content: lines(SOURCE_HIGHLIGHT_MAX_LINES + 200), language: "text" };

  // A file inside the window colours whole, so there is no tail and no strip.
  assert.equal(render(under, "source").rows, null);

  // Diff and preview render their own view; they do not grow source rows.
  assert.equal(render(over, "diff", true).rows, null);
  assert.equal(render(over, "source", true, true).rows, null);
  for (const language of ["html", "markdown"]) {
    assert.equal(render({ ...over, language }, "preview").rows, null);
  }

  // A capped source view keeps the whole file: the window for Prism, the plain
  // rows for the rest, numbered on from the line the colour stopped at.
  const capped = render(over, "source");
  assert.equal(capped.content.split("\n").length, SOURCE_HIGHLIGHT_MAX_LINES, "Prism is handed the window, not the file");
  assert.equal(capped.rows.length, 200, "the tail of a capped file is drawn, not cut off");
  assert.equal(capped.rows[0].props["data-line-number"], SOURCE_HIGHLIGHT_MAX_LINES + 1);
  assert.equal(capped.rows[0].props.children[1].props.children, "line");
  assert.equal(
    render(over, "source", false, false, true).rows[0].props.children[1].props.style.whiteSpace,
    "pre-wrap",
    "the tail wraps when the view wraps",
  );

  // A file inside the window in a mode with no source rows keeps its whole text
  // for the highlighter.
  assert.equal(render(under, "source").content.split("\n").length, SOURCE_HIGHLIGHT_MAX_LINES - 1);
});

test("closed panels defer Markdown parsing while preserving the selected preview mode", () => {
  assert.match(source, /previewEnabled\?: boolean;/);
  assert.match(source, /previewEnabled = true/);
  assert.match(source, /const shouldRenderMarkdownPreview =\s*previewEnabled && effectiveDisplayMode === "preview" && isMarkdown && hasPreview;/);
  assert.match(source, /shouldRenderMarkdownPreview \? normalizeDisplayMath\(previewWords\) : ""/);
  assert.match(source, /shouldRenderMarkdownPreview \? parseFrontmatter\(previewWords\) : null/);
  assert.match(source, /data-preview-deferred="true"/);
  assert.match(source, /const markdownPreviewContent = useMemo\([\s\S]*?if \(!shouldRenderMarkdownPreview\) return null/);
  assert.match(source, /const onOpenFileRef = useRef\(onOpenFile\);[\s\S]*?const stableOnOpenFile = useCallback\([\s\S]*?\[\],\s*\);[\s\S]*?onOpenFile: hasOpenFileHandler \? stableOnOpenFile : undefined/);
  assert.match(source, /const tocHeadings = useMemo\([\s\S]*?previewEnabled && tocOpen \? parseMarkdownHeadings/);
});

test("large Markdown previews defer code highlighting without distorting document geometry", () => {
  assert.match(source, /const deferMarkdownCodeHighlight = previewWords\.length >= 32_000/);
  assert.match(source, /deferCodeHighlight: boolean;/);
  assert.match(source, /deferHighlight=\{deferCodeHighlight\}/);
  assert.match(source, /delete \(rest as \{ node\?: unknown \}\)\.node;/);
  assert.match(source, /nearViewportRoot=\{fileViewerScrollRoot\}/);
  assert.match(source, /const fileViewerScrollRoot = \(element: Element\): Element \| null => element\.closest\("\.file-viewer-content"\);/);
  assert.doesNotMatch(theme, /\.markdown-file-preview--large/);
  assert.doesNotMatch(source, /markdown-file-preview--large/);
});

test("markdown preview links carry PDF page fragments", () => {
  assert.match(source, /parsePdfPageFragment/);
  assert.match(source, /onOpenFile\(linkedFile, parsePdfPageFragment\(href\) \?\? undefined\)/);
});
