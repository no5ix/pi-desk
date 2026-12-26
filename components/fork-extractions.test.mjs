/**
 * Sentinels for fork changes inside upstream-owned components.
 *
 * A `git merge` conflict from agegr/pi-web is the safe outcome: the sync job
 * fails and a human looks. These tests cover the unsafe outcome — a merge that
 * succeeds cleanly and is still wrong, in either direction:
 *
 *   RESURRECTION  Code the fork moved to another file reappears at its origin.
 *                 Git does not track cross-file moves, so an upstream edit to
 *                 the moved region merges straight back in and the app ends up
 *                 with two copies of the same behaviour.
 *
 *   EROSION       A fork change is dropped by the merge, silently reverting a
 *                 desktop feature to its upstream form.
 *
 *   RE-ADOPTION   A region the fork deliberately deleted comes back, because
 *                 upstream still ships it and the deletion lost the conflict.
 *                 Covered by a FORK_FEATURES entry's `forbiddenMarkers`.
 *
 * Neither shows up in tsc, eslint, or the upstream test suite. See
 * docs/ownership-boundaries.md; risk levels live in scripts/fork-ownership.json.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (file) => readFile(join(rootDir, file), "utf8");

/** Source with import statements removed, so a re-import never reads as a definition. */
function withoutImports(source) {
  return source.replace(/^import\s[\s\S]*?from\s+["'][^"']+["'];?$/gm, "");
}

function definesSymbol(source, symbol) {
  const body = withoutImports(source);
  return new RegExp(
    `(?:^|\\n)\\s*(?:export\\s+)?(?:async\\s+)?(?:function|class|const|let|var)\\s+${symbol}\\b`,
  ).test(body);
}

const EXTRACTIONS = [
  {
    name: "i18n fork message patch",
    origin: "lib/i18n/registry.ts",
    // Upstream message packs are intentionally held in upstream shape. The
    // fork's additions, replacements, and deletions live in a fork-owned patch
    // module so upstream key edits merge directly into the three message files.
    movedTo: ["lib/i18n/locale-plugins.ts"],
    movedDefinitions: ["FORK_MESSAGE_PATCHES", "withForkMessages", "forkLocalePlugins"],
    absentFromOrigin: ["enLocale, zhCNLocale, zhTWLocale"],
    presentInTargets: ["./messages/en.ts"],
    requiredInOrigin: ["forkLocalePlugins"],
  },
  {
    name: "SessionSidebar project picker",
    origin: "components/SessionSidebar.tsx",
    // Roughly 500 lines were moved out of SessionSidebar into these files,
    // neither of which exists upstream. This is the highest-risk divergence in
    // the fork; see the manifest entry for components/SessionSidebar.tsx.
    movedTo: ["components/ProjectPicker.tsx", "components/path-ui.tsx"],
    movedDefinitions: ["getRecentProjects", "displayCwd", "PathLabel", "AnimatedDropdown"],
    // Project-picker internals that must live only in ProjectPicker now.
    absentFromOrigin: [
      "customPathOpen",
      "customPathValidating",
      "projectFilter",
      "/api/cwd/validate",
      "/api/default-cwd",
    ],
    requiredInOrigin: ["ProjectPicker"],
  },
  {
    name: "AppShell window chrome",
    origin: "components/AppShell.tsx",
    // Desktop-only UI belongs in components/desktop/, so upstream layout files
    // carry a mount point rather than Tauri calls and window state.
    movedTo: ["components/desktop/WindowControls.tsx", "components/desktop/useDesktopChrome.ts"],
    movedDefinitions: [],
    absentFromOrigin: [
      "minimizeWindow",
      "toggleMaximizeWindow",
      "closeWindow",
      "isWindowMaximized",
      "window-control-btn",
      "@/lib/desktop-window",
    ],
    requiredInOrigin: ["WindowControls", "useDesktopChrome"],
  },
  {
    name: "app info panel folded into General settings",
    origin: "components/SettingsPanel.tsx",
    // The Version & Updates block and the desktop window/tray switches used to
    // live in a standalone AppSettings modal reachable as a second settings tab
    // whose language and theme pickers duplicated General. They moved to
    // fork-owned files; regrouping them back into the settings panel is the
    // resurrection this guards against.
    movedTo: ["components/AppUpdatesSection.tsx", "components/desktop/DesktopAppSection.tsx"],
    movedDefinitions: ["AppUpdatesSection", "DesktopAppSection"],
    absentFromOrigin: ["/api/updates", "installLatestDesktopRelease", "closeQuits", "quitAppNative"],
    requiredInOrigin: ["AppUpdatesSection", "DesktopAppSection"],
  },
  {
    name: "useAgentSession fork layers",
    origin: "hooks/useAgentSession.ts",
    // useAgentSession is upstream's and the fork's biggest hook. The features the
    // fork added on top (summarized branch switches, the 0.86 automation switches,
    // compaction no-op notices, dismissible scope warnings, the extra SDK events)
    // live in fork-owned hooks it calls; upstream's own code — the event-stream
    // lifecycle, running-state reconciliation, the guards AGENTS.md lists — stays
    // in the origin so upstream edits to it still merge in place.
    movedTo: [
      "hooks/useBranchSummary.ts",
      "hooks/useSessionAutomation.ts",
      "hooks/useCompactNotice.ts",
      "hooks/useScopeWarningDismissal.ts",
      "hooks/useForkAgentEvents.ts",
    ],
    movedDefinitions: [
      "branchSummaryHolds",
      "summarizeAndNavigate",
      "handleAbortBranchSummary",
      "handleSetAutomation",
      "handleAbortRetry",
      "compactNoopMessage",
      "reportCompactFailure",
      "dismissModelScopeWarnings",
      "visibleModelScopeWarnings",
      "PENDING_BASH_OUTPUT_CAP",
      "externalAppendRefreshAtRef",
    ],
    absentFromOrigin: [
      "abort_branch_summary",
      "abort_retry",
      "set_steering_mode",
      "set_follow_up_mode",
      'case "summarization_retry_scheduled"',
      'case "bash_execution_update"',
      'case "entry_appended"',
      'case "session_replaced"',
      "setDismissedScopeWarningKeys",
    ],
    requiredInOrigin: [
      "useBranchSummary(",
      "useSessionAutomation(",
      "useSessionAutomationActions<",
      "useCompactNotice(",
      "useScopeWarningDismissal(",
      "useForkAgentEvents(",
      "handleForkAgentEvent(event)",
    ],
  },
  {
    name: "ChatInput fork layers",
    origin: "components/ChatInput.tsx",
    // The composer is upstream's. The fork's `#` session mentions, the `+` hub (the
    // model, the reasoning level, the tool preset, the session's switches, a running
    // compaction's Stop and the side chat) and the project chip live in fork-owned
    // files; ChatInput keeps their state where its shared keyboard and outside-click
    // handlers need it, and mounts them. The row itself carries only the `+`, the
    // prompt and Send, so the hub — not ChatInput — mounts SessionAutomationRows.
    movedTo: [
      "hooks/useSessionMentionPalette.ts",
      "components/SessionMentionMenu.tsx",
      "components/SessionAutomationMenu.tsx",
      "components/ComposerPlusMenu.tsx",
      "components/ComposerProjectChip.tsx",
    ],
    movedDefinitions: ["getProjectLabel", "applyHashCompletion", "updateHashQuery", "hashMatches"],
    absentFromOrigin: [
      "sessionIndexFetchingRef",
      "chat.noMatchingSessions",
      "chat.autoCompaction",
      "chat.steeringMode",
      "chat-project-context",
      "chat.switchProject",
    ],
    requiredInOrigin: [
      "useSessionMentionPalette(",
      "<SessionMentionMenu",
      "<ComposerPlusMenu",
      "<ComposerProjectChip",
    ],
  },
  {
    name: "AppShell fork layers",
    origin: "components/AppShell.tsx",
    // Desktop cold-start chat memory and the missing-workspace probe stay in hooks;
    // the right panel's own record (the fork's panel memory, read once and kept
    // current) lives in hooks/usePanelWorkspace.ts over the record in lib/panel-workspace.ts.
    movedTo: [
      "hooks/useDesktopWorkspaceTabs.ts",
      "hooks/useWorkspaceAvailability.ts",
      "hooks/usePanelWorkspace.ts",
      "lib/workspace-state.ts",
    ],
    movedDefinitions: ["workspaceStatusRef"],
    absentFromOrigin: [
      "workspaceFileTabsMatchContext",
      "setWorkspaceHydrated",
      "/api/cwd/status",
    ],
    requiredInOrigin: [
      "useDesktopWorkspaceTabs(",
      "useWorkspaceAvailability(",
    ],
  },
  {
    name: "SessionSidebar project menu",
    origin: "components/SessionSidebar.tsx",
    // The project row's "…" menu is folder actions only. Branching — the branch
    // list with fetch, the worktree pages, the native popups — moved to the
    // composer's branch chip, so the sidebar must never grow a second copy back.
    // Reveal-in-file-manager stays in the origin: it is upstream's (#907).
    movedTo: ["components/ProjectContextMenu.tsx", "hooks/useProjectWorktreeActions.ts", "components/ComposerBranchMenu.tsx"],
    movedDefinitions: [
      "fetchProjectBranchMenu",
      "showNativeProjectBranchMenu",
      "showNativeProjectWorktreeMenu",
      "createProjectWorktree",
      "removeProjectWorktree",
      "fetchRemoteBranches",
    ],
    absentFromOrigin: [
      "sidebar-project-context-menu",
      "sidebar.fetchBranchesTitle",
      "sidebar.branchInWorktreeTitle",
      "sidebar.confirmRemoveWorktree",
      "/api/worktrees/fetch",
      // The moved branching UI. A clean upstream merge that puts any of it back
      // in the sidebar resurrects a second branching surface.
      "showNativeProjectBranchMenu(",
      "showNativeProjectWorktreeMenu(",
      "useProjectWorktreeActions(",
      "wtSwitchingBranch",
    ],
    presentInTargets: [
      "sidebar-project-context-menu",
      "sidebar.fetchBranchesTitle",
      "sidebar.branchInWorktreeTitle",
      "sidebar.confirmRemoveWorktree",
      "/api/worktrees/fetch",
      "showNativeProjectBranchMenu(",
      "showNativeProjectWorktreeMenu(",
      "useProjectWorktreeActions(",
    ],
    requiredInOrigin: [
      "<ProjectContextMenu",
    ],
  },
  {
    name: "Composer branch chip",
    origin: "components/ComposerBranchMenu.tsx",
    // The composer's branch chip is the app's one branching surface: it renders
    // ProjectContextMenu's branch and worktree pages through the shared action
    // hook, and a worktree made from a branch row starts from that branch.
    movedTo: ["components/ProjectContextMenu.tsx", "hooks/useProjectWorktreeActions.ts"],
    movedDefinitions: ["createProjectWorktree", "showNativeProjectBranchMenu", "fetchProjectBranchMenu"],
    absentFromOrigin: [],
    presentInTargets: ["sidebar.worktreeFromBranchTitle", "sidebar.newWorktreeFrom", "baseBranch"],
    requiredInOrigin: [
      "showNativeProjectBranchMenu(",
      "showNativeProjectWorktreeMenu(",
      "useProjectWorktreeActions(",
      "onCreateWorktreeFromBranch=",
      "fetchProjectBranchMenu",
    ],
  },
  {
    name: "rpc-manager session replacement",
    origin: "lib/rpc-manager.ts",
    // Forking a session file and an extension command's ctx.newSession / fork /
    // switchSession are fork features; AgentSessionWrapper only wires them in.
    movedTo: ["lib/session-replacement.ts"],
    movedDefinitions: ["UNSAVED_SESSION_FORK_ERROR", "createSessionReplacementActions"],
    absentFromOrigin: [
      "cancelledBySessionReplacementHook",
      "moveToReplacementSession",
      "session_before_fork",
      "Session file not found: ",
    ],
    requiredInOrigin: ["createSessionReplacementActions(", "writeForkedSession(this.inner"],
  },
];

const FORK_FEATURES = [
  {
    name: "right panel is its own workspace",
    file: "components/AppShell.tsx",
    // Upstream's right panel follows the conversation: its tabs are saved per session,
    // its folder is the session's cwd, a session switch and a narrow window close it,
    // and its toggle opens a shell. The fork made the panel a workspace of its own
    // (`lib/panel-workspace.ts`, `hooks/usePanelWorkspace.ts`) that survives a session
    // switch, a project switch, a chat, closing the panel and a reload, with its own
    // folder (`panelCwd`, probed before its views read it) and its own file tabs and
    // viewer switches. A clean upstream merge resurrects the coupling silently, so the
    // absence checks are the point of this entry.
    markers: [
      "const [panelCwd, setPanelCwd] = useState<string | null>(null);",
      "const panelFolder = panelListedCwd;",
      "usePanelWorkspace({",
      "const headerCompactMode = isMobile || headerCompact;",
      "const appProjectList = useMemo(",
    ],
    forbiddenMarkers: ["const workbenchCwd =", "const resetPanel = () => {"],
  },
  {
    name: "ChatWindow new-session header",
    file: "components/ChatWindow.tsx",
    // Upstream renders an empty-state branding header (app icon + product name +
    // version badge) directly above the composer. The fork strips it, and later
    // dropped the update chip that replaced it, so merging upstream's
    // ChatWindow.tsx would silently put the header back — the absence checks
    // are the point of this entry.
    markers: ["isEmptyNew"],
    forbiddenMarkers: ["apple-touch-icon", "PRODUCT_NAME", "NewSessionUpdateLink"],
  },
  {
    name: "sidebar header controls",
    file: "components/AppShell.tsx",
    // The top-right row of the sidebar is settings + collapse only. The sun/moon
    // theme toggle that used to sit beside them (upstream's "toolbar theme
    // selector", reachable here through the fork's restyle) was removed on
    // request; theme selection lives in Settings → General, and its locale keys
    // (`theme.light` / `theme.dark` / …) went with it.
    markers: ["onClick={openSettingsAtLastSection}", "sidebar-chrome-button", "handleSidebarToggle"],
    forbiddenMarkers: ["theme.light", "aria-pressed={isDark}"],
  },
  {
    name: "AppShell desktop chrome",
    file: "components/AppShell.tsx",
    // The window buttons and platform detection live in components/desktop/ now;
    // what AppShell must keep is the mount point and the drag-region spread.
    markers: [
      "useDesktopChrome",
      "WindowControls",
      "dragRegionProps",
      "app-topbar--mac-inset",
      "SettingsPanel",
      "UpdateReminder",
      "PRODUCT_NAME",
    ],
  },
  {
    name: "app info and desktop preferences live in General settings",
    file: "components/SettingsPanel.tsx",
    markers: ["AppUpdatesSection", "DesktopAppSection", "settings-general-columns"],
  },
  {
    name: "FileViewer toolbar",
    file: "components/FileViewer.tsx",
    markers: ["FileViewerToolbar", "getFileIcon", "file-viewer-toolbar"],
  },
  {
    name: "TabBar chrome",
    file: "components/TabBar.tsx",
    markers: ["file-tab-bar", "file-tab-label", "file-tab-close"],
  },
  {
    // The app's search and replace are this fork's: the matcher engine, the route
    // that reads and writes the workspace's files, the panel and the client. A
    // clean upstream merge that drops one leaves the explorer's search box a names
    // box with no content mode, no results and no replace.
    name: "search: the workspace search engine and its route",
    file: "lib/text-search.ts",
    markers: ["export function compileQuery", "export function globMatchesPath", "export function checkReplacementTarget", "export function replaceMatches"],
  },
  {
    name: "search: the workspace search route",
    file: "app/api/files/search/route.ts",
    markers: ["export async function POST", "MAX_REPLACE_TARGETS", "writeProjectFile"],
  },
  {
    name: "search: the results panel and its client",
    file: "components/WorkspaceSearchPanel.tsx",
    markers: ["export function WorkspaceSearchPanel", "useWorkspaceSearch(", "workspace-search-refusals"],
  },
  {
    name: "search: the client that asks, and drops a late reply",
    file: "hooks/useWorkspaceSearch.ts",
    markers: ["export function useWorkspaceSearch", "requestIdRef", "fetchWithDeadline"],
  },
  {
    // Split editors, the compare workflow and the global diff layout are this
    // fork's; each engine's rules live in its own test, and the marker here is
    // that the file exists at all.
    name: "editors: the group layout engine",
    file: "lib/editor-groups.ts",
    markers: ["export function splitGroup", "export function moveTab", "export function persistedEditorLayout"],
  },
  {
    name: "compare: the Select for Compare rules",
    file: "lib/file-compare-ui.ts",
    markers: [
      "export function compareActionFor",
      "export function compareSelectAction",
      "export function compareWithBaselineAction",
      "export function compareTabId",
      "export function compareSourceAfterMove",
    ],
  },
  {
    name: "diff: the one display mode every diff reads",
    file: "lib/diff-view-mode.ts",
    markers: ["export function readDiffViewMode", "export function writeDiffViewMode", "export function resolveDiffLayout"],
  },
  {
    name: "Scheduled entry in the sidebar",
    file: "components/SessionSidebar.tsx",
    // The row under New Session, and the filter that keeps scheduled runs out of the
    // project tree. Losing the filter would bury a user's own sessions under every
    // run of an hourly task; losing the row leaves the feature unreachable.
    // The completion notification skips scheduled sessions: they report through
    // useScheduledRunNotifications instead, so losing the guard doubles every notification.
    markers: ["ScheduledSidebarRow", "onOpenScheduled", 'relation?.kind !== "scheduled"', "isScheduledRunSession"],
  },
  {
    name: "Scheduled page in AppShell",
    file: "components/AppShell.tsx",
    // The page covers the chat without unmounting it. Picking a session or starting a
    // new one must close it, and the cold-start restore must not.
    markers: ["ScheduledView", "scheduledOpen", "pageOpenRef", "handleOpenScheduled", "setWorkspaceView(null)", "useScheduledRunNotifications"],
  },
  {
    name: "Tasks entry in the sidebar",
    file: "components/SessionSidebar.tsx",
    markers: ["TasksSidebarRow", "onOpenTasks"],
  },
  {
    name: "Tasks page in AppShell",
    file: "components/AppShell.tsx",
    // Shares `?view=` with Scheduled and Artifacts; the phone's overview of every session.
    markers: ["<TasksView", "handleOpenTasks", 'value === "tasks"'],
  },
  {
    name: "Remote access settings and Notify this device",
    file: "components/SettingsPanel.tsx",
    markers: ["<RemoteAccessSection />"],
  },
  {
    name: "Remote access gate in the proxy",
    file: "proxy.ts",
    // Funnel would put a shell on the public internet; the tailnet name needs a Tailscale user.
    markers: ["isTailscaleFunnelRequest(request)", "isRemoteAccessRequestAuthorized(request, remoteAccess)"],
  },
  {
    name: "Remote access host and origin rules",
    file: "lib/request-security.ts",
    // Serve passes the client's Host through: a relayed request must not count as local,
    // and the tailnet name must not skip the login check because an env var lists it.
    markers: ["isRelayedFromAnotherMachine(request)", "hostname === remoteAccess.hostname", "isRemoteAccessOrigin("],
  },
  {
    name: "Phone pushes: failed, waiting, login-bound",
    file: "lib/web-push.ts",
    markers: ["notifySessionEvent", "sessionPushPayload", "isLoginAllowed", "sendTest"],
  },
  {
    name: "Tap-driven push enable for iOS",
    file: "lib/push-client.ts",
    markers: ["enablePushOnThisDevice", "pushRegistration"],
  },
  {
    name: "Run outcome, attention and task snapshots",
    file: "lib/rpc-manager.ts",
    // agent_settled.aborted keeps a Stop during retry from pushing "failed"; recent
    // outcomes keep the Tasks page right after the idle eviction. The run's end goes to
    // one announcer, not to the push module by hand.
    markers: ["onAttentionNeeded", "getRpcTaskSnapshots", "recordRecentRunOutcome", "event.aborted === true", "announceRunEnd({", "announceAttention({"],
  },
  {
    name: "Server announces a finished run on every channel",
    file: "lib/task-completion-server.ts",
    // The bug this file exists to fix: a task that finished with every browser page
    // closed had no sender at all for ntfy and the Mac's notification, and one run could
    // announce several times. An upstream merge that puts the channels back in the page
    // re-opens both.
    markers: ["announceRunEnd", "announceAttention", "runAnnounceKey", "ATTENTION_COOLDOWN_MS", "env.publishNtfy", "env.raiseLocal", "sessionPushPayload"],
  },
  {
    name: "A late push is a queued delivery, shown quiet and collapsed",
    file: "public/sw.js",
    // Upstream's 4-week TTL + always-alert push handler turns an offline iPhone into a
    // burst of stale notifications. The TTL lives in lib/notification-tags.ts; the
    // worker repeats the numbers, and lib/notification-tags.test.mjs keeps them equal.
    markers: ["LATE_PUSH_MAX_AGE_MS", "LATE_PUSH_TAG", "silent: true", "sentAt"],
  },
  {
    name: "Relay: proxy admits only this process's relay mark",
    file: "proxy.ts",
    markers: ["readRelayMark(request)", 'relayMark === "forged"'],
  },
  {
    name: "Relay: connector starts at boot",
    file: "instrumentation-node.ts",
    markers: ["restartRelayFromConfig()"],
  },
  {
    name: "Relay: desktop-token routes refuse relayed requests",
    file: "lib/desktop-api-auth.ts",
    markers: ["hasRelayMark(request)"],
  },
  {
    name: "Relay: Settings section",
    file: "components/SettingsPanel.tsx",
    markers: ["<RelaySection />"],
  },
  {
    name: "Relay: no app service worker inside the phone shell",
    file: "components/PwaRegistration.tsx",
    markers: ["window.self !== window.top"],
  },
  {
    name: "Relay: revoked phones get no pushes",
    file: "lib/web-push.ts",
    markers: ["isRelayDevicePaired", "subscription.relayDevice"],
  },
  {
    name: "Relay: push subscriptions record the relay device",
    file: "app/api/push/subscribe/route.ts",
    markers: ["readRelayMark(req)", "relayDevice"],
  },
  {
    name: "Local-only file manager routes ask isLocalRequest",
    file: "app/api/open-in-explorer/route.ts",
    // A loopback Host proves nothing: the relay connector and Tailscale Serve both forward one.
    markers: ["isLocalRequest(request)"],
    forbiddenMarkers: ["isLoopbackHost(request"],
  },
  {
    name: "Artifacts entry in the sidebar",
    file: "components/SessionSidebar.tsx",
    markers: ["ArtifactsSidebarRow", "onOpenArtifacts"],
  },
  {
    name: "Artifacts page in AppShell",
    file: "components/AppShell.tsx",
    // Shares `?view=` with Scheduled; "Show in conversation" reuses the search
    // jump (handleOpenSession with an entry id) to scroll to the version.
    markers: ["<ArtifactsView", "handleOpenArtifacts", "parseWorkspaceView", "handleOpenSession(sessionId, entryId)"],
  },
  {
    name: "scheduled runs are tagged in the session list",
    file: "app/api/sessions/route.ts",
    markers: ["attachScheduledRelations"],
  },
  {
    // The schedule moved into the Pi SDK runtime, so a task fires with the web server closed.
    // `startScheduler` in the web process is the fallback clock; `startScheduledTaskBridge` is what
    // the web boots, and `startRuntimeSchedulerService` is the clock itself. Restoring the old
    // shape (the web ticking, and nothing in the runtime) is the regression this entry pins.
    name: "scheduler runs in the runtime, with the web as the fallback",
    file: "runtime/main.ts",
    markers: ["startRuntimeSchedulerService", "publishScheduledTaskEvent"],
  },
  {
    name: "the web process boots the scheduler bridge, not its own clock",
    file: "instrumentation-node.ts",
    markers: ["startScheduledTaskBridge"],
    forbiddenMarkers: ["startScheduler()"],
  },
  {
    name: "native theme layer",
    file: "app/layout.tsx",
    // Dropping this import silently reverts the entire restyle to upstream.
    markers: ["./native-theme.css", "PRODUCT_NAME"],
  },
  {
    name: "artifacts: assistant markdown renders previews and artifact cards",
    file: "components/MarkdownBody.tsx",
    // Inline ```html/```svg/```jsx previews and `:::artifact` cards. All the logic
    // lives in lib/html-preview.ts, lib/artifacts.ts and the Artifact*/HtmlPreview*
    // components; these are the hooks into the renderer a merge could drop.
    markers: ["ARTIFACT_FENCE_LANG", "encodeArtifactsForMarkdown", "htmlPreviewKind", "<HtmlPreviewBlock"],
  },
  {
    name: "artifacts: only assistant text opts into artifact rendering",
    file: "components/MessageView.tsx",
    markers: ["onOpenFile={onOpenFile} artifacts>{block.text}"],
  },
  {
    // f45e8c9d moved the streamed reply — and with it the artifact publisher — from
    // ChatWindow into components/StreamingReply.tsx. The publisher must live on the
    // streaming row; which file owns it is the fork's arrangement, not the contract.
    name: "artifacts: the streamed reply publishes the session's artifacts",
    file: "components/StreamingReply.tsx",
    markers: ["useArtifactPublisher("],
  },
  {
    // The mount is the other half: ChatWindow keeps streaming publishing by rendering
    // the component that owns it. A merge that re-inlines ChatWindow toward upstream
    // drops the mount, and the artifacts stop publishing with the publisher alive.
    name: "artifacts: ChatWindow mounts the streaming reply",
    file: "components/ChatWindow.tsx",
    markers: ["<StreamingReply"],
  },
  {
    name: "artifacts: the right panel hosts artifact tabs",
    file: "components/AppShell.tsx",
    markers: ["setArtifactOpener(", "<ArtifactPanel", "artifactPanelTab", "artifactTabs.some((tab) => tab.id === tabId)"],
  },
  {
    name: "artifacts: tab bar knows the artifact tab kind",
    file: "components/TabBar.tsx",
    markers: ['kind?: "terminal" | "artifact"', 'tab.kind === "artifact"'],
  },
  {
    name: "artifacts: normal sessions get the prompt section",
    file: "lib/rpc-manager.ts",
    markers: ["createArtifactGuideExtension()"],
  },
  {
    name: "artifacts: General settings has the artifacts switch",
    file: "components/SettingsPanel.tsx",
    markers: ["<ArtifactsSettingRow />"],
  },
];

for (const extraction of EXTRACTIONS) {
  test(`${extraction.name}: extracted code does not reappear at its origin`, async () => {
    const origin = await read(extraction.origin);

    for (const symbol of extraction.movedDefinitions) {
      assert.equal(
        definesSymbol(origin, symbol),
        false,
        `${extraction.origin} defines ${symbol} again — an upstream merge probably resurrected it. ` +
          `It belongs in ${extraction.movedTo.join(" or ")}; importing it is fine, redefining it is not.`,
      );
    }

    for (const marker of extraction.absentFromOrigin) {
      assert.ok(
        !origin.includes(marker),
        `${extraction.origin} contains "${marker}" again — it moved to ` +
          `${extraction.movedTo.join(" or ")} and must not come back.`,
      );
    }
  });

  test(`${extraction.name}: the extraction targets still own the moved code`, async () => {
    const targets = await Promise.all(extraction.movedTo.map(read));

    for (const symbol of extraction.movedDefinitions) {
      assert.ok(
        targets.some((source) => definesSymbol(source, symbol)),
        `None of ${extraction.movedTo.join(", ")} defines ${symbol}.`,
      );
    }

    // Without this the origin-side check could pass simply because the code was
    // deleted everywhere rather than relocated.
    for (const marker of extraction.presentInTargets ?? extraction.absentFromOrigin) {
      assert.ok(
        targets.some((source) => source.includes(marker)),
        `"${marker}" is not owned by ` +
          `${extraction.movedTo.join(", ")} — it looks deleted, not moved.`,
      );
    }
  });

  test(`${extraction.name}: the origin still consumes the extraction`, async () => {
    const origin = await read(extraction.origin);

    for (const symbol of extraction.requiredInOrigin) {
      assert.ok(
        origin.includes(symbol),
        `${extraction.origin} no longer references ${symbol} — the merge may have reverted it ` +
          `to the upstream inline implementation.`,
      );
    }
  });
}

for (const feature of FORK_FEATURES) {
  test(`${feature.name}: fork changes survive upstream merges`, async () => {
    const source = await read(feature.file);

    for (const marker of feature.markers) {
      assert.ok(
        source.includes(marker),
        `${feature.file} lost "${marker}" — an upstream merge likely reverted this file toward ` +
          `its upstream form. Re-apply the fork change rather than deleting this assertion.`,
      );
    }

    for (const marker of feature.forbiddenMarkers ?? []) {
      assert.ok(
        !source.includes(marker),
        `${feature.file} contains "${marker}" again — an upstream merge re-adopted upstream's ` +
          `version of this region. The fork removed it deliberately; re-apply the removal ` +
          `rather than deleting this assertion.`,
      );
    }
  });
}
