import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The new-session page remembers the last checkout per project
// (lib/new-session-worktree-memory.ts). A linked worktree is not a new project,
// so the project's "+" arrives with the primary root and the shell has to
// redirect it to the worktree the reader last worked in — the report was "switch
// to a worktree, switch to another session, come back to the project's new
// session page, and it always lands on the primary checkout". These pins keep
// the redirect on the one choke point every entry goes through, keep the write
// keyed by the project root, and keep the record browser-local.

const jiti = (await import("jiti")).createJiti(import.meta.url, { tsconfigPaths: true });

const appShell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const menu = await readFile(new URL("./ProjectContextMenu.tsx", import.meta.url), "utf8");

test("handleNewSession redirects a project-root open to the remembered checkout", () => {
  const handler = appShell.slice(
    appShell.indexOf("const handleNewSession = useCallback("),
    appShell.indexOf("const handleProjectsChange = useCallback("),
  );
  assert.ok(handler.length > 0, "the shell's new-session choke point is findable");
  assert.match(handler, /resolveNewSessionWorktree\(cwd\)/, "the root is answered by the remembered checkout");
  assert.match(handler, /resolvedWorkspaceKind === "project"/, "only project opens redirect (a chat never does)");
  // The redirect is the page's cwd everywhere: draft keys, the composer, the URL.
  for (const marker of [
    "clearDraft(`new:${effectiveCwd}`)",
    "`new:${sessionId}:${effectiveCwd}`",
    "parkedNewSessionDraftKey(effectiveCwd)",
    "setNewSessionCwd(effectiveCwd)",
    "replaceUrl(`?cwd=${encodeURIComponent(effectiveCwd)}`)",
  ]) {
    assert.ok(handler.includes(marker), `the new-session page carries the redirect through: ${marker}`);
  }
  assert.ok(!handler.includes("setNewSessionCwd(cwd)"), "the raw root never reaches the composer");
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
