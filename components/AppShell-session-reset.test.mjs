import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("starting another blank task remounts the composer even in the same cwd", async () => {
  const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
  const start = source.indexOf("const handleNewSession = useCallback");
  const end = source.indexOf("// Global keyboard shortcuts", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const handler = source.slice(start, end);
  assert.match(handler, /clearDraft\(`new:\$\{effectiveCwd\}`\)/);
  assert.match(handler, /setSessionKey\(\(key\) => key \+ 1\)/);
});

test("switching sessions immediately clears parent-owned session UI", async () => {
  const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
  const start = source.indexOf("const handleSelectSession = useCallback");
  const end = source.indexOf("const handleNewSession = useCallback", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const handler = source.slice(start, end);
  assert.match(handler, /setBranchTree\(\[\]\)/);
  assert.match(handler, /setBranchActiveLeafId\(null\)/);
  assert.match(handler, /branchLeafChangeFnRef\.current = null/);
  assert.match(handler, /setSessionStats\(null\)/);
  assert.match(handler, /setContextUsage\(null\)/);
  assert.match(handler, /setActiveTopPanel\(null\)/);
});

test("desktop-only workspace and health behavior is gated before use", async () => {
  const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
  assert.match(source, /desktopMode \? getPrefJson<PersistedWorkspace>/);
  assert.match(source, /useDesktopConnection\(desktopMode\)/);
  assert.match(source, /useDesktopWorkspaceTabs\(\{\s*desktopMode,/);
  const workspaceTabsSource = await readFile(new URL("../hooks/useDesktopWorkspaceTabs.ts", import.meta.url), "utf8");
  assert.match(workspaceTabsSource, /if \(!desktopMode\) return;/, "the cold-start chat memory is the desktop's; the web has no window to restore");
  assert.doesNotMatch(workspaceTabsSource, /setFileTabs|setRightPanelOpen|setEditorLayout/,
    "the panel's tabs are not the conversation's memory: they are the panel's own record");
  const panelWorkspaceSource = await readFile(new URL("../hooks/usePanelWorkspace.ts", import.meta.url), "utf8");
  assert.match(panelWorkspaceSource, /if \(!workspaceHydrated\) return;/, "the panel's record is read once, then kept current");
});
