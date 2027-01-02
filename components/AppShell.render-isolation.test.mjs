import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";

// Measured on a phone (iPhone viewport, 3x CPU throttle, dev build): the shell
// commits its news a couple of times a second, and each commit re-rendered the
// whole chat page (transcript + composer + Task Progress band, ~600 ms at 3x)
// and the whole session tree (330-400 ms). A 220 ms card fold landing inside
// one of those commits paints two frames and stops - the jittery Task Progress
// expand/collapse. The shell beats themselves were the sidebar's own reports:
// the same conversations arriving as a fresh array twice a second. Every rule
// below was measured as one of the commits the fold collides with.

const appShell = readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8");
const chatWindow = readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const sidebar = readFileSync(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
const store = readFileSync(new URL("../hooks/useScheduledTasks.ts", import.meta.url), "utf8");

test("the chat page and the session tree are memoized against the shell's beats", () => {
  assert.match(chatWindow, /export const ChatWindow = memo\(ChatWindowBase\);/);
  assert.match(sidebar, /export const SessionSidebar = memo\(SessionSidebarBase\);/);
});

test("a sidebar report with the same conversations is not a shell render", () => {
  // A fresh array identity here re-rendered the shell (and `selectedSession` ->
  // the chat page) on the sidebar's report cadence.
  assert.match(
    appShell,
    /const handleSessionsChange = useCallback\(\(sessions: SessionInfo\[\]\) => \{\n\s*setSessionCatalog\(\(previous\) => \{/,
  );
  assert.match(appShell, /JSON\.stringify\(previous\) === JSON\.stringify\(sessions\)/);
});

test("the scheduled store keeps one state object when a beat changed nothing", () => {
  // Every scheduler frame refetched the list; an identical answer arriving as a
  // fresh object made every subscriber - the chat page included - re-render on
  // the scheduler's own beat.
  assert.match(store, /function sameJson\(a: unknown, b: unknown\): boolean/);
  assert.match(store, /function setIdsEqual\(a: ReadonlySet<string>, b: ReadonlySet<string>\): boolean/);
  assert.match(store, /function deliveriesEqual\(/);
  assert.match(
    store,
    /state\.loaded &&\n\s*state\.error === null &&\n\s*sameJson\(state\.tasks, data\.tasks\) &&\n\s*setIdsEqual\(state\.runningTaskIds, runningTaskIds\) &&\n\s*deliveriesEqual\(state\.runDeliveries, deliverySnapshot\) &&/,
  );
});

test("every ChatWindow and sidebar prop keeps a stable identity between shell renders", () => {
  // memo() only skips the subtree when the props compare equal; a fresh arrow
  // or array per shell render defeats it completely.
  assert.match(appShell, /const NO_PROJECT_OPTIONS: string\[\] = \[\];/);
  // The picker list is the shell’s own memo (2b667a98b ordered it like the sidebar’s menu);
  // the identity rule is the same: neither branch may be a fresh array per render.
  assert.match(appShell, /const composerProjectOptions = useMemo\(/);
  assert.match(appShell, /projectOptions=\{selectedSession \|\| isChatWorkspaceActive \? NO_PROJECT_OPTIONS : composerProjectOptions\}/);
  assert.match(appShell, /const handleComposerProjectSelect = useCallback\(/);
  assert.match(appShell, /const openModelsSettings = useCallback\(/);
  assert.match(appShell, /const consumeInitialPrompt = useCallback\(/);
  assert.match(appShell, /const handleOpenSendLaterRowForSidebar = useCallback\(/);
  // The header row is JSX the shell builds for the sidebar's slot; rebuilt per
  // render it is a new prop on every beat.
  assert.match(
    appShell,
    /const sidebarHeaderControls = useMemo\(\(\) => \([\s\S]*?\), \[openSettingsAtLastSection, handleSidebarToggle, translate\]\);/,
  );
});

test("sidebar toggles remain local state changes", () => {
  const toggle = appShell.match(/const handleSidebarToggle = useCallback\(\(\) => \{[\s\S]*?\n  \}, \[isMobile\]\);/);
  assert.ok(toggle, "sidebar toggle handler is present");
  assert.doesNotMatch(toggle[0], /fetch\(|loadSession\(|loadSessions\(|setSelectedSession\(/);
});
