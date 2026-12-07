import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const source = (await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const shellSource = (await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const cssSource = (await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const sessionItemSource = source.slice(source.indexOf("function SessionItem("));

// A Send Later sent from the new-session page schedules its prompt into a conversation pi has
// never prompted, so the conversation has no `.jsonl` file, the scanner lists nothing, and the
// sidebar showed no row for the send — the report "I used Send Later on a new session and no
// session showed up on the left". The sidebar now lists a synthetic row for the waiting prompt
// (lib/sidebar-send-later.ts), and these are the wires that make that row honest.

test("the project tree lists the waiting Send Later prompts beside the sessions", () => {
  assert.match(source, /const \{ tasks: scheduledTaskList, runDeliveries \} = useScheduledTasks\(\);/);
  assert.match(source, /sendLaterSidebarRows\(scheduledTaskList, allSessions/);
  assert.match(
    source,
    /const treeSessions = useMemo\(\s*\(\) => \[\s*\.\.\.allSessions\.filter\(\(session\) => session\.relation\?\.kind !== "scheduled"\),\s*\.\.\.sendLaterRows,\s*\],/,
    "the rows go into the tree, so grouping, counts, search and the preview cap treat them as rows",
  );
  // The shell's catalog never sees them: `onSessionsChange` reports the fetched list only, so
  // no page can ask the server for an id that names a scheduled prompt.
  assert.match(source, /onSessionsChange\?\.\(allSessions\)/);
});

test("a Send Later row's click opens the task, never a session with no file", () => {
  assert.match(
    source,
    /if \(s\.sendLater\) \{[\s\S]*?onOpenScheduledTask\?\.\(s\.sendLater\.taskId\);\s*return;\s*\}/,
  );
  assert.match(shellSource, /onOpenScheduledTask=\{handleOpenScheduledTask\}/);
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
