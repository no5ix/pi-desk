import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");

test("chat workspace classification comes from the server, never a derived path", async () => {
  assert.match(source, /fetch\("\/api\/chat-workspace", \{ cache: "no-store", signal: controller\.signal \}\)/);
  assert.match(source, /return selectedSession\.workspaceKind\s*\?\?\s*\(chatWorkspaceCwd && selectedSession\.cwd === chatWorkspaceCwd \? "chat" : "project"\)/);
  assert.match(source, /if \(cwd && chatWorkspaceCwd && cwd === chatWorkspaceCwd\) return "chat"/);
  assert.match(source, /if \(data\.workspaceKind === "chat"\) \{\s*setChatWorkspaceCwd\(data\.cwd\);/);
  assert.match(source, /onChatWorkspaceCwdChange=\{setChatWorkspaceCwd\}/);
});

test("project-only chrome never receives the hidden chat cwd", () => {
  assert.match(source, /const visibleProjectCwd = isChatWorkspaceActive \? null : activeCwd/);
  assert.match(source, /const projectTrustCwd = isChatWorkspaceActive\s*\? null\s*:\s*selectedSession\?\.cwd \?\? effectiveNewSessionCwd;/);
  assert.match(source, /cwd: isChatWorkspaceActive \? null : selectedSession\?\.cwd \?\? newSessionCwd \?\? activeCwd/);
  assert.match(source, /defaultCwd=\{isChatWorkspaceActive \? null : selectedSession\?\.cwd \?\? newSessionCwd \?\? activeCwd\}/);
  assert.match(source, /const windowTitle = isChatWorkspaceActive\s*\?\s*`\$\{topBarTitle\} - \$\{PRODUCT_NAME\}`/);
  assert.match(source, /\{renderMainFileToggle\(\)\}/, "the panel's way in is the topbar's control on every width and every page; no workspace kind or open page removes it");
  assert.doesNotMatch(source, /showFilePanelToggle/, "no condition hides the panel's toggle");
  // A chat is titled by its first message; the title guard must compare what document.title reads back.
  assert.match(source, /useEffect\(\(\) => keepDocumentTitle\(document, windowTitle\), \[windowTitle\]\)/);
  assert.doesNotMatch(source, /document\.title !== windowTitle/);
  assert.match(source, /<ChatWindow[\s\S]*?workspaceKind=\{activeWorkspaceKind\}/);
});

test("an unresolved initial cwd cannot leak the hidden chat path in an error", () => {
  assert.match(
    source,
    /const showInitialRequestedCwd = Boolean\(\s*chatWorkspaceCwd\s*&& initialNavigation\.requestedCwd\s*&& initialNavigation\.requestedCwd !== chatWorkspaceCwd,/,
  );
  assert.match(source, /\{showInitialRequestedCwd && \(/);
});

test("a chat is a conversation, and the right panel is not part of one", () => {
  // Nothing about a chat closes the panel or empties it: the panel's record is its own
  // (`lib/panel-workspace.ts`), so switching into a chat leaves the tabs, the file list,
  // the shells, the split and the panel's folder exactly as the panel left them.
  assert.doesNotMatch(source, /const resetPanel = \(\) =>/, "the chat-entry panel reset is gone");
  assert.doesNotMatch(
    source,
    /setRightPanelOpen\(false\);\s*setRightPanelExpanded\(false\);\s*setFileTreeOpen\(false\);/,
    "no path closes the panel and empties the file list in one breath",
  );
  // The `+` menu's rows are the panel's rows, so they follow the panel's folder: a chat
  // is not a reason to drop the shell row, the file row, or the folder row.
  assert.match(source, /const cwd = panelCwd;\s*const items: AppPopoverMenuItem\[\] = \[\];\s*if \(cwd\) \{[\s\S]*?id: "terminal",/);
  assert.match(source, /id: "open-file",[\s\S]*?id: "open-folder",/);
  // A shell belongs to the panel, so it opens in the panel's folder (or the folder a
  // sidebar row named) and the conversation's workspace kind is not a veto over it. The
  // chat's shell policy is the server's (`lib/chat-workspace-policy.ts`).
  assert.match(source, /const handleOpenTerminal = useCallback\(\(cwd: string, options\?: \{ newTab\?: boolean \}\) => \{[\s\S]{0,400}?if \(!cwd\) return;/);
  // What the chat does own stays: it opens only files inside its own folder, and its
  // artifacts are its own.
  // The chat's own folder is its policy; the panel's folder is the panel's, and a
  // file the panel is showing is always openable in the panel.
  assert.match(source, /const handleOpenFile = useCallback\([\s\S]*?if \(\s*isChatWorkspaceActive\s*&& !\(chatFolderCwd && isPathInside\(filePath, chatFolderCwd\)\)\s*&& !\(panelCwd && isPathInside\(filePath, panelCwd\)\)\s*\) return;/);
  assert.match(source, /setArtifactOpener\(\(request\) => \{\s*if \(isChatWorkspaceActive\) return;/);
});

test("chat composer and project picker cannot switch back into a project", () => {
  assert.match(source, /const handleProjectChangeFromComposer = useCallback\(\(projectRoot: string\) => \{\s*if \(selectedSession \|\| isChatWorkspaceActive\) return;/);
  assert.match(source, /const handleSelectProjectFromComposer = useCallback\(async \(\) => \{\s*if \(!desktopMode \|\| isChatWorkspaceActive\) return;/);
  assert.match(source, /onSelectProject=\{desktopMode && !isChatWorkspaceActive/);
  assert.match(source, /projectOptions=\{selectedSession \|\| isChatWorkspaceActive \? NO_PROJECT_OPTIONS : composerProjectOptions\}/);
  assert.match(source, /const composerProjectOptions = useMemo\(\s*\(\) => orderProjectMenuRoots\(\{/,
    "a fresh composer's list is every project the shell knows: added folders included, a folder with no session yet is a switch target, and the rows follow the sidebar's order");
  assert.match(source, /onProjectChange=\{selectedSession \|\| isChatWorkspaceActive \? undefined : handleProjectChangeFromComposer\}/);
});

test("the right panel shows the folder the panel owns, and a chat seeds it once", () => {
  assert.match(source, /const chatFolderCwd = isChatWorkspaceActive && selectedSession\?\.chatFolder \? selectedSession\.cwd : null;/);
  assert.match(source, /const \[panelCwd, setPanelCwd\] = useState<string \| null>\(null\);/, "the panel owns its folder — no conversation, no session pick moves it");
  assert.match(source, /\{panelFolder && \(/, "the panel's explorer column is the panel's folder, and stays mounted");
  assert.match(source, /cwd=\{panelFolder\}\s*active=\{rightPanelOpen && fileTreeShown\}\s*onOpenFile=\{handleOpenFile\}/,
    "the panel's tree is told when it is on screen, so a hidden tree lists nothing");
  // The conversation seeds the folder once, when the panel has none; after that only
  // the panel's own `Open Project/Folder` (and the tab it was opened for) changes it.
  assert.match(source, /if \(panelCwd !== null\) \{\s*panelCwdSeededRef\.current = true;\s*return;\s*\}/, "a panel that has a folder is never re-seeded");
  assert.match(source, /panelCwdSeededRef\.current \|\| !panelWorkspaceRestored \|\| !conversationCwd\) return;/, "the seed is once, only after the record is read, and only into a panel that has no folder");
  // The composer's @ completion is off in chats, so the panel offers no @mention either.
  assert.match(source, /onAtMention=\{isChatWorkspaceActive \? undefined : handleAtMention\}/);
  assert.match(source, /onOpenFile=\{handleOpenLinkedFile\}/);
});
