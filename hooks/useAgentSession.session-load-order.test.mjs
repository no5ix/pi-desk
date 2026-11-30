import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// A session can be read several times at once: opening it (forced), the hydration and
// reconcile paths, the SSE settle handler. The responses land in any order, and an older
// response describes an older transcript — which is how a session opened without its
// final report while a page refresh showed it. Only the newest claim may apply.

const source = readFileSync(new URL("./useAgentSession.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("every read of a session claims a ticket", () => {
  assert.match(source, /import \{ createLoadSequence \} from "@\/lib\/session-load-order";/);
  assert.match(source, /const sessionLoadSequenceRef = useRef\(createLoadSequence\(\)\);/);
  const load = source.match(/const loadSession = useCallback\(async \(sid: string[\s\S]*?\n  const flight = /)[0];
  assert.match(load, /const loadTicket = sessionLoadSequenceRef\.current\.take\(\);/);
  assert.ok(load.indexOf("if (inflight) return await inflight;") < load.indexOf("const loadTicket"),
    "a caller that joins an in-flight read claims nothing: the flight owns the apply");
});

test("a read applies only while its ticket is the newest", () => {
  const guard = source.match(/const isCurrent = \(\) => \(\n\s*sessionIdRef\.current === sid\n\s*&& sessionGenerationRef\.current === sessionGeneration\n\s*&& sessionLoadSequenceRef\.current\.isLatest\(loadTicket\)\n\s*\);/);
  assert.ok(guard, "isCurrent includes the newest-claim test");
  const load = source.match(/const loadSession = useCallback\(async \(sid: string[\s\S]*?\n  \}, \[chatWorkspace, seedStreamingSnapshot, setToolPresetState, syncLiveModel\]\);/);
  assert.ok(load, "loadSession body found");
  const applies = load[0].match(/if \(!isCurrent\(\)\) return null;/g) ?? [];
  assert.equal(applies.length, 2, "the transcript apply and the agent-state apply both respect the guard");
  assert.match(load[0], /if \(isCurrent\(\)\) \{[\s\S]*?historyRes = await fetchWithRetry/, "a current primary-read failure attempts the history-only fallback, while stale failures are ignored");
});

test("the fast paths that keep the view stable stay intact", () => {
  assert.match(source, /const revisionUnchanged = Boolean\(\s*d\.snapshotRevision\s*&& cached\?\.revision === d\.snapshotRevision/,
    "the view cache's freshness check is unchanged: a session that grew has a new revision");
  assert.match(source, /const cached = promoted \? null : getSessionViewSnapshot\(session\.id\);/);
  assert.match(source, /const openLoad = loadSession\(session\.id, !cached && !promoted, true, \{ force: true \}\);/,
    "opening a session is the authoritative forced read (and ?force=1 evicts a wrapper the disk passed)");
  assert.match(source, /const historyScopeId = contextLoadIdRef\.current;/,
    "history pages capture the active context scope");
  assert.match(source, /const sessionGeneration = sessionGenerationRef\.current;/,
    "history requests capture the session identity generation");
  assert.match(source, /sessionGenerationRef\.current === sessionGeneration/,
    "a response from an earlier A-to-B-to-A visit cannot apply to the new visit");
  assert.match(source, /fetchWithDeadline\([\s\S]*DEFAULT_FETCH_RETRY_TIMEOUT_MS[\s\S]*options\?\.signal/,
    "history reads have a hard deadline so a hung request cannot leave paging locked");
  assert.match(source, /const requestId = isHistoryPage\s+\? \+\+historyContextLoadIdRef\.current\s+: \+\+contextLoadIdRef\.current;/,
    "history pages have an independent request sequence and cannot cancel each other with unrelated context reads");
  assert.match(source, /contextLoadIdRef\.current === historyScopeId && historyContextLoadIdRef\.current === requestId/,
    "a newer branch/context request invalidates an older page without cross-cancelling concurrent reads");
  assert.match(source, /if \(d\.wrapperRebuilt\) \{/, "the disk-ahead wrapper rebuild keeps closing and reopening the stream");
});


test("initial session load falls back to the history-only endpoint when project metadata loading fails", () => {
  assert.match(source, /history-only endpoint[\s\S]*?\/api\/sessions\/\$\{encodeURIComponent\(sid\)\}\/context/);
  assert.match(source, /setMessages\(historyData\.context\.messages \?\? \[\]\)/);
  assert.match(source, /setHistoryCursor\(historyData\.context\.oldestEntryId \?\? null\)/);
  assert.match(source, /setHasEarlierMessages\(Boolean\(historyData\.context\.hasMore\)\)/);
  assert.match(source, /setData\(null\);[\s\S]*?setError\(null\);/);
});
