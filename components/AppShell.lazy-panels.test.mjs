import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Desk convention (upstream #2069, adapted): every default-closed heavy surface is
// code-split out of the initial `/` route. Panels that mount on a click use
// `next/dynamic` with `ssr: false` and `.then((m) => m.Name)`; the terminal panel
// uses the hand-rolled `LazyTerminalPanel` (its shell must never be created before
// a tab opens), so it is asserted by its own import shape instead.
const LAZY_PANELS = [
  { name: "FileViewer", module: "./FileViewer" },
  { name: "SettingsPanel", module: "./SettingsPanel" },
  { name: "ProjectTrustDialog", module: "./ProjectTrustDialog" },
  { name: "SystemPromptPanel", module: "./SystemPromptPanel" },
  { name: "ToolDefinitionsPanel", module: "./ToolDefinitionsPanel" },
  { name: "GitPanel", module: "./GitPanel" },
  { name: "FileExplorer", module: "./FileExplorer" },
  { name: "WorkspaceSearchPanel", module: "./WorkspaceSearchPanel" },
  { name: "TasksView", module: "./tasks/TasksView" },
  { name: "ScheduledView", module: "./scheduled/ScheduledView" },
  { name: "ResourceDashboard", module: "./resources/ResourceDashboard" },
];

test("AppShell dynamically loads default-closed heavy panels without static value imports", async () => {
  const shellSource = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");

  assert.match(shellSource, /import dynamic from "next\/dynamic";/);

  for (const { name, module } of LAZY_PANELS) {
    const dynamicDecl = new RegExp(
      `const ${name} = dynamic\\(\\(\\) => import\\("${module}"\\)\\.then\\(\\(m\\) => m\\.${name}\\), \\{ ssr: false \\}\\);`,
    );
    assert.match(shellSource, dynamicDecl, `${name} should be loaded via next/dynamic with ssr: false`);

    const staticValueImport = new RegExp(
      `^import\\s+(?!type\\b)[^;]*?from\\s+["']${module}["'];`,
      "m",
    );
    assert.doesNotMatch(
      shellSource,
      staticValueImport,
      `${name} must not have a static value import in AppShell.tsx`,
    );
  }
});

test("the terminal panel loads through LazyTerminalPanel, never statically", async () => {
  const shellSource = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");

  // The desk convention: the hand-rolled loader preloads renderer code on interaction
  // and renders the cached component synchronously (no next/dynamic suspend throttle).
  assert.match(
    shellSource,
    /import \{ LazyTerminalPanel as TerminalPanel, preloadTerminalPanel \} from "\.\/LazyTerminalPanel";/,
  );
  const staticValueImport = /^import\s+(?!type\b)[^;]*?from\s+["']\.\/TerminalPanel["'];/m;
  assert.doesNotMatch(shellSource, staticValueImport, "TerminalPanel must not have a static value import in AppShell.tsx");
});