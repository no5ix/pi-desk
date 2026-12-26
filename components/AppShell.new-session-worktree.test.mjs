import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The new-session page remembers the last checkout per project
// (lib/new-session-worktree-memory.ts). A linked worktree is not a new project,
// so a project gesture arrives with the primary root and the app opens the
// fresh composer on the checkout the reader last worked in — the report was
// "switch to a worktree, switch to another session, come back to the project's
// new session page, and it always lands on the primary checkout". The redirect
// lives at the ENTRIES that name a project (the sidebar row's "+", the
// composer's project chip, the native menu, the shortcut, the folder dialog);
// the shared open handler takes the cwd verbatim. The sidebar resolves the same
// record so it selects and reports the folder the composer opens on — a sidebar
// that reported the primary root after the shell moved the composer started a
// cwd fight, and the project's "+" crashed in a remount cascade (React
// "Maximum update depth exceeded").

const jiti = (await import("jiti")).createJiti(import.meta.url, { tsconfigPaths: true });

const appShell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const appSidebar = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
const menu = await readFile(new URL("./ProjectContextMenu.tsx", import.meta.url), "utf8");

test("every project-named entry resolves the remembered checkout", () => {
  assert.ok(appShell.includes('from "@/lib/new-session-worktree-memory"'), "the shell imports the memory module");
  const resolver = appShell.match(
    /const resolveNewSessionProjectCwd = useCallback\(\(cwd: string, kind: SessionWorkspaceKind\): string => \(\s*kind === "project" \? \(resolveNewSessionWorktree\(cwd\) \?\? cwd\) : cwd\s*\), \[\]\);/,
  );
  assert.ok(resolver, "one resolver over the project-named new-session entries");
  for (const marker of [
    'handleNewSession(`project-${Date.now()}`, resolveNewSessionProjectCwd(projectRoot, "project"), "project");',
    'handleNewSession(`project-${Date.now()}`, resolveNewSessionProjectCwd(cwd, "project"), "project");',
    "resolveNewSessionProjectCwd(cwd, workspaceKind),\n          workspaceKind,",
  ]) {
    assert.ok(appShell.includes(marker), `a project gesture resolves the remembered checkout: ${marker.slice(0, 60)}`);
  }
});

test("the sidebar's + opens AND reports the remembered checkout", () => {
  assert.ok(appSidebar.includes('import { resolveNewSessionWorktree } from "@/lib/new-session-worktree-memory"'),
    "the sidebar resolves the same record the shell opens on");
  const handler = appSidebar.slice(
    appSidebar.indexOf("const handleNewSession = useCallback("),
    appSidebar.indexOf("const sessionTreeProps"),
  );
  assert.ok(handler.length > 0, "the sidebar's new-session handler is findable");
  assert.match(handler, /const cwd = workspaceKind === "project"\s*\? \(resolveNewSessionWorktree\(baseCwd\) \?\? baseCwd\)\s*: baseCwd;/);
  assert.ok(handler.includes("if (cwd !== selectedCwd) setSelectedCwd(cwd);"),
    "the sidebar selects the folder the composer opens on — not the primary root");
  assert.ok(handler.includes("onNewSession?.(tempId, cwd, workspaceKind);"),
    "the shell is asked for the same folder the sidebar selected");
});

test("handleNewSession takes the cwd verbatim — no redirect to arbitrate", () => {
  const handler = appShell.slice(
    appShell.indexOf("const handleNewSession = useCallback("),
    appShell.indexOf("const handleProjectsChange = useCallback("),
  );
  assert.ok(handler.length > 0, "the shell's new-session choke point is findable");
  assert.ok(!handler.includes("resolveNewSessionWorktree") && !handler.includes("resolveNewSessionProjectCwd"),
    "the shared open handler never redirects — an explicit worktree pick flows through unchanged");
  for (const marker of [
    "clearDraft(`new:${cwd}`)",
    "`new:${sessionId}:${cwd}`",
    "parkedNewSessionDraftKey(cwd)",
    "setNewSessionCwd(cwd)",
    "replaceUrl(`?cwd=${encodeURIComponent(cwd)}`)",
  ]) {
    assert.ok(handler.includes(marker), `the new-session page carries the folder through: ${marker}`);
  }
});

test("an explicit worktree pick is never redirected", () => {
  // The composer's worktree picker names a folder — the primary checkout
  // included. The remembered record must not bounce the pick back to the old
  // worktree; the write effect then records the newly chosen folder.
  for (const marker of [
    'handleNewSession(`worktree-${Date.now()}`, path, "project");',
    'handleNewSession(`worktree-${Date.now()}`, fallbackRoot, "project");',
  ]) {
    assert.ok(appShell.includes(marker), `an explicit pick is taken verbatim: ${marker}`);
  }
});

test("the fresh composer's folder is remembered for the project root the header read names", () => {
  assert.match(
    appShell,
    /const root = composerProjectIdentity\.projectRoot;\s*if \(!root\) return;\s*rememberNewSessionWorktree\(root, composerProjectCwd\);/,
    "the write is keyed by the identity read's root, and a non-git folder records nothing",
  );
});

test("every way the app takes a worktree away clears the remembered path", () => {
  const removed = appShell.slice(
    appShell.indexOf("const handleComposerWorktreeRemoved = useCallback("),
    appShell.indexOf("const handleSelectProjectFromComposer = useCallback("),
  );
  assert.ok(removed.includes("forgetNewSessionWorktreePath(path)"), "the composer's removal clears it");
  const removal = menu.slice(
    menu.indexOf("export async function removeProjectWorktree("),
    menu.indexOf("export async function deleteProjectBranch("),
  );
  assert.ok(removal.includes("forgetNewSessionWorktreePath(path)"),
    "the one DELETE /api/worktrees call the whole app removes through clears it");
});

test("the record is browser-local: never synced to pi-desk-conf.json", async () => {
  const { APP_PREF_KEYS, PERSISTED_APP_PREF_KEYS } = await jiti.import("../lib/app-prefs.ts");
  assert.equal(APP_PREF_KEYS.lastWorktreeByProject, "pi-web:last-worktree-by-project");
  assert.equal(PERSISTED_APP_PREF_KEYS.has(APP_PREF_KEYS.lastWorktreeByProject), false,
    "this machine's last checkout is not a preference every device shares");
  const route = await readFile(new URL("../app/api/pi-desk-config/preferences/route.ts", import.meta.url), "utf8");
  assert.doesNotMatch(route, /last-worktree-by-project/, "the server allowlist must agree");
});
