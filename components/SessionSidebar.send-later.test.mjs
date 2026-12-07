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
  assert.match(source, /const \{ tasks: scheduledTaskList \} = useScheduledTasks\(\);/);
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
