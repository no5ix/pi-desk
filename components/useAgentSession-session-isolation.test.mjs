import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const sourceUrl = new URL("../hooks/useAgentSession.ts", import.meta.url);
const chatWindowUrl = new URL("./ChatWindow.tsx", import.meta.url);

function functionSlice(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  return source.slice(start, end);
}

test("context loads ignore stale sessions and out-of-order branch responses", async () => {
  const source = (await readFile(sourceUrl, "utf8")).replace(/\r\n/g, "\n");
  const body = functionSlice(source, "const loadContext = useCallback", "const loadTools = useCallback");
  // Two staleness counters, because these are two unrelated reads: an older page (`before` set)
  // prepends rows, a read without it replaces the window. They shared one counter, so a leaf
  // switch, a view refresh, or the scroll-restore walk's own next iteration made an in-flight
  // page stale and dropped its rows — and a dropped page writes no state, so the row that asked
  // for it was never re-asked. Pinned: each read is judged by its own counter, plus the session
  // generation, plus the caller's abort.
  assert.match(body, /const isPage = Boolean\(before || after\);/);
  assert.match(body, /const requestId = isPage \? \+\+contextPageIdRef\.current : \+\+contextLoadIdRef\.current;/,
    "an older page and a replacement read do not share a staleness counter");
  assert.match(body, /sessionIdRef\.current === sid/);
  assert.match(body, /sessionGenerationRef\.current === sessionGeneration/,
    "a page from a session the reader left is dropped, not applied to the one they arrived at");
  assert.match(body, /\(isPage \? contextPageIdRef\.current : contextLoadIdRef\.current\) === requestId/);
  assert.match(body, /if \(!sessionHookMountedRef\.current\) return false;\s*if \(!isCurrent\(\)\)/);
  // The page read is bounded, headers and body: it owns the chat's paging right, and a read
  // queued behind the conversation's SSE streams used to never settle and never give the row back.
  assert.match(body, /const res = await fetchWithRetry\(url, \{/);
  assert.match(body, /await readJsonWithDeadline</);
});

test("a null leaf selector accepts and retains the server-resolved branch token", async () => {
  const source = (await readFile(sourceUrl, "utf8")).replace(/\r\n/g, "\n");
  const body = functionSlice(source, "const loadContext = useCallback", "const loadTools = useCallback");
  assert.match(body, /leafId !== null && d\.page\.leafId !== leafId/,
    "null means follow the server's active leaf; it is not a literal null branch");
  assert.match(body, /if \(!isPage\) historyBranchTokenRef\.current = d\.page\.branchToken;/,
    "the first replacement read pins the actual branch identity");
  assert.match(body, /historyBranchTokenRef\.current !== null && d\.page\.branchToken !== historyBranchTokenRef\.current/,
    "later pages must belong to the same resolved branch");
  assert.doesNotMatch(source, /historyBranchTokenRef\.current = activeLeafId \?\? "empty"/,
    "the nullable UI selector must never overwrite the server's opaque branch token");
});

test("the history pair the view cache stores is written together, never apart", async () => {
  // "Older history exists" cannot be kept without the watermark to ask with. A snapshot written
  // as `hasMore: true` with a `null` `oldestEntryId` restores a "Load earlier messages" row that
  // answers nothing at all, and the freshness read that follows deliberately keeps the cached
  // window, so the dead row came back on every visit.
  const source = (await readFile(sourceUrl, "utf8")).replace(/\r\n/g, "\n");
  assert.match(source, /const cachedHistoryFlags = useCallback\(\(branchToken = historyBranchTokenRef\.current \?\? activeLeafIdRef\.current \?\? "empty"\) => \{[\s\S]*?return \{[\s\S]*?hasLater: hasLaterMessagesRef\.current && Boolean\(newestEntryId\),[\s\S]*?branchToken,\n    \};\n  \}, \[\]\);/);
  const merge = functionSlice(source, "const windowMerge = planLoadedWindowMerge", "// Tool-preset state");
  assert.match(merge, /const mergedWindowFlags = windowMerge && mergedWindowEntryIds/);
  assert.match(merge, /oldestEntryId: historyCursorRef\.current/);
  assert.match(merge, /newestEntryId: d\.context\.newestEntryId \?\? newestRetainedEntryId\(mergedWindowEntryIds\)/);
  assert.match(merge, /const persistedHistoryFlags = keepLiveWindow\s*\?\s*cachedHistoryFlags\(effectiveBranchToken\)/);
  assert.match(merge, /messages: persistedMessages,[\s\S]*?entryIds: persistedEntryIds,[\s\S]*?\.\.\.persistedHistoryFlags/);
  assert.match(merge, /type: "page",[\s\S]*?olderCursor: persistedHistoryFlags\.oldestEntryId,[\s\S]*?hasOlder: persistedHistoryFlags\.hasMore,[\s\S]*?newerCursor: persistedHistoryFlags\.newestEntryId,[\s\S]*?hasNewer: persistedHistoryFlags\.hasLater/,
    "the retained rows and both cursor edges are committed in one reducer transition");
});

test("a retained or merged window's snapshot stores its own history pair, never the fresh tail's", async () => {
  // A freshness keep or shared-prefix merge can retain more rows than the fresh server tail.
  // The cache must store the exact persisted row pair and its matching cursor pair, not the
  // fresh tail's ids beside the wider window.
  const source = (await readFile(sourceUrl, "utf8")).replace(/\r\n/g, "\n");
  const write = functionSlice(source,
    'if (d.treeFormat === "summary" && d.snapshotRevision) {',
    "if (d.wrapperRebuilt) {");
  assert.match(write, /messages: persistedMessages,/,
    "the snapshot stores the exact retained or merged row window");
  assert.match(write, /entryIds: persistedEntryIds,/,
    "its entry ids are parallel to the stored messages");
  assert.match(write, /\.\.\.persistedHistoryFlags,/,
    "its cursor pair comes from the same retained window");
  assert.match(write, /loadedEntryIds: persistedEntryIds/,
    "the loaded-entry list names the stored window, not the fresh tail");
  assert.doesNotMatch(write, /messages: d\.context\.messages,/,
    "the fresh tail must not be cached beside the wider retained window");
});

test("the published history cursor names a row the window holds, never the fetch watermark", async () => {
  // `before=X` asks for the ancestors strictly before X. The sliding window's watermark is the
  // oldest row ever fetched, and after a head eviction it sits above the kept head: publishing it
  // skips every row between them, so that span of the transcript can never be asked for again —
  // and the server answers `hasMore: false` at the true start of the branch. Measured on a
  // 1266-entry session (pages of 347/411/311/192 rows against a 600-row cap): the page holding
  // the first prompt arrived, was evicted whole, and the earliest turns with their thinking blocks
  // and tool calls never displayed, while the process cards counted only the rows that stayed.
  const source = (await readFile(sourceUrl, "utf8")).replace(/\r\n/g, "\n");
  const effect = functionSlice(source,
    "  useEffect(() => {\n    const visibleCount = loadedWindow?.visibleCount()",
    "    if (evicted === 0) {");
  assert.match(effect, /const retained = direction === "newer" \? oldestRetainedEntryId\(trimmed\.entryIds\) : newestRetainedEntryId\(trimmed\.entryIds\);/,
    "the count trim publishes the oldest row that survived");
  assert.match(effect, /const retained = direction === "newer" \? oldestRetainedEntryId\(byBytes\.entryIds\) : newestRetainedEntryId\(byBytes\.entryIds\);/,
    "and so does the byte trim, which runs second");
  assert.doesNotMatch(effect, /nextCursor = trimmed\.oldestEntryId;/,
    "the watermark is not a fetchable cursor once a trim has taken rows");
  assert.doesNotMatch(effect, /nextCursor = byBytes\.oldestEntryId;/);
  assert.match(source, /import \{[^}]*oldestRetainedEntryId[^}]*\} from "@\/lib\/chat-lazy-load";/s,
    "the policy that names the retained row is the shared one, not a hand-written neighbour");
});

test("tool preset loads ignore stale sessions and out-of-order responses", async () => {
  const source = (await readFile(sourceUrl, "utf8")).replace(/\r\n/g, "\n");
  const body = functionSlice(source, "const loadTools = useCallback", "const promoteNewSession = useCallback");
  assert.match(body, /requestId = \+\+toolsLoadIdRef\.current/);
  assert.match(body, /sessionIdRef\.current === sid/);
  assert.match(body, /toolsLoadIdRef\.current === requestId/);
  // Merged form: the guard moved into one early return with the mounted check;
  // the pinned semantics (stale responses dropped via isCurrent) are unchanged.
  assert.match(body, /!tools \|\| !isCurrent\(\) \|\| !sessionHookMountedRef\.current\) return null/);
});

test("agent-end state refreshes cannot overwrite a switched session or newer run", async () => {
  const source = (await readFile(sourceUrl, "utf8")).replace(/\r\n/g, "\n");
  const body = functionSlice(source, 'case "agent_end"', 'case "agent_settled"');
  assert.match(body, /const sid = sessionIdRef\.current/);
  assert.match(body, /const sessionGeneration = sessionGenerationRef\.current/);
  assert.match(body, /const runId = promptRunIdRef\.current/);
  assert.match(body, /sessionIdRef\.current !== sid/);
  assert.match(body, /sessionGenerationRef\.current !== sessionGeneration/);
  assert.match(body, /promptRunIdRef\.current !== runId/);
});

test("a stale branch load cannot navigate the newly active session", async () => {
  const source = (await readFile(sourceUrl, "utf8")).replace(/\r\n/g, "\n");
  const body = functionSlice(source, "const handleLeafChange = useCallback", "const handleModelChange = useCallback");
  assert.match(body, /const loaded = await loadContext\(sid, leafId\)/);
  assert.match(body, /contextPageIdRef\.current \+= 1;[\s\S]*?contextLoadIdRef\.current \+= 1;/,
    "a branch switch invalidates both page reads and in-flight replacement reads");
  assert.match(body, /loaded && leafId && sessionIdRef\.current === sid/);
});

test("returning to a session restores its last scroll position", async () => {
  const source = (await readFile(sourceUrl, "utf8")).replace(/\r\n/g, "\n");
  // The save must happen inside the render-phase reset block: by the time an
  // effect cleanup runs for a session switch, the message list has already
  // been emptied in the same commit and the browser has clamped scrollTop to
  // 0, so a cleanup-time read records 0 for every switch (#scroll-restore).
  const resetBlock = functionSlice(source, "if (sessionIdentity !== appliedIdentity)", "const currentModel =");
  assert.match(resetBlock, /rememberScrollPosition\(previousIdentity, container\)/);
  assert.match(resetBlock, /opts\.onScrollPositionChange\(previousIdentity/);
  assert.match(resetBlock, /dispatchHistoryRows\(\{\s*type: "page", direction: "replace", messages: \[\], entryIds: \[\]/);
  assert.match(resetBlock, /setData\(null\)/);
  assert.match(resetBlock, /sessionIdRef\.current = isNew \? null : existingSessionId \?\? null/);
  assert.match(resetBlock, /initialScrollDoneRef\.current = Boolean\(opts\.deferInitialScroll\)/);
  assert.match(source, /pendingInitialScrollTopRef\.current = sessionScrollTops\.get\(sessionIdentity\) \?\? null/);
  assert.match(source, /container\.scrollTop = savedScrollTop/);
});

test("the stable ChatWindow reloads whenever its session identity changes", async () => {
  const source = (await readFile(sourceUrl, "utf8")).replace(/\r\n/g, "\n");
  const effect = functionSlice(source, "// Load session on mount and whenever", "useEffect(() => {\n    onSystemPromptChange");
  assert.match(effect, /sessionIdRef\.current = session\.id/);
  // Merged form: a cold open seeds the screen with the first-paint tail and only
  // then runs the forced read, so the spinner belongs to the seed (and re-arms if
  // it fails); a restored snapshot skips both spinners. The forced read is still
  // the freshness check (includeState=true) and the only force caller of the open.
  assert.match(effect, /const coldOpen = !cached && !promoted;/);
  assert.match(effect, /\)\.then\(\(showLoading\) => loadSession\(session\.id, showLoading, true, \{ force: true \}\)\);/);
  assert.match(effect, /\}, \[sessionIdentity\]\)/);
});

test("promoting a new session to its real id keeps the transcript on screen", async () => {
  const source = (await readFile(sourceUrl, "utf8")).replace(/\r\n/g, "\n");
  // promoteNewSession records the draft-key -> id move it is about to cause
  const promote = functionSlice(source, "const promoteNewSession = useCallback", "const ensureNewSession = useCallback");
  assert.match(promote, /promotedIdentityRef\.current = \{ from: provisionalDraftKey, to: sid \}/);
  // the render-phase switch skips the reset for exactly that move...
  const switchBlock = functionSlice(source, "const promotedIdentity = promotedIdentityRef.current", "} else if (sessionIdentity !== appliedIdentity) {");
  assert.match(switchBlock, /promotedIdentity\?\.from === appliedIdentity/);
  assert.match(switchBlock, /promotedIdentity\.to === sessionIdentity/);
  assert.doesNotMatch(switchBlock, /setMessages\(\[\]\)/);
  // ...and the mount load re-reads without the loading state or a stale snapshot
  // (the shape moved with the loading-ownership rewrite: the view cache is skipped for
  // the promoted id, and only a cache holding rows counts as "cached").
  const effect = functionSlice(source, "// Load session on mount and whenever", "useEffect(() => {\n    onSystemPromptChange");
  assert.match(effect, /const stored = promoted \? null : getSessionViewSnapshot\(session\.id\)/);
  assert.match(effect, /const cached = stored && stored\.messages\.length > 0 \? stored : null/);
});

test("session loads reject A-B-A responses from an older generation", async () => {
  const source = (await readFile(sourceUrl, "utf8")).replace(/\r\n/g, "\n");
  const body = functionSlice(source, "const loadSession = useCallback", "const loadContext = useCallback");
  assert.match(body, /const sessionGeneration = sessionGenerationRef\.current/);
  assert.match(body, /sessionGenerationRef\.current === sessionGeneration/);
  assert.match(body, /if \(!isCurrent\(\)\) return null/);
  assert.match(body, /if \(options\?\.rebranch\)[\s\S]*?contextPageIdRef\.current \+= 1;[\s\S]*?contextLoadIdRef\.current \+= 1;/,
    "the rebranch snapshot invalidates all reads from the abandoned leaf");
  // The spinner's invariant moved to an ownership pair (loading-ownership rewrite):
  // only a showLoading read takes the flag, and only the flight that owns the flag
  // for this sid — the latest generation — may clear it once rows landed.
  assert.match(body, /if \(showLoading\) \{\s*setLoading\(true\);\s*loadingOwnerRef\.current = sid;/);
  assert.match(body, /messagesLoaded = true;\s*if \(loadingOwnerRef\.current === sid\) \{/);
});

test("the stable ChatWindow resets viewport state for the selected session", async () => {
  const source = (await readFile(chatWindowUrl, "utf8")).replace(/\r\n/g, "\n");
  const block = functionSlice(source, "if (lazyLoadSessionKey !== appliedLazyLoadSessionKey)", "const searchMessage =");
  assert.match(block, /sessionVisibleCounts\.set\(appliedLazyLoadSessionKey, visibleCount\)/);
  assert.match(block, /sessionVisibleCounts\.get\(lazyLoadSessionKey\)/);
  assert.match(block, /setPendingScrollRestore\(nextPosition && !nextPosition\.atBottom \? nextPosition : null\)/);
  assert.match(block, /restoreStartedRef\.current = false/);
});
