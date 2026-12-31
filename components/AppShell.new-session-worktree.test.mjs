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
const composerChip = await readFile(new URL("./ComposerProjectChip.tsx", import.meta.url), "utf8");

test("every project-named entry resolves the remembered checkout", () => {
  assert.ok(appShell.includes('from "@/lib/new-session-worktree-memory"'), "the shell imports the memory module");
  const resolver = appShell.match(
    /const resolveNewSessionProjectCwd = useCallback\(\(cwd: string, kind: SessionWorkspaceKind\): string => \(\s*kind === "project" \? \(resolveRememberedCheckout\(cwd, attributeProjectFromCatalog\) \?\? cwd\) : cwd\s*\), \[attributeProjectFromCatalog\]\);/,
  );
  assert.ok(resolver, "one resolver over the project-named new-session entries");
  for (const marker of [
    "const target = resolveProjectRowTarget({",
    'handleNewSession(`project-${Date.now()}`, target, "project");',
    'handleNewSession(`project-${Date.now()}`, resolveNewSessionProjectCwd(cwd, "project"), "project");',
    "resolveNewSessionProjectCwd(cwd, workspaceKind),\n          workspaceKind,",
  ]) {
    assert.ok(appShell.includes(marker), `a project gesture resolves the remembered checkout: ${marker.slice(0, 60)}`);
  }
});

test("the sidebar's + opens AND reports the remembered checkout", () => {
  assert.ok(appSidebar.includes('import { resolveRememberedCheckout } from "@/lib/new-session-worktree-memory"'),
    "the sidebar resolves the same record the shell opens on");
  const handler = appSidebar.slice(
    appSidebar.indexOf("const handleNewSession = useCallback("),
    appSidebar.indexOf("const sessionTreeProps"),
  );
  assert.ok(handler.length > 0, "the sidebar's new-session handler is findable");
  assert.match(handler, /const cwd = workspaceKind === "project"\s*\? \(resolveRememberedCheckout\(baseCwd, attributeProjectFromSessions\) \?\? baseCwd\)\s*: baseCwd;/);
  assert.match(handler, /const attributeProjectFromSessions = \(folder: string\): string \| null => \{[\s\S]*?const session = allSessions\.find\(\(s\) => s\.cwd === folder\);\s*if \(session\) return session\.projectRoot \?\? session\.cwd;[\s\S]*?worktreeState\?\.isTopLevel && worktreeState\.worktrees\.some\(\(w\) => w\.path === folder\)\)\s*\{\s*return worktreeState\.projectRoot;\s*\}\s*return null;/,
    "a remembered checkout that names a KNOWN folder of ANOTHER project — the project's own primary root included, the shape behind the report pi-desk's + opens sadoyo — is a contaminated entry and opens the clicked project's primary checkout; a folder the catalog does not know is a real checkout, not evidence");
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
    /const root = composerProjectIdentity\.projectRoot;[\s\S]*?if \(!root \|\| composerProjectIdentity\.cwd !== composerProjectCwd\) return;\s*rememberNewSessionWorktree\(root, composerProjectCwd\);/,
    "the write is keyed by the identity read's root AND the folder that read describes — a read one project behind the composer records nothing (the sadoyo leak)",
  );
});

test("starting a session consumes the project's remembered checkout", () => {
  const handler = appShell.slice(
    appShell.indexOf("const handleSessionCreated = useCallback("),
    appShell.indexOf("const deliverSessionNotification = useCallback("),
  );
  assert.ok(handler.length > 0, "the session-created seam is findable");
  assert.match(handler, /forgetNewSessionWorktreeForProject\(session\.projectRoot \?\? session\.cwd\);/,
    "a started session was a checkout to work in, not a parked fresh-composer choice: the next + lands on the primary checkout");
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

test("the composer's project picker answers the current row from a worktree", () => {
  // The picker lists roots; the fresh composer stands on a checkout. The old
  // handler resolved every click to the remembered checkout and gated the
  // current row away, so the row naming the reader's own project — while the
  // composer sat on that project's worktree — closed the menu on the spot:
  // "I tried to click the project picker to switch project, but nothing
  // happened". The shell now asks resolveProjectRowTarget, which keeps the
  // remembered-checkout rule for every other row and answers the current
  // project's row with its primary checkout; the chip forwards that click too.
  const handler = appShell.slice(
    appShell.indexOf("const handleProjectChangeFromComposer = useCallback("),
    appShell.indexOf("// The fresh composer's folder is the project's remembered checkout"),
  );
  assert.ok(handler.length > 0, "the composer's project handler is findable");
  assert.match(handler, /const target = resolveProjectRowTarget\(\{\s*projectRoot,\s*composerCwd: newSessionCwd \?\? activeCwd \?\? null,\s*composerProjectRoot: composerProjectIdentity\.projectRoot,\s*attributeProject: attributeProjectFromCatalog,\s*\}\);/);
  assert.match(handler, /if \(!target\) return;/, "no-news clicks open no new session");
  assert.match(handler, /handleNewSession\(`project-\$\{Date\.now\(\)\}`, target, "project"\);/);
  assert.ok(!handler.includes("resolveNewSessionProjectCwd"),
    "the raw remembered-checkout resolver is not the row's rule: it re-opens the worktree the reader is standing on");

  assert.match(composerChip, /onOpenChange\(false\);\s*onProjectChange\(projectRoot\);/,
    "the row click reaches the shell even when the row wears the current mark");
  assert.ok(!composerChip.includes("if (!isCurrent) onProjectChange"),
    "the chip does not swallow the current row's click");
  const nativeSelect = composerChip.slice(
    composerChip.indexOf("void showNativeMenu("),
    composerChip.indexOf("menuPointBelow(event.currentTarget)"),
  );
  assert.ok(nativeSelect.length > 0 && !nativeSelect.includes("projectRoot !== projectPath"),
    "the native popup's rows reach the shell too (the flag is off today; the gate must not come back)");
});
