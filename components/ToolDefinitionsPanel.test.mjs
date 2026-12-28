import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const panelSource = await readFile(new URL("./ToolDefinitionsPanel.tsx", import.meta.url), "utf8");
const systemSource = await readFile(new URL("./SystemPromptPanel.tsx", import.meta.url), "utf8");
const appShellSource = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");

test("keeps System and Tools in separate adjacent toolbar actions", () => {
  // The fork reaches both from the More menu; the actions stay separate entries.
  assert.match(appShellSource, /handleSystemInfoToggle\("system"\)[\s\S]*?handleSystemInfoToggle\("tools"\)/);
  assert.match(appShellSource, /activeTopPanel === "system"[\s\S]*?<SystemPromptPanel/);
  assert.match(appShellSource, /activeTopPanel === "tools"[\s\S]*?<ToolDefinitionsPanel/);
  assert.doesNotMatch(systemSource, /ToolEntry|tools/);
  assert.doesNotMatch(systemSource, /system-prompt-heading/);
  assert.doesNotMatch(panelSource, /tool-definitions-heading/);
});

test("lists every tool the session can reach, not only the declared set", () => {
  // The old filter (active && !declarationHidden) left a chat that declares only
  // codemode showing one row while the session reached 16 tools.
  assert.match(panelSource, /const listedTools = tools \?\? null;/);
  assert.doesNotMatch(panelSource, /tool\.active && !tool\.declarationHidden/);
  assert.match(panelSource, /setSelectedToolName\(tool\.name\)/);
  assert.match(panelSource, /listedTools\?\.some\(\(tool\) => tool\.name === current\)/);
  assert.match(panelSource, /className="tool-definitions-sidebar"/);
  assert.match(panelSource, /className="tool-definition-detail"/);
  assert.match(panelSource, /grid-template-columns: clamp\(112px, 26%, 220px\) minmax\(0, 1fr\)/);
  // The two non-declared states the list now carries: the row's quieter ink and the
  // detail's sentence naming the state.
  assert.match(panelSource, /tool\.active \? "" : " is-inactive"/);
  assert.match(panelSource, /translate\("tools\.stateScriptOnly"\)/);
  assert.match(panelSource, /translate\("tools\.stateInactive"\)/);
});

test("the detail pane sits still when the selection changes", () => {
  // Measured before the fix: picking a shorter definition grew the head row by
  // 55-159px (the content-sized body row handed its leftover to the head) and slid
  // both panes down; the pane also kept the previous tool's scroll depth.
  assert.match(panelSource, /grid-template-rows: auto minmax\(0, 1fr\)/);
  assert.match(panelSource, /const detailScrollRef = useRef<HTMLDivElement \| null>\(null\);/);
  assert.match(panelSource, /useLayoutEffect\(\(\) => \{\s*detailScrollRef\.current\?\.scrollTo\(0, 0\);\s*\}, \[selectedToolName\]\);/);
  assert.match(panelSource, /<div className="tool-definition-scroll" ref=\{detailScrollRef\}>/);
});

test("both prompt cards carry an icon-only copy button", () => {
  // The head's right edge, the shared glyph pair, no word painted.
  assert.match(systemSource, /className="system-prompt-copy markdown-code-action"/);
  assert.match(systemSource, /\{copied \? <CheckIcon \/> : <CopyIcon \/>\}/);
  assert.match(systemSource, /navigator\.clipboard\.writeText\(prompt\)/);
  assert.match(systemSource, /title=\{copied \? translate\("i18n\.copied"\) : translate\("i18n\.copy"\)\}/);
  assert.doesNotMatch(systemSource, /className="system-prompt-copy[^"]*"[^}]*>\s*(Copy|复制)/);
});

test("shows schema fields and metadata in the detail form", () => {
  assert.match(panelSource, /parameters\.properties/);
  assert.match(panelSource, /parameters\.required/);
  assert.match(panelSource, /field\.allowedValues/);
  assert.match(panelSource, /field\.defaultValue/);
  assert.match(panelSource, /selectedTool\.promptGuidelines/);
});

test("preserves the two-column layout on narrow screens", () => {
  assert.match(
    panelSource,
    /@media \(max-width: 640px\)[\s\S]*?\.tool-definitions-panel \{[\s\S]*?grid-template-columns: 112px minmax\(0, 1fr\)/,
  );
  assert.doesNotMatch(panelSource, /@media \(max-width: 640px\)[\s\S]*?\.tool-definitions-panel \{[\s\S]*?display: block/);
});
