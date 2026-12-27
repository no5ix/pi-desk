// A row's deferred content is read by (session, entry), and the pair resolves only in the
// file the row's window was read from.
//
// `entryIds` is parallel to `messages`, and the two are installed together — one window,
// one address. The session id the rows read from used to be the shell's (`session?.id ??
// sessionIdRef.current`), which is a **third** thing, updated on its own schedule: the
// shell keeps ChatWindow mounted across a session switch (the composer must not flash), so
// for a render the prop names the session being opened while the list on screen is still
// the one being left. The newest reply's thinking card opens by rule, so it asked the file
// it does not live in for its reasoning — four 404s down the retry ladder, a console
// warning, and a card calling complete reasoning unavailable for an entry that exists
// (measured: a request for a session's entry that only the session beside it carries).
// The window therefore names its own owner, and the rows read from that.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const hook = (await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const chat = (await readFile(new URL("../components/ChatWindow.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

test("the hook publishes the session its history window belongs to", () => {
  assert.match(
    hook,
    /const \[historySessionId, setHistorySessionId\] = useState<string \| null>\(null\);/,
    "the owner is state, so a row reads the window that is on screen",
  );
  assert.match(
    hook,
    /return \{[\s\S]{0,400}?\bmessages\b[^{]*?\bentryIds\b[^}]*?\bhistorySessionId\b/,
    "it travels out beside the lists it describes",
  );
});

test("every path that installs a history window names its owner", () => {
  const sites = [
    // The session-load answer, and the page-of-history answer: both replace the window.
    { label: "the reads that install a window", re: /setHistorySessionId\(sid\);/g, min: 3 },
    // The cached snapshot restores a window read for this session's id.
    { label: "the view-cache fast path", re: /setHistorySessionId\(session\.id\);/g, min: 1 },
    // A brand-new conversation learns its real id on the first send; the rows this tab
    // appended live in that file.
    { label: "the new session's real id", re: /setHistorySessionId\(realId\);/g, min: 1 },
    // A wrapper recreated under a new id owns the rows already on screen.
    { label: "a recreated wrapper", re: /setHistorySessionId\(activeSessionId\);/g, min: 1 },
    // The identity change clears the rows, so their owner leaves with them.
    { label: "the identity reset", re: /setHistorySessionId\(isNew \? null : existingSessionId \?\? null\);/g, min: 1 },
  ];
  for (const site of sites) {
    const count = (hook.match(site.re) ?? []).length;
    assert.ok(count >= site.min, `${site.label} sets the owner (${count} < ${site.min})`);
  }
});

test("ChatWindow reads deferred content from the window's owner, not the shell's id", () => {
  assert.match(
    chat,
    /const \{[\s\S]*?historySessionId,[\s\S]*?\} = useAgentSession\(/,
    "the shell takes the owner out of the hook",
  );

  const ownerAddressed = (chat.match(/sessionId=\{historySessionId \?\? undefined\}/g) ?? []).length;
  assert.ok(ownerAddressed >= 2, `the message rows and the shell's command bubble take the owner (${ownerAddressed})`);

  // The forbidden marker: the shell's id is a third thing, updated on its own schedule,
  // and a row keyed on it can be addressed to a file its entry is not in.
  const propAddressed = chat.match(/sessionId=\{[^}]*session\?\.id[^}]*\}/g) ?? [];
  assert.deepEqual(
    propAddressed,
    [],
    `a MessageView is addressed by the shell's session id: ${JSON.stringify(propAddressed)}`,
  );
});

test("live message entries advance the branch token used to validate pagination responses", () => {
  assert.match(
    hook,
    /const liveEntryId = typeof event\.entryId === "string" \? event\.entryId : "";[\s\S]*?historyBranchTokenRef\.current = liveEntryId;[\s\S]*?dispatchHistoryRows\(\{ type: "advance-branch", branchToken: liveEntryId \}\);/,
    "the active leaf moves with persisted stream entries, so pages from the same live branch are not rejected as stale",
  );
  assert.match(hook, /activeLeafIdRef\.current = liveEntryId;\s*setActiveLeafId\(liveEntryId\);/,
    "future page requests must use the live active leaf rather than a leaf from before the append");
  assert.match(hook, /leafId: liveEntryId, context: \{ \.\.\.previous\.context, branchToken: liveEntryId \}/,
    "the SessionData and cache leaf identity stays aligned with the history reducer");
});

test("a session read that started before a live append cannot roll the active leaf backward", () => {
  assert.match(hook, /const branchTokenAtLoadStart = historyBranchTokenRef\.current;/,
    "the load captures its branch before the network request");
  assert.match(hook, /isLaggingLiveBranchRead\(\{[\s\S]*?requestBranchToken: branchTokenAtLoadStart,[\s\S]*?currentBranchToken: historyBranchTokenRef\.current,[\s\S]*?responseBranchToken: nextBranchToken/,
    "a read that returns its starting leaf after a live append is recognized as a lagging snapshot");
  assert.match(hook, /const effectiveBranchToken = readLaggedBehindLiveAppend[\s\S]*?historyBranchTokenRef\.current \?\? nextBranchToken/,
    "the lagging read keeps the newer live branch token");
  assert.match(hook, /historyBranchTokenRef\.current = effectiveBranchToken;\s*\/\/[\s\S]*?dispatchHistoryRows\(\{ type: "advance-branch", branchToken: effectiveBranchToken \}\);/,
    "a transient messages/entryIds alignment gap cannot prevent the reducer from advancing its branch token");
  assert.match(hook, /const resolvedLeafId = keepLiveTail && effectiveBranchToken !== "empty"[\s\S]*?setActiveLeafId\(resolvedLeafId\);/,
    "the session's active leaf remains aligned with the retained live window");
});

test("the SessionData mirror rejects a page whose branch changed before commit", () => {
  assert.match(
    hook,
    /if \(isPage && \(\s*pageContext\.branchToken !== historyBranchTokenRef\.current\s*\|\| activeLeafIdRef\.current !== leafId\s*\)\) return prev;/,
    "the cache/freshness mirror must not accept a page that the history reducer will reject as stale");
});

test("the SessionData mirror re-deduplicates page rows at functional-update commit time", () => {
  assert.match(
    hook,
    /setData\(\(prev\) => \{[\s\S]*?const committedPage = deduplicateHistoryPageRows\([\s\S]*?prev\.context\.entryIds \?\? \[\][\s\S]*?messages: \[\.\.\.committedPage\.messages/,
    "a live append queued after response validation must not be duplicated in the SessionData/cache mirror",
  );
});

test("newer-edge retention preserves the existing forward insertion boundary", () => {
  assert.match(
    hook,
    /newerBoundaryEntryId: retainedHasNewer\s*\?\s*direction === "older" \? retainedNewerCursor : newerBoundaryEntryIdRef\.current\s*:\s*null/,
    "trimming the old edge must not move the insertion point past a live suffix");
});

test("a live-window refresh preserves the visible forward boundary", () => {
  assert.match(
    hook,
    /newerCursor: historyAfterCursorRef\.current, hasNewer: hasLaterMessagesRef\.current,\s*newerBoundaryEntryId: hasLaterMessagesRef\.current \? newerBoundaryEntryIdRef\.current : null/,
    "a refresh that keeps the paged window must not move its forward boundary to the live suffix");
});

test("live appends do not advance a cursor while the retained window has a forward gap", () => {
  assert.match(
    hook,
    /if \(hasLaterMessagesRef\.current\) return;[\s\S]*?const newest = newestRetainedEntryId\(entryIds\);/,
    "the forward cursor stays at the last retained boundary until missing newer pages are loaded");
  assert.match(
    hook,
    /afterEntryId: after/,
    "forward-page rows are inserted after the exact cursor used for the request");
  assert.match(
    hook,
    /insertNewerHistoryPageRows\([\s\S]*?prev\.context\.entryIds \?\? \[\][\s\S]*?after/,
    "the SessionData mirror uses the same boundary-aware merge as the history reducer");
});

test("forward pages advance their boundary through rows already present in the live window", () => {
  assert.match(
    hook,
    /const nextNewerBoundaryEntryId = pageContext\.hasLater[\s\S]*?newestRetainedEntryId\(d\.context\.entryIds \?\? \[\]\)[\s\S]*?newerBoundaryEntryIdRef\.current = nextNewerBoundaryEntryId/,
    "the boundary is derived from the raw server page even when response rows are deduplicated against live IDs");
  assert.match(
    hook,
    /newerBoundaryEntryId: nextNewerBoundaryEntryId/,
    "the reducer receives the same authoritative boundary as SessionData");
});

test("the cached forward boundary survives a session switch and restore", () => {
  assert.match(
    hook,
    /newerBoundaryEntryId: hasLaterMessagesRef\.current[\s\S]*?newerBoundaryEntryIdRef\.current/,
    "cache writes retain the boundary separately from the raw cursor");
  assert.match(
    hook,
    /newerBoundaryEntryId: cached\.newerBoundaryEntryId[\s\S]*?cached\.lastRetainedEntryId/,
    "cache restore reinstates the exact visible insertion point");
});

test("all-overlap forward pages advance the boundary without inserting duplicate rows", () => {
  assert.match(
    hook,
    /if \(after\)[\s\S]*?const nextBoundary = newestRetainedEntryId\(d\.context\.entryIds \?\? \[\]\)[\s\S]*?newerBoundaryEntryId: nextBoundary/,
    "a page whose visible rows were already streamed still advances the boundary through its raw IDs");
});

test("history pages deduplicate against entry IDs queued by the live stream before row alignment", () => {
  assert.match(
    hook,
    /pendingEntryIdsRef\.current\.length > 0\s*\? \[\.\.\.entryIdsRef\.current, \.\.\.pendingEntryIdsRef\.current\]\s*:\s*entryIdsRef\.current/,
    "the stream queues an entry ID before React's alignment effect commits it; a forward page crossing that interval must not append the same row twice",
  );
});
