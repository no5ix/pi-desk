import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const jitiSource = async (url) => (await readFile(url, "utf8")).replace(/\r\n/g, "\n");
const source = await jitiSource(new URL("./useAgentSession.ts", import.meta.url));
const chatWindowSource = await jitiSource(new URL("../components/ChatWindow.tsx", import.meta.url));
const phaseLabelSource = await jitiSource(new URL("../lib/chat-phase-label.ts", import.meta.url));
const workingPhaseLabelSource = await jitiSource(new URL("../components/WorkingPhaseLabel.tsx", import.meta.url));
const chatInputSource = await jitiSource(new URL("../components/ChatInput.tsx", import.meta.url));
const composerPlusMenuSource = await jitiSource(new URL("../components/ComposerPlusMenu.tsx", import.meta.url));
const messageViewSource = await jitiSource(new URL("../components/MessageView.tsx", import.meta.url));
const streamingReplySource = await jitiSource(new URL("../components/StreamingReply.tsx", import.meta.url));
const appShellSource = await jitiSource(new URL("../components/AppShell.tsx", import.meta.url));
const historyPageControlSource = await jitiSource(new URL("../lib/history-page-control.ts", import.meta.url));

test("keeps the session event stream open through the idle grace window", () => {
  const finishSource = source.slice(
    source.indexOf("const finishPromptWithoutStream"),
    source.indexOf("const waitForPromptSettlement"),
  );
  const graceSource = source.slice(
    source.indexOf("const scheduleEventStreamClose"),
    source.indexOf("const finishPromptWithoutStream"),
  );
  const agentEndSource = source.slice(
    source.indexOf('case "agent_end"'),
    source.indexOf('case "agent_settled"'),
  );
  const agentStartSource = source.slice(
    source.indexOf('case "agent_start"'),
    source.indexOf('case "agent_end"'),
  );
  const agentSettledSource = source.slice(
    source.indexOf('case "agent_settled"'),
    source.indexOf('case "prompt_done"'),
  );
  const promptDoneSource = source.slice(
    source.indexOf('case "prompt_done"'),
    source.indexOf('case "prompt_error"'),
  );
  const sendSource = source.slice(
    source.indexOf("  const handleSend = useCallback"),
    source.indexOf("  const executeBash = useCallback"),
  );

  assert.match(source, /const EVENT_STREAM_IDLE_GRACE_MS = 30_000/);
  assert.match(graceSource, /setTimeout\(\(\) => void checkServerIdle\(\), EVENT_STREAM_IDLE_GRACE_MS\)/);
  assert.match(graceSource, /fetch\(`\/api\/agent\/\$\{encodeURIComponent\(sid\)\}`\)/);
  assert.match(graceSource, /closeEvents\(\)/);
  assert.match(finishSource, /scheduleEventStreamClose\(sid\)/);
  assert.doesNotMatch(finishSource, /closeEvents\(\)/);
  assert.doesNotMatch(agentEndSource, /closeEvents\(\)/);
  assert.match(agentStartSource, /cancelEventStreamGrace\(\)/);
  assert.match(agentSettledSource, /scheduleEventStreamClose\(sid\)/);
  // The end event carries the run's clock, not just the abort flag: the local completion
  // notification quotes the start, the end and the length, and the duration shown beside
  // Copy measures from the composer's submit (lib/completion-notification.ts).
  assert.match(agentSettledSource, /onAgentEnd\?\.\(endRunTiming\(event\.aborted === true\)\)/);
  assert.match(promptDoneSource, /notifyPromptStage\(runId, event\.aborted === true\)/);
  assert.match(promptDoneSource, /scheduleEventStreamClose\(sid\)/);
  assert.match(sendSource, /const definitivelyRejected = !promptRequestStarted/);
  assert.match(sendSource, /if \(!definitivelyRejected && sentSessionId\) \{[\s\S]*?waitForPromptSettlement/);
  assert.match(sendSource, /restoreSubmission\(message, images, sendDraftKey\);[\s\S]*?if \(sentSessionId\) \{[\s\S]*?void reconcileAgentState\(sentSessionId\);[\s\S]*?return false;[\s\S]*?\}[\s\S]*?closeEvents\(\)/);
  assert.doesNotMatch(
    sendSource,
    /rpcPromptPendingRef\.current = false;\s*agentRunningRef\.current = false;\s*closeEvents\(\)/,
  );
});

test("a rejected submission preserves a different run reported by the server", () => {
  const reconcileSource = source.slice(
    source.indexOf("  const reconcileAgentState = useCallback"),
    source.indexOf("  // Recovery net for missed SSE events"),
  );

  assert.match(reconcileSource, /sessionIdRef\.current !== sid/);
  assert.match(reconcileSource, /if \(busy\) \{[\s\S]*?sdkAgentActiveRef\.current = Boolean\(state\.isStreaming\)/);
  assert.match(reconcileSource, /rpcPromptPendingRef\.current = Boolean\(state\.isPromptRunning\)/);
  assert.match(reconcileSource, /if \(!agentRunningRef\.current\) return;[\s\S]*?finishPromptWithoutStream/);
});

test("opening System or Tools lazily starts a dormant session without sending a prompt", () => {
  const loadSystemInfoSource = source.slice(
    source.indexOf("  const loadSystemInfo = useCallback"),
    source.indexOf("  const loadSlashCommands = useCallback"),
  );
  const loaderEffectSource = source.slice(
    source.indexOf("  useEffect(() => {\n    onSystemInfoLoaderChange"),
    source.indexOf("  useEffect(() => {\n    if (!onBranchDataChange) return;"),
  );

  assert.match(loadSystemInfoSource, /sessionIdRef\.current \?\? await ensureNewSession\(\)/);
  assert.doesNotMatch(loadSystemInfoSource, /promoteNewSession\(\)/);
  assert.match(loadSystemInfoSource, /sendAgentCommand<AgentStateResponse>\(sid, \{ type: "get_state" \}\)/);
  assert.match(loadSystemInfoSource, /loadTools\(sid\)/);
  assert.doesNotMatch(loadSystemInfoSource, /type: "prompt"/);
  assert.match(loadSystemInfoSource, /setSystemPrompt\(state\.systemPrompt \?\? ""\)/);
  assert.match(loaderEffectSource, /onSystemInfoLoaderChange\?\.\(loadSystemInfoFor\)/);
  assert.match(loaderEffectSource, /onSystemInfoLoaderChange\?\.\(null\)/);
  // System/Tools now live in the topbar More menu (the duplicate desktop
  // toolbar was folded away); entries keep the lazy-loading toggle.
  assert.match(appShellSource, /onClick=\{\(\) => handleSystemInfoToggle\("system"\)\}/);
  assert.match(appShellSource, /onClick=\{\(\) => handleSystemInfoToggle\("tools"\)\}/);
  assert.match(appShellSource, /systemInfoLoaderRef\.current/);
  assert.doesNotMatch(appShellSource, /systemPrompt !== null \|\| systemInfoLoading/);
  assert.match(appShellSource, /const loadId = \+\+systemInfoLoadIdRef\.current/);
  assert.match(appShellSource, /systemInfoLoadIdRef\.current === loadId/);
  assert.match(
    appShellSource,
    /handleSystemInfoLoaderChange[\s\S]*?systemInfoLoadIdRef\.current \+= 1;[\s\S]*?setSystemInfoLoading\(false\)/,
  );
});

test("new-session promotion rekeys drafts before publishing the real session", () => {
  const promoteSource = source.slice(
    source.indexOf("  const promoteNewSession = useCallback"),
    source.indexOf("  const ensureNewSession = useCallback"),
  );

  assert.match(promoteSource, /draftKeyAliasesRef\.current\.set\(provisionalDraftKey, sid\)/);
  assert.match(promoteSource, /input\.rekeyDraft\(provisionalDraftKey, sid\)/);
  assert.ok(
    promoteSource.indexOf("input.rekeyDraft(provisionalDraftKey, sid)")
      < promoteSource.indexOf("onSessionCreated?.({"),
  );
  assert.match(promoteSource, /}, provisionalDraftKey\)/);
  assert.match(chatWindowSource, /draftKey=\{session\?\.id \?\? newSessionDraftKey \?\? undefined\}/);
});

test("fresh sessions use the preference while persisted and live sessions restore their selection", () => {
  const preferenceSource = source.slice(
    source.indexOf("  const setToolPresetState"),
    source.indexOf("  const scrollToBottom"),
  );
  const loadToolsSource = source.slice(
    source.indexOf("  const loadTools = useCallback"),
    source.indexOf("  const promoteNewSession"),
  );
  const changeSource = source.slice(
    source.indexOf("  const handleToolPresetChange = useCallback"),
    source.indexOf("  const scrollUserMsgToTop"),
  );

  assert.match(
    preferenceSource,
    /const existingSessionId = session\?\.id;[\s\S]*?useLayoutEffect\(\(\) => \{\s*if \(chatWorkspace\) \{\s*setToolPresetState\("none"\);\s*return;\s*\}\s*if \(!existingSessionId && \(!isNew \|\| sessionIdRef\.current\)\) return;\s*setToolPresetState\(getPreferredToolPreset\(\)\)/,
  );
  assert.match(source, /if \(agentState\?\.running\) \{\s*loadTools\(session\.id\)/);
  assert.match(
    source,
    /setToolPresetState\(chatWorkspace\s*\? "none"\s*: d\.toolNames !== undefined\s*\? getPresetFromToolNames\(d\.toolNames\)\s*: CONFIGURED_TOOL_PRESET\)/,
  );
  assert.match(changeSource, /setPreferredToolPreset\(preset\)/);
  assert.match(changeSource, /type: "set_tools",\s*\.\.\.\(toolNames !== undefined \? \{ toolNames \} : \{\}\),/);
  assert.match(changeSource, /activeSessionId !== sid \|\| result\?\.recreated/);
  assert.match(changeSource, /result\?\.recreated[\s\S]*?maintainEventsConnected\(activeSessionId\)/);
  assert.match(changeSource, /sessionIdRef\.current = activeSessionId/);
  assert.doesNotMatch(loadToolsSource, /setPreferredToolPreset/);
});

test("sessions the user never overrode follow pi's configured defaultTools (#700)", () => {
  const ensureSource = source.slice(
    source.indexOf("  const ensureNewSession = useCallback"),
    source.indexOf("  const loadSystemInfo = useCallback"),
  );
  const loadToolsSource = source.slice(
    source.indexOf("  const loadTools = useCallback"),
    source.indexOf("  const promoteNewSession"),
  );

  // A new session must omit toolNames entirely rather than pin pi-web's own preset.
  assert.match(ensureSource, /\.\.\.\(toolNames !== undefined \? \{ toolNames \} : \{\}\),/);
  assert.doesNotMatch(ensureSource, /^ +toolNames,$/m);
  assert.match(ensureSource, /sessionToolsPinnedRef\.current = chatWorkspace \|\| toolNames !== undefined/);

  // An unpinned session keeps saying "configured" instead of borrowing whichever
  // preset its resolved tools happen to match.
  assert.match(
    loadToolsSource,
    /setToolPresetState\(chatWorkspace\s*\? "none"\s*: sessionToolsPinnedRef\.current\s*\? getPresetFromTools\(tools\)\s*: CONFIGURED_TOOL_PRESET\)/,
  );
});

test("a running session's settle keeps the pages the reader scrolled in", () => {
  // The reader's report: "scrolling up many times loads nothing" on a session that keeps
  // running. Every background settle lands a fresh tail window whose revision moved; the
  // wholesale replace erases the paged head, and the scroll-up restarts from the tail forever.
  assert.match(source, /import \{ planLoadedWindowMerge \} from "@\/lib\/history-page-control"/);
  const loadSessionSource = source.slice(
    source.indexOf("  const loadSession = useCallback"),
    source.indexOf("  const loadContext = useCallback"),
  );
  assert.match(
    loadSessionSource,
    /const windowMerge = planLoadedWindowMerge\(entryIdsRef\.current, d\.context\.entryIds \?\? \[\]\);/,
  );
  const mergeStart = loadSessionSource.indexOf("} else if (windowMerge) {");
  const replaceStart = loadSessionSource.indexOf('type: "page", direction: "replace", messages: persistedMessages, entryIds: d.context.entryIds');
  assert.ok(mergeStart > 0 && replaceStart > mergeStart, "the merge branch lands before the wholesale replace");
  // The slice stops at the empty-read guard's branch, which legitimately resets the live entry
  // ids with the window it applies (a rebranch read answering the system anchor's empty leaf).
  const guardStart = loadSessionSource.indexOf("} else if (d.context.messages.length === 0 && messagesRef.current.length > 0 && !branchChanged) {");
  assert.ok(guardStart > mergeStart, "the empty-read guard branch lands after the merge");
  const mergeBranch = loadSessionSource.slice(mergeStart, Math.min(replaceStart, guardStart));
  assert.match(loadSessionSource, /const mergedWindowMessages = windowMerge[\s\S]*?messagesRef\.current\.slice\(0, windowMerge\.keepPrefix\)/);
  assert.match(loadSessionSource, /const mergedWindowEntryIds = windowMerge[\s\S]*?entryIdsRef\.current\.slice\(0, windowMerge\.keepPrefix\)/);
  assert.match(mergeBranch, /messages: persistedMessages,[\s\S]*?entryIds: persistedEntryIds,[\s\S]*?olderCursor: persistedHistoryFlags\.oldestEntryId/);
  assert.match(mergeBranch, /if \(branchChanged\) resetLiveEntryIds\(\)/,
    "only a branch change resets the old stream queue; same-branch settles keep it");
  assert.ok(!mergeBranch.includes("setHistoryCursor"), "the reader keeps the watermark for the rows the server already gave");
  assert.ok(!mergeBranch.includes("setHasEarlierMessages"), "the reader keeps the promise for the rows the server already gave");
});
test("a same-session branch change replaces the abandoned tail but retains a proven common prefix", () => {
  const loadSessionSource = source.slice(
    source.indexOf("  const loadSession = useCallback"),
    source.indexOf("  const loadContext = useCallback"),
  );
  assert.match(loadSessionSource, /const branchChanged = messagesRef\.current\.length > 0[\s\S]*?historyBranchTokenRef\.current !== nextBranchToken[\s\S]*?!readLaggedBehindLiveAppend/);
  assert.match(loadSessionSource, /if \(branchChanged && !options\?\.rebranch\) \{\s*contextPageIdRef\.current \+= 1;\s*contextLoadIdRef\.current \+= 1;/,
    "a refresh-discovered branch change retires both in-flight page and replacement reads before publishing the new branch");
  assert.match(loadSessionSource, /const revisionUnchanged = !options\?\.rebranch && !branchChanged/);
  assert.match(loadSessionSource, /const keepLiveTail = !options\?\.rebranch && !branchChanged/);
  assert.match(loadSessionSource, /const windowMerge = planLoadedWindowMerge/);
  assert.match(loadSessionSource, /const mergedWindowFlags = windowMerge && mergedWindowEntryIds/);
  assert.match(loadSessionSource, /branchToken: nextBranchToken/);
  assert.match(loadSessionSource, /d\.context\.messages\.length === 0 && messagesRef\.current\.length > 0 && !branchChanged/,
    "an empty response for a different branch must clear the abandoned branch's rows");
});

test("only the session-mount load and the navigate rebranch read force a disk probe", () => {
  const loadSessionSource = source.slice(
    source.indexOf("  const loadSession = useCallback"),
    source.indexOf("  const loadContext = useCallback"),
  );
  const mountSource = source.slice(
    source.indexOf("// Load session on mount"),
    source.indexOf("sessionHookMountedRef.current = false"),
  );
  assert.match(loadSessionSource, /options\?: \{ force\?: boolean; rebranch\?: boolean; tail\?: number \}/,
    "the open options are force, rebranch and the first-paint tail; nothing else joins the force set");
  assert.match(loadSessionSource, /if \(options\?\.force\) params\.set\("force", "1"\)/);
  assert.match(loadSessionSource, /d\.wrapperRebuilt[\s\S]*?eventConnectionRef\.current\?\.close\(\)[\s\S]*?maintain\(sid\)/);
  assert.match(mountSource, /loadSession\(session\.id, showLoading, true, \{ force: true \}\)/,
    "the open ends in the one forced read; the cold-open first-paint seed (tail=FIRST_PAINT_TAIL_TURNS) never forces a disk probe");
  assert.match(source, /await loadSession\(sid, false, false, \{ force: true, rebranch: true \}\)/,
    "the navigate re-read forces so it cannot join an in-flight read of the old leaf, and rebranches so the keeps designed for a lagging read never preserve the abandoned branch");
  assert.equal([...source.matchAll(/\{ force: true\b/g)].length, 3,
    "mount, the navigate re-read and the post-acceptance probe are the only force callers: a background post-run read never forces");
});

test("forking stays available during a run while in-session branch switches wait for it", () => {
  const forkSource = source.slice(
    source.indexOf("  const handleFork = useCallback"),
    source.indexOf("  const handleBranchInNewChat = useCallback"),
  );
  const branchSource = source.slice(
    source.indexOf("  const handleBranchInNewChat = useCallback"),
    source.indexOf("  const handleNavigate = useCallback"),
  );
  const leafChangeSource = source.slice(
    source.indexOf("  const handleLeafChange = useCallback"),
    source.indexOf("  const handleModelChange = useCallback"),
  );

  // Branching out copies finished entries into a new file, so only a shell command
  // blocks it; the in-session edit is open on every prompt at every moment — the row's box
  // opens and the run is left alone. pi refuses navigate_tree mid-run, so a rewrite sent
  // before the run is idle is refused back into that box.
  assert.match(chatWindowSource, /onBranchInNewChat=\{options\.branchRow && !bashRunning && !isNew \? handleBranchInNewChat : undefined\}/,
    "the turn's last row is offered its Branch in new chat during a run, and hidden only with no file to copy");
  assert.match(branchSource, /if \(bashRunningRef\.current\) return;/, "the shell guard, as Fork's");
  assert.match(chatWindowSource, /onEditContent=\{handleEditContent\}/);
  assert.doesNotMatch(chatWindowSource, /editDisabled=|canEditWaitingPrompt|canEditThisRunningPrompt/,
    "no row position and no run phase gates \"Edit from here\": the affordance is always there");
  assert.match(chatWindowSource, /editDuringRun=\{sessionBusy\}/,
    "the tip is worded for a live run, and only the wording moves with the run");
  // Opening the row's rewrite is a pure editing gesture: it stops nothing. pi refuses navigate_tree
  // mid-run, so a send that beats the run is refused and the rewritten text goes back to the row's
  // box (handleSend's running guard); Stop and Esc stay the reader's own gesture.
  assert.ok(source.includes("const handleEditContent = useCallback"), "the row's edit handler exists");
  const editClickSource = source.slice(
    source.indexOf("const handleEditContent = useCallback"),
    source.indexOf("const { branchSummarySessionIdRef"),
  );
  assert.ok(editClickSource.length > 0 && editClickSource.length < 2000, "the edit handler is a small block");
  assert.doesNotMatch(editClickSource, /handleAbort|abort/, "the edit click never touches the running session");
  assert.doesNotMatch(source, /handleEditContent: handleEditFromPromptRow,/);
  assert.doesNotMatch(messageViewSource, /editBlocked|editFromHereBusyTitle/,
    "a running session never disables the row's edit, so its busy refusal is gone");
  assert.match(messageViewSource, /t\("i18n\.editFromHereRunningTitle"\)/,
    "the tip says when the rewrite can land");
  assert.match(messageViewSource, /&& prev\.editDuringRun === next\.editDuringRun/,
    "the memo comparator repaints the row when the run moves the tip");
  // The selection's side chat (C1) copies what is on disk, so a run does not block it either.
  assert.match(chatWindowSource, /\{onSideSession && !isHiddenRelation\(session\?\.relation\) && \(/);
  assert.match(forkSource, /addNotice\(\{ type: "error", message:/);

  // A branch summary being generated holds the leaf too, like compaction.
  assert.match(leafChangeSource, /if \(bashRunningRef\.current \|\| agentRunningRef\.current \|\| isCompacting \|\| branchSummaryHolds\(branchSummarySessionIdRef\.current, sessionIdRef\.current\)\) return;/);
  assert.match(source, /const branchSwitchLocked = agentRunning \|\| bashRunning \|\| isCompacting \|\| branchSummaryPending;/);
  assert.match(source, /onBranchDataChange\(data\?\.tree \?\? \[\], activeLeafId, handleLeafChange, branchSwitchLocked\)/);
  assert.match(appShellSource, /setBranchSwitchLocked\(locked\)/);
  // The fork's top bar mounts one BranchNavigator (upstream has a second in
  // its mobile toolbar, which the fork's More menu replaces).
  assert.equal((appShellSource.match(/locked=\{branchSwitchLocked\}/g) ?? []).length, 1);
});

test("the branch chip reaches the row that ends a turn, and edit travel to every message, by role and not by position", () => {
  const navigateSource = source.slice(
    source.indexOf("  const handleNavigate = useCallback"),
    source.indexOf("  const handleLeafChange = useCallback"),
  );

  assert.match(chatWindowSource, /onBranchInNewChat=\{options\.branchRow && !bashRunning && !isNew \? handleBranchInNewChat : undefined\}/,
    "one branch chip per turn, on the row the turn ends on — the last block above the next prompt");
  assert.doesNotMatch(chatWindowSource, /onFork=\{/,
    "the prompt row has no branch chip: one entry point, on the reply a new chat continues from");
  assert.doesNotMatch(chatWindowSource, /idx === 0 && msg\.role === "user"/);
  assert.doesNotMatch(chatWindowSource, /prevAssistantEntryId/);
  assert.match(navigateSource, /type: "navigate_tree",\s*targetId: entryId/);
  assert.match(navigateSource, /await loadSession\(sid, false, false, \{ force: true, rebranch: true \}\)/,
    "the read after the leaf jump is the new leaf's truth: forced (no join with an old-leaf read) and rebranched (the abandoned tail leaves the screen)");
});

test("history edits move the branch only when sent, so cancel or reload keeps it", () => {
  const sendSource = source.slice(
    source.indexOf("  const handleSend = useCallback"),
    source.indexOf("  const executeBash = useCallback"),
  );

  assert.doesNotMatch(chatWindowSource, /onNavigate=/);
  const editContent = source.slice(source.indexOf("const handleEditContent"));
  assert.match(editContent, /\(message: UserMessage, entryId: string\) => \{\s*if \(!session\?\.id\) return;[\s\S]*?setEdit\(entryId\);/,
    "marking a prompt as editing is all the click does: the prompt's row opens its own composer");
  assert.doesNotMatch(editContent.slice(0, 600), /chatInputRef/,
    "the conversation's composer at the bottom is never part of an edit, so a draft there never refuses one");
  // Cancel answers at the touch's lift through useTouchPress (iOS can consume the tap on a
  // control beside a focused composer and deliver no click), so the button spreads the press
  // handlers instead of taking onClick={onCancelEdit}.
  assert.match(messageViewSource, /const cancelPress = useTouchPress\(canCancelEdit \? onCancelEdit : undefined\);/);
  assert.match(messageViewSource, /\{\.\.\.cancelPress\}/, "the Cancel button spreads the touch-press handlers");
  assert.match(source, /const cancelEdit = useCallback\(\(\) => setEdit\(null\)/);
  assert.match(sendSource, /const editTarget = source === "edit" \? editEntryId : null;\s*if \(editTarget\) \{[\s\S]*?setEdit\(null\);\s*if \(!\(await handleNavigateRef\.current\?\.\(entryId\)\)\) \{\s*setEdit\(entryId\);\s*restoreSubmission\(/,
    "only a send from the editing row moves the branch, and only after the navigate succeeded");
});

test("an empty persisted session displays the model it will use on first send", () => {
  assert.match(
    source,
    /currentModel \?\? \(data\?\.context\.messages\.length === 0 \? newSessionDefaultModel : null\)/,
  );
  assert.match(source, /setNewSessionDefaultModel\(displayDefaultModel/);
});

test("the selector prefers the live wrapper model over persisted response metadata", () => {
  assert.match(source, /model\?: \{ provider: string; id: string \}/);
  assert.match(source, /const currentModel = currentModelOverride \?\? liveModel \?\? data\?\.context\.model \?\? pendingModel \?\? null/);
  assert.match(source, /syncLiveModel\(liveState\)/);
  assert.match(source, /syncLiveModel\(state\);[\s\S]*?const busy = data\.running/);
});

test("existing-session prompts rely on the persisted tool selection", () => {
  const sendSource = source.slice(
    source.indexOf("  const handleSend = useCallback"),
    source.indexOf("  const executeBash = useCallback"),
  );
  const existingSessionPrompt = sendSource.slice(sendSource.indexOf("} else if (session)"));

  assert.match(existingSessionPrompt, /type: "prompt",\s*clientRunId,\s*message,/);
  assert.doesNotMatch(existingSessionPrompt, /toolNames:/);
  assert.doesNotMatch(sendSource, /restoreSubmission, toolPreset\]\);/);
});

test("submission recovery updates live refs before a possible session rekey", () => {
  const restoreMethod = chatInputSource.slice(
    chatInputSource.indexOf("    restoreSubmission("),
    chatInputSource.indexOf("    restoreScheduledPrompt(", chatInputSource.indexOf("    restoreSubmission(")),
  );
  assert.notEqual(chatInputSource.indexOf("    restoreSubmission("), -1);
  assert.notEqual(chatInputSource.indexOf("    restoreScheduledPrompt("), -1);

  assert.ok(
    restoreMethod.indexOf("valueRef.current = restoredDraft.value")
      < restoreMethod.indexOf("setValue((current) =>"),
  );
  assert.ok(
    restoreMethod.indexOf("attachedImagesRef.current = restoredImages")
      < restoreMethod.indexOf("setAttachedImages((current) =>"),
  );
});

test("stale fresh-session completion cannot replace the active composer", () => {
  const cwdChangeSource = appShellSource.slice(
    appShellSource.indexOf("  const handleCwdChange = useCallback"),
    appShellSource.indexOf("  const handleSelectSession = useCallback"),
  );
  const newSessionSource = appShellSource.slice(
    appShellSource.indexOf("  const handleNewSession = useCallback"),
    appShellSource.indexOf("  // Global keyboard shortcuts"),
  );
  const createdSource = appShellSource.slice(
    appShellSource.indexOf("  const handleSessionCreated = useCallback"),
    appShellSource.indexOf("  const handleAgentEnd = useCallback"),
  );

  assert.match(newSessionSource, /const draftKey = `new:\$\{sessionId\}:\$\{cwd\}`/);
  assert.match(newSessionSource, /activeNewSessionDraftKeyRef\.current = draftKey/);
  assert.match(createdSource, /activeNewSessionDraftKeyRef\.current !== sourceDraftKey/);
  assert.match(cwdChangeSource, /const currentFreshCwd = newSessionCwd \?\? activeCwd/);
  assert.match(
    cwdChangeSource,
    /currentProject === newProject\s*&& \(selectedSession !== null \|\| currentFreshCwd === cwd\)/,
  );
  // A project switch changes the **conversation**, not the panel: the panel is its own
  // workspace (`lib/panel-workspace.ts`), so its tabs, its folder, the file list and the
  // shells stay exactly as the reader left them. What the switch does own is the
  // conversation's context, and that must still be restored.
  assert.doesNotMatch(cwdChangeSource, /if \(currentProject !== newProject\) \{[\s\S]*?setFileTabs\(\[\]\)/,
    "a project switch no longer empties the panel's tabs");
  assert.match(cwdChangeSource, /if \(currentProject !== newProject\) \{[\s\S]*?restoreWorkspaceContext\(newProject, cwd\)/,
    "the switch still restores the conversation's last session");
  assert.match(
    appShellSource,
    /useLayoutEffect\(\(\) => \{\s*activeNewSessionDraftKeyRef\.current = newSessionDraftKey;/,
  );
  assert.ok(
    createdSource.indexOf("activeNewSessionDraftKeyRef.current !== sourceDraftKey")
      < createdSource.indexOf("setSelectedSession(session)"),
  );
});

test("abandoned fresh-session drafts are cleared and cannot be recreated by late rejection", () => {
  const restoreSource = source.slice(
    source.indexOf("  const restoreSubmission = useCallback"),
    source.indexOf("  const sessionStats = useMemo"),
  );
  const mountSource = source.slice(
    source.indexOf("  // Load session on mount"),
    source.indexOf("  useEffect(() => {\n    onSystemPromptChange"),
  );

  assert.match(restoreSource, /!sessionHookMountedRef\.current[\s\S]*?!newSessionPromotedRef\.current/);
  assert.match(mountSource, /const abandonedDraftKey = isNew \? newSessionDraftKey : null/);
  assert.match(mountSource, /clearDraft\(abandonedDraftKey\)/);
});

test("streaming submissions cannot be stranded in an idle direct queue", () => {
  const queueSource = source.slice(
    source.indexOf("  // Let AgentSession.prompt decide atomically"),
    source.indexOf("  const handleAbortCompaction"),
  );

  assert.match(queueSource, /type: "prompt"/);
  assert.match(queueSource, /streamingBehavior: behavior/);
  assert.match(queueSource, /if \(isPromptRejectedError\(e\)\) restore\(\)/);
  assert.doesNotMatch(queueSource, /type: "steer"/);
  assert.doesNotMatch(queueSource, /type: "follow_up"/);
});

test("built-in clone switches to the independent child session", () => {
  const builtinSource = source.slice(
    source.indexOf("  const handleBuiltinSlashCommand"),
    source.indexOf("  // Let AgentSession.prompt decide atomically"),
  );

  assert.match(builtinSource, /case "clone"/);
  assert.match(builtinSource, /type: "clone",\s+leafId: activeLeafId/);
  assert.match(builtinSource, /agentRunningRef\.current \|\| bashRunningRef\.current/);
  assert.match(builtinSource, /onSessionForked\?\.\(result\.newSessionId\)/);
});

test("post-accept prompt errors do not duplicate the user submission", () => {
  const promptErrorSource = source.slice(
    source.indexOf('case "prompt_error"'),
    source.indexOf('case "extension_error"'),
  );

  assert.match(promptErrorSource, /addNotice/);
  assert.doesNotMatch(promptErrorSource, /restoreSubmission/);
});

test("delegates event stream readiness and hides an empty agent phase", () => {
  const ensureSource = source.slice(
    source.indexOf("const ensureEventsConnected"),
    source.indexOf("const respondToExtensionUi"),
  );

  assert.match(source, /new AgentEventConnection\(\{/);
  assert.match(source, /shouldMaintain: \(sid\)[\s\S]*?sessionIdRef\.current === sid/);
  assert.match(ensureSource, /eventConnectionRef\.current!\.ensureConnected\(sid\)/);
  assert.match(ensureSource, /eventConnectionRef\.current!\.maintain\(sid\)/);
  assert.match(chatWindowSource, /const isStreaming = useStreamingSelector\(streamingStore, selectIsStreaming\)/);
  assert.match(chatWindowSource, /const hasStreamingContent = useStreamingSelector\(streamingStore, selectHasStreamingContent\)/);
  assert.match(chatWindowSource, /<StreamingReply[\s\S]*streamingStore=\{streamingStore\}/);
  assert.match(streamingReplySource, /!hasStreamingContent \|\| !streamingMessage/);
  assert.match(streamingReplySource, /useStreamingSelector\(streamingStore, selectStreamingMessage\)/);
  assert.match(chatWindowSource, /agentRunning && !hasStreamingContent && \(agentPhase \|\| isCompacting\)/);
  // Compaction is what the user needs to know while a turn is being compacted, so it is
  // forwarded to the label instead of letting the stream phase read as a hang.
  assert.match(chatWindowSource, /<WorkingPhaseLabel phase=\{agentPhase\} isCompacting=\{isCompacting\} stall=\{runStall\} t=\{t\} \/>/);
  // The label is a leaf that counts the silence from its own start, and the interval is its
  // own: the server's number is the silence **at the moment the notice was sent**, and a page
  // that painted it frozen kept accusing a live turn with a wait the run had left behind
  // ("no progress for 5min 9s" above a turn that started seconds ago), while a real silence
  // never grew. A per-second tick that re-rendered ChatWindow would re-render the transcript.
  assert.match(workingPhaseLabelSource, /useElapsedSince\(stall \? stall\.sinceAt : null\)/);
  assert.match(workingPhaseLabelSource, /stalledForMs\(stall, silenceMs\)/);
  assert.match(workingPhaseLabelSource, /phaseLabel\(phase, t, isCompacting, queuedCount, shown\)/);
  assert.doesNotMatch(chatWindowSource, /useElapsedSince/, "the tick is the leaf's, never the chat column's");
  // A run the server says is silent is shown as one: the stall rides the same label, and the
  // line wears the stalled class so the running pulse stops.
  assert.match(chatWindowSource, /runStall \? " chat-phase-stalled" : ""/);
  assert.match(chatWindowSource, /className="animate-\[pulse_1\.5s_infinite\]">\s*<WorkingPhaseLabel/,
    "the pulse span stays the label's parent, so .chat-phase-stalled > span still stops the breathing");
  assert.match(phaseLabelSource, /if \(stall\) \{/);
  assert.match(phaseLabelSource, /chat\.stalledModel/);
  assert.match(source, /staleAfterMs: EVENT_STREAM_STALE_AFTER_MS/);
  assert.match(source, /EVENT_STREAM_STALE_AFTER_MS = AGENT_EVENT_HEARTBEAT_MS \* 3/);
  assert.match(phaseLabelSource, /return null;/);
});

test("uses one agent-readiness silence window under a ceiling, not a transport deadline", () => {
  // 60s of *silence* (the server's heartbeat re-arms it) under a 300s ceiling: a
  // session that is slow to start on a live stream is not a dead server, and the
  // page must not fail it at a fixed 60s and discard a stream that is answering.
  assert.match(source, /EVENT_STREAM_READY_TIMEOUT_MS = 60_000/);
  assert.match(source, /EVENT_STREAM_READY_CEILING_MS = 300_000/);
  assert.match(source, /readinessCeilingMs: EVENT_STREAM_READY_CEILING_MS/);
  assert.doesNotMatch(source, /EVENT_STREAM_OPEN_TIMEOUT_MS/);
});

test("uses server pagination state instead of guessing from rendered rows", () => {
  const loadContextSource = source.slice(
    source.indexOf("const loadContext = useCallback"),
    source.indexOf("const loadTools = useCallback"),
  );
  assert.match(source, /const hasEarlierMessages = historyRows\.hasOlder \?\? false/);
  assert.match(source, /const historyCursor = historyRows\.olderCursor \?\? null/);
  assert.match(source, /const historyAfterCursor = historyRows\.newerCursor \?\? null/);
  assert.match(loadContextSource, /type: "page"[\s\S]*?olderCursor,[\s\S]*?hasOlder,[\s\S]*?newerCursor,[\s\S]*?hasNewer/);
  assert.match(loadContextSource, /const isPage = Boolean\(before \|\| after\)/);
  assert.match(loadContextSource, /messages: \[\.\.\.committedPage\.messages, \.\.\.prev\.context\.messages\]/);
  assert.match(loadContextSource, /insertNewerHistoryPageRows\([\s\S]*?d\.context\.messages[\s\S]*?d\.context\.entryIds[\s\S]*?prev\.context\.messages[\s\S]*?after/,
    "newer rows retain overlap evidence so the visible insertion boundary advances through live rows");
  // The cursor the page asks from is the history watermark, never a row's own id. The ask
  // consults `planOlderAsk` with it (`lib/history-page-control.ts`), so the pin is on the state
  // handed to the plan, not on a hand-written guard inside the loader.
  assert.match(chatWindowSource, /cursor: historyCursor,/);
  assert.match(chatWindowSource, /const oldestId = decision\.cursor;/);
  assert.doesNotMatch(chatWindowSource, /const oldestId = entryIds\[0\]/);
  // The row is drawn from the server's pagination state plus the rows this tab holds — and, since
  // the dead-sentinel fix, only when some ask can actually reach something: a row over a `null`
  // cursor promised a page it could never fetch.
  assert.match(chatWindowSource, /const hasMore = canRenderOlderSentinel\(\{\s*startIndex, hasEarlierMessages, cursor: historyCursor,/);
  assert.doesNotMatch(chatWindowSource, /atWindowCeiling:/,
    "the bidirectional sliding window can fetch at the retention ceiling instead of treating it as end-of-history");
  assert.match(chatWindowSource, /loadedCount: messages\.length/,
    "the ask's ceiling is judged on the loaded window, not the remembered rendered size");
  assert.match(historyPageControlSource, /export function planOlderAsk/,
    "the ask's decision is the pure module's, where it is enumerated and tested");
  assert.doesNotMatch(chatWindowSource, /rendered\.length >= visibleCount/);
});

test("cursor-only pages advance both raw history boundaries", () => {
  const loadContextSource = source.slice(
    source.indexOf("const loadContext = useCallback"),
    source.indexOf("const loadTools = useCallback"),
  );
  assert.match(loadContextSource, /if \(d\.context\.hasMore\)[\s\S]*?nextCursor === before[\s\S]*?type: "page", direction: "older"[\s\S]*?olderCursor: nextCursor, hasOlder: true/,
    "an older page with no visible rows commits its raw cursor atomically");
  assert.match(loadContextSource, /if \(d\.context\.hasLater && nextCursor && nextCursor !== after\)[\s\S]*?type: "page", direction: "newer"[\s\S]*?newerCursor: nextCursor, hasNewer: true/,
    "a newer page with no visible rows commits its raw cursor atomically");
  assert.match(loadContextSource, /const cursor = historyAfterCursorRef\.current \?\? newestRetainedEntryId\(entryIdsRef\.current\)/,
    "the next forward read starts from the server's raw cursor, not the last visible row");
  assert.match(chatWindowSource, /const advancedCursor = Boolean\(result[\s\S]*?result\.newestEntryId !== askedCursor\)/,
    "cursor-only forward pages count as progress and do not enter the retry backoff");
});

test("a page the reader scrolled up for is rendered in the commit that prepends it", () => {
  // The retention policy evicts from the head, and after a prepend the head is the page that
  // just arrived. A session whose whole-turn pages are 300-411 rows against a 600-row cap had
  // every arriving page dropped by the trim that ran on the prepend alone: the list jittered,
  // the earliest turns and the first prompt never appeared, and the row kept offering a page
  // the window could not hold. So the page tells the window to grow, from inside the load.
  const loadContextSource = source.slice(
    source.indexOf("const loadContext = useCallback"),
    source.indexOf("const loadTools = useCallback"),
  );
  const pageCommitStart = loadContextSource.indexOf('dispatchHistoryRows({\n        type: "page",\n        direction: before ? "older"');
  const pageCommitEnd = loadContextSource.indexOf("// The page came from this session's file", pageCommitStart);
  const pageCommit = loadContextSource.slice(pageCommitStart, pageCommitEnd);
  assert.ok(pageCommitStart >= 0 && pageCommitEnd > pageCommitStart, "directional page commit is present");
  assert.match(pageCommit, /direction: before \? "older" : after \? "newer" : "replace"/);
  assert.match(pageCommit, /messages: pageContext\.messages,[\s\S]*?entryIds: pageContext\.entryIds \?\? \[\]/);
  assert.match(pageCommit, /const pageBytes = pageContext\.messages\.reduce\(\(sum, message\) => sum \+ estimatePayloadBytes\.current\(message\), 0\);/,
    "the page's payload travels with its row count, because the byte budget's floor is the rendered window");
  assert.match(pageCommit, /options\?\.onLanded\?\.\(pageContext\.messages\.length, pageBytes\);/,
    "onLanded is called in the same batch as the prepend, not from a later promise");
  assert.ok(pageCommit.indexOf("options?.onLanded?.(") > pageCommit.indexOf('dispatchHistoryRows({'),
    "the window is told after the atomic page commit, so its growth is measured against the updated list");
  const loader = chatWindowSource.slice(
    chatWindowSource.indexOf("  const loadOlderPage = useCallback((options?: { force?: boolean }) => {"),
    chatWindowSource.indexOf("  // IntersectionObserver on the sentinel div"),
  );
  assert.match(loader, /onLanded: \(rows, pageBytes\) => \{\n\s*const take = landedRowsToRender\(rows, pageBytes\);\n\s*if \(take > 0\) growVisibleCount\(\(current\) => current \+ take\);\n\s*\},/,
    "the sentinel's page grows the rendered window by the rows that landed, within the window's byte budget");
  assert.match(chatWindowSource, /landedRowsToRender,/, "the render-window growth is the shared policy's rule");
  // The find panel's own older page is the same rule, and its post-hoc growth is the bug.
  assert.match(chatWindowSource, /const lease = lock\?\.begin\(session\.id[\s\S]*?const \{ owner: token, controller \} = lease;[\s\S]*?await loadContext\(session\.id, activeLeafId, historyCursor, \{\n\s*tail: 200,\n\s*signal: controller\.signal,[\s\S]*?\/\/ Rendered with the prepend/);
  assert.doesNotMatch(chatWindowSource, /if \(context\) setVisibleCount\(\(count\) => count \+ context\.messages\.length\);/,
    "growth after the load is a later commit: the trim has already dropped the page");
});

test("a full bounded window continues paging with a bounded retry schedule", () => {
  // Reaching the retention cap is not the end of history: older pages evict from the newer
  // edge, and the opposite cursor makes those rows reachable again. Only transient no-progress
  // results are throttled, with a bounded exponential delay rather than a permanent stop.
  assert.match(chatWindowSource, /lastAskCursorRef\.current = oldestId;/);
  assert.match(chatWindowSource, /if \(historyCursor === asked\) noProgressRef\.current \+= 1;/);
  assert.match(chatWindowSource, /noProgress: noProgressRef\.current/);
  assert.match(historyPageControlSource, /export function historyPageRetryDelay/);
  assert.match(historyPageControlSource, /Math\.min\(Math\.max\(noProgress, 0\), 3\)/,
    "the retry delay grows after failures but has a strict ceiling");
  assert.match(historyPageControlSource, /export function canRenderOlderSentinel[\s\S]*?return state\.hasEarlierMessages && Boolean\(state\.cursor\)/,
    "a full retained window still exposes an older page whenever the server supplies a cursor");
  assert.doesNotMatch(historyPageControlSource, /loadedWindowFull\) return \{ action: "done" \}/);
});

test("keeps the selected session warm while idle and renews its lease", () => {
  assert.match(source, /sessionRunning\?: boolean/);
  assert.match(
    source,
    /const sid = session\?\.id;[\s\S]*?if \(!sid\) return;[\s\S]*?maintainEventsConnected\(sid\)/,
  );
  assert.match(source, /sessionPropIdRef\.current === sid/);
  assert.match(source, /SESSION_LEASE_RENEW_INTERVAL_MS = 30_000/);
  assert.match(source, /fetch\(`\/api\/agent\/\$\{encodeURIComponent\(sid\)\}\/lease`/);
  assert.match(source, /setInterval\(\(\) => void renewLease\(\), SESSION_LEASE_RENEW_INTERVAL_MS\)/);
  // A hung renewal must not latch `renewing` for the life of the session, and
  // a back/forward-cache restore (the phone's ordinary return to a page left
  // open) re-arms the lease and the stream on `pageshow`, not only visibility.
  assert.match(source, /signal: AbortSignal\.timeout\(SESSION_LEASE_TIMEOUT_MS\)/);
  assert.match(source, /window\.addEventListener\("pageshow", onPageShow\)/);
  assert.match(source, /const onPageShow = \(\) => \{[\s\S]*?void renewLease\(\);[\s\S]*?maintainEventsConnected\(sid\)/);
  // The server stopped sending `renewed` with the one-countdown design (#1445),
  // so the old "no lease -> dead stream -> reconnect" branch was inert; the
  // stream's liveness is the heartbeat / stale detector's job. Pinned gone so a
  // merge cannot restore the signal the route no longer answers.
  assert.doesNotMatch(source, /result\.renewed === 0/);
  assert.match(source, /if \(sessionPropIdRef\.current === sid\) \{[\s\S]*?cancelEventStreamGrace\(\);[\s\S]*?return;/);
  assert.match(source, /maintainEventsConnected\(sid\)/);
  assert.doesNotMatch(source, /void connectEvents\(/);
  assert.match(chatWindowSource, /sessionRunning\?: boolean/);
  assert.match(chatWindowSource, /session, sessionRunning, newSessionCwd/);
  assert.match(appShellSource, /runningSessionIds\.has\(selectedSession\.id\)/);
  assert.match(appShellSource, /onRunningSessionIdsChange=\{handleRunningSessionIdsChange\}/);
});

test("opens the selected session's event stream even when Strict Mode re-runs effects", () => {
  // Strict Mode re-runs effects in declaration order after a simulated
  // unmount. The mount-only effect's cleanup flips sessionHookMountedRef to
  // false and only restores it when it re-runs, which happens after the
  // warm-session effect. That effect must therefore re-assert the ref itself
  // or shouldMaintain() refuses to open the stream on mount and on every
  // switch back to a running session.
  const warmSource = source.slice(
    source.indexOf("  // Keep the selected session warm even while its agent is idle."),
    source.indexOf("    const renewLease = async () => {"),
  );
  assert.match(warmSource, /sessionHookMountedRef\.current = true;\s*maintainEventsConnected\(sid\);/);
  assert.ok(
    warmSource.indexOf("sessionHookMountedRef.current = true;")
      < warmSource.indexOf("maintainEventsConnected(sid);"),
  );
  const mountSource = source.slice(
    source.indexOf("  useEffect(() => {\n    sessionHookMountedRef.current = true;"),
    source.indexOf("  useEffect(() => {\n    onSystemPromptChange?.(systemPrompt);"),
  );
  assert.match(mountSource, /return \(\) => \{\s*sessionHookMountedRef\.current = false;/);
  // The fork triggers the load effect per session identity (AppShell keeps the
  // hook mounted across switches); upstream's mount-only [] deps would never
  // reload here. Strict Mode still works because the warm-session effect,
  // declared earlier, re-asserts the ref before this effect re-runs.
  // The cleanup closes the old session’s stream with its named reason (584e3d5e2 gave every
  // close a name): the stream must not survive a session identity switch, and the close
  // reason is what the debug panel and the runtime log read.
  assert.match(mountSource, /eventConnectionRef\.current\?\.close\("session-identity-cleanup"\);\s*\};/);
  assert.match(mountSource, /\/\/ eslint-disable-next-line react-hooks\/exhaustive-deps\s*\}, \[sessionIdentity\]\);/);
});

test("keeps one reducer-owned assistant partial and consumes Pi JSON deltas", () => {
  const connectedSource = source.slice(
    source.indexOf('case "connected"'),
    source.indexOf('case "agent_start"'),
  );
  const streamSource = source.slice(
    source.indexOf('case "message_start"'),
    source.indexOf('case "message_end"'),
  );
  const messageEndSource = source.slice(
    source.indexOf('case "message_end"'),
    source.indexOf('case "tool_execution_start"'),
  );

  assert.match(source, /createStreamingStore,[\s\S]*type ClientAssistantMessageEvent/);
  assert.match(source, /streamingStoreRef = useRef<StreamingStore \| null>\(null\)/);
  assert.match(source, /const dispatch = streamingStore\.dispatch/);
  assert.doesNotMatch(source, /streamingMessageRef/);
  assert.match(connectedSource, /dispatch\(\{ type: "end" \}\)/);
  assert.match(connectedSource, /event\.isStreaming === true/);
  assert.match(connectedSource, /agentRunningRef\.current = true/);
  assert.match(streamSource, /msg\?\.role === "assistant"[\s\S]*dispatch\(\{ type: "snapshot", message: msg \}\)/);
  assert.match(streamSource, /event\.assistantMessageEvent as ClientAssistantMessageEvent/);
  assert.match(streamSource, /dispatch\(\{ type: "delta", event: delta \}\)/);
  assert.match(streamSource, /delta\.type !== "toolcall_start" && delta\.type !== "toolcall_delta"/);
  assert.doesNotMatch(streamSource, /case "message_delta"/);
  assert.match(messageEndSource, /const completed = event\.message as AgentMessage/);
  // Transcript system messages (Pi >= 0.86 prompt and tool loadout) never enter the chat.
  assert.match(streamSource, /if \(isSystemMessageEvent\(event\)\) break;/);
  assert.match(messageEndSource, /if \(isSystemMessageEvent\(event\)\) break;/);
  assert.match(messageEndSource, /normalizeToolCalls\(completed\)/);
  assert.match(messageEndSource, /dispatch\(\{ type: "end" \}\)/);
  assert.doesNotMatch(messageEndSource, /streamState\.streamingMessage/);
});

test("restoring a running session does not clear an SSE snapshot", () => {
  const mountSource = source.slice(
    source.indexOf("// Load session on mount"),
    source.indexOf("useEffect(() => {\n    onSystemPromptChange"),
  );

  assert.match(mountSource, /dispatch\(\{ type: "resume" \}\)/);
  assert.doesNotMatch(mountSource, /dispatch\(\{ type: "start" \}\)/);
});

test("shows the latest streamed tool execution progress in the running phase", () => {
  const updateSource = source.slice(
    source.indexOf('case "tool_execution_update"'),
    source.indexOf('case "tool_execution_end"'),
  );

  // The running phase shows the progress of the frame the update describes.
  // Since Phase 7 that frame is the delta reconstruction when the update arrived
  // as a delta, and `event.partialResult` when it arrived whole (a client that
  // did not ask for deltas, the first frame of a call, a refused delta).
  assert.match(updateSource, /applied\.state\?\.partialResult \?\? event\.partialResult/);
  assert.match(updateSource, /getToolExecutionProgress\(effectivePartialResult\)/);
  assert.match(updateSource, /tools: \[\.\.\.tools\.filter\([\s\S]*?, updated\]/);
  assert.match(phaseLabelSource, /if \(latest\?\.progress\)/);
  assert.match(phaseLabelSource, /chat\.runningNamedTool[\s\S]*latest\.progress/);
});

test("reconnects active shell output to its streaming tool call", () => {
  const updateSource = source.slice(
    source.indexOf('case "tool_execution_update"'),
    source.indexOf('case "tool_execution_end"'),
  );
  const endSource = source.slice(
    source.indexOf('case "tool_execution_end"'),
    source.indexOf('case "queue_update"'),
  );

  assert.match(updateSource, /name === "bash" \|\| name === "powershell" \|\| name === CODEMODE_TOOL_NAME/);
  assert.match(updateSource, /setActiveToolResults/);
  assert.match(updateSource, /content: Array\.isArray\(content\) \? content : \[\],/);
  assert.match(endSource, /setActiveToolResults[\s\S]*next\.delete\(id\)/);
  assert.match(chatWindowSource, /const map = new Map\(activeToolResults\)/);
  assert.match(chatWindowSource, /<StreamingReply[\s\S]*streamingStore=\{streamingStore\}[\s\S]*toolResults=\{toolResultsMap\}/);
  assert.match(streamingReplySource, /<MessageView\n      message=\{streamingMessage as AgentMessage\}\n      toolResults=\{toolResults\}/);
});

test("reports a running script's newest call as its progress", () => {
  const updateSource = source.slice(
    source.indexOf('case "tool_execution_update"'),
    source.indexOf('case "tool_execution_end"'),
  );
  // A codemode snapshot has no text content, so the generic progress would stay empty.
  // The frame is the delta reconstruction where there is one (Phase 7).
  assert.match(
    updateSource,
    /name === CODEMODE_TOOL_NAME\s*\? getCodemodeProgress\(effectivePartialResult\)\s*: getToolExecutionProgress\(effectivePartialResult\)/,
  );
  assert.match(updateSource, /\?\? event\.partialResult/);
});

test("keeps calls a tool made itself out of the running tools", () => {
  // A codemode script's nested calls would otherwise show as top-level running
  // tools beside the script that made them.
  for (const [from, to] of [
    ['case "tool_execution_start"', 'case "tool_execution_update"'],
    ['case "tool_execution_update"', 'case "tool_execution_end"'],
    ['case "tool_execution_end"', 'case "queue_update"'],
  ]) {
    const caseSource = source.slice(source.indexOf(from), source.indexOf(to));
    const guard = caseSource.indexOf("if (isNestedToolExecutionEvent(event)) break;");
    assert.notEqual(guard, -1, `${from} must skip nested tool events`);
    assert.ok(guard < caseSource.indexOf("const id = event.toolCallId"), `${from} must skip them before using the id`);
  }
  assert.match(source, /import \{ AGENT_EVENT_HEARTBEAT_MS, isNestedToolExecutionEvent, isSystemMessageEvent \} from "@\/lib\/agent-event-wire";/);
});

test("plays the enabled sound once when an extension dialog appears over an empty slot", () => {
  const soundSource = chatWindowSource.slice(
    chatWindowSource.indexOf("const surfaced = "),
    chatWindowSource.indexOf("}, [completionNotificationsEnabled, extensionDialog]);"),
  );
  assert.match(chatWindowSource, /extensionDialogShownRef = useRef\(false\)/);
  // A dialog queued behind another surfaces right after the user answers that one,
  // so only the transition from no dialog to a dialog sounds.
  assert.match(soundSource, /const surfaced = Boolean\(extensionDialog\) && !extensionDialogShownRef\.current;/);
  assert.match(soundSource, /extensionDialogShownRef\.current = Boolean\(extensionDialog\);\s+if \(!completionNotificationsEnabled \|\| !surfaced\) return;/);
  assert.match(soundSource, /playDoneSoundRef\.current\(\)/);
});

test("queues extension dialogs and custom panels by request id instead of sharing one slot", () => {
  const extensionRequestSource = source.slice(
    source.indexOf("  const handleExtensionUiRequest = useCallback"),
    source.indexOf("  const settleUiStage = useCallback"),
  );
  const respondSource = source.slice(
    source.indexOf("  const respondToExtensionUi = useCallback"),
    source.indexOf("  const sendExtensionCustomInput = useCallback"),
  );
  const closedSource = source.slice(
    source.indexOf('      case "extension_ui_closed":'),
    source.indexOf("  handleAgentEventRef.current = handleAgentEvent;"),
  );

  assert.match(
    source,
    /import \{\s+enqueueExtensionUiRequest,\s+removeExtensionUiRequest,\s+retainExtensionUiRequests,\s+upsertExtensionUiRequest,\s+\} from "@\/lib\/extension-ui-queue"/,
  );
  // A (re)connect drops what the server no longer holds; its replay follows.
  const connectedSource = source.slice(source.indexOf('      case "connected": {'), source.indexOf('      case "agent_start":'));
  assert.match(connectedSource, /const pending = new Set\(event\.pendingExtensionUiIds as string\[\]\);/);
  assert.match(connectedSource, /setExtensionDialogs\(\(queue\) => retainExtensionUiRequests\(queue, pending\)\);/);
  assert.match(connectedSource, /setExtensionCustomUis\(\(queue\) => retainExtensionUiRequests\(queue, pending\)\);/);
  assert.match(source, /const \[extensionDialogs, setExtensionDialogs\] = useState<ExtensionUiDialogRequest\[\]>\(\[\]\)/);
  assert.match(source, /const \[extensionCustomUis, setExtensionCustomUis\] = useState<ExtensionUiCustomRequest\[\]>\(\[\]\)/);
  assert.doesNotMatch(source, /setExtensionDialog\(|setExtensionCustomUi\(/);
  assert.match(
    extensionRequestSource,
    /case "editor":\s+setExtensionDialogs\(\(queue\) => enqueueExtensionUiRequest\(queue, request\)\)/,
  );
  // A custom panel re-renders under its id: replace it where it stands, drop it on close.
  assert.match(
    extensionRequestSource,
    /case "custom":\s+setExtensionCustomUis\(\(queue\) => request\.closed\s+\? removeExtensionUiRequest\(queue, request\.id\)\s+: upsertExtensionUiRequest\(queue, request\)\)/,
  );
  assert.match(respondSource, /setExtensionDialogs\(\(queue\) => removeExtensionUiRequest\(queue, request\.id\)\)/);
  assert.match(closedSource, /setExtensionDialogs\(\(queue\) => removeExtensionUiRequest\(queue, event\.id as string\)\)/);
  // The hook keeps exposing what is on screen under the old names, plus how many wait behind it.
  assert.match(source, /const extensionDialog = extensionDialogs\[0\] \?\? null;/);
  assert.match(source, /const waitingExtensionDialogCount = Math\.max\(0, extensionDialogs\.length - 1\);/);
  assert.match(source, /const extensionCustomUi = extensionCustomUis\[0\] \?\? null;/);
  assert.match(source, /const waitingExtensionCustomUiCount = Math\.max\(0, extensionCustomUis\.length - 1\);/);
  assert.match(source, /notices: noticeState\.visible, addNotice, extensionDialog, waitingExtensionDialogCount, extensionCustomUi, waitingExtensionCustomUiCount,/);
  assert.match(chatWindowSource, /notices, extensionDialog, waitingExtensionDialogCount, extensionCustomUi, waitingExtensionCustomUiCount,/);
});

test("drops queued extension UI when a tool change rebuilds the wrapper", () => {
  const setToolsSource = source.slice(
    source.indexOf("  const handleToolPresetChange = useCallback"),
    source.indexOf("  const scrollToMessage = useCallback"),
  );
  // The old wrapper closes its event stream before cancelling its pending requests,
  // so their extension_ui_closed events never reach this hook.
  assert.match(
    setToolsSource,
    /if \(activeSessionId !== sid \|\| result\?\.recreated\) \{[\s\S]*?closeEvents\(\);[\s\S]*?setExtensionDialogs\(\[\]\);\s+setExtensionCustomUis\(\[\]\);[\s\S]*?maintainEventsConnected\(activeSessionId\)/,
  );
  // A tool change that keeps the wrapper keeps its pending requests on screen.
  const unconditional = setToolsSource.slice(setToolsSource.indexOf("      setSlashCommands([]);"));
  assert.doesNotMatch(unconditional, /setExtensionDialogs|setExtensionCustomUis/);
});

test("suppresses sounds and browser attention for the active subagent session", () => {
  const completionSource = appShellSource.slice(
    appShellSource.indexOf("  const handleAgentEnd = useCallback"),
    appShellSource.indexOf("  const handleAttentionNeeded = useCallback"),
  );
  const attentionSource = appShellSource.slice(
    appShellSource.indexOf("  const handleAttentionNeeded = useCallback"),
    appShellSource.indexOf("  const handleAutoName = useCallback"),
  );

  // Subagents and side chats (C1) are family members, not chats of their own.
  assert.match(chatWindowSource, /completionNotificationsEnabled = !isHiddenRelation\(session\?\.relation\)/);
  assert.match(chatWindowSource, /completionNotificationsEnabled && soundEnabledRef\.current/);
  assert.match(chatWindowSource, /!completionNotificationsEnabled \|\| !surfaced/);
  // A subagent's ending announces nothing anywhere: the chat's end handler adds no
  // notification at all now, and the server's announcer skips the same family members.
  assert.doesNotMatch(completionSource, /notifyTaskCompletion/, "the page announces a finished run nowhere");
  assert.match(attentionSource, /if \(isHiddenRelation\(selectedSession\?\.relation\)\) return;/);
});

test("routes blocking extension requests through deduplicated browser attention notifications", () => {
  const completionSource = appShellSource.slice(
    appShellSource.indexOf("  const handleAgentEnd = useCallback"),
    appShellSource.indexOf("  const handleAttentionNeeded = useCallback"),
  );
  const extensionRequestSource = source.slice(
    source.indexOf("  const handleExtensionUiRequest = useCallback"),
    source.indexOf("  const settleUiStage = useCallback"),
  );
  const attentionSource = appShellSource.slice(
    appShellSource.indexOf("  const handleAttentionNeeded = useCallback"),
    appShellSource.indexOf("  const handleAutoName = useCallback"),
  );

  assert.match(
    extensionRequestSource,
    /isBlockingExtensionUiRequest\(request\)[\s\S]*?onAttentionNeeded\?\.\(request\)/,
  );
  assert.match(chatWindowSource, /onAttentionNeeded, onSessionCreated/);
  // A finished task is announced by the server (lib/task-completion-server.ts: Notification
  // Center, the phone push, ntfy). The banner the page added next to those channels is gone —
  // one run landing twice read as a bug — so the only browser notification around this handler
  // is the extension UI's "needs you" notice, which has its own dedupe and its own tag.
  assert.doesNotMatch(completionSource, /notifyTaskCompletion|sendSafariNotification/);
  const completionHandler = completionSource.slice(0, completionSource.indexOf("useScheduledRunNotifications"));
  assert.doesNotMatch(completionHandler, /shouldShowBrowserNotification\(\)/, "the chat's end handler raises no notification");
  assert.doesNotMatch(completionSource, /pushActive/);
  assert.match(attentionSource, /shouldShowBrowserNotification\(\)/);
  assert.match(attentionSource, /claimExtensionAttentionNotification\(request, notifiedAttentionRequestIdsRef\.current\)/);
  assert.match(attentionSource, /tag: `pi-extension-ui:\$\{request\.id\}`/);
  assert.match(appShellSource, /onAttentionNeeded=\{handleAttentionNeeded\}/);
});

test("keeps live following cancellable when the user scrolls away from the tail", () => {
  const streamUpdateSource = source.slice(
    source.indexOf('case "message_start"'),
    source.indexOf('case "message_end"'),
  );
  const scrollHandlerSource = source.slice(
    source.indexOf("const handleScrollPositionChange"),
    source.indexOf("// Load session on mount"),
  );
  const scrollToBottomSource = source.slice(
    source.indexOf("const scrollToBottom"),
    source.indexOf("const currentModel"),
  );

  assert.match(source, /const liveFollowFrameRef = useRef<number \| null>\(null\)/);
  assert.match(source, /const previousScrollTopRef = useRef\(0\)/);
  assert.match(source, /const wasAttached = isNearBottomRef\.current;[\s\S]*?const isAttached = getLiveFollowAttached\([\s\S]*?wasAttached,[\s\S]*?previousScrollTopRef\.current,[\s\S]*?scrollTop,[\s\S]*?clientHeight,[\s\S]*?scrollHeight/);
  // The tail is the only follow rule, running or not: the scroll handler has no
  // running-agent tolerance widening and never scrolls the viewport itself. Scrolling
  // near the bottom mid-run leaves the view where the reader put it.
  assert.doesNotMatch(scrollHandlerSource, /CHAT_SCROLL_REATTACH_TOLERANCE|CHAT_SCROLL_TAIL_TOLERANCE|isAgentRunning|followCatchUpRef|scrollToBottom\(/);
  assert.match(source, /previousScrollTopRef\.current = scrollTop/);
  assert.match(scrollToBottomSource, /const container = scrollContainerRef\.current;\s*if \(!container\) return;/);
  assert.match(scrollToBottomSource, /container\.scrollTo\(\{ top: Math\.max\(0, container\.scrollHeight \+ pendingBandDelta\), behavior \}\);\s*previousScrollTopRef\.current = container\.scrollTop;/);
  assert.doesNotMatch(scrollToBottomSource, /scrollIntoView/);
  assert.match(streamUpdateSource, /liveFollowFrameRef\.current === null/);
  // The stream follow answers to two owners of the scrollport, not one: the reader's tail
  // (isNearBottom) AND the pinned prompt row (promptAnchorActiveRef, armed at the send). A band
  // growth ("Waiting for model…") on a fitting phone page leaves the page at the tail by the
  // stale at-tail reading, and the follow's scroll to the new bottom slides the prompt the
  // reader just sent off its pixels - the measured 41px jump at the phase line.
  assert.match(streamUpdateSource, /!pendingScrollToUserRef\.current && !promptAnchorActiveRef\.current && isNearBottomRef\.current && liveFollowFrameRef\.current === null/);
  // The follow pins the tail for a viewport already AT the tail: an instant write,
  // never an animated chase. The "near bottom -> glide/snap to the bottom" behavior
  // (the 96 px reattach band, the smooth catch-up, followCatchUpRef) is removed on
  // purpose - desktop jump, mobile glide, both the reader's report. The
  // scroll-to-latest button is the explicit way back.
  assert.match(streamUpdateSource, /requestAnimationFrame\(\(\) => \{[\s\S]*?liveFollowFrameRef\.current = null;[\s\S]*?if \(isNearBottomRef\.current && !promptAnchorActiveRef\.current\) scrollToBottom\("auto"\)/);
  assert.doesNotMatch(source, /followCatchUpRef/);
  assert.doesNotMatch(source, /CHAT_SCROLL_REATTACH_TOLERANCE/);
  assert.match(scrollHandlerSource, /cancelAnimationFrame\(liveFollowFrameRef\.current\)/);
  assert.match(source, /previousScrollTopRef\.current = container\.scrollTop;\s*container\.addEventListener\("scroll", handleScrollPositionChange/);
  assert.doesNotMatch(source, /SCROLL_BOTTOM_THRESHOLD|completionScrollAllowedRef|ignoreProgrammaticScrollUntilRef/);
});

test("restores an in-page session viewport without the default tail jump", () => {
  assert.match(source, /const initialScrollDoneRef = useRef\(Boolean\(opts\.deferInitialScroll\)\)/);
  assert.match(source, /const scrollToMessage = useCallback\(\(element: HTMLElement, viewportOffset = 16\)/);
  assert.match(source, /container\.scrollTop\s+- viewportOffset/);
  assert.match(chatWindowSource, /deferInitialScroll: Boolean\(pendingScrollRestore\)/);
  assert.match(chatWindowSource, /isScrollAtTail\(container\.scrollTop, container\.clientHeight, container\.scrollHeight\)/);
  assert.match(chatWindowSource, /findChatScrollAnchor\(/);
  assert.match(chatWindowSource, /while \(hasMore && before && !controller\.signal\.aborted\)/);
  assert.match(chatWindowSource, /context\.oldestEntryId === position\.oldestEntryId/);
  assert.match(chatWindowSource, /if \(!context\) \{\s*reveal = false;\s*scrollToBottom\("instant"\);\s*setPendingScrollRestore\(null\);/);
  // Every way out of the walk reveals the transcript. The list is `visibility: hidden` while the
  // walk pages toward the anchor row, and `loadContext` answers a 404, a runtime outage, a dead
  // socket or its own deadline by THROWING: with the reveal on the happy path only, the exception
  // left the conversation an empty box — header, task card and composer painted normally, no
  // spinner and no Retry — for as long as the session stayed open. A walk that fails is a scroll
  // that did not happen, never a lost conversation.
  assert.match(chatWindowSource, /\}\s*catch\s*\{[\s\S]*?\} finally \{[\s\S]*?if \(lock\?\.owner\(\) === token\) \{[\s\S]*?lock\.finish\(token\);[\s\S]*?if \(reveal && !controller\.signal\.aborted\) \{\s*scrollToBottom\("instant"\);\s*setPendingScrollRestore\(null\);/);
  assert.match(chatWindowSource, /scrollToMessage\(element, position\.anchorOffset\)/);
  assert.match(chatWindowSource, /visibility: pendingScrollRestore && !loading \? "hidden" : undefined/);
});

test("keeps a newly sent user message at the top while its response starts", () => {
  const streamUpdateSource = source.slice(
    source.indexOf('case "message_start"'),
    source.indexOf('case "message_end"'),
  );
  const userScrollSource = source.slice(
    source.indexOf("const scrollUserMsgToTop"),
    source.indexOf("const handleScrollPositionChange"),
  );
  const scrollEffectSource = source.slice(
    source.indexOf("useLayoutEffect(() => {\n    if (messages.length > 0)"),
    source.indexOf("// Load model list"),
  );

  assert.match(streamUpdateSource, /!pendingScrollToUserRef\.current && !promptAnchorActiveRef\.current && isNearBottomRef\.current/);
  assert.match(source, /const \[promptAnchorActive, setPromptAnchorActive\] = useState\(false\)/);
  assert.match(source, /pendingScrollToUserRef\.current = true;\s*startTransition\(\(\) => \{[\s\S]{0,400}?setPromptAnchorActive\(true\)/);
  assert.match(userScrollSource, /const targetTop = Math\.min\(Math\.max\(0, elAbsTop - 16\), maxScrollTop\)/);
  assert.match(userScrollSource, /cancelAnimationFrame\(liveFollowFrameRef\.current\)/);
  assert.match(userScrollSource, /isNearBottomRef\.current = true/);
  assert.match(userScrollSource, /previousScrollTopRef\.current = targetTop/);
  assert.match(userScrollSource, /container\.scrollTo\(\{ top: targetTop, behavior: "auto" \}\)/);
  assert.match(scrollEffectSource, /pendingScrollToUserRef\.current = false;[\s\S]*?scrollUserMsgToTop\(\)/);
  assert.match(chatWindowSource, /const contentEnd = spacer\.getBoundingClientRect\(\)\.top[\s\S]*?getPromptAnchorSpacerHeight\([\s\S]*?targetTop,[\s\S]*?contentEnd,[\s\S]*?container\.clientHeight/);
  assert.match(chatWindowSource, /<div ref=\{promptAnchorSpacerRef\} aria-hidden="true" \/>/);
  assert.match(chatWindowSource, /const promptAnchorAdjustmentDoneRef = useRef\(false\)/);
  assert.match(chatWindowSource, /promptAnchorAdjustmentDoneRef\.current = false/);
  assert.match(chatWindowSource, /const isInitialMeasurement = !promptAnchorAdjustmentDoneRef\.current;[\s\S]*?promptAnchorAdjustmentDoneRef\.current = true;[\s\S]*?if \(needsInitialAdjustment\) scrollUserMsgToTop\(\)/);
});

test("keeps prompt anchor measurement outside the React update cycle", () => {
  const anchorEffectStart = chatWindowSource.indexOf(
    "useLayoutEffect(() => {\n    const spacer = promptAnchorSpacerRef.current;",
  );
  assert.notEqual(anchorEffectStart, -1);
  const anchorLifecycleEffectSource = chatWindowSource.slice(
    anchorEffectStart,
    chatWindowSource.indexOf("  const artifactSend = useCallback", anchorEffectStart),
  );
  assert.notEqual(chatWindowSource.indexOf("  const artifactSend = useCallback", anchorEffectStart), -1,
    "the anchor lifecycle effect ends where the streaming subscriber takes over its beat");

  assert.doesNotMatch(anchorLifecycleEffectSource, /\bset[A-Z][A-Za-z0-9]*\s*\(/);
  assert.doesNotMatch(chatWindowSource, /setPromptAnchorSpacer|useState[^\n]*promptAnchorSpacer/);
  assert.doesNotMatch(chatWindowSource, /streamState\.streamingMessage/);
  assert.match(anchorLifecycleEffectSource, /spacer\.style\.height = nextPromptAnchorSpacerHeight > 0/);
  assert.match(anchorLifecycleEffectSource, /promptAnchorUpdateRef\.current = updatePromptAnchorSpacer/);
  assert.match(anchorLifecycleEffectSource, /new ResizeObserver\(schedulePromptAnchorMeasure\)/);
  assert.match(anchorLifecycleEffectSource, /observer\?\.observe\(messageContent\)/);
  assert.match(anchorLifecycleEffectSource, /if \(disposed \|\| promptAnchorMeasureFrameRef\.current !== null\) return/);
  assert.match(anchorLifecycleEffectSource, /promptAnchorMeasureFrameRef\.current = requestAnimationFrame\(\(\) => \{\s*promptAnchorMeasureFrameRef\.current = null;\s*updatePromptAnchorSpacer\(\)/);
  assert.match(anchorLifecycleEffectSource, /disposed = true;[\s\S]*?promptAnchorUpdateRef\.current === updatePromptAnchorSpacer[\s\S]*?cancelAnimationFrame\(promptAnchorMeasureFrameRef\.current\)/);
  const streamingSyncEffectSource = streamingReplySource.slice(
    streamingReplySource.indexOf("useLayoutEffect(() => {"),
    streamingReplySource.indexOf("useArtifactPublisher("),
  );
  assert.match(streamingSyncEffectSource, /streamLayoutRef\.current\?\.\(\);\s*\}, \[streamingMessage, streamLayoutRef\]\)/,
    "the anchor spacer re-measures on the streamed reply's own layout, in the subscriber, not in the chat page");
  assert.doesNotMatch(streamingSyncEffectSource, /\bset[A-Z][A-Za-z0-9]*\s*\(/);
  assert.match(chatWindowSource, /<div ref=\{messageContentRef\}[^>]*style=\{\{/);
});

test("sizes the floating-composer spacer without a React render", () => {
  assert.match(chatWindowSource, /<div ref=\{promptAnchorSpacerRef\} aria-hidden="true" \/>\s*<div ref=\{composerOverlaySpacerRef\} aria-hidden="true" \/>/);
  // Upstream's state-driven spacer (bottomComposerHeight) made streaming
  // scroll-follow jitter; the overlay spacer is written from the observer.
  assert.doesNotMatch(chatWindowSource, /bottomComposer(?:Ref|Height|ScrollFrameRef)/);
  // The spacer is painted on a curve and the scrollport is left alone: the composer band grows
  // **over** the transcript, so the conversation keeps every pixel the reader was reading. The old
  // shape moved the scrollport by the spacer's delta, which at the tail is the same write as
  // `scrollTop = scrollHeight` — the text slid up on the gesture and back down on its reversal.
  // `lib/chat-composer-follow.test.mjs` owns the arithmetic and
  // `components/ChatWindow.composer-follow.test.mjs` the wiring; the two facts below are what this
  // test has always been about — no React render, and the tail keeps its room.
  assert.match(chatWindowSource, /createComposerSpacerFollow\(/);
  assert.match(chatWindowSource, /spacer\.style\.height = `\$\{step\.height\}px`/);
  assert.doesNotMatch(chatWindowSource, /container\.scrollTop \s*[+*-]=/,
    "a composer band change moves the conversation by nothing");
  assert.match(chatWindowSource, /if \(composerRidingTailRef\.current\) container\.scrollTop = container\.scrollHeight;/);
  // chat-composer-overlay only carries the fade above the composer; the positioning classes are what matter.
  assert.match(chatWindowSource, /className=\{isEmptyNew \? "relative shrink-0" : "chat-composer-overlay absolute inset-x-0 z-20"\}/);
});

test("keeps a detached viewport in place when streaming completes", () => {
  const scrollEffectSource = source.slice(
    source.indexOf("useLayoutEffect(() => {\n    if (messages.length > 0)"),
    source.indexOf("// Load model list"),
  );

  assert.match(scrollEffectSource, /!agentRunningRef\.current && isNearBottomRef\.current[\s\S]*?scrollToBottom\("auto"\)/);
  assert.doesNotMatch(scrollEffectSource, /\|\|/);
  assert.match(source, /addEventListener\("scroll", handleScrollPositionChange/);
});

test("auto-compact slash command toggles session auto-compaction", async () => {
  const commandSource = source.slice(
    source.indexOf('case "auto-compact"'),
    source.indexOf('case "reload"'),
  );
  assert.ok(commandSource.length > 0, "auto-compact case not found before reload case");
  assert.match(commandSource, /sendAgentCommand<AgentStateResponse>\(sid, \{\s*type: "get_state"\s*\}\)/);
  assert.match(commandSource, /!\(liveState\?\.autoCompactionEnabled \?\? true\)/);
  assert.match(commandSource, /sendAgentCommand\(sid, \{\s*type: "set_auto_compaction",\s*enabled: nextEnabled,\s*\}\)/);
  // The result lands in `automation`, the same state the composer gear reads;
  // get_state paths keep it mirrored through syncLiveModel().
  assert.match(commandSource, /setAutomation\(\(prev\) => \(\{ \.\.\.prev, autoCompactionEnabled: nextEnabled \}\)\)/);
  assert.doesNotMatch(commandSource, /!autoCompactionEnabled/);
  assert.doesNotMatch(source, /setAutoCompactionEnabled/, "a second auto-compaction state drifts from the gear");
  assert.match(source, /syncAutomation\(state\);/);
  const automationSource = await jitiSource(new URL("./useSessionAutomation.ts", import.meta.url));
  assert.match(automationSource, /autoCompactionEnabled: state\?\.autoCompactionEnabled \?\? prev\.autoCompactionEnabled/);
});

test("keeps the compaction control reachable while a turn is auto-compacting", () => {
  // Auto-compaction starts mid-turn, so `isStreaming` (sessionBusy) is already true. Hiding
  // the control behind `!isStreaming` left only the generic stop button, which aborts the
  // whole prompt instead of the compaction.
  // Manual compaction moved into the composer's `+` menu (the card row carries only the `+`,
  // the prompt and Send), where a running compaction keeps its own row, guarded only by
  // isCompacting so it shows whether or not a turn is streaming.
  const controlBlock = composerPlusMenuSource.slice(
    composerPlusMenuSource.indexOf("{isCompacting && onAbortCompaction && ("),
    composerPlusMenuSource.indexOf("{session && (session.automation || onCompact) && ("),
  );

  assert.ok(controlBlock.length > 0, "the `+` menu carries a running compaction's Stop");
  assert.doesNotMatch(controlBlock, /!isStreaming/);
  assert.match(controlBlock, /onSelect=\{\(\) => \{ onAbortCompaction\(\); close\(\); \}\}/);
  // The `+` itself wears the state, so the control is findable while the menu is closed.
  assert.match(composerPlusMenuSource, /data-compacting=\{isCompacting \? "true" : undefined\}/);
  // The composer hands the handler down, and starting one is offered only when nothing runs.
  assert.match(chatInputSource, /onAbortCompaction=\{onAbortCompaction\}/);
  assert.match(chatInputSource, /const canCompactNow = Boolean\(onCompact && !isStreaming && !isCompacting\)/);
});

test("the model list is requested after the session's opening read, with a bounded wait", () => {
  const openSource = source.slice(
    source.indexOf("// Load session on mount and whenever the stable ChatWindow changes identity."),
    source.indexOf("// Load the model list with bounded retries"),
  );
  const modelsSource = source.slice(
    source.indexOf("// Load the model list with bounded retries"),
    source.indexOf("}, [loadModels, modelsRefreshKey]);"),
  );
  // The load effect must come first: both run in the same commit, in declaration order.
  assert.ok(openSource.includes("sessionOpenLoadRef.current = openLoad;"));
  assert.ok(openSource.indexOf("sessionOpenLoadRef.current = null;") < openSource.indexOf("if (session) {"));
  assert.match(modelsSource, /const openLoad = sessionOpenLoadRef\.current;/);
  assert.match(modelsSource, /Promise\.race\(\[openLoad\.catch\(\(\) => \{\}\), delay\(MODELS_AFTER_SESSION_MAX_WAIT_MS\)\]\)/);
  assert.ok(modelsSource.indexOf("Promise.race") < modelsSource.indexOf("await loadModels(controller.signal)"));
});

test("shows a run the server says has stopped, and clears it at every run boundary", () => {
  // The server owns the liveness clock (lib/agent-run-liveness.ts); the client mirrors it.
  const eventSource = source.slice(
    source.indexOf("const handleAgentEvent = useCallback"),
    source.indexOf("const handleSend = useCallback"),
  );
  assert.match(source, /const \[runStall, setRunStall\] = useState<AgentRunStall \| null>\(null\)/);
  assert.match(eventSource, /case "agent_stalled":/, "the event must have a case, or the wire forwards it into silence");
  assert.match(eventSource, /chat\.stalledNotice/, "the notice is what makes a user press Stop");

  // The mirror is the silence, taken from the wire with its start (lib/chat-run-stall.ts):
  // a state read reports the silence **now**, and the first event that says the run moved
  // clears the line without waiting for a read. A run continued by a steer, a drained queued
  // prompt, a retry or a subagent report has no second `agent_start` to reset the line, so
  // the progress rule is the only thing that tells its turns apart.
  assert.match(source, /runStallFromLiveness\(state\?\.runLiveness, Date\.now\(\)\)/);
  assert.match(eventSource, /setRunStall\(runStallFromNotice\(event, Date\.now\(\)\)\)/);
  assert.match(eventSource, /if \(isAgentProgressEvent\(event\)\) \{\s*if \(runStallRef\.current !== null\) \{\s*runStallRef\.current = null;\s*setRunStall\(null\);/,
    "a live turn's own token drops the stall, on the same rule the watchdog counts by");
  assert.match(source, /isSameRunStall\(previous, next\) \? previous : next/,
    "the read's mirror is identity-compared, so a reconciliation costs no re-render");

  // Every boundary that ends a run drops the stall, so a finished session never reads as stuck.
  const settledSource = source.slice(source.indexOf('case "agent_start"'), source.indexOf('case "prompt_error"'));
  assert.match(settledSource, /case "agent_start":[\s\S]*?setRunStall\(null\)/);
  assert.match(settledSource, /case "agent_end":[\s\S]*?setRunStall\(null\)/);
  assert.match(settledSource, /case "agent_settled":[\s\S]*?setRunStall\(null\)/);
  assert.match(settledSource, /case "prompt_done":[\s\S]*?setRunStall\(null\)/);

  // A page that reloads mid-run, and the periodic reconciliation of a missed event, learn
  // the stall from `get_state` — not only from an event that already went by.
  const reconcileSource = source.slice(
    source.indexOf("const reconcileAgentState = useCallback"),
    source.indexOf("// Recovery net for missed SSE events"),
  );
  assert.match(reconcileSource, /syncRunStall\(state\)/, "reconnect and the 15s poll must see a stalled run");
  assert.match(source, /const syncRunStall = useCallback/, "one place decides what a state read says about silence");
  assert.match(source, /runLiveness\?: AgentRunLiveness \| null;/);
});

test("widget state is ordered by the server's stamp, not by which frame arrives last", () => {
  // The lost-update pair: a setWidget event that lands after a state read is newer, and the
  // read arriving late must not paint its snapshot back over the live frame; a replayed old
  // event must not undo a newer accepted snapshot either. Both directions are decided by
  // the per-key generation the server stamps on events, clears and state reads.
  assert.match(source, /if \(applied !== undefined && request\.widgetGeneration <= applied\) break;/);
  assert.match(source, /widgetStampsRef\.current\.set\(request\.widgetKey, request\.widgetGeneration\)/);
  assert.match(source, /mergeSnapshotWidgets\(previous, incoming, state\.widgetGenerations, widgetStampsRef\.current\)/);
  assert.match(source, /widgetStampsRef\.current\.clear\(\);/, "a session switch starts the stamps with the new conversation");
  assert.ok(!/if \(state\.extensionWidgets !== undefined\) setExtensionWidgets\(state\.extensionWidgets/.test(source),
    "no wholesale snapshot replacement is left");
});

test("Send Later publishes the waiting task without waiting for configured tools", () => {
  const sendLaterSource = source.slice(
    source.indexOf("  const handleSendLater = useCallback"),
    source.indexOf("  const executeBash = useCallback"),
  );
  const createIndex = sendLaterSource.indexOf("const createdTask = await createSendLaterTask");
  const publishIndex = sendLaterSource.indexOf("upsertScheduledTask(createdTask.task)");
  const reconcileIndex = sendLaterSource.indexOf("const liveTools = await loadTools(targetSessionId)");

  assert.ok(createIndex >= 0, "creates the scheduled task");
  assert.ok(publishIndex > createIndex, "publishes the task after creation");
  assert.ok(reconcileIndex > publishIndex, "loads configured tools only after publishing the waiting task");
  assert.doesNotMatch(
    sendLaterSource.slice(createIndex, publishIndex),
    /await loadTools\(targetSessionId\)/,
    "the user-facing Send Later path must not wait for get_tools",
  );
  assert.match(sendLaterSource, /scheduledApi\.update\(createdTask\.task\.id,\s*\{[\s\S]*?toolPreset: resolvedPreset/);
  assert.match(sendLaterSource, /acknowledgeUnattendedWrites: true/);
});

test("Send Later opens a new session before moving its prompt into the dock", () => {
  const sendLaterSource = source.slice(
    source.indexOf("  const handleSendLater = useCallback"),
    source.indexOf("  const handleSendNowTask = useCallback"),
  );
  const reserveIndex = sendLaterSource.indexOf("targetSessionId = await targetSessionPromise;");
  const promoteIndex = sendLaterSource.indexOf("promoteNewSession(targetSessionId, 0, message);");
  const transitionFrameIndex = sendLaterSource.indexOf("requestAnimationFrame(() => resolve())", promoteIndex);
  const entranceIndex = sendLaterSource.indexOf("armPromptEntrance(optimisticKey)");
  const optimisticIndex = sendLaterSource.indexOf("setSendLaterOptimistic({");
  const createIndex = sendLaterSource.indexOf("const createdTask = await createSendLaterTask");
  const retireIndex = sendLaterSource.indexOf("setSendLaterOptimistic(null);\n      void refreshScheduledTasks()");

  assert.ok(reserveIndex >= 0 && reserveIndex < promoteIndex && promoteIndex < transitionFrameIndex
    && transitionFrameIndex < entranceIndex && entranceIndex < optimisticIndex && optimisticIndex < createIndex,
  "reserve and promote the new session, let its UI transition render, then animate the Send Later prompt into its dock row before creating the task");
  assert.match(sendLaterSource, /const targetSessionPromise = targetSessionId[\s\S]*?: ensureNewSession\(\);/,
    "a provisional page reserves one durable conversation for all scheduled prompts from that page");
  assert.match(sendLaterSource, /sessionId: targetSessionId,/,
    "the task names the conversation reserved for this page");
  assert.ok(retireIndex > createIndex, "the real card replaces the optimistic row in place");
  assert.match(sendLaterSource, /source === "edit" \? Promise\.resolve\(\) : armPromptEntrance/,
    "a schedule from the prompt's own row skips the flight, as a normal edit send does");
  assert.match(sendLaterSource, /} catch \(error\) \{[\s\S]*?setSendLaterOptimistic\(null\);\s*clearPromptEntrance\(\);/,
    "a refusal folds the row away and opens the gate, so the words return to the box");
});

test("Send now on a folder-targeted task: the row is the click's answer, the run follows it", () => {
  // Expected beats: click -> card retires (in flight) -> the prompt is the conversation's row
  // with "Sending prompt..." -> the conversation opens and the page promotes -> the task is
  // retargeted -> "Waiting for model..." as the run starts. No waiting card in between, and
  // the delivered entry merges with this row (its words), so the prompt prints once.
  const sendNowSource = source.slice(
    source.indexOf("  const handleSendNowTask = useCallback"),
    source.indexOf("  const executeBash = useCallback"),
  );
  const inFlightIndex = sendNowSource.indexOf("setSendNowInFlight(sendNowInFlightRef.current);");
  const rowIndex = sendNowSource.indexOf("setMessages((prev) => [...prev, userMsg]);");
  const phaseIndex = sendNowSource.indexOf('{ kind: "sending_prompt" }');
  const sessionIndex = sendNowSource.indexOf("const sid = await ensureNewSession();");
  const promoteIndex = sendNowSource.indexOf("promoteNewSession(sid, 1, promptText);");
  const updateIndex = sendNowSource.indexOf("await scheduledApi.update(task.id, { targetSessionId: sid });");
  // The hook carries the beats twice over (a row targeting THIS conversation skips the
  // session-opening below); the last occurrences are the folder branch's own order.
  const waitingIndex = sendNowSource.lastIndexOf('{ kind: "waiting_model" }');
  const runIndex = sendNowSource.lastIndexOf("const { run } = await scheduledApi.run(task.id);");
  assert.ok(inFlightIndex >= 0 && inFlightIndex < sessionIndex,
    "the card retires at the click: the task is in flight before the conversation is opened");
  assert.ok(rowIndex >= 0 && rowIndex < sessionIndex && phaseIndex < sessionIndex,
    "the prompt lands as the conversation's own row with Sending prompt... before any session work");
  assert.ok(sessionIndex < promoteIndex && promoteIndex < updateIndex && updateIndex < waitingIndex && waitingIndex < runIndex,
    "open, promote, retarget, then Waiting for model... at the run boundary - the ordinary send's order");
  assert.match(sendNowSource, /catch \(error\) \{[\s\S]*?settleInFlight\(\);[\s\S]*?if \(!pageMoved && !currentPageMoved\) takeBackRow\(\);[\s\S]*?throw error;/,
    "a failed send takes the row back (only while this page still owns it) and the card returns with the task");
  // The merge rule: the page's row and the run's entry are the same words.
  assert.match(source, /const deliveredText = userPromptTextOf\(delivered\)\.trim\(\);/,
    "a delivered user entry matches the optimistic Send-now row by its words");
  assert.match(source, /pendingIsThisDelivery && lastRendered\?\.role === "user"/,
    "the match consumes the adjacent row: the prompt prints once and the tail slot takes the entry id");
});

test("a folder-targeted schedule promotes its reserved conversation before task creation", () => {
  // The task names the conversation this page reserved. The provisional page is promoted
  // at the ordinary-send lifecycle boundary, before the scheduler API call, while the
  // waiting card is still published only after task creation succeeds.
  const sendLaterSource = source.slice(
    source.indexOf("  const handleSendLater = useCallback"),
    source.indexOf("  const handleSendNowTask = useCallback"),
  );
  assert.match(sendLaterSource, /sessionId: targetSessionId,/,
    "the task names this page's reserved conversation");
  const promoteIndex = sendLaterSource.indexOf("promoteNewSession(targetSessionId, 0, message);");
  const createIndex = sendLaterSource.indexOf("const createdTask = await createSendLaterTask");
  const publishIndex = sendLaterSource.indexOf("upsertScheduledTask(createdTask.task);");
  assert.ok(promoteIndex >= 0 && promoteIndex < createIndex && createIndex < publishIndex,
    "the page promotes before task creation, and the waiting card is published only after creation succeeds");
  assert.match(sendLaterSource, /if \(!session && isNew[\s\S]*?sessionPropIdRef\.current === null\)/,
    "promotion is restricted to the still-owned provisional New Session page");
});

test("the stream follow never scrolls the pinned prompt row", () => {
  // The phone's report: "after displaying Waiting for model…, about 1 second later, the prompt
  // box moves up slightly". The band grows (the phase line), the spacer opens below, and the
  // stream follow - reading a stale at-tail state - scrolls the new bottom into view, sliding
  // every row up under the pinned prompt. While the prompt anchor is active the follow is off:
  // the pinned row owns the scrollport; the band's growth belongs to the band.
  assert.match(
    source,
    /if \(!pendingScrollToUserRef\.current && !promptAnchorActiveRef\.current && isNearBottomRef\.current\)/,
    "the follow's schedule is gated on the anchor, beside the row-ownership gate",
  );
  assert.match(source, /liveFollowSchedulerRef\.current\?\.schedule\([\s\S]*?sessionGenerationRef\.current/);
  assert.match(
    source,
    /if \(isNearBottomRef\.current && !promptAnchorActiveRef\.current\) scrollToBottom\("auto"\);/,
    "the deferred follow re-checks the anchor at the frame, not only at the event",
  );
  // The ref tracks the state at every site, synchronously: a stream event between the click and
  // the state commit must read the truth, not the pre-click value.
  const armed = source.match(/setPromptAnchorActive\(true\);\s*\n\s*promptAnchorActiveRef\.current = true;/g) ?? [];
  assert.equal(armed.length, 2, "both send paths arm the ref with the state");
  const released = source.match(/setPromptAnchorActive\(false\);\s*\n\s*promptAnchorActiveRef\.current = false;/g) ?? [];
  assert.equal(released.length, 2, "the user scroll and the run end both clear the ref with the state");
});

test("resize-driven tail synchronization uses actual geometry and respects viewport owners", () => {
  const syncSource = source.slice(
    source.indexOf("const syncScrollToTail = useCallback"),
    source.indexOf("// ── Render-phase session-switch bookkeeping ──"),
  );
  assert.match(syncSource, /!isNearBottomRef\.current/);
  assert.match(syncSource, /promptAnchorActiveRef\.current/);
  assert.match(syncSource, /pendingScrollToUserRef\.current/);
  assert.match(syncSource, /syncChatTailToBottom\(container, true\)/);
  assert.match(syncSource, /previousScrollTopRef\.current = container\.scrollTop/);
});


test("live tail-follow frames are generation-bound and invalidated on scroll, navigation, session change, and unmount", () => {
  assert.match(source, /createTailFollowScheduler/);
  assert.match(source, /sessionHookMountedRef\.current && sessionGenerationRef\.current === generation/);
  assert.match(source, /if \(!isAttached\) cancelLiveFollowFrame\(\)/);
  assert.match(source, /cancelLiveFollowFrame\(\);\s*sessionGenerationRef\.current \+= 1/);
  assert.match(source, /return \(\) => \{[\s\S]*?sessionHookMountedRef\.current = false;[\s\S]*?cancelLiveFollowFrame\(\)/);
  assert.match(source, /const syncScrollToTail = useCallback\(\(\) => \{[\s\S]*?syncChatTailToBottom\(container, true\)/);
});
