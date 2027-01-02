import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./FileViewer.tsx", import.meta.url), "utf8");
const demoSource = await readFile(new URL("../demo/components/FileViewer.tsx", import.meta.url), "utf8");
const demoShell = await readFile(new URL("../demo/components/AppShell.tsx", import.meta.url), "utf8");
const demoMermaid = await readFile(new URL("../demo/components/MermaidBlock.tsx", import.meta.url), "utf8");
const artifactView = await readFile(new URL("./ArtifactView.tsx", import.meta.url), "utf8");
const state = await readFile(new URL("../lib/file-viewer-state.ts", import.meta.url), "utf8");
const menu = await readFile(new URL("./FileViewModeMenu.tsx", import.meta.url), "utf8");
const icons = await readFile(new URL("./FileViewModeIcons.tsx", import.meta.url), "utf8");
const shell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const fuzzy = await readFile(new URL("../lib/file-fuzzy.ts", import.meta.url), "utf8");
const styles = await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8");

test("the file viewer has no Source mode, source renderer, or selected-line mention behavior", () => {
  assert.doesNotMatch(source, /SOURCE_VIEW_ENABLED|isFileDisplayModeEnabled|offeredFileDisplayModes|enabledFileDisplayMode/);
  assert.doesNotMatch(source, /effectiveDisplayMode === ["']source["']|displayMode === ["']source["']/);
  assert.doesNotMatch(source, /SyntaxHighlighter|SourceCodeRenderer|sourceHighlightWindow|file-source-view|file-source-line/);
  assert.doesNotMatch(source, /onMentionLines|SelectedLineRange|getSelectedSourceLineRange|mentionLineRange/);
  assert.doesNotMatch(shell, /onMentionLines|handleFileLineMention|buildFileLineMentionText/);
  assert.doesNotMatch(demoSource, /onMentionLines|SelectedLineRange|getSelectedSourceLineRange/);
  assert.doesNotMatch(demoShell, /onMentionLines|handleFileLineMention|buildFileLineMentionText/);
  assert.doesNotMatch(fuzzy, /buildFileLineMentionText/);
  assert.doesNotMatch(styles, /file-source-view|file-source-line/);
});

test("the file mode model and menu expose only Preview, Diff, and Edit", () => {
  assert.match(state, /FileViewerDisplayMode = "preview" \| "diff" \| "edit"/);
  assert.doesNotMatch(state, /SOURCE_VIEW_ENABLED|enabledFileDisplayMode|isFileDisplayModeEnabled|offeredFileDisplayModes/);
  assert.doesNotMatch(menu, /Source/);
  assert.match(icons, /FileViewModeGlyph = "preview" \| "diff" \| "edit"/);
  assert.match(icons, /mode: FileViewModeGlyph/);
  assert.doesNotMatch(icons, /ArtifactSourceIcon|artifact-source|SOURCE_CHEVRONS|mode === ["\x27]source["\x27]/);
  assert.doesNotMatch(menu, /mode: ["\x27]source["\x27]/);
  assert.doesNotMatch(artifactView, /showSource|sourceVisible|i18n\.source|FileViewModeIcon/);
  assert.match(artifactView, /const showCode = \(held && !previewRequested\) \|\| \(generating && !streaming\) \|\| !previewable/);
  assert.match(artifactView, /const previewButton = showCode && held && previewable/);
  assert.match(artifactView, /setPreviewRequest\(\{ key: versionKey, content: version\.content \}\)/);
});

test("the demo keeps ordinary text files readable without a Source mode", () => {
  assert.match(demoSource, /<CodeBlock code=\{viewerContent\} lang=\{language\} deferHighlight=\{viewerContent\.length >= 32_000\} \/>/);
  assert.match(demoSource, /aria-pressed=\{active\}/);
  assert.match(styles, /\.file-viewer-toolbar \.file-viewer-mode-switch > \.file-viewer-mode-button\[aria-pressed="true"\]/);
  assert.doesNotMatch(demoSource, /SourceCodeRenderer|sourceHighlightWindow|file-source-view/);
  assert.doesNotMatch(demoMermaid, /showPreview|previewButton|Source/);
  assert.match(demoMermaid, /const previewVisible = defaultPreview && !isStreaming/);
});

test("the wrap control belongs to Edit, and unsupported files keep a download surface", () => {
  assert.match(source, /effectiveDisplayMode === "edit" && !isBinary/);
  assert.match(source, /files\.binaryNoPreview/);
  assert.match(source, /getFileApiUrl\(filePath, "download", sourceSessionId\)/);
});
