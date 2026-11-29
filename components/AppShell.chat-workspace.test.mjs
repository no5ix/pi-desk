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
  assert.match(source, /const showFilePanelToggle = \(!isChatWorkspaceActive \|\| Boolean\(chatFolderCwd\)\) &&/);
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

test("opening a chat closes and guards every project workbench entry point", () => {
  assert.match(
    source,
    /if \(!isChatWorkspaceActive\) return;\s*const resetPanel = \(\) => \{\s*setRightPanelOpen\(false\);\s*setRightPanelExpanded\(false\);\s*setFileTreeOpen\(false\);\s*setFileTabs\(\[\]\);\s*setEditorLayout\(createEditorLayout\(\)\);\s*setActiveFileTabId\(null\);\s*\};\s*resetPanel\(\);\s*[\s\S]*?return resetPanel;\s*\}, \[isChatWorkspaceActive, selectedChatSessionId\]\);/,
  );
  // A chat is one column of chat, not a project workbench: the split is part of what
  // resets, so a project's two columns cannot be waiting on the other side of the switch.
  // A chat only opens files inside its own folder; legacy chats (no folder) open none.
  assert.match(source, /const handleOpenFile = useCallback\([\s\S]*?if \(isChatWorkspaceActive && !\(chatFolderCwd && isPathInside\(filePath, chatFolderCwd\)\)\) return;/);
  // A chat has no shell. The tab strip's `+` asks for a new tab, so the callback carries
  // its options; the chat's guard is the first line either way.
  assert.match(source, /const handleOpenTerminal = useCallback\(\(cwd: string, options\?: \{ newTab\?: boolean \}\) => \{\s*if \(isChatWorkspaceActive\) return;/);
  assert.match(source, /setArtifactOpener\(\(request\) => \{\s*if \(isChatWorkspaceActive\) return;/);
  // The tab strip's `+` is a menu now (a terminal, a file, a folder, a temp
  // file), and a chat is excluded from the three rows it cannot honour: no shell
  // (the terminal row), and it never switches into a project (the folder row),
  // while `handleOpenFile` refuses any path outside the chat's own folder (the
  // file row). What is left is the temp file, which belongs to the panel and to
  // no folder at all.
  assert.match(source, /const isChat = isChatWorkspaceActive;[\s\S]*?if \(cwd && !isChat\) \{[\s\S]*?id: "terminal",/);
  assert.match(source, /if \(!isChat\) \{[\s\S]*?id: "open-file",[\s\S]*?id: "open-folder",/);
});

test("chat composer and project picker cannot switch back into a project", () => {
  assert.match(source, /const handleProjectChangeFromComposer = useCallback\(\(projectRoot: string\) => \{\s*if \(selectedSession \|\| isChatWorkspaceActive\) return;/);
  assert.match(source, /const handleSelectProjectFromComposer = useCallback\(async \(\) => \{\s*if \(!desktopMode \|\| isChatWorkspaceActive\) return;/);
  assert.match(source, /onSelectProject=\{desktopMode && !isChatWorkspaceActive/);
  assert.match(source, /projectOptions=\{selectedSession \|\| isChatWorkspaceActive \? \[\] : availableProjectRoots\}/);
  assert.match(source, /onProjectChange=\{selectedSession \|\| isChatWorkspaceActive \? undefined : handleProjectChangeFromComposer\}/);
});

test("a chat with a folder shows that folder in the right panel, but never a terminal", () => {
  assert.match(source, /const chatFolderCwd = isChatWorkspaceActive && selectedSession\?\.chatFolder \? selectedSession\.cwd : null;/);
  assert.match(source, /const workbenchCwd = visibleProjectCwd \?\? chatFolderCwd;/);
  assert.match(source, /\{workbenchCwd && \(/, "the panel's explorer column is the folder's, and stays mounted");
  assert.match(source, /cwd=\{workbenchCwd\}\s*active=\{rightPanelOpen && fileTreeShown\}\s*onOpenFile=\{handleOpenFile\}/,
    "a chat folder's tree is told when it is on screen, so a hidden tree lists nothing");
  // No project, and no terminal row: the `+` menu's rows are the chat's guard, so the
  // chat's panel is offered nothing it would refuse (no shell, no folder, no outside file).
  assert.match(source, /if \(cwd && !isChat\) \{[\s\S]*?id: "terminal",/);
  assert.match(source, /if \(!isChat\) \{[\s\S]*?id: "open-folder",/);
  // The composer's @ completion is off in chats, so the panel offers no @mention either.
  assert.match(source, /onAtMention=\{isChatWorkspaceActive \? undefined : handleAtMention\}/);
  assert.match(source, /onOpenFile=\{handleOpenLinkedFile\}/);
});
