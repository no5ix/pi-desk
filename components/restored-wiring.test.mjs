import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

// Features whose code survived an upstream merge while the wiring that made
// them reachable did not. Each check fails if the wiring is dropped again.
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { ModelScopeWarningBanner } = await jiti.import("./ChatInput.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const read = async (file) => (await readFile(new URL(file, import.meta.url), "utf8")).replace(/\r\n/g, "\n");

test("model scope warnings can be dismissed and link to provider setup (#48)", async () => {
  const html = renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(ModelScopeWarningBanner, {
      warnings: [{ code: "unauthenticated-provider", pattern: "acme/*", message: "", unauthenticatedProviders: ["acme"] }],
      onDismiss() {},
      dismissLabel: "Dismiss",
      onOpenModelsConfig() {},
    })));
  assert.match(html, /aria-label="Dismiss"/);
  assert.match(html, /Configure providers/);

  const chatInput = await read("./ChatInput.tsx");
  assert.match(chatInput, /<ModelScopeWarningBanner\s+warnings=\{modelScopeWarnings\}\s+onDismiss=\{onDismissModelScopeWarnings\}\s+dismissLabel=\{t\("chat\.modelScopeDismiss"\)\}\s+onOpenModelsConfig=\{onOpenModelsConfig\}/);
  const hook = await read("../hooks/useAgentSession.ts");
  assert.match(hook, /modelScopeWarnings: visibleModelScopeWarnings,/, "dismissed warnings must be filtered out");
});

test("patch diffs in chat follow the diff display setting", async () => {
  const messageView = await read("./MessageView.tsx");
  const splitPatch = messageView.slice(messageView.indexOf("function SplitPatchView("), messageView.indexOf("function SplitFilesView("));
  // The setting reaches the view through usePatchLayout; only a phone overrides it (F7).
  assert.match(splitPatch, /const mode = usePatchLayout\(\);/);
  assert.match(splitPatch, /<SplitFilesView files=\{files\} mode=\{mode\} \/>/);
  const layout = messageView.slice(messageView.indexOf("function usePatchLayout("), messageView.indexOf("function ApplyPatchDiffView("));
  assert.match(layout, /const \{ mode \} = useDiffViewMode\(\);[\s\S]*?return isMobile \? "unified" : mode;/);
});

test("the file viewer forwards whole-file @mentions to the text viewer", async () => {
  const viewer = await read("./FileViewer.tsx");
  const fileViewer = viewer.slice(viewer.indexOf("export function FileViewer("), viewer.indexOf("function TextFileViewer("));
  assert.match(fileViewer, /<TextFileViewer [^>]*onAtMention=\{onAtMention\}/);
});

test("long user messages scroll inside a height-capped bubble (#419)", async () => {
  const messageView = await read("./MessageView.tsx");
  const bubble = messageView.slice(messageView.indexOf("message-user-bubble"));
  // The cap and the scroll stay; "Expand" lifts both so the whole prompt fits.
  assert.match(
    bubble.slice(0, 620),
    /maxHeight: expanded \|\| promptExpanded \? "none" : USER_BUBBLE_MAX_HEIGHT,\s+overflowY: expanded \|\| promptExpanded \? "visible" : "auto",/,
  );
});

test("a finished run refreshes the panel's file tabs, and not the file tree", async () => {
  const shell = await read("./AppShell.tsx");
  const explorer = shell.slice(shell.indexOf("<FileExplorer\n"));
  // The tree used to ride this channel: every finished run re-listed the folder, which is
  // the automatic reload the reader asked to stop. The tree keeps what it listed and
  // answers its folder, its switches and its own refresh button.
  assert.doesNotMatch(explorer.slice(0, 500), /refreshKey=\{explorerRefreshKey\}/,
    "a finished run does not list the tree again");
  assert.match(shell, /const handleAgentEnd = useCallback\(\((?:end\?: AgentEndInfo)?\) => \{[\s\S]{0,120}setExplorerRefreshKey\(/,
    "the finished-run channel stays");
  assert.match(shell, /gitRefreshKey=\{explorerRefreshKey\}/,
    "and it belongs to the open file's diff");
});

test("the sidebar scrollbar hides again and a failed list load is reported", async () => {
  const sidebar = await read("./SessionSidebar.tsx");
  // Without the ref the hide timer finds no element and `is-scrolling` sticks.
  assert.match(sidebar, /<div\s+ref=\{listScrollRef\}\s+className="sidebar-project-tree"\s+role="tree"\s+aria-label=\{`\$\{t\("sidebar\.chats"\)\} \/ \$\{t\("sidebar\.projects"\)\}`\}\s+onScroll=\{handleListScroll\}\s*>/);
  assert.match(sidebar, /t\("sidebar\.loadFailed"\)/);
  assert.match(sidebar, /onClick=\{\(\) => void loadSessions\(true, true\)\}/);
});
