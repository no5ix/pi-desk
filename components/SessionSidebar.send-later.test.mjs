import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const source = (await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const shellSource = (await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const cssSource = (await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const sessionItemSource = source.slice(source.indexOf("function SessionItem("));
const chatGroupsSource = (await readFile(new URL("../lib/chat-groups.ts", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

// A Send Later sent from the new-session page schedules its prompt into a conversation the
// reader has not sent into yet. pi writes the session file when the conversation is created,
// so the scan lists it at once as an empty `(no messages)` row: the sidebar titles that row
// by the send and marks it, and lists a synthetic row for the sends whose conversation has no
// listing at all (lib/sidebar-send-later.ts). These are the wires that make the rows honest.

test("the project tree lists the waiting Send Later prompts beside the sessions", () => {
  assert.match(source, /const \{ tasks: scheduledTaskList, runDeliveries, runningTaskIds \} = useScheduledTasks\(\);/);
  assert.match(source, /sendLaterSidebarRows\(scheduledTaskList, allSessions/);
  // The row must leave the tick the run starts: the list's `lastRun` arrives only on the store's
  // debounced refetch, while the conversation's own row appears with the run — the window that
  // reads as a duplicated session. The live frames (running set + deliveries) retire it in time
  // with the chat's waiting card, so the sidebar draws one row for a send from the first frame.
  assert.match(source, /runningTaskIds,\s*deliveries: runDeliveries,/, "the synthetic row reads the store's live run signals");
  assert.match(source, /\[scheduledTaskList, allSessions, isChatCwd, runningTaskIds, runDeliveries\]/, "the row memo recomputes when a frame records the run's start");
  // pi writes the session file when Send Later creates the conversation, so the scan lists an
  // empty row for it while the prompt waits. The row is titled by the send before it joins the
  // tree, and the tree keeps the optimistic overlay it grew while the scan was still catching up.
  assert.match(
    source,
    /const sendLaterTitledSessions = useMemo\(\s*\(\) => titleSendLaterSessions\(\s*allSessions\.filter\(\(session\) => session\.relation\?\.kind !== "scheduled"\),\s*scheduledTaskList,\s*sendLaterMarks,\s*\),\s*\[allSessions, scheduledTaskList, sendLaterMarks\],\s*\);/,
    "a listed conversation holding a Send Later prompt is titled by the send (lib/sidebar-send-later.ts)",
  );
  assert.match(
    source,
    /import \{[^}]*\btitleSendLaterSessions\b[^}]*\} from "@\/lib\/sidebar-send-later";/,
  );
  assert.match(
    source,
    /const treeSessions = useMemo\(\s*\(\) => \[\s*\.\.\.includeOptimisticSession\(sendLaterTitledSessions, optimisticSession\),\s*\.\.\.sendLaterRows,\s*\],/,
    "the rows go into the tree, so grouping, counts, search and the preview cap treat them as rows",
  );
  // The shell's catalog never sees them: `onSessionsChange` reports the fetched list only, so
  // no page can ask the server for an id that names a scheduled prompt.
  assert.match(source, /onSessionsChange\?\.\(allSessions\)/);
});

test("a Send Later row's click opens the conversation, and the task page only when there is nothing to open", () => {
  // The row names a conversation, so the click goes to the shell's opener — the chat is where the
  // waiting prompt reads as the dashed bubble. The task's Scheduled page is the fallback, reached
  // when the conversation cannot be opened (pi never prompted it and the runtime released it), and
  // for a send that names no conversation at all.
  assert.match(
    source,
    /if \(s\.sendLater\) \{[\s\S]*?if \(onOpenSendLaterRow\) onOpenSendLaterRow\(s\);\s*else onOpenScheduledTask\?\.\(s\.sendLater\.taskId\);\s*return;\s*\}/,
  );
  assert.match(source, /onOpenSendLaterRow\?: \(session: SessionInfo\) => void;/);
  assert.match(shellSource, /onOpenScheduledTask=\{handleOpenScheduledTask\}/);
  assert.match(shellSource, /onOpenSendLaterRow=\{handleOpenSendLaterRowForSidebar\}/);
  assert.match(shellSource, /const handleOpenSendLaterRowForSidebar = useCallback\(\(session: SessionInfo\) => \{\n\s*void handleOpenSendLaterRow\(session\);/);
  // The shell asks the server for the conversation when the sidebar has no record of it — a
  // conversation pi never prompted has no file, so the scanner lists nothing — and only a read with
  // an `info` opens the chat. A send that names no conversation opens the New Session page that
  // hosts it (marking the page's dock claim first) — the reader's words, moment and pictures live
  // on that page (pic1), not on the task's admin screen (pic2). The task's Scheduled page is the
  // last resort, only for a row whose task names no folder at all — never a dead session id.
  assert.match(
    shellSource,
    /const handleOpenSendLaterRow = useCallback\(async \(session: SessionInfo\) => \{[\s\S]*?if \(read\?\.info\) \{\s*handleSelectSession\(read\.info, false\);\s*return;\s*\}\s*\}[\s\S]*?handleNewSession\(`send-later-\$\{sendLater\.taskId\}`, folderCwd, session\.workspaceKind\);\s*markSendLaterDockPage\(folderCwd, sendLater\.taskId\);\s*return;\s*\}\s*handleOpenScheduledTask\(sendLater\.taskId\);/,
  );
  // A fresh New session of a folder is a clean page: the shell clears that folder's dock claim
  // (lib/send-later.ts) so the previous send's card does not reopen ("it would incorrectly
  // open the previous new session").
  assert.match(shellSource, /clearDraft\(`new:\$\{cwd\}`\);[\s\S]{0,600}?clearSendLaterDockPage\(cwd\);/);
  // The synthetic row's page is fresh too: the parked new-session record is dropped BEFORE
  // handleNewSession rekeys it, because a record from a page that has already sent carries the
  // flushed session identity and the fresh page's flush check promotes it - the row's click
  // would jump the page to `?session=` and the send's card page would never open.
  assert.match(
    shellSource,
    /const folderCwd = session\.cwd;\s*if \(folderCwd\) \{[\s\S]*?clearDraft\(parkedNewSessionDraftKey\(folderCwd\)\);\s*handleNewSession\(`send-later-\$\{sendLater\.taskId\}`, folderCwd, session\.workspaceKind\);\s*markSendLaterDockPage\(folderCwd, sendLater\.taskId\);/,
  );
  // The row of the conversation it opened reads as selected: the synthetic id is not the session id.
  assert.match(
    source,
    /\!\!node\.session\.sendLater\?\.sessionId && node\.session\.sendLater\.sessionId === selectedSessionId/,
  );
});

test("the row says what it is: the Scheduled page's clock and a moment counted forward", () => {
  assert.match(sessionItemSource, /session\.sendLater \? \([\s\S]*?<ClockIcon size=\{14\} className="session-item-send-later-glyph" \/>/);
  assert.match(sessionItemSource, /className="session-item-time session-item-send-later-time"/);
  assert.match(sessionItemSource, /formatSendLaterCompactTime\(session\.sendLater\.atMs, locale\)/);
  assert.match(sessionItemSource, /sendLaterTip,/);
  // The transient row hides the trailing slot every real row uses, so the row's own time must
  // render apart from it — and no session file may be prefetched behind a synthetic id.
  assert.match(sessionItemSource, /!sendLaterTaskIdOfRow\(session\)\) prefetchSessionData\(session\.id\)/);
  assert.match(sessionItemSource, /is-send-later/);
});

test("the row's look and words are shared tokens, in every built-in locale", async () => {
  assert.match(cssSource, /\.session-item-send-later-glyph \{[\s\S]*?color: var\(--accent\);/);
  assert.match(cssSource, /\.session-item\.is-send-later-paused \.session-item-send-later-time/);
  const { getLocalePlugin } = await jiti.import("../lib/i18n/registry.ts");
  for (const id of ["en", "zh-CN", "zh-TW"]) {
    const messages = getLocalePlugin(id).messages;
    for (const key of ["sidebar.sendLaterRow", "sidebar.sendLaterRowPaused", "sidebar.sendLaterRowOpens"]) {
      assert.ok(messages[key], `${id}.${key} must exist for the row's tooltip`);
    }
    assert.match(messages["sidebar.sendLaterRow"], /\{time\}/);
  }
});

// A Send Later whose conversation **is** listed: the prompt is not in the session file, so the row
// of a real conversation carries the wait itself (the report: a session with a scheduled prompt
// showed no sign of it on the left, and the reader had to open the chat to learn it was waiting).

test("a listed conversation holding a scheduled prompt marks its row", () => {
  // The mark is derived from the same task list by the chat's own waiting rule, then handed down
  // the tree on a context (the row is five layers below the sidebar).
  assert.match(source, /sendLaterSessionMarks\(scheduledTaskList, runDeliveries\)/);
  assert.match(source, /<SendLaterWaitingProvider marks=\{sendLaterMarks\}>/);
  assert.match(
    sessionItemSource,
    /useSendLaterMarkFor\(session\.sendLater \? undefined : session\.id\)/,
    "the synthetic Send Later row leads with its own clock, so it never asks for a mark",
  );
  // It is drawn between the row's leading glyph and the title: the leading slot is the running /
  // unread / chat-bubble state, and a prompt waiting for its moment says nothing about those.
  const leadingGlyph = sessionItemSource.indexOf('className="session-item-glyph"');
  const mark = sessionItemSource.indexOf("session-item-send-later-mark");
  const title = sessionItemSource.indexOf('className={`session-item-title');
  assert.ok(leadingGlyph > -1 && mark > leadingGlyph && title > mark, "the clock sits before the title, after the leading glyph");
  assert.match(sessionItemSource, /formatSendLaterRelative\(sendLaterMark\.atMs\)/);
});

test("the mark's look and words are shared tokens, in every built-in locale", async () => {
  assert.match(cssSource, /\.session-item-send-later-mark \{[\s\S]*?color: var\(--accent\);/);
  assert.match(cssSource, /\.session-item-send-later-mark\.is-paused \{[\s\S]*?color: var\(--text-dim\);/);
  const { getLocalePlugin } = await jiti.import("../lib/i18n/registry.ts");
  for (const id of ["en", "zh-CN", "zh-TW"]) {
    const messages = getLocalePlugin(id).messages;
    for (const key of ["sidebar.sendLaterRow", "sidebar.sendLaterRowPaused", "sidebar.sendLaterRowMore"]) {
      assert.ok(messages[key], `${id}.${key} must exist for the row's tooltip`);
    }
    assert.match(messages["sidebar.sendLaterRowMore"], /\{count\}/);
  }
});

// A prompt that has not fired yet is something the reader is waiting on, so the conversation that
// holds it is not one of the completed rows: the report was the sidebar showing it among the
// finished sessions by recency (below a completed conversation active a minute earlier).

test("the waiting conversation is a tier of the sidebar's order, under live work and above the completed rows", () => {
  // One rule for both lists, from the task list the marks are built from.
  assert.match(source, /const sendLaterSessionIds = useMemo\(\(\) => new Set\(sendLaterMarks\.keys\(\)\), \[sendLaterMarks\]\);/);
  assert.match(source, /isSendLater: \(node\) => treeHasSendLaterSession\(node, sendLaterSessionIds\),/);
  assert.match(
    source,
    /const chatPreviewState = useMemo\(\s*\(\) => \(\{\s*pinnedIds: pinnedChats,\s*unreadIds: unreadSessionIds,\s*runningIds: liveSessionIds,\s*sendLaterIds: sendLaterSessionIds,\s*\}\),/,
    "the chats list tiers by the same rule as a project group",
  );
  // The tier is one rule in lib/chat-groups.ts: running, then send later, then unread, then plain.
  assert.match(chatGroupsSource, /if \(isRunning\(item\)\) return PREVIEW_TIER_RUNNING;/);
  assert.match(chatGroupsSource, /if \(isSendLater\?\.\(item\)\) return PREVIEW_TIER_SEND_LATER;/);
  assert.match(chatGroupsSource, /if \(isUnread\(item\)\) return PREVIEW_TIER_UNREAD;/);
  assert.match(chatGroupsSource, /return PREVIEW_TIER_PLAIN;/);
});
