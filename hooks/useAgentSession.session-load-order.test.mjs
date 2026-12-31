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
  const guard = source.match(/const isCurrent = \(\) => \(\n\s*sessionIdRef\.current === sid\n\s*&& sessionGenerationRef\.current === sessionGeneration\n\s*&& sessionLoadSequenceRef\.current\.isLatest\(applyTicket\)\n\s*\);/);
  assert.ok(guard, "isCurrent includes the newest-claim test (by the ticket the read answers by)");
  // The rebranch claim is the exception the newest-claim rule needs for a leaf jump: a
  // background read that started after the navigate (newer ticket, older leaf) must not refuse
  // the navigate's window, so the rebranch read claims a fresh ticket on return and the older
  // answers are the ones refused.
  const load = source.match(/const loadSession = useCallback\(async \(sid: string[\s\S]*?\n  \}, \[cachedHistoryFlags, chatWorkspace, composerDraftKey, opts.chatInputRef, resetLiveEntryIds, seedStreamingSnapshot, setToolPresetState, syncExtensionWidgetState, syncLiveModel\]\);/);
  assert.ok(load, "loadSession body found");
  assert.match(load[0], /let applyTicket = loadTicket;/, "each read answers by its own ticket");
  assert.match(load[0], /if \(options\?\.rebranch\n\s*&& sessionIdRef\.current === sid\n\s*&& sessionGenerationRef\.current === sessionGeneration\n\s*&& !sessionLoadSequenceRef\.current\.isLatest\(loadTicket\)\) \{\n\s*applyTicket = sessionLoadSequenceRef\.current\.take\(\);\n\s*\}/,
    "the rebranch read claims the newest position on return; a real session switch stays refused by the generation check");
  // The dep list is part of the shape: a wholesale window replacement (the branches below) must
  // drop the entry ids queued for the rows it replaces, so `resetLiveEntryIds` is a dependency
  // here, not a free-floating reference (a surplus id is the shifted-address bug the live-entry-ids
  // test pins).
  // The list carries the widget sync as of the upstream merge (the open read chains
  // syncExtensionWidgetState onto the agent-state apply): the assertion's rule - the dep
  // list is part of the shape - is unchanged, only the roster moved.
  const load2 = load ?? source.match(/const loadSession = useCallback\(async \(sid: string[\s\S]*?\n  \}, \[cachedHistoryFlags, chatWorkspace, composerDraftKey, opts.chatInputRef, resetLiveEntryIds, seedStreamingSnapshot, setToolPresetState, syncExtensionWidgetState, syncLiveModel\]\);/);
  assert.ok(load2, "loadSession body found");
  const applies = load2[0].match(/if \(!isCurrent\(\)\) return null;/g) ?? [];
  assert.equal(applies.length, 2, "the transcript apply and the agent-state apply both respect the guard");
  // The failure report was strengthened past this assertion's original spelling: a superseded
  // read still paints nothing, and a read that fails over rows already on screen reports a
  // notice instead of the takeover screen (lib note: a finished run must not read as a lost
  // chat). The rule the assertion pins is unchanged; the words in the source are newer.
  assert.match(
    load[0],
    /if \(isCurrent\(\)\) \{[\s\S]*?if \(showLoading && messagesRef\.current\.length === 0\) setError\(message\);\n\s*else addNoticeRef\.current\(\{ id: "session-refresh-failed"/,
    "a superseded failure paints nothing; a failure over rows on screen is a notice, not the takeover screen",
  );
});

test("the fast paths that keep the view stable stay intact", () => {
  assert.match(source, /const revisionUnchanged = !options\?\.rebranch && !branchChanged && Boolean\(\s*d\.snapshotRevision\s*&& cached\?\.revision === d\.snapshotRevision/,
    "the view cache's freshness check is unchanged: a session that grew has a new revision; only a rebranch read (a leaf jump by \"Edit from here\") refuses the keep, because its live tail is the abandoned branch");
  assert.match(source, /const stored = promoted \? null : getSessionViewSnapshot\(session\.id\);/);
  assert.match(source, /const cached = stored && stored\.messages\.length > 0 \? stored : null;/,
    "an empty cached window is never restored: it is the blank conversation area, and the forced read below is what fills the screen");
  assert.match(source, /&& cached\.messages\.length > 0/, "a cached window of zero rows is never \"unchanged\", so the fresh read repairs it");
  assert.match(source, /const seedLoad = coldOpen\n\s*\? loadSession\(session\.id, true, false, \{ tail: FIRST_PAINT_TAIL_TURNS \}\)\n\s*: null;/,
    "a cold open seeds the screen with the first-paint tail: the 50-row whole-turn window measured 289 rows / 502 KB (the 5-10 second \"Loading session...\" on a phone), the seed's tail=12 answers 26 rows / 41 KB");
  assert.match(source, /\)\.then\(\(showLoading\) => loadSession\(session\.id, showLoading, true, \{ force: true \}\)\);/,
    "opening a session ends in the authoritative forced read (and ?force=1 evicts a wrapper the disk passed); the seed never forces");
  assert.match(source, /const requestId = isPage \? \+\+contextPageIdRef\.current : \+\+contextLoadIdRef\.current;/,
    "the pagination path keeps its own request-id guard, separate from the replacement reads");
  assert.match(source, /if \(d\.wrapperRebuilt\) \{/, "the disk-ahead wrapper rebuild keeps closing and reopening the stream");
});

test("non-forced transcript and agent-state reads start independently", () => {
  const load = source.slice(source.indexOf("const loadSession ="), source.indexOf("\n  const invalidateSessionReads"));
  assert.ok(load.includes("const stateRequest = includeState && !options?.force"));
  assert.ok(load.indexOf("const stateRequest =") < load.indexOf("const res = await fetchWithRetry"),
    "the state request starts before the transcript response is awaited");
  assert.ok(load.includes("if (stateRequest)"));
  assert.ok(load.includes("if (options?.force) params.set(\"force\", \"1\")"));
  assert.ok(load.includes("Forced reads wait until the session route has finished any wrapper rebuild."));
});

test("visibility restoration maintains the selected agent event stream", () => {
  const marker = "const onVisible = () => {\n      if (document.visibilityState === \"visible\") {";
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, "the selected-session lease effect has a visible handler");
  const end = source.indexOf("document.addEventListener(\"visibilitychange\", onVisible)", start);
  const handler = source.slice(start, end);
  assert.ok(handler.includes("void renewLease()"));
  assert.ok(handler.includes("maintainEventsConnected(sid)"));
});

test("parallel and forced agent-state reads are deadline-bounded", () => {
  const load = source.slice(source.indexOf("const loadSession ="), source.indexOf("\n  const invalidateSessionReads"));
  assert.ok(load.includes("fetchWithRetry("), "both state fetch paths use the retrying deadline wrapper");
  assert.ok(load.includes("readJsonWithDeadline<"), "state response bodies have their own deadline");
  const stateRequestStart = load.indexOf("const stateRequest =");
  const transcriptRequestStart = load.indexOf("const res = await fetchWithRetry");
  const forcedStateRequestStart = load.indexOf("const stateRes = await fetchWithRetry");
  assert.ok(stateRequestStart >= 0 && transcriptRequestStart > stateRequestStart && forcedStateRequestStart > transcriptRequestStart,
    "parallel state, transcript, and forced state request paths are present");
  assert.equal((load.slice(stateRequestStart, transcriptRequestStart).match(/readJsonWithDeadline</g) ?? []).length, 1,
    "the parallel agent-state body has its own deadline");
  assert.equal((load.slice(forcedStateRequestStart).match(/readJsonWithDeadline</g) ?? []).length, 1,
    "the forced agent-state body has its own deadline");
  assert.equal((load.match(/readJsonWithDeadline</g) ?? []).length, 3,
    "the transcript body and both agent-state bodies are deadline-bounded");
  assert.ok(load.includes("PANEL_READ_TIMEOUT_MS"));
});
